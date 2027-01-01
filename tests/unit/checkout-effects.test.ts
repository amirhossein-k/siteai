import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mongo, Types } from "mongoose";
import { checkoutAttempts, withIsolatedCheckout, type Attempt } from "@/lib/checkout-attempt";
import { checkoutEffects, scope } from "@/lib/checkout-effects";
import { isolatedCheckoutLifecycle, type CheckoutAuthority, type IssueRequest } from "@/lib/checkout-lifecycle";
import CheckoutEffect from "@/models/CheckoutEffect";
import CheckoutAttempt from "@/models/CheckoutAttempt";

const db = new mongo.MongoClient("mongodb://127.0.0.1:27018/it_checkout_effects?directConnection=true").db();
const customer = String(new Types.ObjectId());
const product = new Types.ObjectId();
const supplier = new Types.ObjectId();
const coupon = new Types.ObjectId();
const key = randomUUID();
const body = {
  items: [{ id: String(product), price: 100, quantity: 2 }],
  couponCode: "SAVE", shippingAddress: { fullName: "Synthetic", address: "private", phone: "000" },
};
const identities = new Map([[String(product), { supplier: String(supplier), sourcing: "purchased" as const }]]);
const tables = new Map<string, mongo.Document[]>();
let fault: string;
const writes: string[] = [];
const rows = (name: string) => {
  if (!tables.has(name)) tables.set(name, []);
  return tables.get(name)!;
};
const attempts = () => rows(CheckoutAttempt.collection.name);
const journal = () => rows(CheckoutEffect.collection.name);
const stock = () => rows("products")[0];
const global = () => rows("coupons")[0];
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
const matches = (row: mongo.Document, filter: mongo.Document) => Object.entries(filter).every(([key, value]) => {
  if (key === "$or") return value.some((branch: mongo.Document) => matches(row, branch));
  const field = key.split(".").reduce((r, k) => r?.[k], row);
  if (value?.$exists !== undefined) return (field !== undefined) === value.$exists;
  if (value?.$in) return value.$in.some((v: unknown) => v === null ? field == null : same(field, v));
  return value === null ? field == null : same(field, value);
});

function write(stage: string, run: () => mongo.Document) {
  if (fault === "before-" + stage) throw Error("before");
  writes.push(stage);
  const result = run();
  if (fault === "after-" + stage) throw Error("lost acknowledgement");
  return result;
}

const run = <T>(fn: () => T) => withIsolatedCheckout(db, fn, undefined, proof => {
  const row = attempts().find(item => item._id === proof.attempt);
  const matches = !!row && row.owner === proof.owner && String(row.customer) === proof.customer &&
    String(row.order) === proof.order && row.recovery === proof.recovery;
  return { terminated: matches, drained: matches };
});
const admit = () => checkoutAttempts()!.admit(key, customer, body, identities);
async function winner() {
  const result = await admit();
  if (result.status !== "winner") throw Error("No admission");
  return result.claim;
}
const abandon = (claim: Attempt, recovery?: string) =>
  checkoutAttempts()!.recover(key, customer, claim.owner, "abandoned", recovery);
const layer = (ref: string, qty: number, unitCost: number) => ({
  ref, qty, remaining: qty, unitCost, source: "receipt", acquiredAt: new Date(ref === "a" ? 0 : 1000),
});

beforeEach(() => {
  tables.clear();
  writes.length = 0;
  fault = "";
  rows("products").push({ _id: product, name: "Synthetic", supplier, checkoutScope: scope, isActive: true,
    hasVariants: false, variants: [], stockVersion: 0, stock: 3, soldCount: 0, price: 100, supplierPrice: 70,
    sourcing: "purchased", costLayers: [layer("a", 1, 0), layer("b", 2, 7)] });
  rows("coupons").push({ _id: coupon, checkoutScope: scope, code: "SAVE", type: "fixed", value: 10,
    usedCount: 0, usageLimit: 2, perUserLimit: 1, checkoutRevision: 0, isActive: true,
    minSubtotal: 0, maxDiscount: 0, startsAt: null, endsAt: null,
    eligibility: { mode: "public", assignedUsers: [], groups: [] } });
  vi.spyOn(db, "command").mockResolvedValue({ versionArray: [7] });
  vi.spyOn(db, "collection").mockImplementation(name => {
    const data = rows(name);
    return {
      findOne: async (filter: mongo.Document) => data.find(row => matches(row, filter)) ?? null,
      find: (filter: mongo.Document) => ({ limit: (n: number) => ({
        toArray: async () => data.filter(row => matches(row, filter)).slice(0, n),
      }) }),
      insertOne: async (row: mongo.Document) => write(name + ".insert", () => {
        if (data.some(item => same(item._id, row._id))) throw Error("duplicate");
        if (fault !== "missing-" + name) data.push({ ...row });
        return { acknowledged: true, insertedId: row._id };
      }),
      updateOne: async (filter: mongo.Document, update: mongo.Document) => {
        const row = data.find(item => matches(item, filter));
        if (!row) return { acknowledged: true, matchedCount: 0 };
        const stage = update.$set?.checkoutReceipt?.kind === "refund-stock" ? "products.refund-stock"
          : name + "." + (update.$set?.state ?? (update.$unset?.checkoutReceipt !== undefined ? "clear" : "update"));
        return write(stage, () => {
          for (const field of [...Object.keys(update.$set ?? {}), ...Object.keys(update.$unset ?? {}), ...Object.keys(update.$inc ?? {})]) {
            const path = field.split(".");
            const child = path.pop()!;
            const target = path.reduce((value, part) => (value[part] ??= {}), row);
            if (field in (update.$unset ?? {})) delete target[child];
            else if (field in (update.$inc ?? {})) target[child] += update.$inc[field];
            else target[child] = update.$set[field];
          }
          return { acknowledged: true, matchedCount: 1 };
        });
      },
    } as unknown as mongo.Collection;
  });
});
afterEach(() => vi.restoreAllMocks());

