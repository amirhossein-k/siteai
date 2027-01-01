import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { fork } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { mongo, Types } from "mongoose";
import * as core from "@/lib/supplier-settlement";
import { isolatedOrderLifecycle, legacyOrderOnly } from "@/lib/settlement-order-lifecycle";
import Order from "@/models/Order";
import SettlementControl from "@/models/SettlementControl";
import { admitsLegacyWrite, settlementControl } from "@/lib/settlement-control";
import { financialPreflight } from "@/lib/settlement-preflight";
import { reconciliationPage } from "@/lib/settlement-reconciliation";
import type { Command } from "@/lib/supplier-settlement";
import { INTEGRATION_ENABLED, EXTERNAL_MONGOD, loopbackUri, newTestDatabaseName } from "./mongo-harness";

type Fixture = {
  supplier: { _id: Types.ObjectId };
  admin: { _id: Types.ObjectId };
  parent: Parameters<typeof core.sealSale>[0] & { settlement: object };
  group: Awaited<ReturnType<core.Store["groups"]>>[number];
  credit: Extract<Command, { kind: "credit" }>;
  reserve: Extract<Command, { kind: "reserve" }>;
  approve: Extract<Command, { kind: "approve" | "reject" }>;
  reject: Extract<Command, { kind: "approve" | "reject" }>;
};
const workerPath = fileURLToPath(new URL("./supplier-settlement-worker.cjs", import.meta.url));
const { fixtures } = createRequire(import.meta.url)(workerPath) as {
  fixtures: (module: typeof core, amount?: number) => Fixture;
};
const database = newTestDatabaseName("settlement");
type Service = ReturnType<typeof core.isolatedSettlement>;
type WorkerCommand = Command |
  { kind: "gateway"; order: string; authority: string } |
  { kind: "recover"; order: string } |
  { kind: "conflict"; order: string; action: "cancel" | "refund" } |
  { kind: "deliver"; session: Parameters<Service["transition"]>[0]; suborder: string } |
  { kind: "requestPayout"; session: Parameters<Service["requestPayout"]>[0]; input: Parameters<Service["requestPayout"]>[1] } |
  { kind: "decidePayout"; session: Parameters<Service["decidePayout"]>[0]; input: Parameters<Service["decidePayout"]>[1] };
type Message = {
  stage?: string; index?: number; collection?: string; pid?: number;
  error?: string; name?: string; writes?: number; result?: unknown;
};

