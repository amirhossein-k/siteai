import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fork } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { mongo, Types } from "mongoose";
import * as core from "@/lib/supplier-settlement";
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
type Message = {
  stage?: string; index?: number; collection?: string; pid?: number;
  error?: string; name?: string; writes?: number; result?: unknown;
};

function worker(command: Command, barrier?: string, lostAck?: number) {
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

async function finish(command: Command, lostAck?: number) {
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

  async function seed(kind: Command["kind"]) {
    const f = fixtures(core);
    await store.insert("suppliers", f.supplier);
    await store.insert("users", f.admin);
    await store.insert("orders", f.parent);
    await store.insert("supplierorders", f.group);
    if (kind === "approve" || kind === "reject") await core.settle(store, f.reserve);
    return f;
  }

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
