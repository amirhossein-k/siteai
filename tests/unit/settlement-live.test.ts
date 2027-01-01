import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync, sign } from "node:crypto";
import { Types, mongo } from "mongoose";
import { bankVerifier, liveAdmission, newSupplierOpening, verifyOpening } from "@/lib/settlement-live";
import { checkoutAttempts, withLiveCheckout, withIsolatedCheckout } from "@/lib/checkout-attempt";
import { liveCheckoutLifecycle } from "@/lib/checkout-lifecycle";
import { liveOrderAction, withLiveSettlement } from "@/lib/settlement-live-actions";
import SettlementControl from "@/models/SettlementControl";
import Supplier from "@/models/Supplier";
import { randomUUID } from "node:crypto";
import { verifyPayment, requestPayment } from "@/lib/zarinpal";
vi.mock("@/lib/zarinpal", () => ({ requestPayment: vi.fn(), verifyPayment: vi.fn() }));

const operator = generateKeyPairSync("ed25519");
const reviewer = generateKeyPairSync("ed25519");
const key = (pair: typeof operator) => pair.publicKey.export({ type: "spki", format: "der" }).toString("hex");
const signed = (pair: typeof operator, fields: unknown[]) =>
  sign(null, Buffer.from(JSON.stringify(fields)), pair.privateKey).toString("hex");
const epoch = "a".repeat(64);
const artifact = "b".repeat(64);
const evidence = "c".repeat(64);
const bank = key(reviewer);
const approval = ["marloo-live-v1", "marlooai", epoch, artifact, evidence, bank, "drained", "new-only"];
const control = { _id: "marketplace", epoch, artifact, evidence, bank, state: "live", signature: signed(operator, approval) };
const supplier = new Types.ObjectId();
const user = new Types.ObjectId();
const admin = new Types.ObjectId();
const read = vi.fn();
const writes = vi.fn();
const db = {
  databaseName: "marlooai",
  command: vi.fn(async () => ({ versionArray: [7] })),
  collection: (name: string) => ({
    findOne: (filter: object) => read(name, filter), updateOne: writes, insertOne: writes,
  }),
} as unknown as mongo.Db;

function permit() {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("SETTLEMENT_CONTROL_MODE", "live");
  vi.stubEnv("SETTLEMENT_CONTROL_EPOCH", epoch);
  vi.stubEnv("SETTLEMENT_LIVE_ARTIFACT", artifact);
  vi.stubEnv("SETTLEMENT_LIVE_OPERATOR_KEY", key(operator));
  vi.stubEnv("SETTLEMENT_LIVE_BANK_KEY", bank);
  vi.stubEnv("ZARINPAL_MOCK", undefined);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("SETTLEMENT_CONTROL_MODE", undefined);
  read.mockImplementation((name: string) => name === SettlementControl.collection.name ? control : null);
});
afterEach(() => vi.unstubAllEnvs());