describe("sealed checkout lifecycle", () => {
  const admin = String(new Types.ObjectId());
  const current = () => rows("orders")[0];
  const evidence = () => ({ order: String(current()._id), amount: 190, currency: "IRT" as const, reference: "BANK-001" });
  const issue = vi.fn(async (request: IssueRequest) => ({ ...request, outcome: "issued", authority: "synthetic-authority" }));
  const verify = vi.fn(async (request: IssueRequest & { authority: string; verificationClaim: string }) =>
    ({ ...request, outcome: "paid", reference: "12345" }));
  const bank = vi.fn(async () => true);
  let trusted: CheckoutAuthority;
  const lifecycle = <T>(fn: () => T, drained = false) => withIsolatedCheckout(db, fn, issue,
    proof => ({ terminated: drained && current().settlement.worker === proof.owner, drained }), trusted);
  async function seed(method: "manual" | "zarinpal" = "manual", consignment = false) {
    rows("users").push({ _id: new Types.ObjectId(admin), role: "admin", isActive: true });
    const api = checkoutAttempts()!;
    if (consignment) Object.assign(stock(), { sourcing: "consignment", costLayers: [] });
    const sellers = consignment ? new Map([[String(product), { supplier: String(supplier), sourcing: "consignment" as const }]]) : identities;
    const admission = await api.admit(key, customer, { ...body, paymentMethod: method }, sellers);
    if (admission.status !== "winner") throw Error("No admission");
    const { claim } = admission;
    await api.execute(claim);
    const items = [{ product, supplier, variantId: null, quantity: 2, price: 100, originalPrice: 100,
      discountAmount: 0, supplierPrice: 70, saleSourcing: consignment ? "consignment" : "purchased",
      ...(consignment ? { fifoUnitCost: null } : { fifoConsumedCost: claim.plan.lines[0].cost,
        fifoUnitCost: claim.plan.lines[0].cost / 2 }) }];
    rows("orders").push({ _id: claim.order, customer: claim.customer, checkoutAttempt: claim.intent,
      items, totalAmount: 190, subtotalAmount: 200, status: "pending_payment", stockRestored: false,
      discount: { couponId: coupon, code: "SAVE", type: "fixed", value: 10, amount: 10, released: false },
      settlement: api.manifest(claim, items), payment: { method, status: "pending", authority: "", refId: "",
        paidAt: null, retryToken: claim.owner } });
    if (consignment) {
      const user = new Types.ObjectId();
      rows("users").push({ _id: user, role: "supplier", isActive: true, supplier });
      rows("suppliers").push({ _id: supplier, user, isActive: true, balance: 100, pendingReserve: 0,
        settlement: { version: current().settlement.version, revision: 0, reservations: {},
          opening: { id: String(new Types.ObjectId()), balance: 100, reserve: 0, revision: 0 } } });
      rows("supplierorders").push({ _id: api.groupId(claim, String(supplier)), order: claim.order, supplier,
        settlementVersion: current().settlement.version, settlementManifest: current().settlement.manifestHash,
        items, amountOwed: 140, status: "pending", deliveredAt: null, isPaidOut: false });
    }
    await api.complete(key, claim, 190);
    expect(current().settlement.saleHash).toBe(current().settlement.manifestHash);
    expect(current().payment.retryToken).toBeUndefined();
    return isolatedCheckoutLifecycle();
  }
  beforeEach(() => {
    issue.mockClear();
    verify.mockClear();
    bank.mockClear();
    trusted = { actor: { id: admin, role: "admin" }, verify, bank };
  });

  it.each(["payment first", "delivery first", "lost credit", "lost delivery", "lost delivery dispatch", "lost dispatch"])(
    "joins the sealed consignment order and wallet exactly once with %s", async mode => lifecycle(async () => {
      const service = await seed("manual", true);
      const wallet = rows("suppliers")[0];
      const seller = { role: "supplier" as const, id: String(wallet.user) };
      const group = String(rows("supplierorders")[0]._id);
      const dispatch = () => service.settlement.recoverPaid(String(current()._id));
      const deliver = () => service.settlement.transition(seller, group, "delivered");
      const pay = () => service.manual(key, customer, evidence());
      await expect(service.settlement.transition({ ...seller, id: admin }, group, "confirmed")).rejects.toThrow();
      await service.settlement.transition(seller, group, "confirmed");
      await service.settlement.transition(seller, group, "shipped");
      if (mode === "delivery first" || mode === "lost dispatch") {
        expect(await deliver()).toEqual({ state: "awaiting-payment" });
        expect(wallet.balance).toBe(100);
        expect(rows("transactions")).toHaveLength(0);
        if (mode === "lost dispatch") fault = "before-settlementoperations.insert";
        expect(await pay()).toEqual({ status: "paid" });
        if (mode === "lost dispatch") expect(wallet.balance).toBe(100);
      } else {
        expect(await pay()).toEqual({ status: "paid" });
        expect(wallet.balance).toBe(100);
        if (mode === "lost delivery" || mode === "lost delivery dispatch" || mode === "lost credit") {
          fault = mode === "lost credit" ? "after-suppliers.update" : "after-supplierorders.update";
          await expect(deliver()).rejects.toThrow();
          expect(await service.dispose(key, customer, "refund", evidence())).toEqual({ status: "pending" });
        } else expect(await deliver()).toMatchObject({ state: "credited" });
      }
      fault = "";
      if (mode === "lost delivery") expect(await deliver()).toMatchObject({ state: "credited" });
      if (mode === "lost delivery dispatch") {
        expect(current().settlement.fulfillment).toBe("fulfill:" + group + ":delivered");
        expect(wallet.balance).toBe(100);
      }
      expect(await dispatch()).toMatchObject([{ state: "credited" }]);
      expect(await deliver()).toMatchObject({ state: "credited" });
      expect(wallet).toMatchObject({ balance: 240, pendingReserve: 0, settlement: { revision: 1 } });
      expect(wallet.settlement.receipt).toBeUndefined();
      expect(current().settlement.credited[group]).toBe("credit:" + group);
      expect(rows("transactions")).toHaveLength(1);
      expect(rows("transactions")[0]).toMatchObject({ amount: 140, balanceAfter: 240, settlementState: "final" });
      expect(await service.dispose(key, customer, "refund", evidence())).toEqual({ status: "pending" });
      expect(stock().stock).toBe(1);
      const request = String(new Types.ObjectId());
      const reserve = () => service.settlement.requestPayout(seller, { request, amount: 40 });
      expect(await reserve()).toMatchObject({ state: "pending" });
      expect(await reserve()).toMatchObject({ state: "pending" });
      expect(wallet).toMatchObject({ balance: 240, pendingReserve: 40 });
      const decision = { request, action: "approve" as const, reason: "Synthetic debit" };
      const operator = { id: admin, role: "admin" as const };
      expect(await service.settlement.decidePayout(operator, decision)).toMatchObject({ state: "debited" });
      await expect(service.settlement.decidePayout(operator, { ...decision, action: "reject" })).rejects.toThrow();
      expect(await reserve()).toMatchObject({ state: "debited" });
      expect(wallet).toMatchObject({ balance: 200, pendingReserve: 0, settlement: { revision: 3 } });
      expect(rows("transactions")).toHaveLength(2);
    }));

  it("does not allow a checkout service to reserve funds after leaving its isolated context", async () => {
    const service = await lifecycle(() => seed("manual", true));
    const wallet = rows("suppliers")[0];
    await expect(service.settlement.requestPayout({ id: String(wallet.user), role: "supplier" },
      { request: String(new Types.ObjectId()), amount: 40 })).rejects.toThrow();
    expect(wallet.pendingReserve).toBe(0);
    expect(rows("settlementoperations")).toHaveLength(0);
  });

  it.each(["receipt", "payment", "seller", "journal"])("holds joined dispatch when the %s evidence changes", async reason =>
    lifecycle(async () => {
      const service = await seed("manual", true);
      const wallet = rows("suppliers")[0];
      const group = rows("supplierorders")[0];
      const seller = { role: "supplier" as const, id: String(wallet.user) };
      for (const status of ["confirmed", "shipped", "delivered"] as const) {
        await service.settlement.transition(seller, String(group._id), status);
      }
      fault = "before-settlementoperations.insert";
      expect(await service.manual(key, customer, evidence())).toEqual({ status: "paid" });
      fault = "";
      if (reason === "receipt") attempts()[0].amount++;
      if (reason === "payment") current().payment.refId = "changed";
      if (reason === "seller") group.amountOwed++;
      if (reason === "journal") journal().splice(journal().findIndex(entry => entry.receipt.kind === "post-sales"), 1);
      await expect(service.settlement.recoverPaid(String(current()._id))).rejects.toThrow();
      expect(wallet.balance).toBe(100);
      expect(rows("transactions")).toHaveLength(0);
    }));

  it("never creates a missing delivery when the worker stopped before the seller write", async () => lifecycle(async () => {
    const service = await seed("manual", true);
    const wallet = rows("suppliers")[0];
    const seller = { role: "supplier" as const, id: String(wallet.user) };
    const group = String(rows("supplierorders")[0]._id);
    await service.settlement.transition(seller, group, "confirmed");
    await service.settlement.transition(seller, group, "shipped");
    expect(await service.manual(key, customer, evidence())).toEqual({ status: "paid" });
    fault = "before-supplierorders.update";
    await expect(service.settlement.transition(seller, group, "delivered")).rejects.toThrow();
    fault = "";
    await expect(service.settlement.recoverPaid(String(current()._id))).rejects.toThrow();
    expect(current().settlement.fulfillment).toBe("fulfill:" + group + ":delivered");
    expect(rows("supplierorders")[0].status).toBe("shipped");
    expect(wallet.balance).toBe(100);
    expect(rows("transactions")).toHaveLength(0);
  }));

  it("holds a delivered seller on uncertain gateway proof without credit or refund", async () => lifecycle(async () => {
    const service = await seed("zarinpal", true);
    const wallet = rows("suppliers")[0];
    const seller = { role: "supplier" as const, id: String(wallet.user) };
    const group = String(rows("supplierorders")[0]._id);
    expect(await service.issue(key, customer)).toMatchObject({ status: "issued" });
    await service.settlement.transition(seller, group, "confirmed");
    await service.settlement.transition(seller, group, "shipped");
    expect(await service.settlement.transition(seller, group, "delivered")).toEqual({ state: "awaiting-payment" });
    verify.mockRejectedValueOnce(Error("uncertain"));
    expect(await service.verify(key, customer, "synthetic-authority")).toEqual({ status: "pending" });
    await expect(service.settlement.recoverPaid(String(current()._id))).rejects.toThrow();
    expect(await service.dispose(key, customer, "cancel", evidence())).toEqual({ status: "pending" });
    expect(wallet.balance).toBe(100);
    expect(rows("transactions")).toHaveLength(0);
    expect(stock().stock).toBe(1);
    expect(global().usedCount).toBe(1);
  }));

  it("does not create any seller obligation for zero-cost purchased inventory", async () => lifecycle(async () => {
    stock().costLayers[1].unitCost = 0;
    const service = await seed();
    expect(await service.manual(key, customer, evidence())).toEqual({ status: "paid" });
    expect(await service.settlement.recoverPaid(String(current()._id))).toEqual([]);
    expect(rows("settlementoperations")).toHaveLength(0);
    expect(rows("transactions")).toHaveLength(0);
  }));

  it("binds a server-issued authority and paid proof to one sale, then refunds exactly once", async () => lifecycle(async () => {
    const service = await seed("zarinpal");
    expect(await service.issue(key, customer)).toEqual({ status: "issued", authority: "synthetic-authority" });
    expect(await service.issue(key, customer)).toEqual({ status: "issued", authority: "synthetic-authority" });
    expect(issue).toHaveBeenCalledTimes(1);
    expect(await service.verify(key, customer, "wrong")).toEqual({ status: "pending" });
    expect(verify).not.toHaveBeenCalled();
    expect(await service.verify(key, customer, "synthetic-authority")).toEqual({ status: "paid" });
    expect(await service.verify(key, customer, "synthetic-authority")).toEqual({ status: "paid" });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(current().settlement.paymentProof).toMatchObject({ amount: 190, currency: "IRT", reference: "12345" });
    expect(stock().soldCount).toBe(2);
    expect(await service.dispose(key, customer, "cancel", evidence())).toEqual({ status: "pending" });
    expect(await service.dispose(key, customer, "refund", evidence())).toEqual({ status: "refunded" });
    expect(await service.dispose(key, customer, "refund", evidence())).toEqual({ status: "refunded" });
    expect(await service.dispose(key, customer, "refund", { ...evidence(), reference: "different" })).toEqual({ status: "pending" });
    expect(stock()).toMatchObject({ stock: 3, soldCount: 0 });
    expect(global().usedCount).toBe(1);
    expect(rows("couponusages")[0].count).toBe(1);
    expect(current()).toMatchObject({ stockRestored: true, payment: { status: "refunded" }, discount: { released: false } });
    expect(rows("inventorymovements")).toHaveLength(4);
    current().refund.refundedBy = new Types.ObjectId();
    expect(await service.dispose(key, customer, "refund", evidence())).toEqual({ status: "pending" });
  }));

  it("holds coordinated changes to the authority and issuance record before verification", async () => lifecycle(async () => {
    const service = await seed("zarinpal");
    expect((await service.issue(key, customer)).status).toBe("issued");
    current().payment.authority = "replaced";
    current().settlement.issuance.authority = "replaced";
    expect(await service.verify(key, customer, "replaced")).toEqual({ status: "pending" });
    expect(verify).not.toHaveBeenCalled();
    expect(stock().soldCount).toBe(0);
    expect(global().usedCount).toBe(1);
  }));

  it("requires active admin identity and independent exact manual evidence", async () => lifecycle(async () => {
    const service = await seed();
    rows("users")[0].isActive = false;
    expect(await service.manual(key, customer, evidence())).toEqual({ status: "pending" });
    rows("users")[0].isActive = true;
    for (const change of [{ amount: 189 }, { currency: "USD" }, { reference: "" }, { order: String(product) }]) {
      expect(await service.manual(key, customer, { ...evidence(), ...change } as ReturnType<typeof evidence>))
        .toEqual({ status: "pending" });
    }
    bank.mockResolvedValueOnce(false);
    expect(await service.manual(key, customer, evidence())).toEqual({ status: "pending" });
    expect(current().payment.status).toBe("pending");
    expect(await service.manual(key, customer, evidence())).toEqual({ status: "paid" });
    expect(await service.manual(key, customer, evidence())).toEqual({ status: "paid" });
    expect(await service.manual(key, customer, { ...evidence(), reference: "wrong" })).toEqual({ status: "pending" });
    expect(stock().soldCount).toBe(2);
    expect(current().settlement.paymentProof.admin.toString()).toBe(admin);
  }));

  it("holds a missing post-sale journal without doubling the counter on recovery", async () => {
    await lifecycle(async () => {
      const service = await seed();
      fault = "after-products.clear";
      expect(await service.manual(key, customer, evidence())).toEqual({ status: "pending" });
      fault = "";
      expect(stock().soldCount).toBe(2);
      const index = journal().findIndex(entry => entry.receipt.kind === "post-sales");
      expect(index).toBeGreaterThanOrEqual(0);
      journal().splice(index, 1);
    });
    await lifecycle(async () => {
      const service = isolatedCheckoutLifecycle();
      expect(await service.resume(key, customer, current().settlement.worker)).toEqual({ status: "pending" });
      expect(stock().soldCount).toBe(2);
      expect(current().settlement.fence).toBeDefined();
      expect(current().settlement.salesProof).toBeUndefined();
    }, true);
  });

  it("holds a missing paid-sale receipt on replay and refund", async () => lifecycle(async () => {
    const service = await seed();
    expect(await service.manual(key, customer, evidence())).toEqual({ status: "paid" });
    const index = journal().findIndex(entry => entry.receipt.kind === "post-sales");
    expect(index).toBeGreaterThanOrEqual(0);
    journal().splice(index, 1);
    expect(await service.manual(key, customer, evidence())).toEqual({ status: "pending" });
    expect(await service.dispose(key, customer, "refund", evidence())).toEqual({ status: "pending" });
    expect(stock()).toMatchObject({ stock: 1, soldCount: 2 });
  }));

  it("restores a zero-cost sale after a lost refund sales acknowledgement", async () => {
    await lifecycle(async () => {
      stock().costLayers[1].unitCost = 0;
      const service = await seed();
      expect(await service.manual(key, customer, evidence())).toEqual({ status: "paid" });
      fault = "after-products.update";
      expect(await service.dispose(key, customer, "refund", evidence())).toEqual({ status: "pending" });
      fault = "";
      expect(stock().soldCount).toBe(0);
      expect(current().stockRestored).toBe(false);
    });
    await lifecycle(async () => {
      expect(await isolatedCheckoutLifecycle().resume(key, customer, current().settlement.worker))
        .toEqual({ status: "refunded" });
      expect(stock()).toMatchObject({ stock: 3, soldCount: 0 });
      expect(rows("inventorymovements").map(move => move.totalCost)).toEqual([0, 0, 0, 0]);
    }, true);
  });

  async function interruptRefundStock() {
    const service = await seed();
    expect(await service.manual(key, customer, evidence())).toEqual({ status: "paid" });
    fault = "after-products.refund-stock";
    expect(await service.dispose(key, customer, "refund", evidence())).toEqual({ status: "pending" });
    fault = "";
    expect(stock()).toMatchObject({ stock: 3, stockVersion: 4, soldCount: 0,
      checkoutReceipt: { kind: "refund-stock", version: 4, before: 1, after: 3 } });
    expect(current().stockRestored).toBe(false);
    expect(rows("inventorymovements")).toHaveLength(2);
    expect(journal().filter(entry => entry.receipt.kind === "refund-stock")).toHaveLength(0);
    return current().settlement.worker;
  }

  it("finishes an acknowledged refund stock write without repeating either sales mutation", async () => {
    const worker = await lifecycle(interruptRefundStock);
    const before = writes.length;
    await lifecycle(async () => {
      const service = isolatedCheckoutLifecycle();
      expect(await service.resume(key, customer, worker)).toEqual({ status: "refunded" });
      expect(await service.dispose(key, customer, "refund", evidence())).toEqual({ status: "refunded" });
    }, true);
    expect(writes.slice(before)).not.toContain("products.update");
    expect(writes.slice(before)).not.toContain("products.refund-stock");
    expect(stock()).toMatchObject({ stock: 3, stockVersion: 4, soldCount: 0,
      costLayers: [layer("a", 1, 0), layer("b", 2, 7)] });
    expect(stock().checkoutReceipt).toBeUndefined();
    expect(journal().filter(entry => ["post-sales", "post-reverse-sales", "refund-stock"].includes(entry.receipt.kind))
      .map(entry => [entry.receipt.kind, entry.receipt.version])).toEqual([
      ["post-sales", 2], ["post-reverse-sales", 3], ["refund-stock", 4],
    ]);
    expect(rows("inventorymovements").map(move => [move.type, move.totalCost])).toEqual([
      ["sale", 0], ["sale", 7], ["return_restock", 0], ["return_restock", 7],
    ]);
    expect(global().usedCount).toBe(1);
    expect(rows("couponusages")[0].count).toBe(1);
    expect(current()).toMatchObject({ stockRestored: true, payment: { status: "refunded" } });
  });

  it.each(["foreign receipt", "wrong binding", "wrong revision", "wrong FIFO", "wrong sold count",
    "post-sales", "post-reverse-sales",
    "before-refund-stock"])("holds interrupted refund stock on %s", async conflict => {
    const worker = await lifecycle(interruptRefundStock);
    const receipt = stock().checkoutReceipt;
    if (conflict === "foreign receipt") receipt.attempt = randomUUID();
    else if (conflict === "wrong binding") receipt.binding = randomUUID();
    else if (conflict === "wrong revision") receipt.version--;
    else if (conflict === "wrong FIFO") receipt.snapshot = "invalid";
    else if (conflict === "wrong sold count") stock().soldCount = 1;
    else {
      const index = journal().findIndex(entry => entry.receipt.kind === conflict);
      expect(index).toBeGreaterThanOrEqual(0);
      journal().splice(index, 1);
    }
    const before = writes.length;
    await lifecycle(async () => {
      expect(await isolatedCheckoutLifecycle().resume(key, customer, worker)).toEqual({ status: "pending" });
    }, true);
    expect(writes.slice(before).filter(stage => stage !== "orders.update")).toEqual([]);
    expect(stock().checkoutReceipt).toBe(receipt);
    expect(stock()).toMatchObject({ stock: 3, stockVersion: 4, soldCount: conflict === "wrong sold count" ? 1 : 0 });
    expect(rows("inventorymovements")).toHaveLength(2);
    expect(current()).toMatchObject({ stockRestored: false, payment: { status: "paid" } });
    expect(current().settlement.fence).toBeDefined();
  });

  it.each(["issuance", "verification", "wrong amount", "wrong authority", "wrong currency"])(
    "holds an uncertain %s without cancellation, another call or compensation", async faultType => lifecycle(async () => {
      const service = await seed("zarinpal");
      if (faultType === "issuance") issue.mockRejectedValueOnce(Error("lost"));
      const result = await service.issue(key, customer);
      if (faultType !== "issuance") {
        expect(result.status).toBe("issued");
        if (faultType === "verification") verify.mockRejectedValueOnce(Error("lost"));
        else verify.mockImplementationOnce(async request => ({
          ...request, outcome: "paid", reference: "12345",
          ...(faultType === "wrong amount" ? { amount: 191 } : {}),
          ...(faultType === "wrong authority" ? { authority: "other" } : {}),
          ...(faultType === "wrong currency" ? { currency: "USD" as "IRT" } : {}),
        }));
        expect(await service.verify(key, customer, "synthetic-authority")).toEqual({ status: "pending" });
        expect(await service.verify(key, customer, "synthetic-authority")).toEqual({ status: "pending" });
        expect(verify).toHaveBeenCalledTimes(1);
      }
      expect(await service.issue(key, customer)).toEqual({ status: "pending" });
      expect(issue).toHaveBeenCalledTimes(1);
      expect(await service.dispose(key, customer, "cancel", evidence())).toEqual({ status: "pending" });
      expect(current().settlement.fence).toBeDefined();
      expect(current().stockRestored).toBe(false);
      expect(stock()).toMatchObject({ stock: 1, soldCount: 0 });
      expect(global().usedCount).toBe(1);
    }));

  it("releases both coupon counters only after definitive nonpayment", async () => lifecycle(async () => {
    const service = await seed("zarinpal");
    await service.issue(key, customer);
    verify.mockImplementationOnce(async request => ({ ...request, outcome: "unpaid", reference: "rejected" }));
    expect(await service.verify(key, customer, "synthetic-authority")).toEqual({ status: "unpaid" });
    expect(await service.dispose(key, customer, "cancel", evidence())).toEqual({ status: "cancelled" });
    expect(await service.dispose(key, customer, "cancel", evidence())).toEqual({ status: "cancelled" });
    expect(global().usedCount).toBe(0);
    expect(rows("couponusages")[0].count).toBe(0);
    expect(current().discount.released).toBe(true);
    expect(stock().stock).toBe(3);
  }));

  it.each(["claims", "credited", "fence"])("holds a conflicting %s before touching stock", async field => lifecycle(async () => {
    const service = await seed();
    current().settlement[field] = field === "fence" ? "busy" : { other: "credit" };
    expect(await service.dispose(key, customer, "cancel", evidence())).toEqual({ status: "pending" });
    expect(stock().stock).toBe(1);
    expect(global().usedCount).toBe(1);
  }));

  it("resumes a lost reversal only after a confirmed drain and preserves intervening receipts", async () => {
    await lifecycle(async () => {
      const service = await seed();
      stock().stock += 3;
      stock().stockVersion++;
      stock().costLayers.push({ ...layer("c", 3, 80), acquiredAt: new Date(2000) });
      fault = "after-products.update";
      expect(await service.dispose(key, customer, "cancel", evidence())).toEqual({ status: "pending" });
      fault = "";
      expect(current().stockRestored).toBe(false);
      expect(await service.resume(key, customer, current().settlement.worker)).toEqual({ status: "pending" });
    });
    await lifecycle(async () => {
      const service = isolatedCheckoutLifecycle();
      const worker = current().settlement.worker;
      expect(await service.resume(key, customer, worker)).toEqual({ status: "cancelled" });
      expect(await service.resume(key, customer, worker)).toEqual({ status: "pending" });
      expect(stock().stock).toBe(6);
      expect(stock().costLayers.map((line: { remaining: number }) => line.remaining)).toEqual([1, 2, 3]);
      expect(rows("inventorymovements")).toHaveLength(4);
    }, true);
  });
});

