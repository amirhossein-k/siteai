import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { Types, type mongo } from "mongoose";
import CheckoutAttempt from "@/models/CheckoutAttempt";
import { mongoStore } from "./supplier-settlement";
import type { checkCart, readCheckout } from "./checkout-cart";

type Body = NonNullable<Awaited<ReturnType<typeof readCheckout>>>;
type Identities = Extract<Awaited<ReturnType<typeof checkCart>>, { identities: unknown }>["identities"];
type Attempt = {
  _id: string;
  customer: Types.ObjectId;
  order: Types.ObjectId;
  request: string;
  intent: string;
  owner: string;
  method: "manual" | "zarinpal";
  state: "claimed" | "committed";
  amount?: number;
};
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const validAttempt = (key: string | null): key is string =>
  !!key && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(key);
const durable = { writeConcern: { w: 1 as const, j: true } };
const hold = { status: "pending" } as const;
const conflict = { status: "conflict" } as const;

function fingerprint(customer: string, body: Body) {
  const { fullName, phone, address, postalCode } = body.shippingAddress;
  const lines = body.items.map(line => [line.id, line.variantId ?? null, line.quantity, line.price]);
  lines.sort((a, b) => String(a[0]).localeCompare(String(b[0])) || String(a[1]).localeCompare(String(b[1])));
  return digest([customer, lines, body.paymentMethod ?? "manual", [fullName, phone, address, postalCode ?? ""],
    body.couponCode ?? ""]);
}

// Only an explicit test caller can enter this context. No HTTP parameter,
// dotenv setting or process-wide switch enables it. The context carries the
// isolated connection, never ownership of a claim or an in-memory lock.
const isolated = new AsyncLocalStorage<ReturnType<typeof store>>();
export function withIsolatedCheckout<T>(db: mongo.Db, run: () => T, mockGateway?: (order: string, amount: number) => Promise<void>) {
  if (process.env.NODE_ENV !== "test" || !/^it_checkout_[a-z0-9]+$/.test(db.databaseName)) {
    throw new Error("Isolated checkout test database required");
  }
  mongoStore(db);
  return isolated.run(store(db, mockGateway), run);
}
export const checkoutAttempts = () => isolated.getStore();

function store(db: mongo.Db, mockGateway?: (order: string, amount: number) => Promise<void>) {
  const attempts = db.collection<Attempt>(CheckoutAttempt.collection.name);
  const orders = db.collection("orders");
  const read = { readPreference: "primary" as const, maxTimeMS: 1500 };
  const owned = (key: string, customer: string) => {
    if (!validAttempt(key) || !/^[a-f0-9]{24}$/.test(customer)) throw new Error("Invalid checkout identity");
    return { _id: digest(key), customer: new Types.ObjectId(customer) };
  };
  const orderScope = (claim: Attempt, amount: number) => ({
    _id: claim.order, customer: claim.customer, checkoutAttempt: claim.intent,
    totalAmount: amount, status: "pending_payment", stockRestored: false,
    settlement: { $exists: false }, "payment.method": claim.method, "payment.status": "pending",
    "payment.issuance": { $exists: false }, "payment.unpaidProof": { $exists: false },
  });
  async function status(key: string, customer: string, body?: Body, expected?: Attempt) {
    const scope = owned(key, customer);
    const record = await attempts.findOne({ _id: scope._id }, read);
    if (!record) return { status: "absent" } as const;
    if (record._id !== scope._id) return hold;
    if (!(record.customer instanceof Types.ObjectId) || !record.customer.equals(scope.customer)) {
      return body ? conflict : { status: "absent" } as const;
    }
    if (body && record.request !== fingerprint(customer, body)) return conflict;
    if (!(record.order instanceof Types.ObjectId) || !validAttempt(record.owner) ||
        typeof record.intent !== "string" || typeof record.request !== "string" ||
        !/^[a-f0-9]{64}$/.test(record.intent) || !/^[a-f0-9]{64}$/.test(record.request) ||
        record.state !== "committed" || record.method !== "manual" ||
        !Number.isSafeInteger(record.amount) || record.amount! < 0) return hold;
    if (expected && (!record.order.equals(expected.order) || record.intent !== expected.intent ||
        record.request !== expected.request || record.owner !== expected.owner || record.amount !== expected.amount)) {
      return hold;
    }
    const order = await orders.findOne({ ...orderScope(record, record.amount!),
      "payment.retryToken": { $exists: false }, "payment.authority": "" }, { ...read, projection: { _id: 1 } });
    return order && record.order.equals(order._id) ? { status: "committed" as const, orderId: String(record.order) } : hold;
  }

  async function admit(key: string, customer: string, body: Body, identities: Identities) {
    const scope = owned(key, customer);
    const request = fingerprint(customer, body);
    const sellers = [...identities].sort(([a], [b]) => a.localeCompare(b));
    const claim: Attempt = { ...scope, request, intent: digest([scope._id, request, sellers]),
      order: new Types.ObjectId(), owner: randomUUID(), method: body.paymentMethod ?? "manual", state: "claimed" };
    try {
      const result = await attempts.insertOne(claim, durable);
      if (result.acknowledged && result.insertedId === claim._id) return { status: "winner" as const, claim };
    } catch {
      // Even if our insert succeeded, a lost acknowledgement cannot grant
      // permission to start any effect. Resolve only from persisted evidence.
    }
    const existing = await status(key, customer, body);
    return existing.status === "absent" ? hold : existing;
  }

  async function complete(key: string, claim: Attempt, amount: number) {
    if (!validAttempt(key) || digest(key) !== claim._id || claim.state !== "claimed" ||
        claim.method !== "manual" || !Number.isSafeInteger(amount) || amount < 0) return hold;
    const filter = { ...orderScope(claim, amount), "payment.retryToken": claim.owner, "payment.authority": "" };
    try {
      const current = await orders.findOne(filter, { ...read, projection: { _id: 1 } });
      if (!current || !claim.order.equals(current._id)) return hold;
      const saved = await attempts.updateOne({ ...claim, state: "claimed", amount: { $exists: false } },
        { $set: { state: "committed", amount } }, durable);
      if (!saved.acknowledged || saved.matchedCount !== 1) return hold;
      // The order remains fenced until the exact receipt has been written.
      const order = await orders.updateOne(filter, { $unset: { "payment.retryToken": "" } }, durable);
      if (!order.acknowledged || order.matchedCount !== 1) return hold;
    } catch {
      // The final receipt may have committed. Only an exact matching receipt
      // and owned order can confirm it. Never repeat the writes.
    }
    const result = await status(key, String(claim.customer), undefined, { ...claim, amount });
    return result.status === "committed" ? result : hold;
  }
  return { db, status, admit, complete, mockGateway };
}
