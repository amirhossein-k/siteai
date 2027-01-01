import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import mongoose, { mongo, Types } from "mongoose";
import { checkoutAttempts, withIsolatedCheckout } from "@/lib/checkout-attempt";
import CheckoutAttempt from "@/models/CheckoutAttempt";
import CheckoutEffect from "@/models/CheckoutEffect";
import SupplierOrder from "@/models/SupplierOrder";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/checkout/route";
import { requestPayment } from "@/lib/zarinpal";
import { sendNewOrderNotification } from "@/lib/telegram";
import { fireOrderSmsEvent } from "@/lib/sms-order-events";
import { notifyOrderEvent } from "@/lib/notifications";
import { EXTERNAL_MONGOD, INTEGRATION_ENABLED, loopbackUri, newTestDatabaseName } from "./mongo-harness";

vi.mock("@/lib/auth-utils", () => ({ requireAuth: async () => ({ id: customer, role: "customer" }), unauthorized: vi.fn() }));
vi.mock("@/lib/dbConnect", () => ({ dbConnect: () => { throw Error("Unexpected default connection"); } }));
vi.mock("@/lib/zarinpal", () => ({ requestPayment: vi.fn() }));
vi.mock("@/lib/telegram", () => ({ sendNewOrderNotification: vi.fn(), sendAdminNewOrderNotification: vi.fn() }));
vi.mock("@/lib/notifications", () => ({ notifyOrderEvent: vi.fn() }));
vi.mock("@/lib/sms-order-events", () => ({ fireOrderSmsEvent: vi.fn(), buildSmsEventMarker: vi.fn() }));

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
const effects = compile("src/lib/checkout-effects.ts", {
  "@/models/CheckoutAttempt": model,
  "@/models/CheckoutEffect": compile("src/models/CheckoutEffect.js", {}),
  "./inventory-layers": compile("src/lib/inventory-layers.ts", {}),
  "./product-pricing": compile("src/lib/product-pricing.ts", {}),
  "./cart-limits": compile("src/lib/cart-limits.ts", {}),
  "./coupons": compile("src/lib/coupons.ts", {
    "@/models/Coupon": compile("src/models/Coupon.js", {}),
    "@/models/CouponUsage": compile("src/models/CouponUsage.js", {}),
    "@/models/Order": compile("src/models/Order.js", {}),
    "@/lib/sanitize": compile("src/lib/sanitize.ts", {}),
  }),
  "./checkout-attempt": { checkoutAttempts: () => api.checkoutAttempts() },
});
const api = compile("src/lib/checkout-attempt.ts", {
  "@/models/CheckoutAttempt": model, "./supplier-settlement": core, "./checkout-effects": effects,
});
process.once("message", async ({ database, key, customer, body, seller, pause }) => {
  if (!/^it_checkout_[a-z0-9]+$/.test(database) || process.env.NODE_ENV !== "test") throw new Error("Unsafe database");
  const client = new mongo.MongoClient("mongodb://127.0.0.1:27018/" + database,
    { directConnection: true, serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const db = client.db();
  if ((await db.command({ buildInfo: 1 })).versionArray[0] !== 7) throw Error("MongoDB 7 required");
  let inFlight = 0;
  const barrier = async stage => {
    if (pause !== stage) return;
    process.send({ stage, drained: inFlight === 0 });
    await new Promise(resolve => process.once("message", resolve));
  };
  try {
    const native = db.collection.bind(db);
    db.collection = name => {
      const collection = native(name);
      for (const method of ["insertOne", "updateOne"]) {
        const original = collection[method].bind(collection);
        collection[method] = async (...args) => {
          const stage = name + "." + (method === "insertOne" ? (name === "checkouteffects" ? args[0].receipt.kind : "insert") :
            args[1].$unset?.checkoutReceipt !== undefined ? "clear" : args[1].$set?.state ?? "update");
          await barrier("before-" + stage);
          inFlight++;
          const result = await original(...args);
          inFlight--;
          await barrier("after-" + stage);
          if (pause === "lost-" + stage) throw Error("lost acknowledgement");
          return result;
        };
      }
      return collection;
    };
    await api.withIsolatedCheckout(db, async () => {
      const store = api.checkoutAttempts();
      const go = new Promise(resolve => process.once("message", resolve));
      process.send("ready");
      await go;
      let result;
      try {
        result = await store.admit(key, customer, body, new Map([[body.items[0].id, seller]]));
      } catch {
        return process.send("pending");
      }
      if (result.status !== "winner") return process.send({ stage: result.status, drained: inFlight === 0 });
      await barrier("claimed");
      const claim = result.claim;
      try { await store.execute(claim); } catch { return process.send({ stage: "pending", drained: inFlight === 0 }); }
      const line = claim.plan.lines[0];
      const coupon = claim.plan.coupon;
      try {
      await db.collection("orders").insertOne({
        _id: claim.order, customer: claim.customer, checkoutAttempt: claim.intent,
        totalAmount: claim.plan.total, subtotalAmount: claim.plan.subtotal, status: "pending_payment", stockRestored: false,
        items: [{ product: new Types.ObjectId(line.product), supplier: new Types.ObjectId(line.seller),
          variantId: line.variant ? new Types.ObjectId(line.variant) : null, quantity: line.quantity,
          price: line.price, originalPrice: line.original, discountAmount: 0, supplierPrice: line.wholesale,
          saleSourcing: line.source, fifoConsumedCost: line.cost, fifoUnitCost: line.cost / line.quantity }],
        discount: { couponId: new Types.ObjectId(coupon.id), code: coupon.code, amount: coupon.discount,
          type: coupon.type, value: coupon.value, released: false },
        payment: { method: "manual", status: "pending", authority: "", retryToken: claim.owner },
      }, { writeConcern: { w: 1, j: true } });
      } catch { return process.send({ stage: "pending", drained: inFlight === 0 }); }
      await barrier("order");
      const completed = await store.complete(key, claim, claim.plan.total);
      await barrier("committed");
      process.send({ stage: completed.status, drained: inFlight === 0 });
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
const seller = { supplier: String(new Types.ObjectId()), sourcing: "purchased" as const };

function worker(key: string, pause?: string, cart = body) {
  const child = spawn(process.execPath, ["-e", script], {
    cwd: process.cwd(), env: { NODE_ENV: "test" }, stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  child.stderr?.resume();
  const exited = new Promise<number | null>(resolve => child.once("close", resolve));
  let drained = false;
  const next = () => new Promise<unknown>((resolve, reject) => {
    const cleanup = () => {
      child.off("exit", fail);
      child.off("error", fail);
      child.off("message", received);
    };
    const fail = () => { cleanup(); reject(new Error("Checkout worker exited before barrier")); };
    const received = (value: unknown) => {
      cleanup();
      if (value && typeof value === "object" && "stage" in value && "drained" in value) {
        drained = value.drained === true;
        resolve(value.stage);
      } else resolve(value);
    };
    child.once("exit", fail);
    child.once("error", fail);
    child.once("message", received);
  });
  const ready = next();
  const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
  void exited.then(() => clearTimeout(timer));
  child.send({ database, key, customer, body: cart, seller, pause });
  const start = () => {
    const result = next();
    child.send("go");
    return result;
  };
  return { child, ready, start, exited, drained: () => drained, key };
}

describe.skipIf(!INTEGRATION_ENABLED || !EXTERNAL_MONGOD)("C3-A isolated checkout on MongoDB 7", () => {
  let db: mongo.Db;
  let owned = false;
  beforeAll(async () => {
    expect(mongoose.connection.readyState).toBe(0);
    await mongoose.connect(loopbackUri(database), { directConnection: true, serverSelectionTimeoutMS: 5000,
      autoIndex: false, autoCreate: false });
    db = mongoose.connection.db!;
    expect((await db.command({ buildInfo: 1 })).versionArray[0]).toBe(7);
    expect(await db.listCollections().toArray()).toHaveLength(0);
    withIsolatedCheckout(db, () => expect(checkoutAttempts()?.db).toBe(db));
    owned = true;
  });
  afterAll(async () => {
    try {
      if (owned && db.databaseName === database) await db.dropDatabase();
    } finally { await mongoose.disconnect(); }
  });
  async function seed(stock = 2, limit = 1, variant = false) {
    const item = new Types.ObjectId();
    const code = "TEST" + String(item).toUpperCase();
    const layer = (ref: string, qty: number, unitCost: number) => ({
      ref, qty, remaining: qty, unitCost, source: "receipt", acquiredAt: new Date(ref === "zero" ? 0 : 1000),
    });
    const offer = { stock, stockVersion: 0, price: 100, supplierPrice: 70, isActive: true,
      costLayers: [layer("zero", 1, 0), layer("paid", stock - 1, 7)] };
    const variantId = variant ? new Types.ObjectId() : undefined;
    await db.collection("products").insertOne({ _id: item, ...offer, name: "Synthetic",
      checkoutScope: "synthetic-checkout-v1", supplier: new Types.ObjectId(seller.supplier),
      sourcing: "purchased", hasVariants: variant, variants: variant ? [{ ...offer, _id: variantId }] : [],
      costLayers: variant ? [] : offer.costLayers });
    const coupon = new Types.ObjectId();
    await db.collection("coupons").insertOne({ _id: coupon, code, checkoutScope: "synthetic-checkout-v1",
      checkoutRevision: 0, usedCount: 0, usageLimit: limit, perUserLimit: limit, isActive: true,
      type: "fixed", value: 10, maxDiscount: 0, minSubtotal: 0, startsAt: null, endsAt: null,
      eligibility: { mode: "public", assignedUsers: [], groups: [] } });
    return { item, coupon, cart: { ...body, couponCode: code, items: [{ ...body.items[0], id: String(item),
      ...(variantId ? { variantId: String(variantId) } : {}) }] } };
  }
  const replay = (key: string, cart: typeof body) => withIsolatedCheckout(db, () => checkoutAttempts()!.status(key, customer, cart));

  function recoverStopped(job: ReturnType<typeof worker>, key: string, claim: { _id: string; owner: string },
    disposition: "resume" | "abandoned", token?: string) {
    return withIsolatedCheckout(db, () => checkoutAttempts()!.recover(key, customer, claim.owner, disposition, token),
      undefined, proof => {
        const matches = job.key === key && proof.attempt === claim._id && proof.customer === customer &&
          proof.owner === claim.owner && proof.disposition === disposition && proof.recovery === token;
        return { terminated: matches && (job.child.signalCode === "SIGKILL" || job.child.exitCode === 0),
          drained: matches && job.drained() };
      });
  }

  it.each(["purchased", "variant", "consignment", "online"])("executes the actual guarded route for %s", async kind => {
    const { item, coupon, cart } = await seed(2, 1, kind === "variant");
    if (kind === "consignment") await db.collection("products").updateOne({ _id: item },
      { $set: { sourcing: "consignment", costLayers: [] } });
    const key = randomUUID();
    const submit = () => withIsolatedCheckout(db, () => POST(new NextRequest("http://localhost/api/checkout", {
      method: "POST", headers: { "x-checkout-attempt": key, "x-checkout-customer": customer },
      body: JSON.stringify({ ...cart, paymentMethod: kind === "online" ? "zarinpal" : "manual" }),
    })));
    const first = await submit();
    const result = await first.json();
    expect(first.status).toBe(kind === "online" ? 202 : 201);
    expect(result.status).toBe(kind === "online" ? "pending" : "committed");
    expect(await (await submit()).json()).toEqual(result);
    const order = await db.collection("orders").findOne({ "items.product": item });
    expect(order).toMatchObject({ totalAmount: 190, subtotalAmount: 200, discount: { amount: 10, released: false },
      payment: { status: "pending", authority: "" } });
    expect(order?.items[0].fifoConsumedCost).toBe(kind === "consignment" ? undefined : 7);
    expect(!!order?.payment.retryToken).toBe(kind === "online");
    expect(await db.collection("supplierorders").countDocuments({ order: order!._id }))
      .toBe(kind === "consignment" ? 1 : 0);
    const productRow = await db.collection("products").findOne({ _id: item });
    expect(productRow).toMatchObject({ stock: 0, stockVersion: 1 });
    if (kind === "variant") expect(productRow?.variants[0]).toMatchObject({ stock: 0, stockVersion: 1, costLayers: [] });
    expect(await db.collection("coupons").countDocuments({ _id: coupon, usedCount: 1 })).toBe(1);
    expect(await db.collection("couponusages").countDocuments({ coupon, count: 1 })).toBe(1);
    expect(await db.collection("inventorymovements").countDocuments({ product: item })).toBe(kind === "consignment" ? 0 : 2);
    expect(requestPayment).not.toHaveBeenCalled();
    expect(sendNewOrderNotification).not.toHaveBeenCalled();
    expect(notifyOrderEvent).not.toHaveBeenCalled();
    expect(fireOrderSmsEvent).not.toHaveBeenCalled();
  });

  it("holds an order with missing seller evidence even after an explicit recovery request", async () => {
    const { item, cart, coupon } = await seed();
    await db.collection("products").updateOne({ _id: item }, { $set: { sourcing: "consignment", costLayers: [] } });
    const key = randomUUID();
    const submit = () => withIsolatedCheckout(db, () => POST(new NextRequest("http://localhost/api/checkout", {
      method: "POST", headers: { "x-checkout-attempt": key, "x-checkout-customer": customer },
      body: JSON.stringify({ ...cart, paymentMethod: "manual" }),
    })));
    const failed = vi.spyOn(SupplierOrder, "create").mockRejectedValueOnce(new Error("synthetic group failure"));
    try {
      expect((await submit()).status).toBe(202);
    } finally { failed.mockRestore(); }
    const claim = await db.collection<{ _id: string; owner: string; order: Types.ObjectId; state: string }>(
      CheckoutAttempt.collection.name).findOne({ _id: createHash("sha256").update(JSON.stringify(key)).digest("hex") });
    expect(claim?.state).toBe("ordering");
    const recover = (disposition: "resume" | "abandoned") => withIsolatedCheckout(db, () =>
      checkoutAttempts()!.recover(key, customer, claim!.owner, disposition), undefined,
      proof => {
        const matches = proof.attempt === claim!._id && proof.owner === claim!.owner && proof.order === String(claim!.order);
        // The route has returned after awaiting every group write.
        return { terminated: matches, drained: matches };
      });
    expect(await recover("abandoned")).toEqual({ status: "pending" });
    expect(await recover("resume")).toEqual({ status: "pending" });
    expect((await submit()).status).toBe(202);
    expect(await db.collection("orders").countDocuments({ _id: claim!.order, "payment.retryToken": claim!.owner })).toBe(1);
    expect(await db.collection("supplierorders").countDocuments({ order: claim!.order })).toBe(0);
    expect(await db.collection("products").countDocuments({ _id: item, stock: 0 })).toBe(1);
    expect(await db.collection("coupons").countDocuments({ _id: coupon, usedCount: 1 })).toBe(1);
  });

  it("allows exactly one independent worker to reserve and commit", async () => {
    const key = randomUUID();
    const { item, coupon, cart } = await seed();
    const jobs = [worker(key, undefined, cart), worker(key, undefined, cart)];
    try {
      expect(await Promise.all(jobs.map(job => job.ready))).toEqual(["ready", "ready"]);
      expect(jobs[0].child.pid).not.toBe(jobs[1].child.pid);
      const results = await Promise.all(jobs.map(job => job.start()));
      expect(results.every(result => result === "pending" || result === "committed")).toBe(true);
      expect(results.filter(result => result === "committed").length).toBeGreaterThanOrEqual(1);
      expect(await Promise.all(jobs.map(job => job.exited))).toEqual([0, 0]);
      expect(await db.collection("products").findOne({ _id: item })).toMatchObject({ stock: 0, stockVersion: 1 });
      expect(await db.collection("coupons").findOne({ _id: coupon })).toMatchObject({ usedCount: 1 });
      expect(await db.collection("couponusages").countDocuments({ coupon, count: 1 })).toBe(1);
      expect(await db.collection("inventorymovements").countDocuments({ product: item })).toBe(2);
      const result = await replay(key, cart);
      expect(result.status).toBe("committed");
      if (result.status !== "committed") throw new Error("Missing receipt");
      expect(await db.collection("orders").countDocuments({ _id: new Types.ObjectId(result.orderId) })).toBe(1);
      expect(await withIsolatedCheckout(db, () => checkoutAttempts()!.status(key, String(new Types.ObjectId()), cart)))
        .toEqual({ status: "conflict" });
      expect(await withIsolatedCheckout(db, () => checkoutAttempts()!.status(key, customer, { ...cart, couponCode: "OTHER" })))
        .toEqual({ status: "conflict" });
    } finally {
      for (const job of jobs) if (job.child.exitCode === null) job.child.kill("SIGKILL");
      await Promise.all(jobs.map(job => job.exited));
    }
  });

  it.each(["stock", "variant", "coupon", "per-user limit"])("competes for the last %s with different attempt IDs", async kind => {
    const first = await seed(2, 1, kind === "variant");
    const second = kind === "coupon" || kind === "per-user limit" ? await seed() : first;
    if (kind === "per-user limit") await db.collection("coupons").updateOne({ _id: first.coupon }, { $set: { usageLimit: 2 } });
    const jobs = [first, second].map(fixture => worker(randomUUID(), "before-checkoutattempts.insert",
      { ...fixture.cart, couponCode: first.cart.couponCode }));
    try {
      await Promise.all(jobs.map(job => job.ready));
      expect(await Promise.all(jobs.map(job => job.start()))).toEqual(["before-checkoutattempts.insert", "before-checkoutattempts.insert"]);
      // The per-user case must reach the second counter, even if a concurrent
      // global CAS would otherwise reject the second request first.
      if (kind === "per-user limit") {
        jobs[0].child.send("continue");
        expect(await jobs[0].exited).toBe(0);
        jobs[1].child.send("continue");
      } else {
        for (const job of jobs) job.child.send("continue");
      }
      expect(await Promise.all(jobs.map(job => job.exited))).toEqual([0, 0]);
      expect(await db.collection("orders").countDocuments({ "discount.couponId": first.coupon })).toBe(1);
      expect(await db.collection("coupons").countDocuments({ _id: first.coupon, usedCount: 1 })).toBe(1);
      expect(await db.collection("couponusages").countDocuments({ coupon: first.coupon, count: 1 })).toBe(1);
      expect(await db.collection("inventorymovements").countDocuments({ product: first.item })).toBe(2);
      expect(await db.collection("products").countDocuments({ _id: first.item, stock: 0, stockVersion: 1 })).toBe(1);
      if (kind === "per-user limit") {
        expect(await db.collection("coupons").findOne({ _id: first.coupon })).toMatchObject({ checkoutRevision: 3 });
        expect(await db.collection("products").findOne({ _id: second.item })).toMatchObject({ stock: 0 });
      }
    } finally {
      for (const job of jobs) if (job.child.exitCode === null && !job.child.signalCode) job.child.kill("SIGKILL");
      await Promise.all(jobs.map(job => job.exited));
    }
  });

  const effects = ["products.update", "inventorymovements.insert", "checkouteffects.stock", "products.clear",
    "coupons.update", "checkouteffects.global", "coupons.clear", "couponusages.insert",
    "checkouteffects.user", "couponusages.clear"];
  it.each(effects.flatMap(stage => ["before-", "after-", "lost-"].map(prefix => prefix + stage)))(
    "recovers the exact effects after %s", async stage => {
      const { item, coupon, cart } = await seed();
      const key = randomUUID();
      const job = worker(key, stage, cart);
      try {
        expect(await job.ready).toBe("ready");
        const lost = stage.startsWith("lost-");
        expect(await job.start()).toBe(lost ? "pending" : stage);
        if (!lost) expect(job.child.kill("SIGKILL")).toBe(true);
        expect(await job.exited).toBe(lost ? 0 : null);
        if (!lost) expect(job.child.signalCode).toBe("SIGKILL");
        const claim = await db.collection<{ _id: string; owner: string; order: Types.ObjectId; state: string }>(
          CheckoutAttempt.collection.name).findOne({
          _id: createHash("sha256").update(JSON.stringify(key)).digest("hex"),
        });
        expect(claim?.state).toBe("applying");
        const recover = () => recoverStopped(job, key, claim!, "abandoned");
        expect(await replay(key, cart)).toEqual({ status: "pending" });
        const results = await Promise.all([recover(), recover()]);
        expect(results.some(result => result.status === "abandoned")).toBe(true);
        expect(await recover()).toEqual({ status: "abandoned" });
        expect(await db.collection("products").findOne({ _id: item })).toMatchObject({
          stock: 2, costLayers: [{ ref: "zero", remaining: 1, unitCost: 0 }, { ref: "paid", remaining: 1, unitCost: 7 }],
        });
        expect(await db.collection("coupons").findOne({ _id: coupon })).toMatchObject({ usedCount: 0 });
        expect(await db.collection("couponusages").countDocuments({ coupon, count: { $ne: 0 } })).toBe(0);
        expect(await db.collection("orders").countDocuments({ _id: claim!.order })).toBe(0);
        const moves = await db.collection("inventorymovements").find({ product: item }).toArray();
        expect(moves.length).toBe(stage === "before-products.update" ? 0 : 4);
        expect(moves.reduce((sum, move) => sum + move.totalCost * Math.sign(move.quantity), 0)).toBe(0);
        const records = await db.collection(CheckoutEffect.collection.name).find({ attempt: claim!._id }).toArray();
        expect(new Set(records.map(record => String(record._id))).size).toBe(records.length);
        const stockApplied = stage !== "before-products.update";
        const globalApplied = stage.includes("coupons.") && stage !== "before-coupons.update" ||
          stage.includes("checkouteffects.global") || stage.includes("couponusages.") || stage.includes("checkouteffects.user");
        const userApplied = stage.includes("couponusages.") && stage !== "before-couponusages.insert" ||
          stage.includes("checkouteffects.user");
        const expected = [
          ...(stockApplied ? ["stock", "reverse-stock"] : []),
          ...(globalApplied ? ["global", "reverse-global"] : []),
          ...(userApplied ? ["user", "reverse-user"] : []),
        ];
        expect(records.map(record => record.receipt.kind).sort()).toEqual(expected.sort());
        expect(moves.map(move => [move.type, move.unitCost, move.quantity]).sort()).toEqual(stockApplied
          ? [["sale", 0, -1], ["sale", 7, -1], ["cancellation_restock", 0, 1], ["cancellation_restock", 7, 1]].sort()
          : []);
      } finally {
        if (job.child.exitCode === null && !job.child.signalCode) job.child.kill("SIGKILL");
        await job.exited;
      }
    });

  it.each(["before-checkoutattempts.insert", "after-checkoutattempts.insert", "before-orders.insert",
    "after-orders.insert", "before-checkoutattempts.committed", "after-checkoutattempts.committed",
    "before-orders.update", "after-orders.update", "lost-checkoutattempts.insert", "lost-orders.insert",
    "lost-checkoutattempts.committed", "lost-orders.update"])("checks admission and completion at %s", async stage => {
      const { item, cart } = await seed();
      const key = randomUUID();
      const job = worker(key, stage, cart);
      try {
        expect(await job.ready).toBe("ready");
        const lost = stage.startsWith("lost-");
        expect(await job.start()).toBe(lost ? (stage === "lost-orders.update" ? "committed" : "pending") : stage);
        if (!lost) expect(job.child.kill("SIGKILL")).toBe(true);
        expect(await job.exited).toBe(lost ? 0 : null);
        const claim = await db.collection<{ _id: string; owner: string; order: Types.ObjectId }>(
          CheckoutAttempt.collection.name).findOne({ _id: createHash("sha256").update(JSON.stringify(key)).digest("hex") });
        if (stage === "before-checkoutattempts.insert") {
          expect(claim).toBeNull();
          expect(await replay(key, cart)).toEqual({ status: "absent" });
          return;
        }
        expect(claim).toBeTruthy();
        const beforeOrder = stage.endsWith("checkoutattempts.insert") || stage === "before-orders.insert";
        const status = await replay(key, cart);
        expect(status.status).toBe(stage.endsWith("orders.update") && !stage.startsWith("before-") ? "committed" : "pending");
        const recover = () => recoverStopped(job, key, claim!, "resume");
        expect((await recover()).status).toBe(beforeOrder ? "pending" : "committed");
        expect(await db.collection("orders").countDocuments({ _id: claim!.order })).toBe(beforeOrder ? 0 : 1);
        expect(await db.collection("inventorymovements").countDocuments({ product: item }))
          .toBe(stage.endsWith("checkoutattempts.insert") ? 0 : 2);
      } finally {
        if (job.child.exitCode === null && !job.child.signalCode) job.child.kill("SIGKILL");
        await job.exited;
      }
    });

  it.each(["products", "coupons", "couponusages"])("replays an interrupted %s reversal exactly once", async collection => {
    const { item, cart, coupon } = await seed();
    const key = randomUUID();
    const job = worker(key, "after-couponusages.clear", cart);
    try {
      expect(await job.ready).toBe("ready");
      expect(await job.start()).toBe("after-couponusages.clear");
      expect(job.child.kill("SIGKILL")).toBe(true);
      await job.exited;
      const attempts = db.collection<{ _id: string; owner: string; recovery?: string }>(CheckoutAttempt.collection.name);
      const id = createHash("sha256").update(JSON.stringify(key)).digest("hex");
      const claim = await attempts.findOne({ _id: id });
      expect(claim).toBeTruthy();
      const recover = (token?: string) => recoverStopped(job, key, claim!, "abandoned", token);
      const actual = db.collection.bind(db);
      const spy = vi.spyOn(db, "collection").mockImplementation(name => {
        const target = actual(name);
        if (name === collection) {
          const update = target.updateOne.bind(target);
          target.updateOne = async (...args) => {
            const result = await update(...args);
            if (!Array.isArray(args[1]) && args[1].$set?.checkoutReceipt?.kind.startsWith("reverse-")) {
              throw Error("lost acknowledgement");
            }
            return result;
          };
        }
        return target;
      });
      try {
        expect(await recover()).toEqual({ status: "pending" });
      } finally { spy.mockRestore(); }
      const held = await attempts.findOne({ _id: id });
      expect(held?.recovery).toBeDefined();
      expect(await recover()).toEqual({ status: "pending" });
      expect(await recover(held!.recovery)).toEqual({ status: "abandoned" });
      expect(await recover()).toEqual({ status: "abandoned" });
      expect(await db.collection("products").findOne({ _id: item })).toMatchObject({ stock: 2, stockVersion: 2 });
      expect(await db.collection("coupons").findOne({ _id: coupon })).toMatchObject({ usedCount: 0, checkoutRevision: 2 });
      expect(await db.collection("couponusages").findOne({ coupon })).toMatchObject({ count: 0, checkoutRevision: 2 });
      expect(await db.collection("inventorymovements").countDocuments({ product: item })).toBe(4);
      expect(await db.collection(CheckoutEffect.collection.name).countDocuments({ attempt: id })).toBe(6);
    } finally {
      if (job.child.exitCode === null && !job.child.signalCode) job.child.kill("SIGKILL");
      await job.exited;
    }
  });

  it.each(["paidAt", "refId", "authority", "issuance"])("keeps conflicting payment evidence %s fenced", async field => {
    const { item, cart, coupon } = await seed();
    const key = randomUUID();
    const job = worker(key, "order", cart);
    try {
      expect(await job.ready).toBe("ready");
      expect(await job.start()).toBe("order");
      expect(job.child.kill("SIGKILL")).toBe(true);
      await job.exited;
      const claim = await db.collection<{ _id: string; owner: string; order: Types.ObjectId }>(
        CheckoutAttempt.collection.name).findOne({ _id: createHash("sha256").update(JSON.stringify(key)).digest("hex") });
      const evidence = field === "paidAt" ? new Date() : field === "issuance" ? { token: claim!.owner } : "synthetic";
      await db.collection("orders").updateOne({ _id: claim!.order }, { $set: { ["payment." + field]: evidence } });
      expect(await recoverStopped(job, key, claim!, "abandoned")).toEqual({ status: "pending" });
      expect(await recoverStopped(job, key, claim!, "resume")).toEqual({ status: "pending" });
      expect(await replay(key, cart)).toEqual({ status: "pending" });
      expect(await db.collection("orders").countDocuments({ _id: claim!.order, "payment.retryToken": claim!.owner })).toBe(1);
      expect(await db.collection("products").countDocuments({ _id: item, stock: 0 })).toBe(1);
      expect(await db.collection("coupons").countDocuments({ _id: coupon, usedCount: 1 })).toBe(1);
    } finally {
      if (job.child.exitCode === null && !job.child.signalCode) job.child.kill("SIGKILL");
      await job.exited;
    }
  });

  it.each(["claimed", "order", "committed"])("preserves evidence after terminating the worker at %s", async stage => {
    const key = randomUUID();
    const { item, coupon, cart } = await seed();
    const job = worker(key, stage, cart);
    try {
      expect(await job.ready).toBe("ready");
      expect(await job.start()).toBe(stage);
      expect(job.child.kill("SIGKILL")).toBe(true);
      await job.exited;
      expect(job.child.signalCode).toBe("SIGKILL");
      const result = await replay(key, cart);
      expect(result.status).toBe(stage === "committed" ? "committed" : "pending");
      expect(await withIsolatedCheckout(db, () => checkoutAttempts()!.admit(key, customer, cart,
        new Map([[String(item), seller]])))).toEqual(result);
      expect(await db.collection("products").findOne({ _id: item })).toMatchObject({ stock: stage === "claimed" ? 2 : 0 });
      expect(await db.collection("coupons").findOne({ _id: coupon })).toMatchObject({ usedCount: stage === "claimed" ? 0 : 1 });
      const claim = await db.collection<{ _id: string; order: Types.ObjectId; owner: string; state: string }>(
        CheckoutAttempt.collection.name,
      ).findOne({ _id: createHash("sha256").update(JSON.stringify(key)).digest("hex"), customer: new Types.ObjectId(customer) });
      expect(claim?.state).toBe(stage === "committed" ? "committed" : stage === "order" ? "ordering" : "claimed");
      const order = await db.collection("orders").findOne({ _id: claim!.order });
      if (stage === "claimed") expect(order).toBeNull();
      else expect(order?.payment.retryToken).toBe(stage === "order" ? claim?.owner : undefined);
    } finally {
      if (job.child.exitCode === null && !job.child.signalCode) job.child.kill("SIGKILL");
      await job.exited;
    }
  });
});
