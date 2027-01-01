import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mongo, Types } from "mongoose";
import { randomUUID } from "node:crypto";
import { checkoutAttempts, validAttempt, withIsolatedCheckout } from "@/lib/checkout-attempt";
import CheckoutAttempt from "@/models/CheckoutAttempt";

const customer = String(new Types.ObjectId());
const product = String(new Types.ObjectId());
const body = {
  items: [{ id: product, variantId: String(new Types.ObjectId()), quantity: 2, price: 100 }],
  shippingAddress: { fullName: "Synthetic", address: "private address", phone: "private phone", postalCode: "1" },
  paymentMethod: "manual" as const, couponCode: "PRIVATE",
};
const sellers = new Map([[product, { supplier: String(new Types.ObjectId()), sourcing: "consignment" as const }]]);
const key = randomUUID();
// These admission tests isolate the receipt state machine. Effect writes and
// their verification are exercised separately with the actual adapter.
vi.mock("@/lib/checkout-effects", async importOriginal => {
  const actual = await importOriginal<typeof import("@/lib/checkout-effects")>();
  return { ...actual, checkoutEffects: () => ({
    prepare: async () => ({ subtotal: 200, total: 200, coupon: null, lines: [{
      product, variant: body.items[0].variantId, quantity: 2, price: 100, original: 100,
      seller: sellers.get(product)!.supplier, source: "purchased", wholesale: 20, cost: 0,
    }] }),
    verify: async () => undefined,
  }) };
});
const db = new mongo.MongoClient("mongodb://127.0.0.1:27018/it_checkout_unit?directConnection=true").db();
const attempts = { findOne: vi.fn(), insertOne: vi.fn(), updateOne: vi.fn() };
const orders = { findOne: vi.fn(), updateOne: vi.fn() };
type Claim = Extract<Awaited<ReturnType<NonNullable<ReturnType<typeof checkoutAttempts>>["admit"]>>, { status: "winner" }>["claim"];
let row: Claim | undefined;
let fenced: boolean;
beforeEach(() => {
  vi.resetAllMocks();
  row = undefined;
  fenced = true;
  vi.spyOn(db, "collection").mockImplementation(name =>
    (name === "orders" ? orders : name === "supplierorders" ? {
      find: () => ({ limit: () => ({ toArray: async () => [] }) }),
    } : attempts) as unknown as mongo.Collection);
  attempts.findOne.mockImplementation(async () => row);
  attempts.insertOne.mockImplementation(async (claim: Claim) => {
    if (row) throw new Error("duplicate");
    row = { ...claim };
    return { acknowledged: true, insertedId: claim._id };
  });
  attempts.updateOne.mockImplementation(async (_filter, update) => {
    Object.assign(row!, update.$set);
    return { acknowledged: true, matchedCount: 1 };
  });
  orders.findOne.mockImplementation(async filter => {
    if (filter["payment.retryToken"].$exists === false && fenced) return null;
    const items = [{
      product, variantId: body.items[0].variantId, quantity: 2, price: 100, originalPrice: 100,
      discountAmount: 0, supplier: sellers.get(product)!.supplier, saleSourcing: "purchased",
      supplierPrice: 20, fifoConsumedCost: 0, fifoUnitCost: 0,
    }];
    const settlement = checkoutAttempts()!.manifest(row!, items);
    return { _id: row?.order, checkoutAttempt: row?.intent, totalAmount: 200, subtotalAmount: 200,
      items, settlement: { ...settlement, saleHash: settlement.manifestHash } };
  });
  orders.updateOne.mockImplementation(async () => {
    fenced = false;
    return { acknowledged: true, matchedCount: 1 };
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

const run = <T>(fn: () => T) => withIsolatedCheckout(db, fn);
const admit = () => checkoutAttempts()!.admit(key, customer, body, sellers);
const status = () => checkoutAttempts()!.status(key, customer, body);

describe("C3-A checkout receipt", () => {
  it("requires a trusted isolated scope with no implicit activation or automatic indexes", () => {
    expect(checkoutAttempts()).toBeUndefined();
    expect(CheckoutAttempt.schema.options).toMatchObject({ autoCreate: false, autoIndex: false });
    expect(CheckoutAttempt.schema.indexes()).toEqual([]);
    expect(() => withIsolatedCheckout(db.client.db("marlooai"), () => null)).toThrow();
    expect(() => withIsolatedCheckout(db.client.db("it_settlement_a"), () => null)).toThrow();
    vi.stubEnv("NODE_ENV", "production");
    expect(() => run(() => null)).toThrow();
    expect(attempts.insertOne).not.toHaveBeenCalled();
  });

  it.each([null, "", "wrong", key.toUpperCase(), key + " ", key.slice(0, 14) + "1" + key.slice(15)])("rejects malformed key %s", value => {
    expect(validAttempt(value)).toBe(false);
  });

  it("admits once and binds the validated cart without persisting private inputs", async () => run(async () => {
    expect(await status()).toEqual({ status: "absent" });
    const results = await Promise.all([admit(), admit()]);
    expect(results.map(r => r.status).sort()).toEqual(["pending", "winner"]);
    expect(JSON.stringify(row)).not.toMatch(/PRIVATE|private|Synthetic/);
    expect(attempts.insertOne.mock.calls[0][1]).toEqual({ writeConcern: { w: 1, j: true } });
    expect(new CheckoutAttempt(row).validateSync()).toBeUndefined();
    expect(await checkoutAttempts()!.status(key, String(new Types.ObjectId()), body)).toEqual({ status: "conflict" });
    expect(await checkoutAttempts()!.status(key, String(new Types.ObjectId()))).toEqual({ status: "absent" });
    for (const change of [
      { couponCode: "different" }, { paymentMethod: "zarinpal" as const },
      { shippingAddress: { ...body.shippingAddress, address: "changed" } },
      ...[{ quantity: 3 }, { price: 101 }, { variantId: String(new Types.ObjectId()) }]
        .map(fields => ({ items: [{ ...body.items[0], ...fields }] })),
    ]) expect(await checkoutAttempts()!.status(key, customer, { ...body, ...change })).toEqual({ status: "conflict" });
    expect(orders.findOne).not.toHaveBeenCalled();
  }));

  it.each(["before", "after"])("holds a missing admission acknowledgement %s insert", async when => run(async () => {
    attempts.insertOne.mockImplementationOnce(async claim => {
      if (when === "after") row = claim;
      throw new Error("lost acknowledgement");
    });
    expect(await admit()).toEqual({ status: "pending" });
    expect((await admit()).status).toBe(when === "after" ? "pending" : "winner");
    expect(orders.updateOne).not.toHaveBeenCalled();
  }));

  it.each(["receipt", "unlock"])("rechecks the exact order after a lost %s acknowledgement", async step => run(async () => {
    const admitted = await admit();
    if (admitted.status !== "winner") throw new Error("Missing claim");
    const { claim } = admitted;
    if (step === "receipt") attempts.updateOne.mockImplementationOnce(async (_filter, update) => {
      Object.assign(row!, update.$set);
      throw new Error("lost receipt acknowledgement");
    });
    else orders.updateOne.mockImplementationOnce(async () => {
      fenced = false;
      throw new Error("lost unlock acknowledgement");
    });
    const expected = step === "receipt" ? { status: "pending" } : { status: "committed", orderId: String(claim.order) };
    expect(await checkoutAttempts()!.complete(key, claim, 200)).toEqual(expected);
    expect(await status()).toEqual(expected);
    expect(attempts.updateOne).toHaveBeenCalledTimes(1);
    expect(orders.updateOne).toHaveBeenCalledTimes(step === "receipt" ? 0 : 1);
    expect(orders.findOne.mock.calls[0][0]).toMatchObject({
      customer: claim.customer, _id: claim.order, checkoutAttempt: claim.intent, totalAmount: 200,
      "payment.retryToken": claim.owner, "settlement.version": "synthetic-settlement-v1",
    });
  }));

  it("requires the original key, order and receipt after an uncertain completion", async () => run(async () => {
    const result = await admit();
    if (result.status !== "winner") throw new Error("Missing claim");
    const { claim } = result;
    const complete = (attempt: string) => checkoutAttempts()!.complete(attempt, claim, 200);
    expect(await complete(randomUUID())).toEqual({ status: "pending" });
    expect(orders.findOne).not.toHaveBeenCalled();
    orders.findOne.mockResolvedValueOnce({ _id: new Types.ObjectId() });
    expect(await complete(key)).toEqual({ status: "pending" });
    expect(attempts.updateOne).not.toHaveBeenCalled();
    orders.updateOne.mockImplementationOnce(async () => {
      fenced = false;
      row!.owner = randomUUID();
      throw new Error("lost acknowledgement");
    });
    expect(await complete(key)).toEqual({ status: "pending" });
    expect(orders.updateOne).toHaveBeenCalledTimes(1);
  }));

  it("does not claim completion for a missing order or a malformed receipt", async () => run(async () => {
    const result = await admit();
    if (result.status !== "winner") throw new Error("Missing claim");
    orders.findOne.mockResolvedValueOnce(null);
    expect(await checkoutAttempts()!.complete(key, result.claim, 200)).toEqual({ status: "pending" });
    expect(attempts.updateOne).not.toHaveBeenCalled();
    row!.state = "committed";
    row!.amount = -1;
    expect(await status()).toEqual({ status: "pending" });
  }));

  it.each(["receipt", "unlock"])("does not repeat a write that failed before %s", async step => run(async () => {
    const admitted = await admit();
    if (admitted.status !== "winner") throw new Error("Missing claim");
    const writer = step === "receipt" ? attempts.updateOne : orders.updateOne;
    writer.mockRejectedValueOnce(new Error("not acknowledged"));
    expect(await checkoutAttempts()!.complete(key, admitted.claim, 200)).toEqual({ status: "pending" });
    expect(await admit()).toEqual({ status: "pending" });
    expect(writer).toHaveBeenCalledTimes(1);
    expect(fenced).toBe(true);
    expect(row?.state).toBe(step === "receipt" ? "claimed" : "committed");
  }));
});