describe("live settlement admission with mocked collections only", () => {
  it("is off by default, denies a live caller in test mode and cannot enter the synthetic scope", async () => {
    await expect(withLiveCheckout(db, async () => true)).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
    permit();
    expect(() => withIsolatedCheckout(db, () => true)).toThrow();
    vi.stubEnv("NODE_ENV", "test");
    await expect(liveAdmission(db)).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
  });

  it.each(["state", "epoch", "artifact", "bank", "evidence", "signature", "extra"])(
    "rejects a modified %s on the signed release before any transaction", async field => {
      permit();
      read.mockResolvedValue({ ...control, [field]: "invalid" });
      await expect(liveAdmission(db)).rejects.toThrow();
      expect(writes).not.toHaveBeenCalled();
    });

  it("binds the release to a separate bank key and the exact payment, actor and operation", async () => {
    permit();
    const live = await liveAdmission(db);
    const input = { order: String(new Types.ObjectId()), amount: 125, currency: "IRT" as const, reference: "receipt-1" };
    const fields = ["marloo-bank-v1", live.version, String(admin), "manual", input.order, "IRT", 125, input.reference];
    const verify = bankVerifier(live, String(admin), signed(reviewer, fields));
    expect(await verify("manual", input)).toBe(true);
    expect(await verify("refund", input)).toBe(false);
    expect(await verify("manual", { ...input, amount: 126 })).toBe(false);
    expect(await verify("manual", { ...input, order: String(user) })).toBe(false);
    expect(await bankVerifier(live, String(user), signed(reviewer, fields))("manual", input)).toBe(false);
    expect(await bankVerifier(live, String(admin), signed(operator, fields))("manual", input)).toBe(false);
  });

  it("only constructs a zero opening for a fresh identity, and requires independent persisted evidence", async () => {
    permit();
    const settlement = await newSupplierOpening(db, supplier, user);
    const wallet = new Supplier({ _id: supplier, user, businessName: "Synthetic", contactPhone: "000",
      settlement, balance: 0, pendingReserve: 0 });
    expect(wallet.validateSync()).toBeUndefined();
    expect(wallet.toObject({ flattenMaps: true, minimize: false }).settlement).toEqual(settlement);
    await expect(verifyOpening(db, supplier, user, settlement.version)).rejects.toThrow();
    read.mockImplementation((name: string) => name === SettlementControl.collection.name ? control :
      name === "transactions" ? { balanceAfter: 0 } : null);
    await expect(newSupplierOpening(db, supplier, user)).rejects.toThrow("Existing supplier history");
    expect(writes).not.toHaveBeenCalled();
  });

  it("does not allow a legacy or incomplete wallet into payout or fulfillment", async () => {
    permit();
    const settlement = await newSupplierOpening(db, supplier, user);
    const session = { id: String(user), role: "supplier" as const };
    const profile = { _id: supplier, user, balance: 0, pendingReserve: 0, isActive: true };
    for (const wallet of [profile, { ...profile, settlement }, { ...profile, settlement, balance: 10 }]) {
      read.mockImplementation((name: string) => name === SettlementControl.collection.name ? control :
        name === "users" ? { _id: user, supplier, role: "supplier", isActive: true } :
        name === "suppliers" ? wallet : null);
      await expect(withLiveSettlement(db, service => service.requestPayout(session,
        { amount: 1, request: String(new Types.ObjectId()) }, String(supplier)))).rejects.toThrow();
      await expect(withLiveSettlement(db, service => service.transition(session, String(new Types.ObjectId()),
        "delivered"))).rejects.toThrow();
    }
    expect(writes).not.toHaveBeenCalled();
  });

  it("holds a missing or foreign order before the gateway or any destructive write", async () => {
    permit();
    const order = String(new Types.ObjectId());
    expect(await liveOrderAction(db, order, { kind: "cancel", actor: { role: "customer", id: String(user) } }))
      .toEqual({ status: "pending" });
    expect(read).toHaveBeenCalledWith("orders", expect.objectContaining({ customer: user,
      "settlement.version": "live-settlement-v1:" + epoch }));
    expect(await liveOrderAction(db, order, { kind: "verify", authority: "unknown" })).toEqual({ status: "pending" });
    await expect(liveCheckoutLifecycle()).rejects.toThrow();
    expect(writes).not.toHaveBeenCalled();
  });
});

// Native collection double for the production adapter. No Mongo client,
// application server, credentials or provider connection is involved.
function memory() {
  type Row = mongo.Document;
  const rows = new Map<string, Row[]>();
  const copy = (row: Row) => mongo.BSON.deserialize(mongo.BSON.serialize(row));
  const table = (name: string) => {
    if (!rows.has(name)) rows.set(name, []);
    return rows.get(name)!;
  };
  const path = (row: Row, key: string) => key.split(".").reduce((r, k) => r?.[k], row);
  const match = (row: Row, filter: Row): boolean => Object.entries(filter).every(([key, condition]) => {
    if (key === "$or") return condition.some((part: Row) => match(row, part));
    const value = path(row, key);
    if (condition && typeof condition === "object" && "$exists" in condition) {
      return (value !== undefined) === condition.$exists;
    }
    if (condition && typeof condition === "object" && "$in" in condition) return condition.$in.includes(value);
    return condition === null ? value == null : JSON.stringify(value) === JSON.stringify(condition);
  });
  const put = (name: string, row: Row) => {
    if (table(name).some(other => String(row._id) === String(other._id))) throw Error("duplicate");
    table(name).push(copy(row));
  };
  put(SettlementControl.collection.name, control);
  const connection = {
    databaseName: "marlooai", command: async () => ({ versionArray: [7] }),
    collection: (name: string) => ({
      findOne: async (filter: Row) => {
        const row = table(name).find(r => match(r, filter));
        return row ? copy(row) : null;
      },
      find: (filter: Row) => ({
        limit: (n: number) => ({ toArray: async () => table(name).filter(r => match(r, filter)).slice(0, n).map(copy) }),
      }),
      insertOne: async (row: Row) => {
        put(name, row);
        return { acknowledged: true, insertedId: row._id };
      },
      updateOne: async (filter: Row, patch: Row) => {
        const row = table(name).find(r => match(r, filter));
        if (!row) return { acknowledged: true, matchedCount: 0, modifiedCount: 0 };
        for (const [op, values] of Object.entries(patch)) {
          for (const [key, value] of Object.entries(values as Row)) {
            const parts = key.split(".");
            const leaf = parts.pop()!;
            const obj = parts.reduce((r, k) => r[k], row);
            if (op === "$unset") delete obj[leaf];
            else if (op === "$inc") obj[leaf] += value;
            else if (op === "$push") obj[leaf].push(value);
            else obj[leaf] = value;
          }
        }
        return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
      },
    }),
  } as unknown as mongo.Db;
  return { connection, put, table };
}

