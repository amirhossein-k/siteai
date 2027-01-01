import { describe, it, expect, vi } from "vitest";
import { mongo, Types } from "mongoose";
import Order from "@/models/Order";
import SupplierOrder from "@/models/SupplierOrder";
import Transaction from "@/models/Transaction";
import { isolatedOrderLifecycle, reservedSaleLine } from "@/lib/settlement-order-lifecycle";
import { isolatedSettlement, mongoStore, settle, VERSION } from "@/lib/supplier-settlement";
import { toCustomerOrder, toCustomerOrderListItem } from "@/lib/customer-order-dto";

type Row = Record<string, unknown>;
const oid = () => new Types.ObjectId();
const copy = (row: Row) => mongo.BSON.deserialize(mongo.BSON.serialize(row));
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// Exercise the real driver adapter and BSON representations without connecting.
// MongoDB 7 integration separately verifies server-side matching and persistence.
function fixture(method: "manual" | "zarinpal" = "manual") {
  const client = new mongo.MongoClient("mongodb://127.0.0.1:27018/it_settlement_unit", {
    directConnection: true,
  });
  const db = client.db();
  const tables = new Map<string, Map<string, Row>>();
  const table = (name: string) => {
    if (!tables.has(name)) tables.set(name, new Map());
    return tables.get(name)!;
  };
  const writes: Row[] = [];
  let failGroup = 0;
  let groupCount = 0;
  let dropAck = false;
  let beforeWrite: ((filter: Row) => void) | undefined;
  let afterWrite: ((name: string, row: Row) => void) | undefined;
  const collection = (name: string) => ({
    findOne: async (filter: Row) => {
      const row = table(name).get(String(filter._id));
      return row && copy(row);
    },
    find: (filter: Row) => ({
      limit: () => ({ toArray: async () => [...table(name).values()]
        .filter(row => Object.entries(filter).every(([key, value]) => equal(row[key], value))).map(copy) }),
    }),
    insertOne: async (row: Row) => {
      if (name === "supplierorders" && ++groupCount === failGroup) throw new Error("group write failed");
      if (table(name).has(String(row._id))) throw Object.assign(new Error("duplicate"), { code: 11000 });
      table(name).set(String(row._id), copy(row));
      if (name === "supplierorders" && dropAck) throw new Error("lost acknowledgement");
    },
    updateOne: async (filter: Row, update: { $set?: Row; $unset?: Row; $inc?: Row }) => {
      beforeWrite?.(filter);
      const row = table(name).get(String(filter._id));
      if (!row) return { matchedCount: 0 };
      for (const [path, condition] of Object.entries(filter)) {
        const value = path.split(".").reduce<unknown>((obj, key) => (obj as Row | undefined)?.[key], row);
        const ok = condition && typeof condition === "object" && "$exists" in condition
          ? (value !== undefined) === condition.$exists
          : condition === null ? value == null : equal(value, condition);
        if (!ok) return { matchedCount: 0 };
      }
      for (const [op, values] of Object.entries(update)) {
        for (const [path, value] of Object.entries(values)) {
          const keys = path.split(".");
          const key = keys.pop()!;
          const owner = keys.reduce<Row>((obj, part) => obj[part] as Row, row);
          if (op === "$unset") delete owner[key];
          else if (op === "$inc") owner[key] = Number(owner[key]) + Number(value);
          else owner[key] = value;
        }
      }
      writes.push({ filter, update });
      afterWrite?.(name, row);
      return { acknowledged: true, matchedCount: 1 };
    },
  });
  vi.spyOn(db, "collection").mockImplementation(collection as unknown as typeof db.collection);
  const lifecycle = isolatedOrderLifecycle(db);
  const service = isolatedSettlement(db, "isolated-test");
  const seller = oid();
  const admin = { _id: oid(), role: "admin", isActive: true };
  table("users").set(String(admin._id), admin);
  const product = {
    _id: oid(), supplier: seller, name: "Synthetic", sourcing: "consignment", hasVariants: true,
    price: 99, supplierPrice: 55, variants: [{ _id: oid(), price: 50, supplierPrice: 10 }],
    discount: { type: "fixed" as const, value: 5, isActive: true },
  };
  const sale = {
    order: String(oid()), customer: String(oid()), method,
    ...(method === "zarinpal" ? { authority: "synthetic-authority" } : {}),
    reservations: [
      { product, variantId: String(product.variants[0]._id), pricedAt: new Date(), quantity: 2 },
      { product: { ...product, _id: oid(), sourcing: "purchased", hasVariants: false,
        price: 20, discount: undefined, variants: [] }, pricedAt: new Date(), quantity: 1,
        fifo: { fifoUnitCost: 0, consumedCost: 0 } },
      { product: { ...product, _id: oid(), supplier: oid(), hasVariants: false,
        price: 30, supplierPrice: 12, discount: undefined, variants: [] }, pricedAt: new Date(), quantity: 1 },
    ],
    totalAmount: 130, couponAmount: 10,
  };
  const manual = { order: sale.order, amount: 130, reference: "receipt-1",
    actor: { id: String(admin._id), role: "admin" } };
  const gateway = { order: sale.order, amount: 130, authority: "synthetic-authority",
    token: "verify-owned", result: { outcome: "paid" as const, refId: 345 } };
  const parent = () => table("orders").get(sale.order)!;
  const groups = () => [...table("supplierorders").values()];
  const user = oid();
  const session = { id: String(user), role: "supplier" as const };
  const operator = { id: String(admin._id), role: "admin" as const };
  table("users").set(String(user), { _id: user, supplier: seller, isActive: true, role: "supplier" });
  table("suppliers").set(String(seller), {
    _id: seller, user, isActive: true, balance: 100, pendingReserve: 0,
    settlement: { version: VERSION, revision: 0, reservations: {},
      opening: { id: String(oid()), balance: 100, reserve: 0, revision: 0 } },
  });
  return { db, sale, product, seller, admin, manual, gateway, lifecycle, parent, groups, table, writes,
    service, session, operator, wallet: () => table("suppliers").get(String(seller))!,
    after(fn?: (name: string, row: Row) => void) { afterWrite = fn; },
    fail(index: number) { failGroup = index; },
    loseAck(value: boolean) { dropAck = value; },
    race(fn: (filter: Row) => void) { beforeWrite = fn; } };
}

