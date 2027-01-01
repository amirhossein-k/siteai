import { liveAdmission, type LiveAdmission } from "./settlement-live";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { Types, type mongo } from "mongoose";
import CheckoutAttempt from "@/models/CheckoutAttempt";
import { cancellationFence, mongoStore, sealSale, settlementGroupId, VERSION } from "./supplier-settlement";
import type { checkCart, readCheckout } from "./checkout-cart";

import { checkoutEffects, durable, planBinding, type Plan } from "./checkout-effects";
import type { CheckoutAuthority, IssueRequest } from "./checkout-lifecycle";

export type Body = NonNullable<Awaited<ReturnType<typeof readCheckout>>>;
export type Identities = Extract<Awaited<ReturnType<typeof checkCart>>, { identities: unknown }>["identities"];
export type Attempt = {
  _id: string;
  version?: string;
  customer: Types.ObjectId;
  order: Types.ObjectId;
  request: string;
  intent: string;
  owner: string;
  method: "manual" | "zarinpal";
  plan: Plan;
  state: "claimed" | "applying" | "ordering" | "sealed" | "committed" | "abandoning" | "abandoned";
  recovery?: string;
  amount?: number;
};
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const validAttempt = (key: string | null): key is string =>
  !!key && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(key);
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
// A test coordinator can attest a specific worker exit and drain. A receipt
// token alone is never permission to take over an interrupted operation.
type ConfirmDrain = (identity: { attempt: string; owner: string; customer: string; order: string;
  recovery?: string; disposition: "resume" | "abandoned" }) => { terminated: boolean; drained: boolean };
export function withIsolatedCheckout<T>(db: mongo.Db, run: () => T,
  mockGateway?: (request: IssueRequest) => Promise<unknown>, confirmDrain?: ConfirmDrain, trusted?: CheckoutAuthority) {
  if (process.env.NODE_ENV !== "test" || !/^it_checkout_[a-z0-9]+$/.test(db.databaseName)) {
    throw new Error("Isolated checkout test database required");
  }
  mongoStore(db);
  return isolated.run(store(db, mockGateway, confirmDrain, trusted), run);
}
export const checkoutAttempts = () => isolated.getStore();

// Only server entry points can establish this context. No test provider,
// synthetic namespace, or caller-supplied drain proof is accepted here.
export async function withLiveCheckout<T>(db: mongo.Db, run: () => Promise<T>, trusted?: CheckoutAuthority) {
  const live = await liveAdmission(db);
  return isolated.run(store(db, undefined, undefined, trusted, live), run);
}