async function orderFixture(method: "manual" | "zarinpal") {
  permit();
  const { connection, put, table } = memory();
  const settlement = await newSupplierOpening(connection, supplier, user);
  const customer = new Types.ObjectId();
  const product = new Types.ObjectId();
  put("users", { _id: user, supplier, role: "supplier", isActive: true });
  put("users", { _id: admin, role: "admin", isActive: true });
  put("users", { _id: customer, role: "customer", isActive: true });
  const iban = "IR" + "0".repeat(24);
  const ownerName = "Synthetic";
  const signature = signed(reviewer, ["marloo-destination-v1", settlement.version, String(admin), String(supplier), iban, ownerName]);
  put("suppliers", { _id: supplier, user, balance: 0, pendingReserve: 0, isActive: true, settlement,
    bankAccount: { iban, ownerName, cardNumber: "" }, payoutDestination: { admin: String(admin), signature } });
  put("settlementopenings", { _id: supplier, user, admin, version: settlement.version, ...settlement.opening,
    origin: "new-supplier", createdAt: new Date() });
  const { scope } = await liveAdmission(connection);
  put("products", { _id: product, supplier, checkoutScope: scope, price: 100, supplierPrice: 60,
    isActive: true, stock: 5, stockVersion: 0, soldCount: 0, sourcing: "consignment",
    hasVariants: false, variants: [], costLayers: [] });
  const key = randomUUID();
  const body = { items: [{ id: String(product), quantity: 1, price: 100 }], paymentMethod: method,
    shippingAddress: { fullName: "test", phone: "0", address: "test" } };
  const seller = { id: String(user), role: "supplier" as const };
  const actor = { id: String(admin), role: "admin" as const };
  const lifecycle = (fn: Parameters<typeof withLiveSettlement>[1]) => withLiveSettlement(connection, fn);
  const orderId = await withLiveCheckout(connection, async () => {
    const attempts = checkoutAttempts()!;
    const admission = await attempts.admit(key, String(customer), body,
      new Map([[String(product), { supplier: String(supplier), sourcing: "consignment" }]]));
    if (admission.status !== "winner") throw Error("missing admission");
    const claim = admission.claim;
    await attempts.execute(claim);
    const items = [{ product, supplier, quantity: 1, variantId: null, price: 100, supplierPrice: 60,
      saleSourcing: "consignment", fifoUnitCost: null, originalPrice: 100, discountAmount: 0 }];
    const manifest = attempts.manifest(claim, items);
    put("orders", { _id: claim.order, checkoutAttempt: claim.intent, customer, items, settlement: manifest,
      status: "pending_payment", stockRestored: false, totalAmount: 100, subtotalAmount: 100, discount: null,
      refund: { refundedAt: null, refundedBy: null }, statusHistory: [], payment: { method, status: "pending", retryToken: claim.owner, paidAt: null, refId: "", authority: "", cardPan: "" } });
    put("supplierorders", { _id: attempts.groupId(claim, String(supplier)), order: claim.order, items,
      settlementVersion: manifest.version, settlementManifest: manifest.manifestHash, supplier,
      amountOwed: 60, status: "pending", deliveredAt: null, isPaidOut: false });
    await attempts.complete(key, claim, 100);
    expect(table("orders")[0].settlement.saleHash).toBe(manifest.manifestHash);
    expect((await attempts.admit(key, String(customer), body, new Map())).status).not.toBe("winner");
    if (method === "zarinpal") {
      const result = await (await liveCheckoutLifecycle()).issue(key, String(customer));
      expect(result.status).toBe("issued");
    }
    return String(claim.order);
  });
  const group = String(table("supplierorders")[0]._id);
  const bankAction = (kind: "manual" | "refund") => {
    const reference = kind + "-1";
    const signature = signed(reviewer, ["marloo-bank-v1", settlement.version, actor.id, kind, orderId, "IRT", 100, reference]);
    return liveOrderAction(connection, orderId, { kind, actor, reference, amount: 100, signature });
  };
  return { connection, table, orderId, group, seller, actor, lifecycle, bankAction };
}

