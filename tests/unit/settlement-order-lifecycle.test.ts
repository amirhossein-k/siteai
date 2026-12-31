import { describe, it, expect, vi } from "vitest";
import { mongo, Types } from "mongoose";
import Order from "@/models/Order";
import SupplierOrder from "@/models/SupplierOrder";
import { isolatedOrderLifecycle, reservedSaleLine } from "@/lib/settlement-order-lifecycle";
import { mongoStore, settle, VERSION } from "@/lib/supplier-settlement";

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
  const collection = (name: string) => ({
    findOne: async (filter: Row) => {
      const row = table(name).get(String(filter._id));
      return row && copy(row);
    },
    find: (filter: Row) => ({
      limit: () => ({ toArray: async () => [...table(name).values()]
        .filter(row => equal(row.order, filter.order)).map(copy) }),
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
      return { matchedCount: 1 };
    },
  });
  vi.spyOn(db, "collection").mockImplementation(collection as unknown as typeof db.collection);
  const lifecycle = isolatedOrderLifecycle(db);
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
  return { db, sale, product, seller, admin, manual, gateway, lifecycle, parent, groups, table, writes,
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