function worker(command: WorkerCommand, barrier?: string, lostAck?: number) {
  const child = fork(workerPath, [], {
    env: { NODE_ENV: "test" }, execArgv: [], stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  child.stderr?.on("data", chunk => { stderr += String(chunk); });
  // A failed spawn emits error and close, but may never emit exit.
  const exited = new Promise<{ code: number | null; signal: string | null }>(resolve => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const next = () => new Promise<Message>((resolve, reject) => {
    const onExit = (code: number | null, signal: string | null) =>
      reject(new Error(`Worker exited ${code}/${signal}: ${stderr}`));
    child.once("exit", onExit);
    child.once("message", value => {
      child.off("exit", onExit);
      resolve(value as Message);
    });
    child.once("error", reject);
  });
  const message = next();
  const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
  void exited.then(() => clearTimeout(timer));
  child.send({ database, command, barrier, lostAck });
  return { child, message, exited, next };
}

async function stopWorkers(jobs: ReturnType<typeof worker>[]) {
  for (const { child } of jobs) {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
  }
  await Promise.all(jobs.map(job => job.exited));
}

async function finish(command: WorkerCommand, lostAck?: number) {
  const job = worker(command, undefined, lostAck);
  try {
    const value = await job.message;
    expect(await job.exited).toEqual({ code: 0, signal: null });
    return value;
  } finally {
    await stopWorkers([job]);
  }
}

describe.skipIf(!INTEGRATION_ENABLED || !EXTERNAL_MONGOD)("settlement on isolated MongoDB 7", () => {
  let client: mongo.MongoClient;
  let db: mongo.Db;
  let store: core.Store;
  let owned = false;

  beforeAll(async () => {
    client = new mongo.MongoClient(loopbackUri(database), {
      directConnection: true, serverSelectionTimeoutMS: 5000,
    });
    db = client.db();
    store = core.mongoStore(db);
    await client.connect();
    expect((await db.command({ buildInfo: 1 })).versionArray[0]).toBe(7);
    expect(await db.listCollections().toArray()).toHaveLength(0);
    owned = true;
  });

  afterAll(async () => {
    try {
      if (owned && db.databaseName === database) await db.dropDatabase();
    } finally {
      await client?.close();
    }
  });

  // Only the connection is substituted. The production control filter and
  // every report query execute against the same owned MongoDB 7 database.
  async function withControl(run: (controls: mongo.Collection<{ _id: string; epoch: string; state: unknown }>) => Promise<void>) {
    if (!owned || db.databaseName !== database) throw new Error("Unowned test database");
    const controls = db.collection<{ _id: string; epoch: string; state: unknown }>(SettlementControl.collection.name);
    const read = vi.spyOn(SettlementControl.collection, "findOne").mockImplementation(async (filter, options) =>
      controls.findOne(filter as mongo.Filter<{ _id: string; epoch: string; state: unknown }>,
        { maxTimeMS: options?.maxTimeMS, readPreference: "primary" }));
    vi.stubEnv("SETTLEMENT_CONTROL_MODE", "guarded");
    vi.stubEnv("SETTLEMENT_CONTROL_EPOCH", "c2-epoch");
    try {
      await run(controls);
    } finally {
      read.mockRestore();
      vi.unstubAllEnvs();
      await controls.deleteOne({ _id: "marketplace" });
    }
  }

  it("reads persisted C2 controls and fails closed on missing, stale or malformed evidence", async () => {
    await withControl(async controls => {
      expect(await admitsLegacyWrite()).toBe(false);
      expect(await controls.countDocuments()).toBe(0);
      await controls.insertOne({ _id: "marketplace", epoch: "c2-epoch", state: "disabled" });
      expect(await admitsLegacyWrite()).toBe(true);
      for (const state of ["draining", "frozen", "active", ["disabled"]]) {
        await controls.updateOne({ _id: "marketplace" }, { $set: { state } });
        expect(await admitsLegacyWrite()).toBe(false);
        expect(await admitsLegacyWrite(true)).toBe(state === "draining" || state === "frozen");
      }
      await controls.updateOne({ _id: "marketplace" }, { $set: { state: "frozen", epoch: "stale" } });
      expect(await settlementControl()).toEqual({ state: "invalid" });
      expect(await admitsLegacyWrite(true)).toBe(false);
      expect(await controls.countDocuments()).toBe(1);
    });
  });

  it("includes unlinked financial records in the frozen aggregate without writing", async () => {
    await withControl(async controls => {
      await controls.insertOne({ _id: "marketplace", epoch: "c2-epoch", state: "frozen" });
      const now = new Date();
      const supplier = new Types.ObjectId();
      const ledger = db.collection("transactions");
      await ledger.insertOne({ supplier, type: "payout", status: "pending", amount: -40,
        legacyPayoutDecision: "approve", createdAt: now, updatedAt: now });
      const before = await ledger.find().toArray();
      const report = await financialPreflight(db, now);
      expect(report).toMatchObject({ status: "held", counts: { wallets: 0, pending: 1 },
        totals: { pending: 40, candidatePayable: null }, held: { payoutClaims: 1 }, orphaned: { ledger: 1 } });
      expect(JSON.stringify(report)).not.toContain(String(supplier));
      expect(await ledger.find().toArray()).toEqual(before);
      expect(await ledger.countDocuments(core.legacyLedgerOnly)).toBe(0);
      expect(await financialPreflight(db, new Date(now.getTime() - 1))).toEqual({
        status: "incomplete", reason: "coverage_or_cutoff",
      });
      await ledger.deleteOne({ supplier });
    });
  });

  it("reconciles one frozen wallet at a time without changing any durable records", async () => {
    await withControl(async controls => {
      await controls.insertOne({ _id: "marketplace", epoch: "c2-epoch", state: "frozen" });
      const after = "ffffffffffffffffffffff00";
      const supplier = new Types.ObjectId("ffffffffffffffffffffff01");
      const marked = new Types.ObjectId("ffffffffffffffffffffff02");
      const user = new Types.ObjectId();
      const order = new Types.ObjectId();
      const suborder = new Types.ObjectId();
      const updatedAt = new Date("2025-01-01T00:00:00Z");
      const cutoff = new Date("2025-02-01T00:00:00Z");
      const item = { product: new Types.ObjectId(), variantId: null, quantity: 2, supplierPrice: 10 };
      await db.collection("suppliers").insertMany([
        { _id: supplier, user, balance: 120, pendingReserve: 40, isActive: true, updatedAt },
        { _id: marked, user: new Types.ObjectId(), balance: 100, pendingReserve: 0, isActive: true, updatedAt,
          settlement: { version: core.VERSION, opening: { id: "opening", balance: 100, reserve: 0, revision: 0 },
            revision: 0, reservations: {}, receipt: { operation: "private-token" } } },
      ]);
      await db.collection("users").insertOne({ _id: user, supplier, isActive: true, role: "supplier", updatedAt });
      await db.collection("orders").insertOne({
        _id: order, updatedAt, status: "processing", totalAmount: 50, stockRestored: false,
        payment: { status: "paid", method: "zarinpal", authority: "private-authority", refId: "123", paidAt: updatedAt },
        items: [{ ...item, supplier, price: 25, saleSourcing: "consignment", fifoUnitCost: null }],
      });
      await db.collection("supplierorders").insertOne({ _id: suborder, supplier, order, items: [item],
        status: "delivered", deliveredAt: updatedAt, updatedAt, amountOwed: 20, isPaidOut: false });
      const ledger = db.collection("transactions");
      const credit = { supplier, type: "order_credit", amount: 20, relatedOrder: suborder,
        balanceAfter: 120, status: "pending", createdAt: updatedAt, updatedAt };
      await ledger.insertMany([{ ...credit }, { supplier, type: "payout", amount: -40, status: "pending",
        balanceAfter: 120, createdAt: updatedAt, updatedAt }]);
      const evidence = async () => {
        const names = (await db.listCollections().toArray()).map(row => row.name).sort();
        return Promise.all(names.map(async name => [name, await db.collection(name).find().sort({ _id: 1 }).toArray()]));
      };
      const before = await evidence();
      const first = await reconciliationPage(db, after, cutoff);
      expect(first).toMatchObject({ supplier: String(supplier), next: String(supplier), epoch: "c2-epoch",
        status: "held", discrepancies: ["opening_unverified"], counts: { obligations: 1, credits: 1, pending: 1 } });
      const second = await reconciliationPage(db, String(supplier), cutoff);
      expect(second).toMatchObject({ supplier: String(marked), next: null, status: "held",
        discrepancies: expect.arrayContaining(["protocol_marker_review", "outstanding_operation"]) });
      expect(JSON.stringify([first, second])).not.toContain("private-");
      expect(await evidence()).toEqual(before);
      expect(await db.collection("suppliers").findOne({ _id: marked, ...core.legacyWalletOnly })).toBeNull();
      expect(await db.collection("suppliers").findOne({ _id: supplier, ...core.legacyWalletOnly })).not.toBeNull();
      expect(await db.collection("orders").findOne({ _id: order, ...legacyOrderOnly })).not.toBeNull();
      expect(await ledger.countDocuments({ supplier, ...core.legacyLedgerOnly })).toBe(2);
      expect(await reconciliationPage(db, after, new Date("2024-01-01"))).toMatchObject({ status: "incomplete" });
      await ledger.insertOne({ ...credit, supplier: marked, settlementKey: "mixed-credit" });
      expect(await ledger.countDocuments({ supplier: marked, ...core.legacyLedgerOnly })).toBe(0);
      await db.collection("suppliers").updateOne({ _id: supplier }, { $set: { pendingReserve: 41 } });
      expect(await reconciliationPage(db, after, cutoff)).toMatchObject({ status: "held",
        discrepancies: expect.arrayContaining(["unmatched_or_duplicate_credit", "reserve_mismatch", "protocol_marker_review"]) });
      await ledger.insertMany(Array.from({ length: 100 }, () => ({ ...credit })));
      expect(await reconciliationPage(db, after, cutoff)).toMatchObject({ status: "incomplete" });
      const changed = await evidence();
      expect(await reconciliationPage(db, after, cutoff)).toMatchObject({ status: "incomplete" });
      expect(await evidence()).toEqual(changed);
      await db.collection("orders").updateOne({ _id: order }, { $set: { settlement: null } });
      expect(await db.collection("orders").findOne({ _id: order, ...legacyOrderOnly })).toBeNull();
      await controls.updateOne({ _id: "marketplace" }, { $set: { epoch: "changed" } });
      expect(await reconciliationPage(db, after, cutoff)).toEqual({ status: "incomplete", reason: "freeze_required" });
    });
  });

  async function seed(kind: Command["kind"]) {
    const f = fixtures(core);
    await store.insert("suppliers", f.supplier);
    await store.insert("users", f.admin);
    await store.insert("orders", f.parent);
    await store.insert("supplierorders", f.group);
    if (kind === "approve" || kind === "reject") await core.settle(store, f.reserve);
    return f;
  }

  async function seedService() {
    const f = fixtures(core);
    const user = new Types.ObjectId();
    const session = { id: String(user), role: "supplier" as const };
    const admin = { id: String(f.admin._id), role: "admin" as const };
    const service = core.isolatedSettlement(db, "isolated-test");
    const lifecycle = isolatedOrderLifecycle(db);
    await store.insert("suppliers", { ...f.supplier, user });
    await store.insert("users", f.admin);
    await store.insert("users", { _id: user, supplier: f.supplier._id, role: "supplier", isActive: true });
    const sale = async (amount: number, method: "manual" | "zarinpal" = "manual") => {
      const order = String(new Types.ObjectId());
      const manifest = await lifecycle.persist({
        order, customer: String(new Types.ObjectId()), method, totalAmount: 100, couponAmount: 0,
        ...(method === "zarinpal" ? { authority: "synthetic-authority" } : {}),
        reservations: [{ product: { _id: new Types.ObjectId(), supplier: f.supplier._id,
          name: "Synthetic", sourcing: "consignment", hasVariants: false, price: 100, supplierPrice: amount },
          quantity: 1, pricedAt: new Date() }],
      });
      const suborder = manifest.groups[0];
      await service.transition(session, suborder, "confirmed");
      await service.transition(session, suborder, "shipped");
      const pay = () => lifecycle.confirmManual({ order, actor: admin, reference: "receipt-" + order, amount: 100 });
      const deliver = { kind: "deliver" as const, session, suborder };
      return { order, suborder, pay, deliver };
    };
    const wallet = () => db.collection("suppliers").findOne({ _id: f.supplier._id });
    const request = String(new Types.ObjectId());
    const reserve = { kind: "requestPayout" as const, session, input: { request, amount: 40 } };
    const decide = (action: "approve" | "reject") => ({ kind: "decidePayout" as const, session: admin,
      input: { request, action, reason: "Synthetic review" } });
    return { f, service, lifecycle, session, admin, sale, wallet, reserve, decide };
  }

  it.each(["kill", "lost acknowledgement"])("recovers a gateway payment before dispatch after %s", async mode => {
    const s = await seedService();
    const sale = await s.sale(20, "zarinpal");
    expect(await s.service.transition(s.session, sale.suborder, "delivered")).toEqual({ state: "awaiting-payment" });
    const gateway = { kind: "gateway" as const, order: sale.order, authority: "synthetic-authority" };
    if (mode === "kill") {
      const job = worker(gateway, "after:2");
      try {
        expect(await job.message).toMatchObject({ stage: "after", index: 2, collection: "orders", pid: job.child.pid });
        expect(job.child.kill("SIGKILL")).toBe(true);
        expect((await job.exited).signal).toBe("SIGKILL");
      } finally {
        await stopWorkers([job]);
      }
    } else {
      expect(await finish(gateway, 2)).toMatchObject({ error: "lost acknowledgement" });
    }
    const parent = await db.collection("orders").findOne({ _id: new Types.ObjectId(sale.order) });
    expect(parent?.payment).toMatchObject({ status: "paid", refId: "456" });
    expect(parent?.settlement.paymentProof).toMatchObject({
      amount: 100, currency: "IRT", authority: gateway.authority, reference: "456",
      verificationClaim: expect.stringMatching(/^verify-/), paidAt: parent?.payment.paidAt,
    });
    expect(parent?.payment.retryToken).toBeUndefined();
    expect((await s.wallet())?.balance).toBe(100);
    expect(await db.collection("settlementoperations").countDocuments({ supplier: s.f.supplier._id })).toBe(0);
    const recovered = await finish({ kind: "recover", order: sale.order });
    expect(recovered.result).toMatchObject([{ state: "credited", receipt: { balance: 120, revision: 1 } }]);
    expect(await finish(gateway)).toMatchObject({ result: recovered.result, writes: 0 });
    expect(await db.collection("transactions").countDocuments({ supplier: s.f.supplier._id })).toBe(1);
    expect((await s.wallet())?.balance).toBe(120);
  }, 30000);

  it.each(["cancel", "refund"] as const)("blocks %s while a recovery worker holds the exact seller claim", async action => {
    const s = await seedService();
    const sale = await s.sale(20);
    await s.service.transition(s.session, sale.suborder, "delivered");
    await sale.pay();
    const command = { kind: "recover" as const, order: sale.order };
    const job = worker(command, "after:2");
    try {
      expect(await job.message).toMatchObject({ stage: "after", index: 2, collection: "orders" });
      const parent = await db.collection("orders").findOne({ _id: new Types.ObjectId(sale.order) });
      expect(parent?.settlement.claims).toEqual({ [sale.suborder]: "credit:" + sale.suborder });
      expect(await finish({ kind: "conflict", action, order: sale.order })).toMatchObject({
        name: "SettlementHold", error: "financial review required",
      });
      expect((await s.wallet())?.balance).toBe(100);
    } finally {
      await stopWorkers([job]);
    }
    expect(await finish(command)).toMatchObject({ result: [{ state: "credited" }] });
    expect((await s.wallet())?.balance).toBe(120);
    expect(await db.collection("transactions").countDocuments({ supplier: s.f.supplier._id })).toBe(1);
  }, 30000);

  it.each(["approve", "reject"] as const)("replays both event orders and the pooled %s through real schemas", async action => {
    const s = await seedService();
    const first = await s.sale(20);
    const second = await s.sale(30);
    await first.pay();
    await s.service.transition(s.session, first.suborder, "delivered");
    expect(await s.service.transition(s.session, second.suborder, "delivered")).toEqual({ state: "awaiting-payment" });
    expect((await s.wallet())?.balance).toBe(120);
    await second.pay();
    await s.service.onPaid(s.admin, second.order);
    await s.service.onPaid(s.admin, second.order);
    await s.service.transition(s.session, first.suborder, "delivered");
    const pending = await s.service.requestPayout(s.session, s.reserve.input);
    expect(pending).toMatchObject({ state: "pending", receipt: { balance: 150, reserve: 40, revision: 3 } });
    expect(await s.service.requestPayout(s.session, s.reserve.input)).toEqual(pending);
    const before = await s.wallet();
    expect(before?.balance - before?.pendingReserve).toBe(110);
    const review = s.decide(action);
    const result = await s.service.decidePayout(s.admin, review.input);
    expect(await s.service.decidePayout(s.admin, review.input)).toEqual(result);
    expect(await s.service.requestPayout(s.session, s.reserve.input)).toEqual(result);
    const balance = action === "approve" ? 110 : 150;
    const after = await s.wallet();
    expect(after).toMatchObject({ balance, pendingReserve: 0, settlement: { revision: 4, reservations: {} } });
    expect(after?.settlement.receipt).toBeUndefined();
    const ledger = await db.collection("transactions").find({ supplier: s.f.supplier._id }).sort({ walletRevision: 1 }).toArray();
    expect(ledger.map(tx => tx.balanceAfter)).toEqual([120, 150, balance]);
    expect(ledger[2]).toMatchObject({ reviewedBy: s.f.admin._id, settlementReason: review.input.reason,
      status: action === "approve" ? "approved" : "rejected", settlementState: "final", amount: -40 });
    const operations = await db.collection("settlementoperations").find({ supplier: s.f.supplier._id }).toArray();
    expect(operations).toHaveLength(4);
    expect(operations.every(row => row.phase === "complete")).toBe(true);
    for (const { order, suborder } of [first, second]) {
      const parent = await db.collection("orders").findOne({ _id: new Types.ObjectId(order) });
      expect(parent?.settlement.credited).toEqual({ [suborder]: "credit:" + suborder });
      expect(parent?.settlement.fence).toBeUndefined();
      await expect(s.lifecycle.claimConflict(order, "refund")).rejects.toThrow("financial review");
    }
  });

  it.each(["before", "after", "lost acknowledgement"])("recovers a delivery interrupted %s the real write", async mode => {
    const s = await seedService();
    const sale = await s.sale(20);
    await sale.pay();
    if (mode === "lost acknowledgement") {
      expect((await finish(sale.deliver, 1)).error).toBe("lost acknowledgement");
    } else {
      const job = worker(sale.deliver, mode + ":1");
      try {
        expect(await job.message).toMatchObject({ stage: mode, index: 1, collection: "supplierorders", pid: job.child.pid });
        expect(job.child.kill("SIGKILL")).toBe(true);
        expect((await job.exited).signal).toBe("SIGKILL");
      } finally {
        await stopWorkers([job]);
      }
    }
    const group = await db.collection("supplierorders").findOne({ _id: new Types.ObjectId(sale.suborder) });
    expect(group?.status).toBe(mode === "before" ? "shipped" : "delivered");
    expect((await s.wallet())?.balance).toBe(100);
    expect(await db.collection("settlementoperations").countDocuments({ supplier: s.f.supplier._id })).toBe(0);
    const resumed = await finish(sale.deliver);
    expect(resumed.result).toMatchObject({ state: "credited", receipt: { balance: 120, revision: 1 } });
    expect((await finish(sale.deliver)).result).toEqual(resumed.result);
    expect(await db.collection("transactions").countDocuments({ supplier: s.f.supplier._id })).toBe(1);
    expect((await s.wallet())?.settlement.receipt).toBeUndefined();
  });

  it("serializes concurrent synthetic delivery, reserve and opposing decisions at actual write barriers", async () => {
    const s = await seedService();
    const a = await s.sale(20);
    const b = await s.sale(30);
    await a.pay();
    await b.pay();
    const jobs = [worker(a.deliver, "before:4"), worker(b.deliver, "before:4"), worker(s.reserve, "before:2")];
    try {
      const arrivals = await Promise.all(jobs.map(job => job.message));
      expect(new Set(arrivals.map(value => value.pid)).size).toBe(3);
      expect(arrivals.every(value => value.collection === "suppliers" && value.stage === "before")).toBe(true);
      const results = jobs.map(job => job.next());
      jobs.forEach(job => job.child.send("continue"));
      expect((await Promise.all(results)).filter(value => value.result)).toHaveLength(1);
    } finally {
      await stopWorkers(jobs);
    }
    for (const command of [a.deliver, b.deliver, s.reserve]) {
      expect((await finish(command)).error).toBeUndefined();
    }
    expect(await s.wallet()).toMatchObject({ balance: 150, pendingReserve: 40, settlement: { revision: 3 } });
    const decisions = [s.decide("approve"), s.decide("reject")];
    const reviewers = decisions.map(command => worker(command, "before:1"));
    try {
      const arrivals = await Promise.all(reviewers.map(job => job.message));
      expect(new Set(arrivals.map(value => value.pid)).size).toBe(2);
      expect(arrivals.every(value => value.collection === "settlementoperations")).toBe(true);
      const results = reviewers.map(job => job.next());
      reviewers.forEach(job => job.child.send("continue"));
      const outcomes = await Promise.all(results);
      expect(outcomes.filter(value => value.result)).toHaveLength(1);
      const winner = outcomes.findIndex(value => value.result);
      expect((await finish(decisions[winner])).result).toEqual(outcomes[winner].result);
      expect((await finish(decisions[1 - winner])).error).toBeTruthy();
      expect(await s.wallet()).toMatchObject({ balance: winner === 0 ? 110 : 150,
        pendingReserve: 0, settlement: { revision: 4, reservations: {} } });
      expect(await db.collection("transactions").countDocuments({ supplier: s.f.supplier._id })).toBe(3);
    } finally {
      await stopWorkers(reviewers);
    }
  }, 60000);

  async function assertFinal(f: Fixture, kind: Command["kind"]) {
    const balance = { credit: 120, reserve: 100, approve: 60, reject: 100 }[kind];
    const pendingReserve = kind === "reserve" ? 40 : 0;
    const supplier = await db.collection("suppliers").findOne({ _id: f.supplier._id });
    expect(supplier).toMatchObject({ balance, pendingReserve });
    expect(supplier?.settlement.receipt).toBeUndefined();
    expect(supplier?.settlement.revision).toBe(kind === "approve" || kind === "reject" ? 2 : 1);
    const ledger = await db.collection("transactions").find({ supplier: f.supplier._id }).toArray();
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      balanceAfter: balance, settlementState: "final",
      status: kind === "reserve" ? "pending" : kind === "reject" ? "rejected" : "approved",
    });
    const operations = await db.collection("settlementoperations").find({ supplier: f.supplier._id }).toArray();
    expect(operations).toHaveLength(kind === "approve" || kind === "reject" ? 2 : 1);
    expect(operations.every(row => row.phase === "complete")).toBe(true);
    if (kind === "credit") {
      const parent = await db.collection("orders").findOne({ _id: f.parent._id });
      expect(parent?.settlement.fence).toBeUndefined();
      expect(parent?.settlement.credited[f.credit.suborder]).toBe("credit:" + f.credit.suborder);
    }
  }

  it("persists an incomplete sale, resumes its exact groups and binds manual proof once", async () => {
    const lifecycle = isolatedOrderLifecycle(db);
    const f = fixtures(core);
    const order = String(f.parent._id);
    const reservations = [
      { product: { _id: new Types.ObjectId(), supplier: f.supplier._id, name: "Consignment",
        sourcing: "consignment", hasVariants: false, price: 100, supplierPrice: 10 },
        quantity: 2, pricedAt: new Date() },
      { product: { _id: new Types.ObjectId(), supplier: f.supplier._id, name: "Owned",
        sourcing: "purchased", hasVariants: false, price: 30, supplierPrice: 40 },
        quantity: 1, pricedAt: new Date(), fifo: { consumedCost: 0, fifoUnitCost: 0 } },
    ];
    const sale = { order, customer: String(new Types.ObjectId()), reservations,
      method: "manual" as const, totalAmount: 220, couponAmount: 10 };
    const manual = { order, amount: 220, reference: "manual-test",
      actor: { id: String(f.admin._id), role: "admin" } };
    await store.insert("users", f.admin);
    await store.insert("suppliers", f.supplier);
    const orders = db.collection("orders");
    const groups = db.collection("supplierorders");
    const original = db.collection.bind(db);
    const groupCollection = groups as unknown as mongo.Collection;
    const insert = groupCollection.insertOne.bind(groupCollection);
    const intercept = vi.spyOn(groupCollection, "insertOne").mockImplementationOnce(async (row, options) => {
      await insert(row, options);
      throw new Error("lost group acknowledgement");
    });
    const collection = vi.spyOn(db, "collection").mockImplementation(
      ((name: string) => name === "supplierorders" ? groupCollection : original(name)) as typeof db.collection
    );
    try {
      await expect(lifecycle.persist(sale)).rejects.toThrow("lost group acknowledgement");
    } finally {
      collection.mockRestore();
      intercept.mockRestore();
    }
    const partial = await orders.findOne({ _id: f.parent._id });
    expect(partial?.settlement.saleHash).toBeUndefined();
    expect(partial?.settlement.credited).toEqual({});
    expect(await orders.findOne({ _id: f.parent._id, ...legacyOrderOnly })).toBeNull();
    await expect(lifecycle.confirmManual(manual)).rejects.toThrow("unsealed");
    const manifest = await lifecycle.persist(sale);
    expect(manifest.groups).toEqual(partial?.settlement.groups);
    expect(await groups.countDocuments({ order: f.parent._id })).toBe(1);
    const group = await groups.findOne({ order: f.parent._id });
    expect(group).toMatchObject({ amountOwed: 20, settlementManifest: manifest.saleHash });
    const paid = await Promise.allSettled([lifecycle.confirmManual(manual), lifecycle.confirmManual(manual)]);
    expect(paid.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const parent = await orders.findOne({ _id: f.parent._id });
    expect(parent?.settlement.paymentProof.paidAt).toEqual(parent?.payment.paidAt);
    expect(Order.hydrate(parent).get("settlement.credited")).toBeInstanceOf(Map);
    expect(parent?.items[1]).toMatchObject({ fifoConsumedCost: 0, fifoUnitCost: 0 });
    await groups.updateOne({ _id: group!._id }, { $set: { status: "delivered", deliveredAt: new Date() } });
    const credit: Command = { kind: "credit", order, supplier: String(f.supplier._id),
      suborder: String(group!._id), amount: 20 };
    await core.settle(store, credit);
    await expect(lifecycle.claimConflict(order, "refund")).rejects.toThrow("financial review");
    expect((await orders.findOne({ _id: f.parent._id }))?.payment.status).toBe("paid");
    expect((await db.collection("suppliers").findOne({ _id: f.supplier._id }))?.balance).toBe(120);
  });

  it("preserves the verification token until the exact gateway proof wins", async () => {
    const lifecycle = isolatedOrderLifecycle(db);
    const order = String(new Types.ObjectId());
    const authority = "synthetic-authority";
    await lifecycle.persist({
      order, customer: String(new Types.ObjectId()), method: "zarinpal", authority,
      totalAmount: 50, couponAmount: 0,
      reservations: [{ product: { _id: new Types.ObjectId(), supplier: new Types.ObjectId(),
        name: "Synthetic", sourcing: "consignment", price: 50, supplierPrice: 20, hasVariants: false },
        quantity: 1, pricedAt: new Date() }],
    });
    const token = "verify-" + new Types.ObjectId();
    const filter = { _id: new Types.ObjectId(order), "payment.status": "pending", "payment.authority": authority };
    const orders = db.collection("orders");
    expect((await orders.updateOne(filter, { $set: { "payment.retryToken": token } })).matchedCount).toBe(1);
    const input = { order, amount: 50, authority, token, result: { outcome: "paid" as const, refId: 456 } };
    await expect(lifecycle.confirmGateway({ ...input, result: { outcome: "unknown" } })).rejects.toThrow();
    await expect(lifecycle.confirmGateway({ ...input, token: "verify-stale" })).rejects.toThrow();
    expect((await orders.findOne(filter))?.payment.retryToken).toBe(token);
    await lifecycle.confirmGateway(input);
    const paid = await orders.findOne({ _id: filter._id });
    expect(paid?.payment).toMatchObject({ status: "paid", refId: "456" });
    expect(paid?.payment.retryToken).toBeUndefined();
    expect(paid?.settlement.paymentProof).toMatchObject({ amount: 50, authority, reference: "456", paidAt: paid?.payment.paidAt });
    await expect(lifecycle.confirmGateway(input)).rejects.toThrow();
    await lifecycle.claimConflict(order, "refund");
    expect((await orders.findOne({ _id: filter._id }))?.payment.status).toBe("refunded");
  });

  it("requires a paid parent, an authorized manual confirmation and a complete sale", async () => {
    const f = await seed("credit");
    const orders = db.collection("orders");
    for (const status of ["pending", "failed", "canceled", "refunded", "unknown"]) {
      await orders.updateOne({ _id: f.parent._id }, { $set: { "payment.status": status } });
      await expect(core.settle(store, f.credit)).rejects.toThrow();
    }
    await orders.updateOne({ _id: f.parent._id }, { $set: {
      "payment.status": "paid", "payment.method": "manual", "settlement.paymentProof.role": "admin",
    } });
    await expect(core.settle(store, f.credit)).rejects.toThrow();
    await orders.updateOne({ _id: f.parent._id }, { $set: { "settlement.paymentProof.admin": f.admin._id } });
    await db.collection("supplierorders").updateOne({ _id: f.group._id }, { $set: { status: "shipped" } });
    await expect(core.settle(store, f.credit)).rejects.toThrow();
    expect(await db.collection("transactions").countDocuments({ supplier: f.supplier._id })).toBe(0);
    await db.collection("supplierorders").updateOne({ _id: f.group._id }, { $set: { status: "delivered" } });
    await core.settle(store, f.credit);
    await assertFinal(f, "credit");
  });

  it("excludes a refund during credit and after the permanent marker", async () => {
    const f = await seed("credit");
    const refund = () => store.change("orders", core.cancellationFence(f.credit.order),
      { $set: { "payment.status": "refunded" } });
    const job = worker(f.credit, "after:2");
    try {
      expect(await job.message).toMatchObject({ stage: "after", collection: "orders", index: 2 });
      expect(await refund()).toBe(false);
      const done = job.next();
      job.child.send("continue");
      expect((await done).error).toBeUndefined();
      expect(await refund()).toBe(false);
      await assertFinal(f, "credit");
    } finally {
      await stopWorkers([job]);
    }
  });

  it.each(["credit", "reserve", "approve", "reject"] as const)(
    "recovers %s after termination and lost acknowledgement at every write", async kind => {
      const baseline = await seed(kind);
      const completed = await finish(baseline[kind]);
      expect(completed.error).toBeUndefined();
      expect(completed.writes).toBeGreaterThan(5);
      await assertFinal(baseline, kind);
      for (let index = 1; index <= completed.writes!; index++) {
        const f = await seed(kind);
        const job = worker(f[kind], "after:" + index);
        try {
          const reached = await job.message;
          expect(reached).toMatchObject({ stage: "after", index, pid: job.child.pid });
          expect(job.child.kill("SIGKILL")).toBe(true);
          expect((await job.exited).signal).toBe("SIGKILL");
          const wallet = await db.collection("suppliers").findOne({ _id: f.supplier._id });
          const operation = await db.collection("settlementoperations").findOne({
            supplier: f.supplier._id, kind,
          });
          expect(operation).toBeTruthy();
          if (wallet?.settlement.receipt) {
            expect(wallet.settlement.receipt).toMatchObject({
              operation: operation!._id, revision: wallet.settlement.revision,
              balance: wallet.balance, reserve: wallet.pendingReserve,
            });
          }
          if (operation?.phase === "complete") {
            const ledger = await db.collection("transactions").findOne({ supplier: f.supplier._id });
            expect(ledger).toMatchObject({ settlementState: "final", balanceAfter: wallet?.balance });
          }
        } finally {
          await stopWorkers([job]);
        }
        const replay = await finish(f[kind]);
        expect(replay.error).toBeUndefined();
        expect((await finish(f[kind])).result).toEqual(replay.result);
        await assertFinal(f, kind);

        const lost = await seed(kind);
        expect((await finish(lost[kind], index)).error).toBe("lost acknowledgement");
        await core.settle(store, lost[kind]);
        await assertFinal(lost, kind);
      }
    }, 180000
  );

  it("fences competing independent workers at the same write boundary", async () => {
    for (const kind of ["credit", "reserve", "approve"] as const) {
      const f = await seed(kind);
      const commands = [f[kind], kind === "approve" ? f.reject : f[kind]];
      const jobs = commands.map(command => worker(command, "before:1"));
      try {
        const arrivals = await Promise.all(jobs.map(job => job.message));
        expect(new Set(arrivals.map(value => value.pid)).size).toBe(2);
        for (const arrival of arrivals) {
          expect(arrival).toMatchObject({ stage: "before", index: 1, collection: "settlementoperations" });
        }
        const results = jobs.map(job => job.next());
        jobs.forEach(job => job.child.send("continue"));
        const outcomes = await Promise.all(results);
        expect(outcomes.some(value => value.result)).toBe(true);
        const winner = outcomes.findIndex(value => value.result);
        await core.settle(store, commands[winner]);
        if (kind === "approve") await expect(core.settle(store, commands[1 - winner])).rejects.toThrow();
        await assertFinal(f, commands[winner].kind);
      } finally {
        await stopWorkers(jobs);
      }
    }
  });

  it("serializes distinct credits and an approval at a common wallet revision", async () => {
    const f = await seed("approve");
    const other = fixtures(core, 30);
    other.parent.items.forEach(item => { item.supplier = f.supplier._id; });
    other.group.supplier = f.supplier._id;
    Object.assign(other.parent.settlement, core.sealSale(other.parent, [other.group]));
    await store.insert("orders", other.parent);
    await store.insert("supplierorders", other.group);
    const commands = [f.credit, { ...other.credit, supplier: f.credit.supplier }, f.approve];
    const jobs = commands.map(command => worker(command, command.kind === "credit" ? "before:3" : "before:2"));
    try {
      const arrivals = await Promise.all(jobs.map(job => job.message));
      expect(new Set(arrivals.map(value => value.pid)).size).toBe(3);
      expect(arrivals.every(value => value.collection === "suppliers")).toBe(true);
      const results = jobs.map(job => job.next());
      jobs.forEach(job => job.child.send("continue"));
      const outcomes = await Promise.all(results);
      expect(outcomes.filter(value => value.result)).toHaveLength(1);
      for (const command of commands) await core.settle(store, command);
      const wallet = await db.collection("suppliers").findOne({ _id: f.supplier._id });
      expect(wallet).toMatchObject({ balance: 110, pendingReserve: 0, settlement: { revision: 4 } });
      expect(await db.collection("transactions").countDocuments({ supplier: f.supplier._id })).toBe(3);
    } finally {
      await stopWorkers(jobs);
    }
  });
});
