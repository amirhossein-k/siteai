import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import mongoose, { mongo, Types } from "mongoose";
import { checkoutAttempts, withIsolatedCheckout } from "@/lib/checkout-attempt";
import { isolatedCheckoutLifecycle, type CheckoutAuthority, type IssueRequest } from "@/lib/checkout-lifecycle";
import CheckoutAttempt from "@/models/CheckoutAttempt";
import CheckoutEffect from "@/models/CheckoutEffect";
import SupplierOrder from "@/models/SupplierOrder";
import Product from "@/models/Product";
import Coupon from "@/models/Coupon";
import CouponUsage from "@/models/CouponUsage";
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
const { core, lifecycle, live } = require("./tests/integration/supplier-settlement-worker.cjs").loadModules(true);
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
const guard = { "./legacy-checkout-guard": compile("src/models/legacy-checkout-guard.js", {}) };
const effects = compile("src/lib/checkout-effects.ts", {
  "./settlement-live": live,
  "@/models/CheckoutAttempt": model,
  "@/models/CheckoutEffect": compile("src/models/CheckoutEffect.js", {}),
  "./inventory-layers": compile("src/lib/inventory-layers.ts", {}),
  "./product-pricing": compile("src/lib/product-pricing.ts", {}),
  "./cart-limits": compile("src/lib/cart-limits.ts", {}),
  "./coupons": compile("src/lib/coupons.ts", {
    "@/models/Coupon": compile("src/models/Coupon.js", guard),
    "@/models/CouponUsage": compile("src/models/CouponUsage.js", guard),
    "@/models/Order": compile("src/models/Order.js", {}),
    "@/lib/sanitize": compile("src/lib/sanitize.ts", {}),
  }),
  "./checkout-attempt": { checkoutAttempts: () => api.checkoutAttempts() },
});
const api = compile("src/lib/checkout-attempt.ts", {
  "@/models/CheckoutAttempt": model, "./supplier-settlement": core, "./checkout-effects": effects,
  "./settlement-live": live,
});
const post = compile("src/lib/checkout-lifecycle.ts", {
  "./checkout-attempt": api, "./checkout-effects": effects, "./supplier-settlement": core,
  "./settlement-order-lifecycle": lifecycle, "./settlement-live": live,
  "./zarinpal": { requestPayment: () => { throw Error("Real gateway forbidden"); },
    verifyPayment: () => { throw Error("Real gateway forbidden"); } },
});
process.once("message", async ({ database, key, customer, body, seller, pause, action, actor, joined }) => {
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
          const set = args[1].$set ?? {};
          const kind = set.checkoutReceipt?.kind;
          // Original reservations use the update barriers. Post-order effects
          // have distinct barriers even when they target the same collection.
          const receiptStage = (name === "products" && kind === "stock") ||
            (name === "coupons" && kind === "global") ? "update" : kind;
          const stage = name + "." + (method === "insertOne" ? (name === "checkouteffects" ? args[0].receipt.kind : "insert") :
            set["settlement.issuance"] ? (set["payment.authority"] ? "authority" : "issue") :
            set["settlement.paymentProof"] ? "proof" : set["settlement.salesProof"] ? "sales" :
            set["settlement.disposition"] ? "disposition" : set.stockRestored ? "restored" :
            receiptStage ?? (set["settlement.fence"] ? "verify" :
            args[1].$unset?.checkoutReceipt !== undefined ? "clear" : args[1].$set?.["settlement.saleHash"] ? "seal" :
              args[1].$set?.state ?? "update"));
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
      if (action) {
        const service = post.isolatedCheckoutLifecycle();
        const claim = await store.load(key, customer);
        const evidence = { order: String(claim.order), amount: claim.plan.total, currency: "IRT", reference: "BANK-001" };
        if (joined) {
          const session = { id: joined.user, role: "supplier" };
          try {
            const result = action === "credit" ? (await service.settlement.recoverPaid(evidence.order))[0]
              : action === "deliver" ? await service.settlement.transition(session, joined.group, "delivered")
              : action === "reserve" ? await service.settlement.requestPayout(session, { request: joined.request, amount: 40 })
              : action === "approve" || action === "reject" ? await service.settlement.decidePayout(
                { id: actor, role: "admin" }, { request: joined.request, action, reason: "Synthetic decision" })
              : await service.dispose(key, customer, action, evidence);
            return process.send({ stage: result.state ?? result.status, drained: inFlight === 0 });
          } catch {
            return process.send({ stage: "held", drained: inFlight === 0 });
          }
        }
        const result = action === "issue" ? await service.issue(key, customer)
          : action === "verify" ? await service.verify(key, customer, "synthetic-authority")
          : action === "manual" ? await service.manual(key, customer, evidence)
          : await service.dispose(key, customer, action, evidence);
        return process.send({ stage: result.status, drained: inFlight === 0 });
      }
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
      const order = {
        _id: claim.order, customer: claim.customer, checkoutAttempt: claim.intent,
        totalAmount: claim.plan.total, subtotalAmount: claim.plan.subtotal, status: "pending_payment", stockRestored: false,
        items: [{ product: new Types.ObjectId(line.product), supplier: new Types.ObjectId(line.seller),
          variantId: line.variant ? new Types.ObjectId(line.variant) : null, quantity: line.quantity,
          price: line.price, originalPrice: line.original, discountAmount: 0, supplierPrice: line.wholesale,
          saleSourcing: line.source, fifoConsumedCost: line.cost, fifoUnitCost: line.cost / line.quantity }],
        discount: { couponId: new Types.ObjectId(coupon.id), code: coupon.code, amount: coupon.discount,
          type: coupon.type, value: coupon.value, released: false },
        payment: { method: "manual", status: "pending", authority: "", paidAt: null, refId: "", retryToken: claim.owner },
      };
      order.settlement = store.manifest(claim, order.items);
      await db.collection("orders").insertOne(order, { writeConcern: { w: 1, j: true } });
      } catch { return process.send({ stage: "pending", drained: inFlight === 0 }); }
      await barrier("order");
      const completed = await store.complete(key, claim, claim.plan.total);
      await barrier("committed");
      process.send({ stage: completed.status, drained: inFlight === 0 });
    }, async request => ({ ...request, outcome: "issued", authority: "synthetic-authority" }), undefined, {
      actor: { id: actor, role: "admin" }, bank: async () => true,
      verify: async request => ({ ...request, outcome: "paid", reference: "12345" }),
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

const admin = String(new Types.ObjectId());
function worker(key: string, pause?: string, cart = body, action?: string,
  joined?: { user: string; group: string; request: string }) {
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
  child.send({ database, key, customer, body: cart, seller, pause, action, actor: admin, joined });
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
    await db.collection("users").insertOne({ _id: new Types.ObjectId(admin), role: "admin", isActive: true });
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
    const offer = { stock, stockVersion: 0, soldCount: 0, price: 100, supplierPrice: 70, isActive: true,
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
    return { item, coupon, variantId, cart: { ...body, couponCode: code, items: [{ ...body.items[0], id: String(item),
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

  const gateway = async (request: IssueRequest) => ({ ...request, outcome: "issued", authority: "synthetic-authority" });
  const authority: CheckoutAuthority = {
    actor: { id: admin, role: "admin" }, bank: async () => true,
    verify: async request => ({ ...request, outcome: "paid", reference: "12345" }),
  };

  async function checkout(method: "manual" | "zarinpal", autoIssue = true, mixed = false, consignmentSeller?: Types.ObjectId) {
    const { item, coupon, cart } = await seed();
    const key = randomUUID();
    const extra = mixed ? await seed() : undefined;
    if (extra) await db.collection("products").updateOne({ _id: extra.item }, {
      $set: { sourcing: "consignment", costLayers: [], ...(consignmentSeller ? { supplier: consignmentSeller } : {}) },
    });
    const data = { ...cart, paymentMethod: method, items: extra ? [...cart.items, ...extra.cart.items] : cart.items };
    const response = await withIsolatedCheckout(db, () => POST(new NextRequest("http://localhost/api/checkout", {
      method: "POST", headers: { "x-checkout-attempt": key, "x-checkout-customer": customer }, body: JSON.stringify(data),
    })), autoIssue ? gateway : undefined);
    expect(response.status).toBe(method === "manual" ? 201 : 202);
    const order = await db.collection("orders").findOne({ "items.product": item });
    expect(order?.settlement.saleHash).toBe(order?.settlement.manifestHash);
    expect(order?.settlement.saleHash).toMatch(/^[a-f0-9]{64}$/);
    const evidence = { order: String(order!._id), amount: order!.totalAmount, currency: "IRT" as const, reference: "BANK-001" };
    const run = <T>(fn: () => T) => withIsolatedCheckout(db, fn, gateway, undefined, authority);
    return { key, item, coupon, cart, order: order!, evidence, run, extra };
  }

  async function joinedSale(method: "manual" | "zarinpal" = "manual") {
    const supplier = new Types.ObjectId();
    const user = new Types.ObjectId();
    await db.collection("users").insertOne({ _id: user, supplier, isActive: true, role: "supplier" });
    await db.collection("suppliers").insertOne({ _id: supplier, user, isActive: true, balance: 100, pendingReserve: 0,
      settlement: { version: "synthetic-settlement-v1", revision: 0, reservations: {},
        opening: { id: String(new Types.ObjectId()), balance: 100, reserve: 0, revision: 0 } } });
    const sale = await checkout(method, true, true, supplier);
    const group = sale.order.settlement.groups[0];
    const joined = { user: String(user), group, request: String(new Types.ObjectId()) };
    const sellerSession = { id: joined.user, role: "supplier" as const };
    const transition = (status: "confirmed" | "shipped" | "delivered") => sale.run(() =>
      isolatedCheckoutLifecycle().settlement.transition(sellerSession, group, status));
    const pay = () => sale.run(() => method === "manual"
      ? isolatedCheckoutLifecycle().manual(sale.key, customer, sale.evidence)
      : isolatedCheckoutLifecycle().verify(sale.key, customer, "synthetic-authority"));
    const dispatch = () => withIsolatedCheckout(db, () =>
      isolatedCheckoutLifecycle().settlement.recoverPaid(String(sale.order._id)));
    await transition("confirmed");
    await transition("shipped");
    return { ...sale, supplier, joined, transition, pay, dispatch };
  }

  it("denies legacy writes on the actual checkout stock, coupon and usage documents", async () => {
    const sale = await checkout("manual");
    const usage = await db.collection("couponusages").findOne({ coupon: sale.coupon });
    expect(usage).toBeTruthy();
    expect(await Product.findByIdAndUpdate(sale.item, { $inc: { stock: 1 } })).toBeNull();
    expect(await Coupon.findByIdAndUpdate(sale.coupon, { $inc: { usedCount: -1 } })).toBeNull();
    expect((await CouponUsage.deleteMany({ coupon: sale.coupon })).deletedCount).toBe(0);
    expect(await db.collection("products").findOne({ _id: sale.item })).toMatchObject({ stock: 0, stockVersion: 1 });
    expect(await db.collection("coupons").findOne({ _id: sale.coupon })).toMatchObject({ usedCount: 1 });
    expect(await db.collection("couponusages").findOne({ _id: usage!._id })).toMatchObject({ count: 1 });
  });

  it.each(["manual", "zarinpal"] as const)("credits a sealed mixed order once with %s payment", async method => {
    const sale = await joinedSale(method);
    if (method === "manual") {
      expect(await sale.transition("delivered")).toEqual({ state: "awaiting-payment" });
      expect(await db.collection("transactions").countDocuments({ supplier: sale.supplier })).toBe(0);
    }
    expect(await sale.pay()).toEqual({ status: "paid" });
    if (method === "zarinpal") expect(await sale.transition("delivered")).toMatchObject({ state: "credited" });
    expect(await sale.dispatch()).toMatchObject([{ state: "credited" }]);
    expect(await sale.dispatch()).toMatchObject([{ state: "credited" }]);
    expect(await db.collection("transactions").find({ supplier: sale.supplier }).toArray())
      .toMatchObject([{ type: "order_credit", amount: 140, balanceAfter: 240, settlementState: "final" }]);
    expect(await db.collection("suppliers").findOne({ _id: sale.supplier })).toMatchObject({
      balance: 240, pendingReserve: 0, settlement: { revision: 1 },
    });
    expect(await sale.run(() => isolatedCheckoutLifecycle().dispose(sale.key, customer, "refund", sale.evidence)))
      .toEqual({ status: "pending" });
    expect(await db.collection("orders").findOne({ _id: sale.order._id })).toMatchObject({
      stockRestored: false, settlement: { credited: { [sale.joined.group]: "credit:" + sale.joined.group } },
    });
  });

  it.each(["after-supplierorders.update", "lost-supplierorders.update", "after-suppliers.update",
    "lost-suppliers.update", "after-transactions.insert", "lost-transactions.insert"])(
    "recovers the sealed credit after %s", async stage => {
      const sale = await joinedSale();
      expect(await sale.pay()).toEqual({ status: "paid" });
      const job = worker(sale.key, stage, sale.cart, "deliver", sale.joined);
      try {
        expect(await job.ready).toBe("ready");
        const lost = stage.startsWith("lost-");
        expect(await job.start()).toBe(lost ? "held" : stage);
        if (!lost) expect(job.child.kill("SIGKILL")).toBe(true);
        expect(await job.exited).toBe(lost ? 0 : null);
        const wallet = await db.collection("suppliers").findOne({ _id: sale.supplier });
        if (stage.endsWith("supplierorders.update")) {
          expect(wallet).toMatchObject({ balance: 100, settlement: { revision: 0 } });
          expect(await db.collection("orders").findOne({ _id: sale.order._id })).toMatchObject({
            settlement: { fulfillment: "fulfill:" + sale.joined.group + ":delivered" },
          });
        } else {
          expect(wallet).toMatchObject({
            balance: 240, settlement: { receipt: { operation: "credit:" + sale.joined.group, revision: 1 } },
          });
        }
        expect(await sale.run(() => isolatedCheckoutLifecycle().dispose(sale.key, customer, "refund", sale.evidence)))
          .toEqual({ status: "pending" });
        expect(await sale.dispatch()).toMatchObject([{ state: "credited" }]);
        expect(await db.collection("transactions").countDocuments({ supplier: sale.supplier, settlementState: "final" })).toBe(1);
        expect(await db.collection("suppliers").findOne({ _id: sale.supplier, "settlement.receipt": { $exists: false } }))
          .toMatchObject({ balance: 240, settlement: { revision: 1 } });
      } finally {
        if (job.child.exitCode === null && !job.child.signalCode) job.child.kill("SIGKILL");
        await job.exited;
      }
    });

  it.each(["refund", "cancel", "payout"] as const)("serializes independent workers competing over %s", async action => {
    const sale = await joinedSale();
    if (action !== "cancel") expect(await sale.pay()).toEqual({ status: "paid" });
    const compete = async (commands: string[]) => {
      const jobs = commands.map(command => worker(sale.key, undefined, sale.cart, command, sale.joined));
      try {
        expect(await Promise.all(jobs.map(job => job.ready))).toEqual(["ready", "ready"]);
        const results = await Promise.all(jobs.map(job => job.start()));
        expect(await Promise.all(jobs.map(job => job.exited))).toEqual([0, 0]);
        return results;
      } finally {
        for (const job of jobs) if (job.child.exitCode === null && !job.child.signalCode) job.child.kill("SIGKILL");
        await Promise.all(jobs.map(job => job.exited));
      }
    };
    if (action === "payout") {
      expect(await sale.transition("delivered")).toMatchObject({ state: "credited" });
      await compete(["reserve", "reserve"]);
      const reserve = await db.collection("suppliers").findOne({ _id: sale.supplier });
      expect(reserve).toMatchObject({ balance: 240, pendingReserve: 40, settlement: { revision: 2 } });
      const decisions = await compete(["approve", "reject"]);
      expect(decisions.filter(result => result === "debited" || result === "rejected")).toHaveLength(1);
      expect(await db.collection("suppliers").findOne({ _id: sale.supplier })).toMatchObject({
        balance: decisions.includes("debited") ? 200 : 240, pendingReserve: 0, settlement: { revision: 3 },
      });
      expect(await db.collection("transactions").countDocuments({ supplier: sale.supplier })).toBe(2);
    } else {
      const results = await compete(["deliver", action]);
      const restored = results.includes(action === "refund" ? "refunded" : "cancelled");
      expect(restored || results.includes(action === "refund" ? "credited" : "awaiting-payment")).toBe(true);
      expect(await db.collection("orders").findOne({ _id: sale.order._id })).toMatchObject({ stockRestored: restored });
      expect(await db.collection("suppliers").findOne({ _id: sale.supplier })).toMatchObject({
        balance: !restored && action === "refund" ? 240 : 100,
      });
      expect(await db.collection("products").findOne({ _id: sale.item })).toMatchObject({ stock: restored ? 2 : 0 });
    }
  });

  it.each(["manual", "zarinpal"] as const)("seals and refunds a mixed %s sale through the route", async method => {
    const { key, item, coupon, order, run, evidence, extra } = await checkout(method, true, true);
    expect(order.settlement.groups).toHaveLength(1);
    expect(await db.collection("supplierorders").countDocuments({ order: order._id, amountOwed: 140,
      settlementManifest: order.settlement.saleHash })).toBe(1);
    const pay = () => run(() => method === "manual" ? isolatedCheckoutLifecycle().manual(key, customer, evidence)
      : isolatedCheckoutLifecycle().verify(key, customer, "synthetic-authority"));
    expect(await pay()).toEqual({ status: "paid" });
    expect(await pay()).toEqual({ status: "paid" });
    expect(await db.collection("products").countDocuments({ _id: { $in: [item, extra!.item] }, soldCount: 2 })).toBe(2);
    const paid = await db.collection("orders").findOne({ _id: order._id });
    expect(paid?.settlement.paymentProof).toMatchObject({ amount: 390, currency: "IRT" });
    expect(paid?.settlement.salesProof).toBe(paid?.settlement.paymentProof.binding);
    expect(await run(() => isolatedCheckoutLifecycle().dispose(key, customer, "cancel", evidence))).toEqual({ status: "pending" });
    const refund = () => run(() => isolatedCheckoutLifecycle().dispose(key, customer, "refund", { ...evidence, reference: "RETURN-001" }));
    expect(await refund()).toEqual({ status: "refunded" });
    expect(await refund()).toEqual({ status: "refunded" });
    expect(await db.collection("products").countDocuments({ _id: { $in: [item, extra!.item] }, stock: 2, soldCount: 0 })).toBe(2);
    expect(await db.collection("coupons").countDocuments({ _id: coupon, usedCount: 1 })).toBe(1);
    expect(await db.collection("couponusages").countDocuments({ coupon, count: 1 })).toBe(1);
    expect(await db.collection("inventorymovements").countDocuments({ product: item })).toBe(4);
    expect(await db.collection("inventorymovements").countDocuments({ product: extra!.item })).toBe(0);
    expect(await db.collection("supplierorders").countDocuments({ order: order._id, status: "cancelled", isPaidOut: false })).toBe(1);
    expect(await db.collection("orders").findOne({ _id: order._id })).toMatchObject({ stockRestored: true,
      payment: { status: "refunded" }, discount: { released: false } });
    expect(await db.collection("settlementoperations").countDocuments({ "payload.order": String(order._id) })).toBe(0);
  });

  it("restores only the zero-cost variant portions and retains an intervening purchase", async () => {
    const { item, coupon, cart } = await seed(2, 1, true);
    const key = randomUUID();
    await db.collection("products").updateOne({ _id: item }, { $set: { "variants.0.costLayers.1.unitCost": 0 } });
    const response = await withIsolatedCheckout(db, () => POST(new NextRequest("http://localhost/api/checkout", {
      method: "POST", headers: { "x-checkout-attempt": key, "x-checkout-customer": customer },
      body: JSON.stringify({ ...cart, paymentMethod: "manual" }),
    })));
    expect(response.status).toBe(201);
    const order = await db.collection("orders").findOne({ "items.product": item });
    expect(order?.items[0]).toMatchObject({ fifoConsumedCost: 0, fifoUnitCost: 0 });
    expect(await db.collection("supplierorders").countDocuments({ order: order!._id })).toBe(0);
    const next = { ref: "additional", source: "receipt", qty: 3, remaining: 3, unitCost: 91, acquiredAt: new Date(2000) };
    await db.collection("products").updateOne({ _id: item, stock: 0, stockVersion: 1 }, {
      $set: { "variants.0.costLayers": [next] },
      $inc: { stock: 3, stockVersion: 1, "variants.0.stock": 3, "variants.0.stockVersion": 1 },
    });
    const cancel = () => withIsolatedCheckout(db, () => isolatedCheckoutLifecycle().dispose(key, customer, "cancel", {
      order: String(order!._id), amount: 190, currency: "IRT", reference: "CANCEL-001",
    }), undefined, undefined, authority);
    expect(await cancel()).toEqual({ status: "cancelled" });
    expect(await cancel()).toEqual({ status: "cancelled" });
    const productRow = await db.collection("products").findOne({ _id: item });
    expect(productRow).toMatchObject({ stock: 5, stockVersion: 3, soldCount: 0 });
    expect(productRow?.variants[0]).toMatchObject({ stock: 5, stockVersion: 3, costLayers: [
      { ref: "zero", remaining: 1, unitCost: 0 }, { ref: "paid", remaining: 1, unitCost: 0 }, next,
    ] });
    expect(await db.collection("inventorymovements").countDocuments({ product: item, totalCost: 0 })).toBe(4);
    expect(await db.collection("coupons").countDocuments({ _id: coupon, usedCount: 0 })).toBe(1);
    expect(await db.collection("couponusages").countDocuments({ coupon, count: 0 })).toBe(1);
  });

  it.each(["credit", "credited", "conflict"])("preserves the shared parent fence when %s wins", async kind => {
    const { key, order, evidence, run, item } = await checkout("manual", true, true);
    const group = order.settlement.groups[0];
    const field = kind === "credit" ? "settlement.claims." + group : kind === "credited" ? "settlement.credited." + group : "settlement.fence";
    await db.collection("orders").updateOne({ _id: order._id }, { $set: { [field]: "credit:" + group } });
    expect(await run(() => isolatedCheckoutLifecycle().dispose(key, customer, "cancel", evidence))).toEqual({ status: "pending" });
    expect(await run(() => isolatedCheckoutLifecycle().manual(key, customer, evidence))).toEqual({ status: "pending" });
    expect(await db.collection("products").countDocuments({ _id: item, stock: 0, soldCount: 0 })).toBe(1);
    expect(await db.collection("orders").countDocuments({ _id: order._id, stockRestored: false, "payment.status": "pending" })).toBe(1);
  });

  it.each(["verify", "refund"])("serializes concurrent %s and cancellation requests on one parent", async action => {
    const { key, cart, order, run, evidence, item, coupon } = await checkout(action === "verify" ? "zarinpal" : "manual");
    if (action === "refund") expect(await run(() => isolatedCheckoutLifecycle().manual(key, customer, evidence)))
      .toEqual({ status: "paid" });
    const jobs = [action, "cancel", action].map(kind => worker(key, undefined, cart, kind));
    try {
      await Promise.all(jobs.map(job => job.ready));
      const results = await Promise.all(jobs.map(job => job.start()));
      expect(await Promise.all(jobs.map(job => job.exited))).toEqual([0, 0, 0]);
      expect(results[1]).toBe("pending");
      const expected = action === "verify" ? "paid" : "refunded";
      expect(results).toContain(expected);
      expect(results.every(result => result === "pending" || result === expected)).toBe(true);
      expect(await db.collection("orders").findOne({ _id: order._id })).toMatchObject({
        stockRestored: action === "refund", payment: { status: expected },
      });
      expect(await db.collection("products").findOne({ _id: item })).toMatchObject({
        stock: action === "refund" ? 2 : 0, soldCount: action === "refund" ? 0 : 2,
      });
      expect(await db.collection("coupons").findOne({ _id: coupon })).toMatchObject({ usedCount: 1 });
      expect(await db.collection("inventorymovements").countDocuments({ product: item })).toBe(action === "refund" ? 4 : 2);
    } finally {
      for (const job of jobs) if (job.child.exitCode === null && !job.child.signalCode) job.child.kill("SIGKILL");
      await Promise.all(jobs.map(job => job.exited));
    }
  });

  it("allows only one independent worker to win manual confirmation versus cancellation", async () => {
    const { key, cart, order, item, coupon } = await checkout("manual");
    const jobs = ["manual", "cancel"].map(action => worker(key, undefined, cart, action));
    try {
      await Promise.all(jobs.map(job => job.ready));
      const results = await Promise.all(jobs.map(job => job.start()));
      expect(results.filter(result => result === "pending")).toHaveLength(1);
      expect(await Promise.all(jobs.map(job => job.exited))).toEqual([0, 0]);
      const paid = results.includes("paid");
      expect(paid || results.includes("cancelled")).toBe(true);
      expect(await db.collection("orders").findOne({ _id: order._id })).toMatchObject({
        stockRestored: !paid, payment: { status: paid ? "paid" : "canceled" },
      });
      expect(await db.collection("products").findOne({ _id: item })).toMatchObject({ stock: paid ? 0 : 2, soldCount: paid ? 2 : 0 });
      expect(await db.collection("coupons").findOne({ _id: coupon })).toMatchObject({ usedCount: paid ? 1 : 0 });
    } finally {
      for (const job of jobs) if (job.child.exitCode === null && !job.child.signalCode) job.child.kill("SIGKILL");
      await Promise.all(jobs.map(job => job.exited));
    }
  });

  const boundaries = [
    ["issue", "orders.issue"], ["issue", "orders.authority"], ["verify", "orders.verify"],
    ["verify", "orders.proof"], ["verify", "products.post-sales"], ["verify", "orders.sales"],
    ["cancel", "orders.disposition"], ["cancel", "couponusages.post-reverse-user"],
    ["cancel", "coupons.post-reverse-global"], ["cancel", "products.post-reverse-stock"],
    ["cancel", "orders.restored"], ["refund", "products.post-reverse-sales"],
    ["refund", "products.refund-stock"], ["refund", "orders.restored"],
    ["cancel", "checkouteffects.post-reverse-stock"], ["cancel", "inventorymovements.insert"],
    ["verify", "checkouteffects.post-sales"], ["verify", "products.clear"],
    ["cancel", "couponusages.clear"], ["cancel", "checkouteffects.post-reverse-user"],
  ];
  it.each(boundaries.flatMap(([action, write]) => ["before-", "after-", "lost-"].map(prefix => [action, prefix + write])))(
    "preserves the %s fence at %s", async (action, stage) => {
      const online = action === "issue" || action === "verify";
      const { key, cart, order, item, coupon, run, evidence } = await checkout(online ? "zarinpal" : "manual", action !== "issue");
      if (action === "refund") expect(await run(() => isolatedCheckoutLifecycle().manual(key, customer, evidence)))
        .toEqual({ status: "paid" });
      const job = worker(key, stage, cart, action);
      try {
        expect(await job.ready).toBe("ready");
        const lost = stage.startsWith("lost-");
        expect(await job.start()).toBe(lost ? "pending" : stage);
        if (!lost) expect(job.child.kill("SIGKILL")).toBe(true);
        expect(await job.exited).toBe(lost ? 0 : null);
        const current = await db.collection("orders").findOne({ _id: order._id });
        expect(current).toBeTruthy();
        const interruptedStock = stage.endsWith("products.refund-stock") && !stage.startsWith("before-");
        if (interruptedStock) {
          expect(await db.collection("products").findOne({ _id: item })).toMatchObject({
            stock: 2, soldCount: 0, stockVersion: 4, checkoutReceipt: { kind: "refund-stock", version: 4 },
          });
          expect(await db.collection("inventorymovements").countDocuments({ product: item })).toBe(2);
          expect(current?.stockRestored).toBe(false);
        }
        const owner = current!.settlement.worker;
        if (owner) {
          expect(await run(() => isolatedCheckoutLifecycle().resume(key, customer, owner))).toEqual({ status: "pending" });
          const confirmed = await withIsolatedCheckout(db, () => isolatedCheckoutLifecycle().resume(key, customer, owner),
            gateway, proof => ({ terminated: proof.owner === owner && proof.order === String(order._id) &&
              (job.child.signalCode === "SIGKILL" || job.child.exitCode === 0), drained: job.drained() }), authority);
          expect(confirmed.status).toBe(action === "verify" ? "paid" : action === "refund" ? "refunded" : "cancelled");
        }
        const terminal = await db.collection("orders").findOne({ _id: order._id });
        const restored = terminal!.stockRestored;
        const paid = terminal!.payment.status === "paid";
        expect(await db.collection("products").findOne({ _id: item })).toMatchObject({ stock: restored ? 2 : 0, soldCount: paid ? 2 : 0 });
        expect(await db.collection("coupons").findOne({ _id: coupon })).toMatchObject({ usedCount: restored && action === "cancel" ? 0 : 1 });
        expect(await db.collection("inventorymovements").countDocuments({ product: item })).toBe(restored ? 4 : 2);
        if (interruptedStock) {
          const product = await db.collection("products").findOne({ _id: item });
          expect(product?.stockVersion).toBe(4);
          expect(product?.checkoutReceipt).toBeUndefined();
          const receipts = await db.collection(CheckoutEffect.collection.name).find({
            "receipt.target": String(item), "receipt.kind": { $in: ["post-sales", "post-reverse-sales", "refund-stock"] },
          }).sort({ "receipt.version": 1 }).toArray();
          expect(receipts.map(row => [row.receipt.kind, row.receipt.version])).toEqual([
            ["post-sales", 2], ["post-reverse-sales", 3], ["refund-stock", 4],
          ]);
          expect(await run(() => isolatedCheckoutLifecycle().dispose(key, customer, "refund", evidence)))
            .toEqual({ status: "refunded" });
        }
        if (action === "issue" || stage.endsWith("orders.verify") || stage === "before-orders.proof") {
          expect(restored).toBe(false);
          expect(paid).toBe(false);
          expect(await run(() => isolatedCheckoutLifecycle().dispose(key, customer, "cancel", evidence))).toEqual({ status: "pending" });
        }
      } finally {
        if (job.child.exitCode === null && !job.child.signalCode) job.child.kill("SIGKILL");
        await job.exited;
      }
    });

  it.each(["purchased", "variant", "consignment", "online"])("executes the actual guarded route for %s", async kind => {
    const { item, coupon, cart, variantId } = await seed(2, 1, kind === "variant");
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
    expect(order?.items[0].variantId).toEqual(variantId ?? null);
    expect(order?.payment.retryToken).toBeUndefined();
    expect(order?.settlement.saleHash).toBe(order?.settlement.manifestHash);
    expect(order?.settlement.saleHash).toMatch(/^[a-f0-9]{64}$/);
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
        if (stage.endsWith("products.update") || stage.endsWith("coupons.update")) {
          const before = stage.startsWith("before-");
          const stock = stage.endsWith("products.update");
          const target = stock ? await db.collection("products").findOne({ _id: item })
            : await db.collection("coupons").findOne({ _id: coupon });
          expect(target).toMatchObject(stock ? { stock: before ? 2 : 0, stockVersion: before ? 0 : 1 }
            : { usedCount: before ? 0 : 1, checkoutRevision: before ? 0 : 1 });
          if (before) expect(target?.checkoutReceipt).toBeUndefined();
          else expect(target?.checkoutReceipt).toMatchObject({ kind: stock ? "stock" : "global", attempt: claim!._id });
        }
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
    "lost-checkoutattempts.committed", "lost-orders.update", "before-orders.seal", "after-orders.seal",
    "lost-orders.seal"])("checks admission and completion at %s", async stage => {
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
