import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mongo, Types } from "mongoose";
import { checkoutAttempts, withIsolatedCheckout } from "@/lib/checkout-attempt";
import CheckoutAttempt from "@/models/CheckoutAttempt";
import { EXTERNAL_MONGOD, INTEGRATION_ENABLED, loopbackUri, newTestDatabaseName } from "./mongo-harness";

// CI uses Node 20. Load the production helper and model with the same
// in-memory TypeScript compilation as the settlement worker, no app boot.
const script = String.raw`
const { mongo, Types } = require("mongoose");
const ts = require("typescript");
const { readFileSync } = require("node:fs");
const { core } = require("./tests/integration/supplier-settlement-worker.cjs").loadModules(false);
function compile(file, imports) {
  const js = ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
  }).outputText;
  const out = {};
  new Function("exports", "require", js)(out, name => {
    if (Object.hasOwn(imports, name)) return imports[name];
    if (["mongoose", "node:crypto", "node:async_hooks"].includes(name)) return require(name);
    throw new Error("Unexpected dependency");
  });
  return out;
}
const model = compile("src/models/CheckoutAttempt.js", {});
const api = compile("src/lib/checkout-attempt.ts", { "@/models/CheckoutAttempt": model, "./supplier-settlement": core });
process.once("message", async ({ database, key, customer, body, seller, pause }) => {
  if (!/^it_checkout_[a-z0-9]+$/.test(database) || process.env.NODE_ENV !== "test") throw new Error("Unsafe database");
  const client = new mongo.MongoClient("mongodb://127.0.0.1:27018/" + database,
    { directConnection: true, serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const db = client.db();
  const barrier = async stage => {
    if (pause !== stage) return;
    process.send(stage);
    await new Promise(resolve => process.once("message", resolve));
  };
  try {
    await api.withIsolatedCheckout(db, async () => {
      const store = api.checkoutAttempts();
      const go = new Promise(resolve => process.once("message", resolve));
      process.send("ready");
      await go;
      const result = await store.admit(key, customer, body, new Map([[body.items[0].id, seller]]));
      if (result.status !== "winner") return process.send(result.status);
      await barrier("claimed");
      const claim = result.claim;
      // Synthetic effect counters prove the losing worker never reaches
      // reservation or coupon consumption. No external service is called.
      await db.collection("effects").updateOne({ key }, { $inc: { reserved: 1, coupons: 1 } }, { upsert: true });
      await db.collection("orders").insertOne({
        _id: claim.order, customer: claim.customer, checkoutAttempt: claim.intent,
        totalAmount: 200, status: "pending_payment", stockRestored: false,
        payment: { method: "manual", status: "pending", authority: "", retryToken: claim.owner },
      });
      await barrier("order");
      const completed = await store.complete(key, claim, 200);
      await barrier("committed");
      process.send(completed.status);
    });
  } finally {
    await client.close();
    process.disconnect();
  }
});
`;

const database = newTestDatabaseName("checkout");
const customer = String(new Types.ObjectId());
const product = String(new Types.ObjectId());
const body = {
  items: [{ id: product, price: 100, quantity: 2 }],
  shippingAddress: { fullName: "Synthetic", phone: "000", address: "Synthetic" },
  couponCode: "TEST",
};
const seller = { supplier: String(new Types.ObjectId()), sourcing: "consignment" as const };