describe("live adapter, mocked native collections and provider", () => {
  it.each([true, false])("credits paid and delivered once with delivery first = %s", async first => {
    const f = await orderFixture("manual");
    const deliver = async () => {
      for (const status of ["confirmed", "shipped", "delivered"] as const) {
        await f.lifecycle(s => s.transition(f.seller, f.group, status));
      }
    };
    if (first) await deliver();
    expect(f.table("suppliers")[0].balance).toBe(0);
    expect(await f.bankAction("manual")).toEqual({ status: "paid" });
    if (!first) await deliver();
    expect(await f.bankAction("manual")).toEqual({ status: "paid" });
    await f.lifecycle(s => s.transition(f.seller, f.group, "delivered"));
    expect(f.table("suppliers")[0].balance).toBe(60);
    expect(f.table("transactions")).toHaveLength(1);
    expect(await f.bankAction("refund")).toEqual({ status: "pending" });
    const request = String(new Types.ObjectId());
    await f.lifecycle(s => s.requestPayout(f.seller, { request, amount: 40 }, String(supplier)));
    expect(f.table("suppliers")[0].pendingReserve).toBe(40);
    const tx = String(f.table("transactions")[1]._id);
    const decide = () => f.lifecycle(s => s.decidePayout(f.actor, { request, action: "approve", reason: "test" }, tx));
    await decide();
    await decide();
    expect(f.table("suppliers")[0]).toMatchObject({ balance: 20, pendingReserve: 0 });
    expect(f.table("transactions")).toHaveLength(2);
  });

  it("only restores a paid order on independently verified refund and never twice", async () => {
    const f = await orderFixture("manual");
    expect(await f.bankAction("manual")).toEqual({ status: "paid" });
    expect(await f.bankAction("refund")).toEqual({ status: "refunded" });
    expect(await f.bankAction("refund")).toEqual({ status: "refunded" });
    expect(f.table("products")[0]).toMatchObject({ stock: 5, soldCount: 0 });
    expect(f.table("transactions")).toHaveLength(0);
  });

  it.each(["paid", "unpaid"] as const)("applies one authoritative %s outcome per issued attempt", async outcome => {
    const authority = "A" + "1".repeat(35);
    vi.mocked(requestPayment).mockResolvedValueOnce({ outcome: "issued", authority, redirectUrl: "https://example.invalid/" });
    vi.mocked(verifyPayment).mockResolvedValueOnce(outcome === "paid"
      ? { outcome, refId: 123, cardPan: "", message: "" } : { outcome });
    const f = await orderFixture("zarinpal");
    const verify = () => liveOrderAction(f.connection, f.orderId, { kind: "verify", authority });
    expect(await verify()).toEqual({ status: outcome });
    expect(await verify()).toEqual({ status: outcome });
    expect(verifyPayment).toHaveBeenCalledTimes(1);
    expect(verifyPayment).toHaveBeenCalledWith(100, authority);
    const cancel = () => liveOrderAction(f.connection, f.orderId, { kind: "cancel", actor: f.actor });
    expect(await cancel()).toEqual({ status: outcome === "paid" ? "pending" : "cancelled" });
    expect(f.table("products")[0].stock).toBe(outcome === "paid" ? 4 : 5);
  });

  it("keeps a gateway uncertainty fenced across duplicate callbacks and cancellation", async () => {
    const authority = "A" + "0".repeat(35);
    vi.mocked(requestPayment).mockResolvedValueOnce({ outcome: "issued", authority, redirectUrl: "https://example.invalid/" });
    vi.mocked(verifyPayment).mockResolvedValueOnce({ outcome: "unknown" });
    const f = await orderFixture("zarinpal");
    const callback = () => liveOrderAction(f.connection, f.orderId, { kind: "verify", authority });
    expect(await callback()).toEqual({ status: "pending" });
    expect(await callback()).toEqual({ status: "pending" });
    expect(await liveOrderAction(f.connection, f.orderId, { kind: "cancel", actor: f.actor })).toEqual({ status: "pending" });
    expect(verifyPayment).toHaveBeenCalledTimes(1);
    expect(f.table("products")[0].stock).toBe(4);
    expect(f.table("transactions")).toHaveLength(0);
  });
});