describe("isolated checkout effects", () => {
  it("requires the isolated scope and MongoDB 7 before a write", async () => {
    await expect(checkoutEffects(db).prepare(body, customer, identities)).rejects.toThrow();
    vi.mocked(db.command).mockResolvedValueOnce({ versionArray: [5] });
    await expect(run(admit)).rejects.toThrow();
    expect(writes).toEqual([]);
  });

  it.each(["legacy", "bad version", "mixed layers", "missing seller", "invalid price", "legacy coupon", "legacy usage"])(
    "holds %s before admission", async issue => {
      if (issue === "legacy") delete stock().checkoutScope;
      if (issue === "bad version") stock().stockVersion = -1;
      if (issue === "mixed layers") stock().costLayers[1].ref = "a";
      if (issue === "missing seller") delete stock().supplier;
      if (issue === "invalid price") stock().price = 99;
      if (issue === "legacy coupon") delete global().checkoutScope;
      if (issue === "legacy usage") rows("couponusages").push({ coupon, user: new Types.ObjectId(customer), count: 1 });
      await expect(run(admit)).rejects.toThrow();
      expect(writes).toEqual([]);
    });

  it("binds the plan and proves both counters and each FIFO portion after clearing", async () => run(async () => {
    const claim = await winner();
    expect(claim.plan).toMatchObject({ subtotal: 200, total: 190, coupon: { discount: 10 },
      lines: [{ cost: 7, portions: [{ ref: "a", remaining: 1, unitCost: 0 }, { ref: "b", remaining: 1, unitCost: 7 }] }] });
    expect(JSON.stringify(claim)).not.toContain("private");
    await expect(checkoutAttempts()!.execute({ ...claim, owner: randomUUID() })).rejects.toThrow();
    const [reserved] = await checkoutAttempts()!.execute(claim);
    expect(reserved.fifo?.consumedCost).toBe(7);
    expect(stock()).toMatchObject({ stock: 1, stockVersion: 1, costLayers: [{ ref: "b", remaining: 1 }] });
    expect(global().usedCount).toBe(1);
    expect(rows("couponusages")).toHaveLength(1);
    expect(rows("couponusages")[0].count).toBe(1);
    expect(journal()).toHaveLength(3);
    expect(rows("inventorymovements").map(m => m.totalCost)).toEqual([0, 7]);
    expect(stock().checkoutReceipt).toBeUndefined();
    expect(global().checkoutReceipt).toBeUndefined();
    expect(rows("couponusages")[0].checkoutReceipt).toBeUndefined();
    expect((await admit()).status).toBe("pending");
    await expect(checkoutAttempts()!.execute(claim)).rejects.toThrow();
    expect(await abandon(claim)).toEqual({ status: "pending" });
    expect(stock().stock).toBe(1);
  }));

  it.each(["products.update", "inventorymovements.insert", "checkouteffects.insert", "products.clear",
    "coupons.update", "coupons.clear", "couponusages.insert", "couponusages.clear"])(
    "recovers a lost acknowledgement at %s without duplicate effects", async stage => run(async () => {
      const claim = await winner();
      fault = "after-" + stage;
      await expect(checkoutAttempts()!.execute(claim)).rejects.toThrow();
      fault = "";
      expect((await admit()).status).toBe("pending");
      expect(await checkoutAttempts()!.recover(key, customer, randomUUID(), "abandoned")).toEqual({ status: "pending" });
      expect(await abandon(claim)).toEqual({ status: "abandoned" });
      expect(await abandon(claim)).toEqual({ status: "abandoned" });
      expect(stock().stock).toBe(3);
      expect(stock().costLayers.map((l: { remaining: number }) => l.remaining)).toEqual([1, 2]);
      expect(global().usedCount).toBe(0);
      expect(rows("couponusages")[0]?.count ?? 0).toBe(0);
      expect(rows("inventorymovements")).toHaveLength(4);
      expect(new Set(journal().map(e => e._id)).size).toBe(journal().length);
      expect(attempts()[0].state).toBe("abandoned");
    }));

  it("holds an unmatched receipt and does not decrement an ambiguous global claim", async () => run(async () => {
    const claim = await winner();
    fault = "after-coupons.update";
    await expect(checkoutAttempts()!.execute(claim)).rejects.toThrow();
    fault = "";
    global().checkoutReceipt.binding = "incorrect";
    expect(await abandon(claim)).toEqual({ status: "pending" });
    expect(global().usedCount).toBe(1);
    expect(stock().stock).toBe(1);
    expect(attempts()[0].recovery).toBeDefined();
  }));

  it("denies recovery with a matching owner but no coordinator confirmation", async () => run(async () => {
    const claim = await winner();
    expect(await withIsolatedCheckout(db, () => abandon(claim))).toEqual({ status: "pending" });
    expect(attempts()[0].state).toBe("claimed");
    expect(attempts()[0].recovery).toBeUndefined();
    expect(writes).toEqual(["checkoutattempts.insert"]);
  }));

  it.each(["inventorymovements", "checkouteffects"])("retains the stock receipt if %s readback is missing", async name => run(async () => {
    const claim = await winner();
    fault = "missing-" + name;
    await expect(checkoutAttempts()!.execute(claim)).rejects.toThrow();
    expect(stock().checkoutReceipt).toMatchObject({ attempt: claim._id, kind: "stock", cost: 7 });
    expect(writes).not.toContain("products.clear");
    expect(global().usedCount).toBe(0);
    fault = "";
    expect(await abandon(claim)).toEqual({ status: "abandoned" });
    expect(rows("inventorymovements")).toHaveLength(4);
    expect(stock().stock).toBe(3);
  }));

  it.each([{ terminated: true, drained: false }, { terminated: false, drained: true }])(
    "holds an incomplete coordinator attestation %o", async proof => run(async () => {
      const claim = await winner();
      expect(await withIsolatedCheckout(db, () => abandon(claim), undefined, () => proof)).toEqual({ status: "pending" });
      expect(attempts()[0].state).toBe("claimed");
      expect(writes).toEqual(["checkoutattempts.insert"]);
    }));

  it("reverses only the proven global effect when another claim reaches the user limit", async () => run(async () => {
    const claim = await winner();
    const native = db.collection("couponusages");
    // Both attempts target the same coupon. Use a second product for the
    // independent reservation so only the per-user counter is contested.
    const other = new Types.ObjectId();
    rows("products").push({ ...stock(), _id: other });
    const concurrent = await checkoutAttempts()!.admit(randomUUID(), customer, {
      ...body, items: [{ ...body.items[0], id: String(other) }],
    }, new Map([[String(other), identities.get(String(product))!]]));
    if (concurrent.status !== "winner") throw Error("No competing admission");
    await checkoutAttempts()!.execute(concurrent.claim);
    await expect(checkoutAttempts()!.execute(claim)).rejects.toThrow("Per-user limit");
    expect(await native.findOne({ coupon })).toMatchObject({ count: 1 });
    expect(global()).toMatchObject({ usedCount: 1, checkoutRevision: 3 });
    expect(journal().filter(entry => entry.receipt.kind === "reverse-global")).toHaveLength(1);
    expect(await abandon(claim)).toEqual({ status: "abandoned" });
    expect(global().usedCount).toBe(1);
    expect(stock().stock).toBe(3);
  }));

  it("holds missing forward evidence and refuses compensation on a paid order", async () => run(async () => {
    const claim = await winner();
    fault = "before-coupons.update";
    await expect(checkoutAttempts()!.execute(claim)).rejects.toThrow();
    fault = "";
    rows("orders").push({ _id: claim.order, payment: { authority: "synthetic", status: "paid" } });
    expect(await abandon(claim)).toEqual({ status: "pending" });
    expect(stock().stock).toBe(1);
    rows("orders").length = 0;
    journal().length = 0;
    expect(await abandon(claim, attempts()[0].recovery)).toEqual({ status: "pending" });
    expect(stock().stock).toBe(1);
    expect(rows("inventorymovements")).toHaveLength(2);
  }));

  it("restores only the consumed portions after intervening stock changes and a lost reversal ack", async () => run(async () => {
    const claim = await winner();
    fault = "before-coupons.update";
    await expect(checkoutAttempts()!.execute(claim)).rejects.toThrow();
    stock().stock += 3;
    stock().stockVersion++;
    stock().costLayers.push({ ...layer("c", 3, 80), acquiredAt: new Date(2000) });
    fault = "after-products.update";
    expect(await abandon(claim)).toEqual({ status: "pending" });
    const recovery = attempts()[0].recovery;
    expect(await abandon(claim)).toEqual({ status: "pending" });
    fault = "";
    expect(await abandon(claim, recovery)).toEqual({ status: "abandoned" });
    expect(stock().stock).toBe(6);
    expect(stock().costLayers).toMatchObject([{ remaining: 1, unitCost: 0 }, { remaining: 2, unitCost: 7 },
      { remaining: 3, unitCost: 80 }]);
    expect(rows("inventorymovements")).toHaveLength(4);
    expect(journal()).toHaveLength(2);
  }));

  it("holds a changed seller or version before stock mutation", async () => run(async () => {
    const claim = await winner();
    stock().supplier = new Types.ObjectId();
    await expect(checkoutAttempts()!.execute(claim)).rejects.toThrow();
    expect(stock().stock).toBe(3);
    expect(journal()).toHaveLength(0);
  }));
});