function worker(key: string, pause?: string) {
  const child = spawn(process.execPath, ["-e", script], {
    cwd: process.cwd(), env: { NODE_ENV: "test" }, stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  child.stderr?.resume();
  const exited = new Promise<number | null>(resolve => child.once("close", resolve));
  const next = () => new Promise<unknown>((resolve, reject) => {
    const cleanup = () => {
      child.off("exit", fail);
      child.off("error", fail);
      child.off("message", received);
    };
    const fail = () => { cleanup(); reject(new Error("Checkout worker exited before barrier")); };
    const received = (value: unknown) => { cleanup(); resolve(value); };
    child.once("exit", fail);
    child.once("error", fail);
    child.once("message", received);
  });
  const ready = next();
  const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
  void exited.then(() => clearTimeout(timer));
  child.send({ database, key, customer, body, seller, pause });
  const start = () => {
    const result = next();
    child.send("go");
    return result;
  };
  return { child, ready, start, exited };
}

describe.skipIf(!INTEGRATION_ENABLED || !EXTERNAL_MONGOD)("C3-A isolated checkout on MongoDB 7", () => {
  let client: mongo.MongoClient;
  let db: mongo.Db;
  let owned = false;
  beforeAll(async () => {
    client = new mongo.MongoClient(loopbackUri(database), { directConnection: true, serverSelectionTimeoutMS: 5000 });
    await client.connect();
    db = client.db();
    expect((await db.command({ buildInfo: 1 })).versionArray[0]).toBe(7);
    expect(await db.listCollections().toArray()).toHaveLength(0);
    withIsolatedCheckout(db, () => expect(checkoutAttempts()?.db).toBe(db));
    owned = true;
  });
  afterAll(async () => {
    try {
      if (owned && db.databaseName === database) await db.dropDatabase();
    } finally { await client?.close(); }
  });
  const replay = (key: string) => withIsolatedCheckout(db, () => checkoutAttempts()!.status(key, customer, body));

  it("allows exactly one independent worker to reserve and commit", async () => {
    const key = randomUUID();
    const jobs = [worker(key), worker(key)];
    try {
      expect(await Promise.all(jobs.map(job => job.ready))).toEqual(["ready", "ready"]);
      expect(jobs[0].child.pid).not.toBe(jobs[1].child.pid);
      const results = await Promise.all(jobs.map(job => job.start()));
      expect(results.every(result => result === "pending" || result === "committed")).toBe(true);
      expect(results.filter(result => result === "committed").length).toBeGreaterThanOrEqual(1);
      expect(await Promise.all(jobs.map(job => job.exited))).toEqual([0, 0]);
      expect(await db.collection("effects").findOne({ key })).toMatchObject({ reserved: 1, coupons: 1 });
      const result = await replay(key);
      expect(result.status).toBe("committed");
      if (result.status !== "committed") throw new Error("Missing receipt");
      expect(await db.collection("orders").countDocuments({ _id: new Types.ObjectId(result.orderId) })).toBe(1);
      expect(await withIsolatedCheckout(db, () => checkoutAttempts()!.status(key, String(new Types.ObjectId()), body)))
        .toEqual({ status: "conflict" });
      expect(await withIsolatedCheckout(db, () => checkoutAttempts()!.status(key, customer, { ...body, couponCode: "OTHER" })))
        .toEqual({ status: "conflict" });
    } finally {
      for (const job of jobs) if (job.child.exitCode === null) job.child.kill("SIGKILL");
      await Promise.all(jobs.map(job => job.exited));
    }
  });

  it.each(["claimed", "order", "committed"])("preserves evidence after terminating the worker at %s", async stage => {
    const key = randomUUID();
    const job = worker(key, stage);
    try {
      expect(await job.ready).toBe("ready");
      expect(await job.start()).toBe(stage);
      expect(job.child.kill("SIGKILL")).toBe(true);
      await job.exited;
      expect(job.child.signalCode).toBe("SIGKILL");
      const result = await replay(key);
      expect(result.status).toBe(stage === "committed" ? "committed" : "pending");
      expect(await withIsolatedCheckout(db, () => checkoutAttempts()!.admit(key, customer, body,
        new Map([[product, seller]])))).toEqual(result);
      expect(await db.collection("effects").countDocuments({ key })).toBe(stage === "claimed" ? 0 : 1);
      const claim = await db.collection<{ _id: string; order: Types.ObjectId; owner: string; state: string }>(
        CheckoutAttempt.collection.name,
      ).findOne({ _id: createHash("sha256").update(JSON.stringify(key)).digest("hex"), customer: new Types.ObjectId(customer) });
      expect(claim?.state).toBe(stage === "committed" ? "committed" : "claimed");
      const order = await db.collection("orders").findOne({ _id: claim!.order });
      if (stage === "claimed") expect(order).toBeNull();
      else expect(order?.payment.retryToken).toBe(stage === "order" ? claim?.owner : undefined);
    } finally {
      if (job.child.exitCode === null && !job.child.signalCode) job.child.kill("SIGKILL");
      await job.exited;
    }
  });
});