function store(db: mongo.Db, mockGateway?: (request: IssueRequest) => Promise<unknown>, confirmDrain?: ConfirmDrain,
  trusted?: CheckoutAuthority, live?: LiveAdmission) {
  const version = live?.version ?? VERSION;
  const effects = () => checkoutEffects(db);
  const scoped = () => isolated.getStore()?.db === db && (live ? process.env.NODE_ENV === "production" &&
    isolated.getStore()?.live === live : process.env.NODE_ENV === "test" && !isolated.getStore()?.live);
  const attempts = db.collection<Attempt>(CheckoutAttempt.collection.name);
  const orders = db.collection("orders");
  const read = { readPreference: "primary" as const, maxTimeMS: 1500 };
  const owned = (key: string, customer: string) => {
    if (!validAttempt(key) || !/^[a-f0-9]{24}$/.test(customer)) throw new Error("Invalid checkout identity");
    return { _id: digest(key), customer: new Types.ObjectId(customer) };
  };
  const orderScope = (claim: Attempt, amount: number) => ({
    customer: claim.customer, checkoutAttempt: claim.intent,
    totalAmount: amount, status: "pending_payment", stockRestored: false,
    ...cancellationFence(String(claim.order), true, version), "settlement.paymentProof": { $exists: false },
    "settlement.issuance": { $exists: false }, "settlement.disposition": { $exists: false },
    "settlement.nonpayment": { $exists: false }, "payment.method": claim.method, "payment.status": "pending",
    "payment.paidAt": null, "payment.refId": { $in: [null, ""] }, "payment.cardPan": { $in: [null, ""] },
    "payment.issuance": { $exists: false }, "payment.unpaidProof": { $exists: false },
  });
  const groupId = (claim: Attempt, seller: string) => settlementGroupId(String(claim.order), seller);
  function manifest(claim: Attempt, items: mongo.Document[]) {
    const sellers = new Set(claim.plan.lines.filter(line => line.source === "consignment").map(line => line.seller));
    const groups = [...sellers].map(seller => {
      const lines = items.filter(item => String(item.supplier) === seller && item.saleSourcing === "consignment");
      return { _id: groupId(claim, seller), supplier: new Types.ObjectId(seller), order: claim.order,
        settlementVersion: version, status: "pending", isPaidOut: false, deliveredAt: null,
        items: lines, amountOwed: lines.reduce((total, item) => total + item.quantity * item.supplierPrice, 0) };
    });
    const seal = sealSale({ _id: claim.order, checkoutAttempt: claim.intent, totalAmount: claim.plan.total,
      items: items as Parameters<typeof sealSale>[0]["items"] }, groups as Parameters<typeof sealSale>[1], version);
    return { version, groups: seal.groups, manifestHash: seal.saleHash, credited: {}, claims: {} };
  }
  async function evidence(claim: Attempt, order: mongo.Document, postOrder = false) {
    if (claim.version !== live?.version || !scoped()) return false;
    await effects().verify(claim, postOrder);
    const { lines, coupon, subtotal, total } = claim.plan;
    if (order.totalAmount !== total || order.subtotalAmount !== subtotal || !Array.isArray(order.items) ||
        order.items.length !== lines.length || (coupon ? !order.discount ||
        order.discount.released !== (postOrder && order.stockRestored === true && order.settlement?.disposition?.action === "cancel") ||
        String(order.discount.couponId) !== coupon.id || order.discount.amount !== coupon.discount ||
        order.discount.code !== coupon.code || order.discount.type !== coupon.type ||
        order.discount.value !== coupon.value : order.discount != null)) return false;
    const matches = (item: mongo.Document, line: Plan["lines"][number]) =>
      String(item.product) === line.product && String(item.variantId ?? "") === (line.variant ?? "") &&
      item.quantity === line.quantity && item.supplierPrice === line.wholesale;
    const groups = await db.collection("supplierorders").find({ order: claim.order }, read).limit(lines.length + 1).toArray();
    const seal = sealSale(order as Parameters<typeof sealSale>[0], groups as Parameters<typeof sealSale>[1], version);
    const marked = order.settlement;
    if (!marked || marked.version !== version || marked.manifestHash !== seal.saleHash ||
        (marked.saleHash !== undefined && marked.saleHash !== seal.saleHash) ||
        JSON.stringify(marked.groups) !== JSON.stringify(seal.groups) ||
        !marked.claims || !marked.credited || (!postOrder && (Object.keys(marked.claims).length ||
          Object.keys(marked.credited).length || marked.fulfillment !== undefined))) return false;
    const sellers = new Set(lines.filter(line => line.source === "consignment").map(line => line.seller));
    if (groups.length !== sellers.size) return false;
    for (const line of lines) {
      const items = order.items.filter((item: mongo.Document) => matches(item, line));
      const item = items[0];
      if (items.length !== 1 || String(item.supplier) !== line.seller || item.price !== line.price ||
          item.originalPrice !== line.original || item.discountAmount !== line.original - line.price ||
          item.saleSourcing !== line.source || (line.source === "purchased"
            ? item.fifoConsumedCost !== line.cost || item.fifoUnitCost !== line.cost / line.quantity
            : item.fifoConsumedCost !== undefined || item.fifoUnitCost !== null)) return false;
    }
    for (const seller of sellers) {
      const group = groups.find(row => groupId(claim, seller).equals(row._id));
      const expected = lines.filter(line => line.source === "consignment" && line.seller === seller);
      const disposed = postOrder && !!marked.disposition && group?.settlementDisposition === marked.disposition.binding;
      const allowed = disposed ? ["cancelled"] : postOrder ? ["pending", "confirmed", "shipped", "delivered", "rejected"] : ["pending"];
      if (!group || String(group.supplier) !== seller || !allowed.includes(group.status) ||
          (group.status === "delivered" ? !(group.deliveredAt instanceof Date) ||
            !Number.isFinite(group.deliveredAt.getTime()) : group.deliveredAt != null) ||
          (order.stockRestored && !disposed) || group.isPaidOut !== false ||
          group.settlementVersion !== version || group.settlementManifest !== seal.saleHash ||
          group.settlementDisposition !== undefined && !disposed ||
          group.items?.length !== expected.length ||
          group.amountOwed !== expected.reduce((sum, line) => sum + line.quantity * line.wholesale, 0) ||
          !expected.every(line => group.items.some((item: mongo.Document) => matches(item, line)))) return false;
    }
    return true;
  }

  async function status(key: string, customer: string, body?: Body, expected?: Attempt) {
    const scope = owned(key, customer);
    const record = await attempts.findOne({ _id: scope._id }, read);
    if (!record) return { status: "absent" } as const;
    if (record._id !== scope._id) return hold;
    if (!(record.customer instanceof Types.ObjectId) || !record.customer.equals(scope.customer)) {
      return body ? conflict : { status: "absent" } as const;
    }
    if (record.version !== live?.version) return hold;
    if (body && record.request !== fingerprint(customer, body)) return conflict;
    if (!(record.order instanceof Types.ObjectId) || !validAttempt(record.owner) ||
        typeof record.intent !== "string" || typeof record.request !== "string" ||
        !/^[a-f0-9]{64}$/.test(record.intent) || !/^[a-f0-9]{64}$/.test(record.request) ||
        record.state !== "committed" || record.method !== "manual" || record.recovery !== undefined ||
        !Number.isSafeInteger(record.amount) || record.amount! < 0) return hold;
    if (expected && (!record.order.equals(expected.order) || record.intent !== expected.intent ||
        record.request !== expected.request || record.owner !== expected.owner || record.amount !== expected.amount)) {
      return hold;
    }
    const order = await orders.findOne({ ...orderScope(record, record.amount!),
      "payment.retryToken": { $exists: false }, "payment.authority": "" }, read);
    try {
      return order && record.order.equals(order._id) && order.settlement?.saleHash === order.settlement?.manifestHash &&
        await evidence(record, order)
        ? { status: "committed" as const, orderId: String(record.order) } : hold;
    } catch {
      return hold;
    }
  }

  async function admit(key: string, customer: string, body: Body, identities: Identities) {
    const scope = owned(key, customer);
    const request = fingerprint(customer, body);
    const existing = await status(key, customer, body);
    if (existing.status !== "absent") return existing;
    const plan = await effects().prepare(body, customer, identities);
    const initial = { ...scope, ...(live ? { version } : {}), request, plan, order: new Types.ObjectId(), owner: randomUUID(),
      method: body.paymentMethod ?? "manual", state: "claimed" as const };
    const claim: Attempt = { ...initial, intent: planBinding(initial) };
    try {
      const result = await attempts.insertOne(claim, durable);
      if (result.acknowledged && result.insertedId === claim._id) return { status: "winner" as const, claim };
    } catch {
      // Even if our insert succeeded, a lost acknowledgement cannot grant
      // permission to start any effect. Resolve only from persisted evidence.
    }
    const replay = await status(key, customer, body);
    return replay.status === "absent" ? hold : replay;
  }

  async function execute(claim: Attempt) {
    if (!scoped()) throw new Error("Missing checkout scope");
    if (claim.state !== "claimed" || planBinding(claim) !== claim.intent) throw new Error("Invalid claim");
    const result = await attempts.updateOne({ ...claim, recovery: { $exists: false } },
      { $set: { state: "applying" } }, durable);
    if (!result.acknowledged || result.matchedCount !== 1) throw new Error("Unconfirmed claim");
    const reserved = await effects().execute(claim);
    await effects().verify(claim);
    const opened = await attempts.updateOne({ ...claim, state: "applying", recovery: { $exists: false } },
      { $set: { state: "ordering" } }, durable);
    if (!opened.acknowledged || opened.matchedCount !== 1) throw new Error("Unconfirmed effects");
    return reserved;
  }

  async function complete(key: string, claim: Attempt, amount: number, recovery?: string) {
    if (!scoped()) return hold;
    if (!validAttempt(key) || digest(key) !== claim._id || claim.state !== "claimed" ||
        claim.plan?.total !== amount || !Number.isSafeInteger(amount) || amount < 0) return hold;
    const filter = { ...orderScope(claim, amount), "payment.retryToken": claim.owner, "payment.authority": "" };
    try {
      const current = await orders.findOne(filter, read);
      if (!current || !claim.order.equals(current._id) || !await evidence(claim, current)) return hold;
      const seal = current.settlement.manifestHash;
      const exact = { ...filter, "settlement.manifestHash": seal, "settlement.groups": current.settlement.groups,
        items: current.items, discount: current.discount ?? null, subtotalAmount: current.subtotalAmount };
      if (current.settlement.saleHash === undefined) {
        const sealed = await orders.updateOne({ ...exact, "settlement.saleHash": { $exists: false } },
          { $set: { "settlement.saleHash": seal } }, durable);
        if (!sealed.acknowledged || sealed.matchedCount !== 1) return hold;
      }
      const confirmed = await orders.findOne({ ...exact, "settlement.saleHash": seal }, read);
      if (!confirmed || confirmed.settlement?.saleHash !== seal || !await evidence(claim, confirmed)) return hold;
      const saved = await attempts.updateOne({ ...claim, state: "ordering", recovery: recovery ?? { $exists: false },
        amount: { $exists: false } }, { $set: { state: claim.method === "manual" ? "committed" : "sealed", amount },
        $unset: { recovery: "" } }, durable);
      if (!saved.acknowledged || saved.matchedCount !== 1) return hold;
      // The order remains fenced until the exact receipt has been written.
      const order = await orders.updateOne({ ...exact, "settlement.saleHash": seal },
        { $unset: { "payment.retryToken": "" } }, durable);
      if (!order.acknowledged || order.matchedCount !== 1) return hold;
    } catch {
      // The final receipt may have committed. Only an exact matching receipt
      // and owned order can confirm it. Never repeat the writes.
    }
    const result = await status(key, String(claim.customer), undefined, { ...claim, amount });
    return result.status === "committed" ? result : hold;
  }
  // Trusted test coordinator only. The caller must have stopped and drained
  // the named worker, including its outstanding writes, before attesting this.
  // A second recovery worker cannot take over an outstanding recovery token.
  async function recover(key: string, customer: string, fencedOwner: string, disposition: "resume" | "abandoned",
    fencedRecovery?: string) {
    if (live || isolated.getStore()?.db !== db || process.env.NODE_ENV !== "test" ||
        (await db.command({ buildInfo: 1 })).versionArray?.[0] !== 7) return hold;
    const identity = owned(key, customer);
    const claim = await attempts.findOne(identity, read);
    if (!claim || !validAttempt(fencedOwner) || claim.owner !== fencedOwner || !claim.plan ||
        !(claim.order instanceof Types.ObjectId) || !(claim.customer instanceof Types.ObjectId) ||
        !Array.isArray(claim.plan.lines) || !claim.plan.lines.length || claim.plan.lines.length > 100 ||
        !["manual", "zarinpal"].includes(claim.method) || (claim.state !== "committed" && claim.amount !== undefined) ||
        !claim.customer.equals(identity.customer) || claim._id !== identity._id ||
        claim.intent !== planBinding(claim) || !["resume", "abandoned"].includes(disposition)) return hold;
    const proof = confirmDrain?.({ attempt: identity._id, owner: fencedOwner, customer, order: String(claim.order),
      recovery: fencedRecovery, disposition });
    if (proof?.terminated !== true || proof.drained !== true) return hold;
    const abandon = disposition === "abandoned";
    if (claim.state === "abandoned") return abandon && !claim.recovery ? { status: "abandoned" as const } : hold;
    if (claim.state === "committed") {
      if (abandon || claim.recovery || claim.method !== "manual" || claim.amount !== claim.plan.total) return hold;
      const filter = { ...orderScope(claim, claim.amount), "payment.retryToken": claim.owner, "payment.authority": "" };
      const order = await orders.findOne(filter, read);
      if (order && await evidence(claim, order)) {
        const unlocked = await orders.updateOne(filter, { $unset: { "payment.retryToken": "" } }, durable);
        if (!unlocked.acknowledged || unlocked.matchedCount !== 1) return hold;
      }
      return status(key, customer);
    }
    if (!["claimed", "applying", "abandoning", "ordering"].includes(claim.state) ||
        (claim.state === "ordering" && (abandon || claim.method !== "manual")) ||
        (claim.state === "abandoning" && !abandon) || claim.recovery !== fencedRecovery ||
        (fencedRecovery !== undefined && !validAttempt(fencedRecovery))) return hold;
    const recovery = randomUUID();
    const state = abandon ? "abandoning" : claim.state;
    const locked = await attempts.updateOne({ ...claim, recovery: fencedRecovery ?? { $exists: false } },
      { $set: { recovery, state } }, durable);
    if (!locked.acknowledged || locked.matchedCount !== 1) return hold;
    if (state === "ordering") return complete(key, { ...claim, state: "claimed", recovery }, claim.plan.total, recovery);
    if (await orders.findOne({ $or: [{ _id: claim.order }, { checkoutAttempt: claim.intent },
      { "payment.retryToken": claim.owner }, { "payment.issuance.token": claim.owner }] }, read) ||
        await db.collection("supplierorders").findOne({ order: claim.order }, read)) return hold;
    try {
      await effects().recover(claim, abandon, recovery);
    } catch {
      return hold;
    }
    const released = await attempts.updateOne({ ...claim, state, recovery },
      { $set: { state: abandon ? "abandoned" : "applying" }, $unset: { recovery: "" } }, durable);
    return released.acknowledged && released.matchedCount === 1 && abandon
      ? { status: "abandoned" as const } : hold;
  }
  return { db, live, version, scoped, status, admit, execute, complete: (key: string, claim: Attempt, amount: number) =>
    complete(key, claim, amount), recover, groupId, manifest, evidence, mockGateway, confirmDrain, trusted,
    load: (key: string, customer: string) => attempts.findOne(owned(key, customer), read),
    loadBound: (id: string, customer: string) => live && /^[a-f0-9]{64}$/.test(id)
      ? attempts.findOne({ _id: id, customer: new Types.ObjectId(customer), version }, read) : null,
    loadOrder: (order: Types.ObjectId, intent: string) => attempts.findOne({ order, intent }, read) };
}
