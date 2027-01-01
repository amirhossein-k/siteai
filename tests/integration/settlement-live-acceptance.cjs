/* eslint-disable @typescript-eslint/no-require-imports */
// Standalone, on a fresh isolated Linux network with a private MongoDB 7
// on 127.0.0.1:27018. No inherited app configuration or provider transport.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const Module = require("node:module");
const ts = require("typescript");
const root = process.cwd();
assert.equal(process.platform, "linux");
assert.deepEqual(Object.keys(require("node:os").networkInterfaces()), ["lo"]);
assert.equal(fs.readFileSync("/proc/net/route", "utf8").trim().split("\n").length, 1);
assert.ok(fs.existsSync("/.dockerenv"));
assert.equal(process.env.FINANCIAL_TEST, "isolated");
const uri = "mongodb://127.0.0.1:27018/marlooai?directConnection=true&serverSelectionTimeoutMS=3000";
const operator = crypto.generateKeyPairSync("ed25519");
const reviewer = crypto.generateKeyPairSync("ed25519");
const pub = pair => pair.publicKey.export({ type: "spki", format: "der" }).toString("hex");
const sign = (pair, data) => crypto.sign(null, Buffer.from(JSON.stringify(data)), pair.privateKey).toString("hex");
const nonce = () => crypto.randomBytes(32).toString("hex");
const epoch = nonce(), artifact = nonce(), evidence = nonce();
const secret = nonce();
const origin = "http://127.0.0.1:3000";
const gateway = crypto.randomUUID();
Object.assign(process.env, {
  NODE_ENV: "production", MONGODB_URI: uri, NEXTAUTH_SECRET: secret, NEXTAUTH_URL: origin,
  NEXT_PUBLIC_APP_URL: origin, ZARINPAL_MERCHANT_ID: gateway, SETTLEMENT_CONTROL_EPOCH: epoch,
  SETTLEMENT_LIVE_ARTIFACT: artifact, SETTLEMENT_LIVE_OPERATOR_KEY: pub(operator), SETTLEMENT_LIVE_BANK_KEY: pub(reviewer),
});
const requests = new Map();
let issued = 0, verified = 0, unknown = false;
global.fetch = async (url, opts) => {
  const request = JSON.parse(opts.body);
  assert.equal(request.merchant_id, gateway);
  assert.equal(request.currency, "IRT");
  assert.equal(opts.method, "POST");
  if (url === "https://payment.zarinpal.com/pg/v4/payment/request.json") {
    const authority = "A" + String(++issued).padStart(35, "0");
    requests.set(authority, request.amount);
    return Response.json({ data: { code: 100, authority }, errors: [] });
  }
  assert.equal(url, "https://payment.zarinpal.com/pg/v4/payment/verify.json");
  assert.equal(request.amount, requests.get(request.authority));
  verified++;
  if (unknown) throw Error("synthetic transport failure");
  return Response.json({ data: { code: 100, ref_id: 5000 + verified }, errors: [] });
};
const original = Module._resolveFilename;
Module._resolveFilename = function (name, ...args) {
  return original.call(this, name.startsWith("@/") ? path.join(root, "src", name.slice(2)) : name, ...args);
};
const js = Module._extensions[".js"];
Module._extensions[".ts"] = Module._extensions[".js"] = (mod, file) => {
  if (!file.startsWith(root + "/src/")) return js(mod, file);
  const compiled = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
  });
  mod._compile(compiled.outputText, file);
};
const { NextRequest } = require("next/server");
const { encode } = require("next-auth/jwt");
const mongoose = require("mongoose");
const { Types } = mongoose;
const route = (name, method = "POST") => require("@/app/api/" + name + "/route")[method];
const { liveAdmission } = require("@/lib/settlement-live");
const { dbConnect } = require("@/lib/dbConnect");
const User = require("@/models/User").default;
const Product = require("@/models/Product").default;
let stage = "start";
async function call(actor, name, data, status, method = "POST", query = "", headers = {}, params) {
  stage = method + " " + name;
  if (actor) headers.authorization = "Bearer " + await encode({ secret, token: {
    id: String(actor._id), role: actor.role, tokenVersion: 0, name: "Synthetic",
  } });
  const req = new NextRequest(origin + "/api/" + name + query, {
    method, headers, ...(data ? { body: JSON.stringify(data) } : {}),
  });
  const result = await route(name, method)(req, { params: Promise.resolve(params) });
  assert.equal(result.status, status, stage + " HTTP " + result.status);
  if (result.status === 307) return result.headers.get("location");
  return result.json();
}
async function main() {
  const client = new mongoose.mongo.MongoClient(uri);
  await client.connect();
  assert.equal((await client.db().command({ buildInfo: 1 })).versionArray[0], 7);
  assert.equal((await client.db().listCollections().toArray()).length, 0);
  assert.equal(client.options.hosts.length, 1);
  assert.equal(String(client.options.hosts[0]), "127.0.0.1:27018");
  await client.close();
  const db = (await dbConnect()).connection.db;
  assert.equal(db.databaseName, "marlooai");
  const controls = db.collection("settlementcontrols");
  await assert.rejects(liveAdmission(db));
  process.env.SETTLEMENT_CONTROL_MODE = "live";
  await assert.rejects(liveAdmission(db));
  const bank = pub(reviewer);
  const control = { _id: "marketplace", epoch, artifact, evidence, bank, state: "live",
    signature: sign(operator, ["marloo-live-v1", "marlooai", epoch, artifact, evidence, bank, "drained", "new-only"]) };
  await controls.insertOne({ ...control, signature: "0".repeat(128) });
  await assert.rejects(liveAdmission(db));
  await controls.replaceOne({ _id: control._id }, control);
  const live = await liveAdmission(db);
  console.log("PASS admission, MongoDB " + (await db.command({ buildInfo: 1 })).version);
  const admin = await User.create({ name: "Test", role: "admin", phone: "00000000001" });
  const customer = await User.create({ name: "Test", role: "customer", phone: "00000000002" });
  const other = await User.create({ name: "Test", role: "customer", phone: "00000000003" });
  await call(null, "admin/settlement/orders", {}, 401);
  await call(other, "admin/settlement/orders", {}, 403);
  const newUser = await call(admin, "admin/users", { name: "Synthetic", phone: "00000000004",
    password: nonce(), role: "supplier", balance: 12345 }, 201);
  const seller = await User.findById(newUser._id).lean();
  const supplierId = newUser.supplierId;
  const supplier = new Types.ObjectId(supplierId);
  const opening = await db.collection("settlementopenings").findOne({ _id: supplier });
  assert.equal(opening.balance, 0);
  assert.equal(opening.reserve, 0);
  assert.equal(opening.revision, 0);
  const wallet = () => call(seller, "supplier/wallet", null, 200, "GET");
  assert.equal((await wallet()).balance, 0);
  console.log("PASS authenticated new supplier and zero opening");
  const common = { name: "Synthetic", price: 100, supplierPrice: 60, stock: 12, category: String(new Types.ObjectId()) };
  const consigned = await call(seller, "supplier/products", { ...common, slug: "consigned" }, 201);
  const product = String(new Types.ObjectId());
  const lots = [
    { quantity: 1, cost: 0, acquiredAt: new Date(1).toISOString(), ref: "one" },
    { quantity: 11, cost: 30, acquiredAt: new Date(2).toISOString(), ref: "two" },
  ];
  const inventory = { product, supplier: supplierId, category: common.category, name: common.name, price: common.price,
    slug: "purchased", lots, signature: sign(reviewer, ["marloo-owned-v1", live.version, String(admin._id),
      supplierId, product, common.category, "purchased", common.name, common.price, "IRT",
      lots.map(lot => [lot.ref, lot.quantity, lot.cost, lot.acquiredAt])]) };
  const intake = (actor, action, input, status) => call(actor, "admin/settlement/intake", { action, input }, status);
  await intake(seller, "owned", inventory, 403);
  await intake(admin, "owned", { ...inventory, price: 99 }, 409);
  await intake(admin, "owned", inventory, 201);
  await intake(admin, "owned", inventory, 409);
  const purchased = await Product.findById(product);
  assert.equal(purchased.sourcing, "purchased");
  assert.equal(purchased.checkoutScope, live.scope);
  assert.equal(await db.collection("inventorymovements").countDocuments({ type: "receipt" }), 2);
  assert.equal(await db.collection("settlementstockreceipts").countDocuments(), 2);
  console.log("PASS signed inventory intake and duplicate rejection");
  const checkout = async (id, method, quantity = 1) => {
    const headers = { "x-checkout-attempt": crypto.randomUUID(), "x-checkout-customer": String(customer._id) };
    const body = { items: [{ id: String(id), price: 100, quantity }], paymentMethod: method,
      shippingAddress: { fullName: "Test", phone: "000", address: "Test" } };
    const order = await call(customer, "checkout", body, 201, "POST", "", { ...headers });
    assert.ok(order.orderId);
    const again = await call(customer, "checkout", body, method === "manual" ? 200 : 202, "POST", "", { ...headers });
    assert.equal(again.status, method === "manual" ? "committed" : "pending");
    if (method === "manual") assert.equal(again.orderId, order.orderId);
    return order;
  };
  const verify = (order, status = 307) => call(null, "payment/verify", null, status, "GET",
    "?Status=NOK&orderId=" + order.orderId + "&Authority=" + order.paymentUrl.split("/").pop());
  const signed = (order, action, amount) => {
    const reference = crypto.randomUUID();
    return { orderId: order.orderId, amount, reference, action, reason: "Synthetic",
      signature: sign(reviewer, ["marloo-bank-v1", live.version, String(admin._id), action, order.orderId, "IRT", amount, reference]) };
  };
  const bought = await checkout(purchased._id, "zarinpal", 2);
  assert.match(await verify(bought), /status=success/);
  assert.match(await verify(bought), /status=success/);
  assert.equal(issued, 1);
  assert.equal(verified, 1);
  assert.equal(await db.collection("supplierorders").countDocuments(), 0);
  assert.equal(await db.collection("transactions").countDocuments(), 0);
  const sold = await db.collection("inventorymovements").find({ type: "sale" }).toArray();
  assert.deepEqual(sold.map(row => row.unitCost).sort((a,b) => a-b), [0,30]);
  assert.equal((await Product.findById(purchased._id)).stock, 10);
  console.log("PASS owned FIFO, zero payable, gateway replay");
  const refund = signed(bought, "refund", 200);
  await call(admin, "admin/orders/refund", { ...refund, signature: "0".repeat(128) }, 409);
  await call(admin, "admin/orders/refund", refund, 200);
  await call(admin, "admin/orders/refund", refund, 200);
  assert.equal((await Product.findById(purchased._id)).stock, 12);
  assert.equal(await db.collection("inventorymovements").countDocuments({ type: "return_restock" }), 2);
  console.log("PASS signed refund, FIFO and replay");
  const sale = await checkout(consigned._id, "manual");
  const group = await db.collection("supplierorders").findOne({ order: new Types.ObjectId(sale.orderId) });
  const delivery = status => call(seller, "supplier/orders", { status }, 200, "PUT", "?id=" + group._id);
  for (const status of ["confirmed", "shipped", "delivered"]) await delivery(status);
  assert.equal((await wallet()).balance, 0);
  const payment = signed(sale, "manual", 100);
  await call(admin, "admin/settlement/orders", { ...payment, amount: 99 }, 409);
  await call(admin, "admin/settlement/orders", payment, 200);
  await call(admin, "admin/settlement/orders", payment, 200);
  await delivery("delivered");
  assert.equal((await wallet()).balance, 60);
  assert.equal(await db.collection("transactions").countDocuments({ type: "order_credit" }), 1);
  await call(admin, "admin/orders/refund", signed(sale, "refund", 100), 409);
  console.log("PASS delivery before payment, credit once, credited refund held");
  // A synthetic payout profile only. No account number or transfer.
  const iban = "IR" + "0".repeat(24);
  const destination = { supplier: supplierId, iban, ownerName: "Synthetic",
    signature: sign(reviewer, ["marloo-destination-v1", live.version, String(admin._id), supplierId, iban, "Synthetic"]) };
  await intake(seller, "destination", destination, 403);
  await intake(admin, "destination", { ...destination, ownerName: "Changed" }, 409);
  await intake(admin, "destination", destination, 201);
  await intake(admin, "destination", destination, 409);
  console.log("PASS signed payout profile, no account replacement");
  const payout = { supplierId, request: String(new Types.ObjectId()), amount: 40 };
  await call(seller, "supplier/wallet", payout, 200);
  await call(seller, "supplier/wallet", payout, 200);
  assert.equal((await wallet()).pendingReserve, 40);
  const queue = await call(admin, "admin/payouts", null, 200, "GET", "?status=pending");
  assert.equal(queue.length, 1);
  const decision = { transactionId: queue[0]._id, action: "approve" };
  await call(admin, "admin/payouts", decision, 200);
  await call(admin, "admin/payouts", decision, 200);
  await call(admin, "admin/payouts", { ...decision, action: "reject", reason: "Synthetic" }, 409);
  const after = await wallet();
  assert.equal(after.balance, 20);
  assert.equal(after.pendingReserve, 0);
  console.log("PASS payout reserve and single internal debit");
  const cancel = await checkout(consigned._id, "manual");
  const params = { id: cancel.orderId };
  await call(other, "orders/[id]/cancel", {}, 404, "POST", "", {}, params);
  await call(customer, "orders/[id]/cancel", {}, 200, "POST", "", {}, params);
  await call(customer, "orders/[id]/cancel", {}, 200, "POST", "", {}, params);
  assert.equal((await Product.findById(consigned._id)).stock, 11);
  console.log("PASS customer ownership, cancellation and replay");
  const paidFirst = await checkout(consigned._id, "zarinpal");
  assert.match(await verify(paidFirst), /status=success/);
  const paidGroup = await db.collection("supplierorders").findOne({ order: new Types.ObjectId(paidFirst.orderId) });
  for (const status of ["confirmed", "shipped", "delivered"]) {
    await call(seller, "supplier/orders", { status }, 200, "PUT", "?id=" + paidGroup._id);
  }
  assert.equal((await wallet()).balance, 80);
  const second = { ...payout, request: String(new Types.ObjectId()), amount: 10 };
  await call(seller, "supplier/wallet", second, 200);
  const pending = await call(admin, "admin/payouts", null, 200, "GET", "?status=pending");
  assert.equal(pending.length, 1);
  const reject = { transactionId: pending[0]._id, action: "reject", reason: "Synthetic" };
  await call(admin, "admin/payouts", reject, 200);
  await call(admin, "admin/payouts", reject, 200);
  assert.equal((await wallet()).balance, 80);
  assert.equal((await wallet()).pendingReserve, 0);
  console.log("PASS payment before delivery, payout rejection and replay");
  const held = await checkout(consigned._id, "zarinpal");
  unknown = true;
  await verify(held, 202);
  await verify(held, 202);
  await call(customer, "orders/[id]/cancel", {}, 409, "POST", "", {}, { id: held.orderId });
  assert.equal(issued, 3);
  assert.equal(verified, 3);
  assert.equal((await Product.findById(consigned._id)).stock, 9);
  assert.equal((await wallet()).balance, 80);
  console.log("PASS unknown callback, fenced inventory and no duplicate provider request");
}
main().catch(error => {
  console.error(stage, error.message, error.stack?.split("\n").slice(1, 5).join("\n"));
  process.exitCode = 1;
}).finally(() => mongoose.disconnect());
