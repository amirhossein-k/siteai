import { describe, expect, it } from "vitest";
import { mongo, Types } from "mongoose";
import { createRequire } from "node:module";
import * as core from "@/lib/supplier-settlement";
import type { Command, Store } from "@/lib/supplier-settlement";
import Supplier from "@/models/Supplier";
import Order from "@/models/Order";
import SupplierOrder from "@/models/SupplierOrder";
import Transaction from "@/models/Transaction";
import SettlementOperation from "@/models/SettlementOperation";

type Row = Record<string, unknown>;
type Group = Awaited<ReturnType<Store["groups"]>>[number];
type Fixture = {
  supplier: Row & { _id: Types.ObjectId; user: Types.ObjectId; balance: number; pendingReserve: number;
    settlement: { opening: { balance: number }; reservations: Row; revision: number } };
  admin: Row & { role: string; isActive: boolean; _id: Types.ObjectId };
  parent: Parameters<typeof core.sealSale>[0] & {
    status: string; stockRestored: boolean; payment: Row; settlement: Row & { paymentProof: Row };
  };
  group: Group;
  credit: Extract<Command, { kind: "credit" }>;
  reserve: Extract<Command, { kind: "reserve" }>;
  approve: Extract<Command, { kind: "approve" | "reject" }>;
  reject: Extract<Command, { kind: "approve" | "reject" }>;
};
const { fixtures } = createRequire(import.meta.url)("../integration/supplier-settlement-worker.cjs") as {
  fixtures: (module: typeof core, amount?: number) => Fixture;
};
const copy = (row: Row) => mongo.BSON.deserialize(mongo.BSON.serialize(row));
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
function get(row: Row, path: string) {
  return path.split(".").reduce<unknown>((value, key) => (value as Row | undefined)?.[key], row);
}
function matches(row: Row, filter: Row) {
  return Object.entries(filter).every(([key, condition]) => {
    const value = get(row, key);
    if (condition && typeof condition === "object" && "$exists" in condition) {
      return (value !== undefined) === condition.$exists;
    }
    return condition === null ? value == null : equal(value, condition);
  });
}

// Simulate only the store boundary. Reads are independent BSON snapshots and
// each conditional update runs synchronously, with a hook at each write edge.
function memory(fixture: Fixture) {
  const tables = new Map<string, Map<string, Row>>();
  function table(name: string) {
    if (!tables.has(name)) tables.set(name, new Map());
    return tables.get(name)!;
  }
  function seed(name: string, row: Row) {
    table(name).set(String(row._id), copy(row));
  }
  seed("suppliers", fixture.supplier);
  seed("orders", fixture.parent);
  seed("supplierorders", fixture.group);
  seed("users", fixture.admin);
  let writes = 0;
  let fault = 0;
  let before = false;
  function edge(pre: boolean) {
    if (pre) writes++;
    if (writes === fault && pre === before) throw new Error("interrupted");
  }
  const store: Store = {
    async read<T>(name: string, id: string | Types.ObjectId) {
      const row = table(name).get(String(id));
      return row ? copy(row) as T : null;
    },
    async groups(order) {
      return [...table("supplierorders").values()].filter(row => equal(row.order, order))
        .map(row => copy(row) as Group);
    },
    async insert(name, row) {
      edge(true);
      if (table(name).has(String(row._id))) throw Object.assign(new Error("duplicate"), { code: 11000 });
      seed(name, row);
      edge(false);
    },
    async change(name, filter, update) {
      edge(true);
      const row = table(name).get(String(filter._id));
      if (!row || !matches(row, filter)) return false;
      for (const [operator, values] of Object.entries(update)) {
        for (const [path, value] of Object.entries(values)) {
          const keys = path.split(".");
          const key = keys.pop()!;
          const owner = keys.reduce<Row>((object, part) => object[part] as Row, row);
          if (operator === "$unset") delete owner[key];
          else if (operator === "$inc") owner[key] = Number(owner[key]) + Number(value);
          else owner[key] = value;
        }
      }
      edge(false);
      return true;
    },
  };
  return {
    store, seed, table, wallet: () => table("suppliers").get(String(fixture.supplier._id))!,
    failAt(index: number, pre = false) { writes = 0; fault = index; before = pre; },
    writes: () => writes,
  };
}