describe("isolated settlement order lifecycle", () => {
  it("uses the actual schema, BSON maps and one-time native seal and proof writes", async () => {
    const f = fixture();
    const manifest = await f.lifecycle.persist(f.sale);
    const parent = f.parent();
    const state = parent.settlement as Row;
    expect(state).toMatchObject({ version: VERSION, credited: {}, groups: manifest.groups,
      saleHash: manifest.saleHash, manifestHash: manifest.saleHash });
    expect(parent.items).toMatchObject([
      { price: 45, supplierPrice: 10, saleSourcing: "consignment" },
      { price: 20, fifoUnitCost: 0, fifoConsumedCost: 0, saleSourcing: "purchased" },
      { price: 30, supplierPrice: 12, saleSourcing: "consignment" },
    ]);
    expect(parent).toMatchObject({ totalAmount: 130, subtotalAmount: 140 });
    expect(f.groups()).toHaveLength(2);
    expect(f.groups().map(group => group.amountOwed)).toEqual([20, 12]);
    expect(f.groups().every(group => group.settlementManifest === manifest.saleHash)).toBe(true);
    expect(Order.hydrate(parent).get("settlement.credited")).toBeInstanceOf(Map);
    expect(SupplierOrder.hydrate(f.groups()[0]).get("settlementVersion")).toBe(VERSION);
    const query = Order.updateOne({ _id: parent._id }, { $set: {
      "settlement.saleHash": "changed", "settlement.paymentProof": { amount: 1 },
    } });
    const cast = (query as unknown as { _castUpdate: (update: Row) => Row })._castUpdate(query.getUpdate() as Row);
    expect(cast).toEqual({});
    f.product.variants[0].supplierPrice = 800;
    f.product.variants[0].price = 900;
    await f.lifecycle.confirmManual(f.manual);
    expect(f.groups()[0].amountOwed).toBe(20);
    expect(f.parent()).toMatchObject({ payment: { status: "paid" },
      settlement: { paymentProof: { amount: 130, admin: f.admin._id, role: "admin" } } });
    expect((f.parent().payment as Row).paidAt).toEqual(((f.parent().settlement as Row).paymentProof as Row).paidAt);
  });

  it.each(["partial", "lost acknowledgement"])("replays %s using the same group IDs", async mode => {
    const f = fixture();
    if (mode === "partial") f.fail(2);
    else f.loseAck(true);
    await expect(f.lifecycle.persist(f.sale)).rejects.toThrow();
    expect((f.parent().settlement as Row).saleHash).toBeUndefined();
    expect(f.groups()).toHaveLength(1);
    const first = f.groups()[0]._id;
    await expect(f.lifecycle.confirmManual(f.manual)).rejects.toThrow("unsealed");
    f.loseAck(false);
    const result = await f.lifecycle.persist(f.sale);
    expect(f.groups()).toHaveLength(2);
    expect(f.groups()[0]._id).toEqual(first);
    expect(await f.lifecycle.persist(f.sale)).toEqual(result);
    expect(f.writes).toHaveLength(1);
  });

  it.each(["mismatched seller", "missing group", "changed amount", "changed price", "changed FIFO"])(
    "holds %s before confirmation", async mode => {
      const f = fixture();
      await f.lifecycle.persist(f.sale);
      const group = f.groups()[0];
      if (mode === "mismatched seller") group.supplier = oid();
      if (mode === "missing group") f.table("supplierorders").delete(String(group._id));
      if (mode === "changed amount") group.amountOwed = 99;
      if (mode === "changed price") (f.parent().items as Row[])[0].price = 999;
      if (mode === "changed FIFO") (f.parent().items as Row[])[1].fifoConsumedCost = 9;
      await expect(f.lifecycle.confirmManual(f.manual)).rejects.toThrow();
      expect((f.parent().payment as Row).status).toBe("pending");
      expect(f.writes).toHaveLength(1);
    }
  );

  it("rejects ambiguous sourcing, invalid FIFO and stale variant identity", async () => {
    const f = fixture();
    f.sale.reservations[1].fifo = undefined;
    await expect(f.lifecycle.persist(f.sale)).rejects.toThrow("FIFO");
    f.sale.reservations[0].product.sourcing = "";
    await expect(f.lifecycle.persist(f.sale)).rejects.toThrow("reservation");
    expect(() => reservedSaleLine({ ...f.sale.reservations[0], variantId: String(oid()) })).toThrow("variant");
    expect(f.table("orders").size).toBe(0);
  });

  it("requires an active authenticated admin, exact amount and manual method", async () => {
    const f = fixture();
    await f.lifecycle.persist(f.sale);
    for (const command of [{ ...f.manual, amount: 131 }, { ...f.manual, reference: " " },
      { ...f.manual, actor: { ...f.manual.actor, role: "supplier" } },
      { ...f.manual, actor: { ...f.manual.actor, id: String(oid()) } }]) {
      await expect(f.lifecycle.confirmManual(command)).rejects.toThrow();
    }
    f.admin.isActive = false;
    await expect(f.lifecycle.confirmManual(f.manual)).rejects.toThrow("admin");
    f.admin.isActive = true;
    const payment = f.parent().payment as Row;
    payment.retryToken = "verify-active";
    await expect(f.lifecycle.confirmManual(f.manual)).rejects.toThrow();
    delete payment.retryToken;
    f.parent().status = "shipped";
    expect(payment.status).toBe("pending");
    const results = await Promise.allSettled([f.lifecycle.confirmManual(f.manual), f.lifecycle.confirmManual(f.manual)]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(f.parent().status).toBe("shipped");
    expect(f.writes).toHaveLength(2);
    const other = fixture("zarinpal");
    await other.lifecycle.persist(other.sale);
    await expect(other.lifecycle.confirmManual(other.manual)).rejects.toThrow();
  });

  it("holds a conflicting reference or timestamp at the payment write boundary", async () => {
    for (const field of ["refId", "paidAt", "items"]) {
      const f = fixture("zarinpal");
      await f.lifecycle.persist(f.sale);
      const payment = f.parent().payment as Row;
      payment.retryToken = f.gateway.token;
      f.race(() => {
        if (field === "items") (f.parent().items as Row[])[0].supplierPrice = 999;
        else payment[field] = field === "refId" ? "existing" : new Date();
      });
      await expect(f.lifecycle.confirmGateway(f.gateway)).rejects.toThrow();
      expect(payment).toMatchObject({ status: "pending", retryToken: f.gateway.token });
      expect(f.writes).toHaveLength(1);
    }
  });

  it("rejects duplicate reservations and missing variant sale prices before inserting a parent", async () => {
    const f = fixture();
    const entry = f.sale.reservations[0];
    f.sale.reservations.push(entry);
    f.sale.totalAmount += 90;
    await expect(f.lifecycle.persist(f.sale)).rejects.toThrow();
    f.sale.reservations.pop();
    f.sale.totalAmount -= 90;
    Reflect.deleteProperty(f.product.variants[0], "supplierPrice");
    await expect(f.lifecycle.persist(f.sale)).rejects.toThrow();
    expect(f.table("orders").size).toBe(0);
  });

  it("does not extend an incomplete sale with a conflicting saved group", async () => {
    const f = fixture();
    f.fail(2);
    await expect(f.lifecycle.persist(f.sale)).rejects.toThrow("group write failed");
    f.groups()[0].amountOwed = 99;
    await expect(f.lifecycle.persist(f.sale)).rejects.toThrow();
    expect(f.groups()).toHaveLength(1);
    expect(f.writes).toHaveLength(0);
  });

  it.each(["missing manifest", "changed authority"])("holds %s before credit", async mode => {
    const f = fixture("zarinpal");
    await f.lifecycle.persist(f.sale);
    const payment = f.parent().payment as Row;
    payment.retryToken = f.gateway.token;
    await f.lifecycle.confirmGateway(f.gateway);
    const state = f.parent().settlement as Row;
    if (mode === "missing manifest") {
      delete state.manifestHash;
      delete (state.paymentProof as Row).paidAt;
    } else payment.authority = "another-authority";
    const group = f.groups()[0];
    Object.assign(group, { status: "delivered", deliveredAt: new Date() });
    f.table("suppliers").set(String(f.seller), {
      _id: f.seller, user: oid(), isActive: true, balance: 100, pendingReserve: 0,
      settlement: { version: VERSION, revision: 0, reservations: {},
        opening: { id: String(oid()), balance: 100, reserve: 0, revision: 0 } },
    });
    await expect(settle(mongoStore(f.db), {
      kind: "credit", order: f.sale.order, suborder: String(group._id), supplier: String(f.seller), amount: 20,
    })).rejects.toThrow();
    expect(f.table("suppliers").get(String(f.seller))?.balance).toBe(100);
    expect(f.table("transactions").size).toBe(0);
    expect(state.fence).toBeUndefined();
  });

  it("binds gateway proof to the exact claim and preserves unknown outcomes", async () => {
    const f = fixture("zarinpal");
    await f.lifecycle.persist(f.sale);
    const payment = f.parent().payment as Row;
    payment.retryToken = f.gateway.token;
    for (const command of [{ ...f.gateway, token: "verify-other" }, { ...f.gateway, amount: 0 },
      { ...f.gateway, authority: "other" }, { ...f.gateway, result: { outcome: "unknown" as const } },
      { ...f.gateway, result: { outcome: "unpaid" as const } },
      { ...f.gateway, result: { outcome: "paid" as const, refId: 0 } }]) {
      await expect(f.lifecycle.confirmGateway(command)).rejects.toThrow();
      expect(payment).toMatchObject({ status: "pending", retryToken: f.gateway.token });
    }
    const proof = await f.lifecycle.confirmGateway(f.gateway);
    expect(payment).toMatchObject({ status: "paid", refId: "345", paidAt: proof.paidAt });
    expect(payment.retryToken).toBeUndefined();
    expect((f.parent().settlement as Row).paymentProof).toEqual(proof);
    expect(proof).toMatchObject({ authority: f.gateway.authority, amount: 130, reference: "345" });
    expect(f.writes[1].filter).toMatchObject({ "payment.retryToken": f.gateway.token,
      "payment.authority": f.gateway.authority, totalAmount: 130, "settlement.credited": {} });
    await expect(f.lifecycle.confirmGateway(f.gateway)).rejects.toThrow();
    expect(f.writes).toHaveLength(2);
  });

  it.each(["cancel", "refund"] as const)("fences %s in both race orders", async action => {
    for (const first of ["credit", "conflict"]) {
      const f = fixture();
      await f.lifecycle.persist(f.sale);
      await f.lifecycle.confirmManual(f.manual);
      const group = f.groups()[0];
      Object.assign(group, { status: "delivered", deliveredAt: new Date() });
      f.table("suppliers").set(String(f.seller), {
        _id: f.seller, user: oid(), isActive: true, balance: 100, pendingReserve: 0,
        settlement: { version: VERSION, revision: 0, reservations: {},
          opening: { id: String(oid()), balance: 100, reserve: 0, revision: 0 } },
      });
      const credit = () => settle(mongoStore(f.db), {
        kind: "credit", order: f.sale.order, suborder: String(group._id), supplier: String(f.seller), amount: 20,
      });
      const conflict = () => f.lifecycle.claimConflict(f.sale.order, action);
      if (first === "credit") {
        await credit();
        await expect(conflict()).rejects.toThrow("financial review");
      } else {
        await conflict();
        await expect(credit()).rejects.toThrow();
      }
      expect(f.table("transactions").size).toBe(first === "credit" ? 1 : 0);
      expect(f.table("suppliers").get(String(f.seller))?.balance).toBe(first === "credit" ? 120 : 100);
    }
  });

  it("rechecks the fence in the actual conditional write after a stale read", async () => {
    const f = fixture();
    await f.lifecycle.persist(f.sale);
    await f.lifecycle.confirmManual(f.manual);
    f.race(filter => {
      if (filter["settlement.credited"]) (f.parent().settlement as Row).fence = "credit:active";
    });
    await expect(f.lifecycle.claimConflict(f.sale.order, "refund")).rejects.toThrow("financial review");
    expect((f.parent().payment as Row).status).toBe("paid");
    expect(f.writes).toHaveLength(2);
  });
});

describe("isolated fulfillment and pooled payouts", () => {
  it.each(["unknown", "throw", "unpaid"] as const)("fences a gateway %s without compensation", async outcome => {
    const f = fixture("zarinpal");
    await f.lifecycle.persist(f.sale);
    const verify = vi.fn(async () => {
      if (outcome === "throw") throw new Error("transport lost");
      return { outcome };
    });
    const callback = () => f.lifecycle.verifyAndDispatch(f.sale.order, f.gateway.authority, verify);
    expect(await callback()).toMatchObject({ state: outcome === "unpaid" ? "unpaid" : "held" });
    expect(verify).toHaveBeenCalledWith(130, f.gateway.authority);
    const payment = f.parent().payment as Row;
    if (outcome === "unpaid") {
      expect(payment.status).toBe("failed");
      expect(payment.retryToken).toBeUndefined();
    } else {
      expect(payment).toMatchObject({ status: "pending", retryToken: expect.stringMatching(/^verify-/) });
      expect(await callback()).toMatchObject({ state: "held" });
    }
    await expect(f.lifecycle.claimConflict(f.sale.order, "cancel")).rejects.toThrow();
    await expect(f.service.recoverPaid(f.sale.order)).rejects.toThrow();
    expect(verify).toHaveBeenCalledTimes(1);
    expect(f.parent().stockRestored).toBe(false);
    expect(f.wallet().balance).toBe(100);
    expect(f.table("transactions").size).toBe(0);
    expect(f.table("settlementoperations").size).toBe(0);
  });

  it("recovers a lost paid acknowledgement from exact proof without a second verification", async () => {
    const f = fixture("zarinpal");
    await f.lifecycle.persist(f.sale);
    Object.assign(f.groups()[0], { status: "delivered", deliveredAt: new Date() });
    const verify = vi.fn(async () => ({ outcome: "paid" as const, refId: 456, cardPan: "", message: "" }));
    const callback = () => f.lifecycle.verifyAndDispatch(f.sale.order, f.gateway.authority, verify);
    f.after((name, row) => {
      if (name === "orders" && (row.payment as Row).status === "paid") throw new Error("lost acknowledgement");
    });
    await expect(callback()).rejects.toThrow("lost acknowledgement");
    expect(f.wallet().balance).toBe(100);
    f.after();
    const proof = (f.parent().settlement as Row).paymentProof as Row;
    expect(proof).toMatchObject({ currency: "IRT", amount: 130, reference: "456",
      authority: f.gateway.authority, verificationClaim: expect.stringMatching(/^verify-/) });
    const persisted = Order.hydrate(f.parent()).toObject({ flattenMaps: true, minimize: false });
    expect(persisted.settlement.paymentProof).toEqual(proof);
    for (const dto of [toCustomerOrder(persisted), toCustomerOrderListItem(persisted)]) {
      expect(JSON.stringify(dto)).not.toMatch(/settlement|verificationClaim|authority|retryToken|supplierPrice|fifoUnitCost|fifoConsumedCost/);
    }
    await expect(f.lifecycle.verifyAndDispatch(f.sale.order, "wrong", verify)).rejects.toThrow();
    const original = proof.verificationClaim;
    proof.verificationClaim = "verify-other";
    await expect(callback()).rejects.toThrow("unbound payment proof");
    await expect(f.lifecycle.claimConflict(f.sale.order, "refund")).rejects.toThrow("unbound payment proof");
    await expect(f.lifecycle.claimConflict(f.sale.order, "cancel")).rejects.toThrow("unbound payment proof");
    expect((f.parent().payment as Row).status).toBe("paid");
    expect(f.wallet().balance).toBe(100);
    proof.verificationClaim = original;
    expect(await callback()).toMatchObject([{ state: "credited" }]);
    expect(await callback()).toMatchObject([{ state: "credited" }]);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(f.wallet().balance).toBe(120);
    expect(f.table("transactions").size).toBe(1);
  });

  it("keeps an interrupted seller fenced while a different seller completes", async () => {
    const f = fixture();
    await f.lifecycle.persist(f.sale);
    const [first, second] = f.groups();
    for (const group of f.groups()) Object.assign(group, { status: "delivered", deliveredAt: new Date() });
    const user = oid();
    const seller = second.supplier;
    f.table("users").set(String(user), { _id: user, supplier: seller, isActive: true, role: "supplier" });
    f.table("suppliers").set(String(seller), { ...copy(f.wallet()), _id: seller, user });
    const opening = (f.wallet().settlement as Row).opening as { id: string; balance: number };
    f.after((name, row) => {
      if (name === "suppliers" && equal(row._id, f.seller)) throw new Error("lost wallet acknowledgement");
    });
    expect(await f.lifecycle.manualAndDispatch(f.operator, f.manual)).toMatchObject([
      { state: "held", suborder: String(first._id) }, { state: "credited", receipt: { balance: 112 } },
    ]);
    expect(f.parent().settlement).toMatchObject({
      claims: { [String(first._id)]: "credit:" + first._id },
      credited: { [String(second._id)]: "credit:" + second._id },
    });
    expect(f.table("transactions").size).toBe(1);
    await expect(f.lifecycle.claimConflict(f.sale.order, "refund")).rejects.toThrow("financial review");
    expect(await f.service.dryRun(String(f.seller), opening)).toMatchObject({ state: "held" });
    f.after();
    expect(await f.service.recoverPaid(f.sale.order)).toMatchObject([{ state: "credited" }, { state: "credited" }]);
    expect(f.wallet().balance).toBe(120);
    expect(f.table("transactions").size).toBe(2);
    expect(f.parent().settlement).toMatchObject({ claims: {} });
    const before = f.writes.length;
    expect(await f.service.dryRun(String(f.seller), opening)).toMatchObject({ state: "verified", balance: 120 });
    expect(await f.service.dryRun(String(f.seller), { ...opening, balance: 99 })).toMatchObject({ state: "held" });
    expect(f.writes).toHaveLength(before);
  });

  it("checks each pending reserve and its ledger without mutating the wallet", async () => {
    const f = fixture();
    const request = String(oid());
    const opening = (f.wallet().settlement as Row).opening as { id: string; balance: number };
    await f.service.requestPayout(f.session, { request, amount: 40 });
    const inspect = () => f.service.dryRun(String(f.seller), opening);
    const before = f.writes.length;
    expect(await inspect()).toMatchObject({ state: "verified", openingBasis: "caller-supplied",
      balance: 100, reserve: 40, available: 60, pending: 1 });
    const operation = f.table("settlementoperations").get("reserve:" + request)!;
    operation._id = "reserve:" + oid();
    (operation.result as Row).operation = operation._id;
    (f.wallet().settlement as Row).lastOperation = operation._id;
    expect(await inspect()).toMatchObject({ state: "held" });
    operation._id = "reserve:" + request;
    (operation.result as Row).operation = operation._id;
    (f.wallet().settlement as Row).lastOperation = operation._id;
    expect(await inspect()).toMatchObject({ state: "verified" });
    operation.phase = "ledger";
    expect(await inspect()).toMatchObject({ state: "held" });
    operation.phase = "complete";
    (f.wallet().settlement as Row).revision = 501;
    expect(await inspect()).toMatchObject({ state: "held" });
    (f.wallet().settlement as Row).revision = 1;
    const ledger = [...f.table("transactions").values()][0];
    ledger.amount = -41;
    expect(await inspect()).toMatchObject({ state: "held" });
    ledger.amount = -40;
    (f.wallet().settlement as Row).reservations = { [String(oid())]: 40 };
    expect(await inspect()).toMatchObject({ state: "held" });
    expect(f.writes).toHaveLength(before);
  });

  it("holds an oversized or missing opening without a write", async () => {
    const f = fixture();
    const opening = (f.wallet().settlement as Row).opening as { id: string; balance: number };
    const inspect = () => f.service.dryRun(String(f.seller), opening);
    opening.balance = Number.MAX_SAFE_INTEGER + 1;
    f.wallet().balance = opening.balance;
    expect(await inspect()).toMatchObject({ state: "held" });
    delete (f.wallet().settlement as Row).opening;
    expect(await inspect()).toMatchObject({ state: "held" });
    expect(f.writes).toHaveLength(0);
    expect(f.table("transactions").size).toBe(0);
  });

  async function ready() {
    const f = fixture();
    await f.lifecycle.persist(f.sale);
    const suborder = String(f.groups()[0]._id);
    const transition = (status: "confirmed" | "shipped" | "delivered") =>
      f.service.transition(f.session, suborder, status);
    await transition("confirmed");
    await transition("shipped");
    return { ...f, suborder, deliver: () => transition("delivered"),
      paid: () => f.service.onPaid(f.operator, f.sale.order) };
  }

  it("requires explicit test invocation and an isolated direct settlement DB", () => {
    const f = fixture();
    expect(() => isolatedSettlement(f.db, "live" as "isolated-test")).toThrow();
    expect(() => isolatedSettlement(f.db.client.db("it_other"), "isolated-test")).toThrow();
    const client = new mongo.MongoClient("mongodb://127.0.0.1:27017/it_settlement_unit", { directConnection: true });
    expect(() => isolatedSettlement(client.db(), "isolated-test")).toThrow();
  });

  it.each(["paid first", "delivered first"])("credits exactly once with %s", async order => {
    const f = await ready();
    if (order === "paid first") {
      await f.lifecycle.confirmManual(f.manual);
      expect(await f.paid()).toEqual([]);
      expect(await f.deliver()).toMatchObject({ state: "credited" });
    } else {
      expect(await f.deliver()).toEqual({ state: "awaiting-payment" });
      expect(f.wallet().balance).toBe(100);
      expect(f.table("transactions").size).toBe(0);
      await f.lifecycle.confirmManual(f.manual);
      expect(await f.paid()).toMatchObject([{ state: "credited" }]);
    }
    const receipt = { balance: 120, revision: 1, reserve: 0, operation: "credit:" + f.suborder };
    expect(await f.paid()).toEqual([{ state: "credited", receipt }]);
    expect(await f.deliver()).toEqual({ state: "credited", receipt });
    expect(f.table("transactions").size).toBe(1);
    expect(f.table("settlementoperations").get(receipt.operation)).toMatchObject({ phase: "complete", result: receipt });
    expect(f.parent().settlement).toMatchObject({ credited: { [f.suborder]: receipt.operation } });
    expect(f.wallet().settlement).not.toHaveProperty("receipt");
    expect(f.wallet().balance).toBe(120);
  });

  it("recovers a lost delivery acknowledgement before the credit intent", async () => {
    const f = await ready();
    await f.lifecycle.confirmManual(f.manual);
    f.after(name => {
      if (name === "supplierorders") throw new Error("lost acknowledgement");
    });
    await expect(f.deliver()).rejects.toThrow("lost acknowledgement");
    expect(f.groups()[0].status).toBe("delivered");
    expect(f.table("settlementoperations").size).toBe(0);
    f.after();
    expect(await f.deliver()).toMatchObject({ state: "credited", receipt: { balance: 120 } });
    expect(await f.deliver()).toMatchObject({ state: "credited", receipt: { balance: 120 } });
    expect(f.wallet().balance).toBe(120);
  });

  it.each(["paid", "cancel", "refund"] as const)("rechecks a concurrent %s after delivery", async action => {
    const f = await ready();
    const pending = copy(f.parent());
    await f.lifecycle.confirmManual(f.manual);
    const paid = copy(f.parent());
    if (action !== "paid") await f.lifecycle.claimConflict(f.sale.order, action);
    const changed = copy(f.parent());
    f.table("orders").set(f.sale.order, action === "paid" ? pending : paid);
    f.after(name => {
      if (name === "supplierorders") f.table("orders").set(f.sale.order, changed);
    });
    if (action === "paid") {
      expect(await f.deliver()).toMatchObject({ state: "credited", receipt: { balance: 120 } });
    } else {
      await expect(f.deliver()).rejects.toThrow();
      await expect(f.paid()).rejects.toThrow();
    }
    expect(f.wallet().balance).toBe(action === "paid" ? 120 : 100);
    expect(f.table("transactions").size).toBe(action === "paid" ? 1 : 0);
  });

  it("rejects foreign groups, inactive actors and a stale group amount before delivery", async () => {
    const f = await ready();
    await expect(f.service.transition(f.session, String(f.groups()[1]._id), "confirmed")).rejects.toThrow();
    await expect(f.service.onPaid(f.session, f.sale.order)).rejects.toThrow();
    await expect(f.service.transition(f.operator, f.suborder, "delivered")).rejects.toThrow();
    const user = f.table("users").get(f.session.id)!;
    user.isActive = false;
    await expect(f.deliver()).rejects.toThrow();
    user.isActive = true;
    f.race(filter => {
      if (filter.status === "shipped") f.groups()[0].amountOwed = 900;
    });
    await expect(f.deliver()).rejects.toThrow("claim lost");
    expect(f.groups()[0].status).toBe("shipped");
    expect(f.wallet().balance).toBe(100);
    expect(f.table("transactions").size).toBe(0);
  });

  it.each(["approve", "reject"] as const)("binds the exact payout, actor and reason for %s", async action => {
    const f = fixture();
    const request = String(oid());
    const input = { request, amount: 40 };
    const review = { request, action, reason: "Synthetic evidence" };
    const reserve = () => f.service.requestPayout(f.session, input);
    const decide = () => f.service.decidePayout(f.operator, review);
    expect(await reserve()).toMatchObject({ state: "pending", receipt: { balance: 100, reserve: 40 } });
    expect(await reserve()).toMatchObject({ state: "pending" });
    await expect(f.service.requestPayout(f.session, { ...input, amount: 41 })).rejects.toThrow();
    await expect(f.service.requestPayout(f.session, { request: String(oid()), amount: 61 })).rejects.toThrow();
    await expect(f.service.decidePayout(f.session, review)).rejects.toThrow();
    const result = await decide();
    const balance = action === "approve" ? 60 : 100;
    expect(result).toMatchObject({ state: action === "approve" ? "debited" : "rejected",
      receipt: { balance, reserve: 0, revision: 2 } });
    expect(await decide()).toEqual(result);
    expect(await reserve()).toEqual(result);
    await expect(f.service.decidePayout(f.operator, { ...review, reason: "different" })).rejects.toThrow();
    await expect(f.service.decidePayout(f.operator, { ...review,
      action: action === "approve" ? "reject" : "approve" })).rejects.toThrow();
    const admin = oid();
    f.table("users").set(String(admin), { _id: admin, role: "admin", isActive: true });
    await expect(f.service.decidePayout({ id: String(admin), role: "admin" }, review)).rejects.toThrow();
    expect(f.wallet()).toMatchObject({ balance, pendingReserve: 0, settlement: { revision: 2, reservations: {} } });
    expect(f.table("transactions").size).toBe(1);
    const tx = [...f.table("transactions").values()][0];
    expect(tx).toMatchObject({ balanceAfter: balance, reviewedBy: f.admin._id, settlementReason: review.reason,
      settlementState: "final", amount: -40 });
    expect(Transaction.hydrate(tx).get("settlementReason")).toBe(review.reason);
    expect(f.table("settlementoperations").get("decision:" + request)).toMatchObject({
      phase: "complete", payload: { admin: f.operator.id, reason: review.reason },
    });
  });

  it("holds spoofed fields, a changed checkpoint and an inactive admin", async () => {
    const f = fixture();
    const input = { request: String(oid()), amount: 40 };
    const spoof = { ...input, supplier: String(oid()) };
    await expect(f.service.requestPayout(f.session, spoof)).rejects.toThrow();
    await f.service.requestPayout(f.session, input);
    const review = { request: input.request, action: "approve" as const, reason: "test" };
    f.admin.isActive = false;
    await expect(f.service.decidePayout(f.operator, review)).rejects.toThrow();
    f.admin.isActive = true;
    const opening = (f.wallet().settlement as Row).opening as Row;
    opening.id = String(oid());
    await expect(f.service.requestPayout(f.session, input)).rejects.toThrow();
    await expect(f.service.decidePayout(f.operator, review)).rejects.toThrow();
    expect(f.wallet()).toMatchObject({ balance: 100, pendingReserve: 40 });
    expect(f.table("transactions").size).toBe(1);
  });

  it("holds an already completed decision if its actor or reason evidence changes", async () => {
    const f = fixture();
    const input = { request: String(oid()), amount: 40 };
    const review = { request: input.request, action: "approve" as const, reason: "Synthetic evidence" };
    await f.service.requestPayout(f.session, input);
    await f.service.decidePayout(f.operator, review);
    const intent = f.table("settlementoperations").get("decision:" + input.request)!;
    const payload = intent.payload as Row;
    payload.reason = "modified";
    await expect(f.service.requestPayout(f.session, input)).rejects.toThrow();
    payload.reason = review.reason;
    const tx = [...f.table("transactions").values()][0];
    tx.reviewedBy = oid();
    await expect(f.service.decidePayout(f.operator, review)).rejects.toThrow();
    await expect(f.service.requestPayout(f.session, input)).rejects.toThrow();
    expect(f.wallet()).toMatchObject({ balance: 60, pendingReserve: 0, settlement: { revision: 2 } });
  });

  it("never exposes or reserves another seller's request using its key", async () => {
    const f = fixture();
    const input = { request: String(oid()), amount: 40 };
    await f.service.requestPayout(f.session, input);
    const other = oid();
    const account = oid();
    f.table("users").set(String(other), { _id: other, supplier: account, role: "supplier", isActive: true });
    const wallet = copy(f.wallet());
    wallet._id = account;
    wallet.user = other;
    wallet.pendingReserve = 0;
    wallet.settlement = { version: VERSION, revision: 0, reservations: {},
      opening: { id: String(oid()), balance: 100, reserve: 0, revision: 0 } };
    f.table("suppliers").set(String(account), wallet);
    await expect(f.service.requestPayout({ role: "supplier", id: String(other) }, input)).rejects.toThrow();
    expect(wallet).toMatchObject({ pendingReserve: 0, balance: 100, settlement: { revision: 0 } });
    expect(f.wallet()).toMatchObject({ pendingReserve: 40, balance: 100, settlement: { revision: 1 } });
    expect(f.table("transactions").size).toBe(1);
  });

  it.each(["approve", "reject"] as const)("reconciles two delivered sales and a pooled %s from persisted evidence", async action => {
    const f = await ready();
    await f.lifecycle.confirmManual(f.manual);
    await f.deliver();
    const order = String(oid());
    const manifest = await f.lifecycle.persist({
      ...f.sale, order, reservations: [{ ...f.sale.reservations[0], quantity: 3 }],
      totalAmount: 135, couponAmount: 0,
    });
    const suborder = manifest.groups[0];
    for (const status of ["confirmed", "shipped", "delivered"] as const) {
      await f.service.transition(f.session, suborder, status);
    }
    await f.lifecycle.confirmManual({ ...f.manual, order, amount: 135, reference: "receipt-2" });
    await f.service.onPaid(f.operator, order);
    const request = String(oid());
    const input = { request, amount: 40 };
    const pending = await f.service.requestPayout(f.session, input);
    expect(pending).toMatchObject({ state: "pending", receipt: { balance: 150, reserve: 40, revision: 3 } });
    expect(f.wallet()).toMatchObject({ balance: 150, pendingReserve: 40, settlement: { reservations: { [request]: 40 } } });
    const review = { request, action, reason: "Synthetic evidence" };
    const result = await f.service.decidePayout(f.operator, review);
    const final = action === "approve" ? 110 : 150;
    expect(await f.service.decidePayout(f.operator, review)).toEqual(result);
    expect(f.wallet()).toMatchObject({ balance: final, pendingReserve: 0, settlement: { revision: 4, reservations: {} } });
    expect(f.wallet().settlement).not.toHaveProperty("receipt");
    expect([...f.table("transactions").values()].map(row => row.balanceAfter)).toEqual([120, 150, final]);
    expect([...f.table("settlementoperations").values()].map(row => row.phase)).toEqual(Array(4).fill("complete"));
    expect(f.table("orders").get(order)?.settlement).toMatchObject({ credited: { [suborder]: "credit:" + suborder } });
  });
});