describe("synthetic supplier settlement", () => {
  it("preserves legacy defaults and persists explicit evidence through real schemas", () => {
    const f = fixtures(core);
    const plain = { flattenMaps: true, minimize: false };
    const supplier = new Supplier(f.supplier);
    const order = new Order(f.parent);
    const group = new SupplierOrder(f.group);
    for (const doc of [supplier, order, group]) expect(doc.validateSync()).toBeUndefined();
    expect(supplier.toObject(plain).settlement.reservations).toEqual({});
    expect(order.toObject(plain).settlement.credited).toEqual({});
    expect(order.toObject(plain).items[1].fifoUnitCost).toBe(0);
    expect(new Supplier().get("settlement")).toBeUndefined();
    expect(new Order().get("settlement")).toBeUndefined();
    expect(new SupplierOrder().get("settlementVersion")).toBeUndefined();
    expect(new Transaction().get("status")).toBe("pending");
    expect(SettlementOperation.schema.indexes()).toEqual([]);
    expect(SettlementOperation.schema.options.autoIndex).toBe(false);
  });

  it("rejects non-test targets before any connection", () => {
    for (const uri of ["mongodb://127.0.0.1:27017/it_test", "mongodb://127.0.0.1:27018/marlooai",
      "mongodb://127.0.0.1:27018/it_test"]) {
      const client = new mongo.MongoClient(uri, { directConnection: !uri.endsWith("27018/it_test") });
      expect(() => core.mongoStore(client.db())).toThrow("isolated");
    }
  });

  it.each(["pending", "failed", "canceled", "refunded", "unknown", "cancelled-parent",
    "verification", "missing-parent", "missing-proof", "wrong-amount", "undelivered",
    "legacy-order", "legacy-supplier", "missing-group", "wrong-seller", "changed-price",
    "missing-sourcing", "unauthorized-manual", "restored", "missing-opening", "unbound-reserve"])(
    "holds %s before any money movement", async reason => {
      const f = fixtures(core);
      switch (reason) {
        case "cancelled-parent": f.parent.status = "cancelled"; break;
        case "verification": f.parent.payment.retryToken = "verify"; break;
        case "missing-proof": delete f.parent.settlement.paymentProof.reference; break;
        case "wrong-amount": f.parent.settlement.paymentProof.amount = 99; break;
        case "undelivered": f.group.status = "shipped"; break;
        case "legacy-order": delete f.parent.settlement.version; break;
        case "legacy-supplier": Object.assign(f.supplier, { settlement: undefined }); break;
        case "wrong-seller": f.group.supplier = new Types.ObjectId(); break;
        case "changed-price": f.group.items[0].supplierPrice = 99; break;
        case "missing-sourcing": f.parent.items[0].saleSourcing = ""; break;
        case "unauthorized-manual":
          f.parent.payment.method = "manual";
          Object.assign(f.parent.settlement.paymentProof, { admin: f.admin._id, role: "admin" });
          f.admin.role = "supplier";
          break;
        case "restored": f.parent.stockRestored = true; break;
        case "missing-opening": Object.assign(f.supplier.settlement, { opening: undefined }); break;
        case "unbound-reserve": f.supplier.pendingReserve = 5; break;
        case "missing-parent": case "missing-group": break;
        default: f.parent.payment.status = reason;
      }
      const db = memory(f);
      if (reason === "missing-parent") db.table("orders").clear();
      if (reason === "missing-group") db.table("supplierorders").clear();
      await expect(core.settle(db.store, f.credit)).rejects.toBeInstanceOf(core.SettlementHold);
      expect(db.wallet().balance).toBe(100);
      expect(db.table("transactions").size).toBe(0);
      expect(db.writes()).toBe(0);
    }
  );

  it("credits an evidenced manual sale once, excluding purchased zero-cost FIFO", async () => {
    const f = fixtures(core);
    f.parent.payment.method = "manual";
    Object.assign(f.parent.settlement.paymentProof, { admin: f.admin._id, role: "admin" });
    const db = memory(f);
    const first = await core.settle(db.store, f.credit);
    expect(first).toMatchObject({ balance: 120, reserve: 0, revision: 1 });
    expect(await core.settle(db.store, f.credit)).toEqual(first);
    expect(db.table("transactions").size).toBe(1);
    expect([...db.table("transactions").values()][0]).toMatchObject({
      relatedOrder: f.group._id, balanceAfter: 120, amount: 20, settlementState: "final",
    });
    expect(db.wallet().balance).toBe(120);
    expect(await db.store.change("orders", core.cancellationFence(f.credit.order),
      { $set: { status: "cancelled" } })).toBe(false);
  });

  it("excludes zero payables and rejects a purchased-only group", async () => {
    const f = fixtures(core, 0);
    const db = memory(f);
    expect(await core.settle(db.store, f.credit)).toBeNull();
    expect(db.writes()).toBe(0);
    f.parent.items = [f.parent.items[1]];
    expect(() => core.sealSale(f.parent, [f.group])).toThrow("incomplete seller group");
  });

  it.each([0, -1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "40"])(
    "rejects unsafe payout amount %s", async amount => {
      const f = fixtures(core);
      const db = memory(f);
      await expect(core.settle(db.store, { ...f.reserve, amount: amount as number })).rejects.toThrow();
      expect(db.writes()).toBe(0);
    }
  );

  it("rejects mismatched credit replay and missing final evidence", async () => {
    const f = fixtures(core);
    const db = memory(f);
    await core.settle(db.store, f.credit);
    await expect(core.settle(db.store, { ...f.credit, amount: 21 })).rejects.toThrow();
    db.table("transactions").clear();
    await expect(core.settle(db.store, f.credit)).rejects.toThrow("ledger evidence mismatch");
    expect(db.wallet().balance).toBe(120);
  });

  it("holds an interrupted credit when its receipt or parent fence is missing", async () => {
    for (const missing of ["receipt", "fence"]) {
      const f = fixtures(core);
      const db = memory(f);
      db.failAt(3);
      await expect(core.settle(db.store, f.credit)).rejects.toThrow("interrupted");
      db.failAt(0);
      expect(db.wallet().balance).toBe(120);
      expect(await db.store.change("orders", core.cancellationFence(f.credit.order),
        { $set: { "payment.status": "refunded" } })).toBe(false);
      const row = missing === "receipt" ? db.wallet() : db.table("orders").get(f.credit.order)!;
      delete (row.settlement as Row)[missing];
      await expect(core.settle(db.store, f.credit)).rejects.toThrow();
      expect(db.wallet().balance).toBe(120);
      expect(db.table("transactions").size).toBe(0);
      expect([...db.table("settlementoperations").values()][0].phase).toBe("intent");
    }
  });

  it("binds a reserve and its one decision to the exact request, seller and amount", async () => {
    const f = fixtures(core);
    const db = memory(f);
    const reserved = await core.settle(db.store, f.reserve);
    expect(await core.settle(db.store, f.reserve)).toEqual(reserved);
    for (const command of [{ ...f.reserve, amount: 41 }, { ...f.approve, amount: 41 },
      { ...f.approve, request: "different" }, { ...f.approve, admin: f.supplier.user.toString() }]) {
      await expect(core.settle(db.store, command)).rejects.toThrow();
    }
    const result = await core.settle(db.store, f.approve);
    expect(await core.settle(db.store, f.approve)).toEqual(result);
    await expect(core.settle(db.store, f.reject)).rejects.toThrow();
    expect(await core.settle(db.store, f.reserve)).toEqual(reserved);
    expect(db.wallet()).toMatchObject({ balance: 60, pendingReserve: 0 });
    expect(db.table("transactions").size).toBe(1);
  });

  it.each(["approve", "reject", "pending"] as const)("preserves two distinct credits with %s payout", async action => {
    const f = fixtures(core);
    const db = memory(f);
    const other = fixtures(core, 30);
    other.parent.items.forEach(item => { item.supplier = f.supplier._id; });
    other.group.supplier = f.supplier._id;
    Object.assign(other.parent.settlement, core.sealSale(other.parent, [other.group]));
    db.seed("orders", other.parent);
    db.seed("supplierorders", other.group);
    const second = { ...other.credit, supplier: f.credit.supplier };
    await core.settle(db.store, f.reserve);
    const commands = [f.credit, second, ...(action === "pending" ? [] : [f[action]])];
    const results = await Promise.allSettled(commands.map(command => core.settle(db.store, command)));
    expect(results.some(result => result.status === "fulfilled")).toBe(true);
    for (const command of commands) await core.settle(db.store, command);
    const balance = action === "approve" ? 110 : 150;
    const reserve = action === "pending" ? 40 : 0;
    expect(db.wallet()).toMatchObject({ balance, pendingReserve: reserve });
    expect(Number(db.wallet().balance) - Number(db.wallet().pendingReserve)).toBe(110 + (action === "reject" ? 40 : 0));
    expect(db.table("transactions").size).toBe(3);
  });

  it("admits only one of competing payout decisions and one of competing deliveries", async () => {
    const f = fixtures(core);
    const db = memory(f);
    await core.settle(db.store, f.reserve);
    const decisions = await Promise.allSettled([f.approve, f.reject].map(c => core.settle(db.store, c)));
    expect(decisions.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const winner = decisions[0].status === "fulfilled" ? 60 : 100;
    await Promise.allSettled([core.settle(db.store, f.credit), core.settle(db.store, f.credit)]);
    await core.settle(db.store, f.credit);
    expect(db.wallet()).toMatchObject({ balance: winner + 20, pendingReserve: 0 });
    expect(db.table("transactions").size).toBe(2);
  });

  it("blocks a stale credit when a cancellation wins the parent CAS", async () => {
    const f = fixtures(core);
    const db = memory(f);
    const write = db.store.change;
    db.store.change = async (name, filter, update) => {
      if (name === "orders") {
        await write("orders", core.cancellationFence(f.credit.order), { $set: { status: "cancelled" } });
      }
      return write(name, filter, update);
    };
    await expect(core.settle(db.store, f.credit)).rejects.toThrow("parent claim lost");
    expect(db.wallet().balance).toBe(100);
    expect(db.table("transactions").size).toBe(0);
  });

  it.each(["credit", "reserve", "approve", "reject"] as const)(
    "replays %s after interruption before and after each write", async kind => {
      async function prepare() {
        const f = fixtures(core);
        const db = memory(f);
        if (kind === "approve" || kind === "reject") await core.settle(db.store, f.reserve);
        db.failAt(0);
        return { db, command: f[kind] };
      }
      const baseline = await prepare();
      const expected = await core.settle(baseline.db.store, baseline.command);
      const writes = baseline.db.writes();
      expect(writes).toBeGreaterThan(5);
      for (const before of [true, false]) {
        for (let index = 1; index <= writes; index++) {
          const { db, command } = await prepare();
          db.failAt(index, before);
          await expect(core.settle(db.store, command)).rejects.toThrow("interrupted");
          db.failAt(0);
          const result = await core.settle(db.store, command);
          expect(result).toMatchObject({
            balance: expected!.balance, reserve: expected!.reserve, revision: expected!.revision,
          });
          expect(await core.settle(db.store, command)).toEqual(result);
          expect(db.table("settlementoperations").has(result!.operation)).toBe(true);
          expect(db.wallet()).toMatchObject({ balance: expected!.balance, pendingReserve: expected!.reserve });
          expect(get(db.wallet(), "settlement.receipt")).toBeUndefined();
          expect(db.table("transactions").size).toBe(1);
          const tx = [...db.table("transactions").values()][0];
          expect(tx).toMatchObject({ settlementState: "final", balanceAfter: expected!.balance });
          expect([...db.table("settlementoperations").values()].every(row => row.phase === "complete")).toBe(true);
        }
      }
    }
  );
});
