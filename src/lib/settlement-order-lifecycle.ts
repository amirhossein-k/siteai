import { createHash } from "node:crypto";
import { Types, type mongo } from "mongoose";
import Order from "@/models/Order";
import SupplierOrder from "@/models/SupplierOrder";
import { getEffectivePrice, type ProductDiscountInput } from "@/lib/product-pricing";
import { cancellationFence, mongoStore, sealSale, SettlementHold, VERSION } from "./supplier-settlement";

// Until cutover, the old writers may only claim records with no settlement
// state at all. This also excludes malformed, incomplete and credited records.
export const legacyOrderOnly = { settlement: { $exists: false } };
export const financialReview = "وضعیت تسویه سفارش نیاز به بررسی مالی دارد";

type Offer = { _id: unknown; price: number; supplierPrice?: number };
type Reserved = {
  product: Offer & {
    supplier: unknown; name: string; sourcing?: string; discount?: ProductDiscountInput;
    variants?: Offer[]; hasVariants?: boolean;
  };
  variantId?: string;
  quantity: number;
  pricedAt: Date;
  fifo?: { consumedCost: number; fifoUnitCost: number };
};

export function reservedSaleLine(entry: Reserved) {
  const { product, variantId, quantity, fifo } = entry;
  const variant = variantId ? product.variants?.find(row => String(row._id) === variantId) : undefined;
  if (variantId && !variant) throw new SettlementHold("reserved variant missing");
  const unitPrice = variant ? variant.price : product.price;
  const effective = getEffectivePrice(unitPrice, product.discount, entry.pricedAt);
  return {
    product: String(product._id), supplier: String(product.supplier), variantId: variantId ?? null,
    name: product.name, quantity, price: effective.finalPrice, originalPrice: unitPrice,
    discountAmount: effective.discountAmount, supplierPrice: variant?.supplierPrice ?? product.supplierPrice!,
    fifoUnitCost: fifo?.fifoUnitCost ?? null,
    ...(fifo ? { fifoConsumedCost: fifo.consumedCost } : {}),
    ...(product.sourcing === "purchased" || product.sourcing === "consignment"
      ? { saleSourcing: product.sourcing } : {}),
  };
}

// The same payment fields are used by the existing gateway claim and the
// isolated proof writer. Only the latter writes a settlement proof.
export function paidFields(reference: string, paidAt: Date) {
  return { "payment.status": "paid", "payment.refId": reference, "payment.paidAt": paidAt };
}

type Parent = Parameters<typeof sealSale>[0];
type Group = Parameters<typeof sealSale>[1][number];
type Sale = {
  order: string; customer: string; reservations: Reserved[];
  method: "manual" | "zarinpal"; authority?: string;
  totalAmount: number; couponAmount: number;
};
type Pending = Parent & {
  customer: Types.ObjectId;
  status: string;
  stockRestored: boolean;
  payment: { method: string; authority: string; status: string; retryToken?: string };
  settlement: { version: string; manifestHash: string; groups: string[]; saleHash?: string };
};

function guard(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new SettlementHold(reason);
}
function id(value: string) {
  guard(typeof value === "string" && /^[a-f0-9]{24}$/.test(value), "invalid identity");
  return new Types.ObjectId(value);
}
function amount(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}
function reference(value: string) {
  return typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 256;
}
function snapshot(sale: Sale) {
  const orderId = id(sale.order);
  const offers = new Set<string>();
  const items = sale.reservations.map(entry => {
    const line = reservedSaleLine(entry);
    const offer = line.product + ":" + (line.variantId ?? "");
    guard(!offers.has(offer), "duplicate reservation");
    offers.add(offer);
    if (entry.variantId) {
      const variants = entry.product.variants?.filter(row => String(row._id) === entry.variantId);
      guard(variants?.length === 1 && amount(variants[0].supplierPrice!), "ambiguous variant sale price");
    }
    guard(line.saleSourcing && amount(line.price) && amount(line.supplierPrice) &&
      amount(line.quantity) && line.quantity > 0 && entry.product.hasVariants === Boolean(entry.variantId),
    "incomplete reservation");
    guard(line.saleSourcing === "purchased"
      ? entry.fifo && amount(entry.fifo.consumedCost) &&
        entry.fifo.consumedCost / line.quantity === line.fifoUnitCost
      : !entry.fifo, "ambiguous FIFO reservation");
    return { ...line, supplier: id(line.supplier), product: id(line.product),
      variantId: line.variantId ? id(line.variantId) : null };
  });
  const subtotalAmount = items.reduce((sum, item) => sum + item.price * item.quantity, 0);
  guard(amount(subtotalAmount) && amount(sale.totalAmount) && amount(sale.couponAmount) &&
    sale.totalAmount === subtotalAmount - sale.couponAmount, "inconsistent checkout totals");
  guard(sale.method === "manual" ? sale.authority === undefined :
    sale.method === "zarinpal" && reference(sale.authority!), "invalid payment method");
  const sellers = new Map<string, typeof items>();
  for (const item of items) {
    if (item.saleSourcing !== "consignment") continue;
    const seller = item.supplier.toHexString();
    const lines = sellers.get(seller) ?? [];
    lines.push(item);
    sellers.set(seller, lines);
  }
  const groups = Array.from(sellers, ([seller, lines]) => {
    // The order identity is allocated once by the caller. Replaying a partial
    // checkout derives the same group IDs without looking up current products.
    const key = createHash("sha256").update("settlement:" + sale.order + ":" + seller).digest("hex");
    return {
      _id: id(key.slice(0, 24)), order: orderId, supplier: id(seller),
      settlementVersion: VERSION, status: "pending", isPaidOut: false, deliveredAt: null,
      items: lines.map(({ product, variantId, name, quantity, supplierPrice }) =>
        ({ product, variantId, name, quantity, supplierPrice })),
      amountOwed: lines.reduce((sum, item) => sum + item.quantity * item.supplierPrice, 0),
    };
  });
  const parent = { _id: orderId, items, totalAmount: sale.totalAmount };
  const manifest = sealSale(parent as Parent, groups as Group[]);
  const order = new Order({
    ...parent, customer: id(sale.customer), subtotalAmount,
    payment: { method: sale.method, status: "pending", authority: sale.authority ?? "" },
    status: "pending_payment", stockRestored: false,
    settlement: { version: VERSION, groups: manifest.groups, manifestHash: manifest.saleHash, credited: {} },
  });
  const documents = groups.map(group => new SupplierOrder({ ...group, settlementManifest: manifest.saleHash }));
  const options = { minimize: false, flattenMaps: true };
  for (const doc of [order, ...documents]) {
    const error = doc.validateSync();
    if (error) throw error;
  }
  return {
    order: order.toObject(options) as Pending,
    groups: documents.map(doc => doc.toObject(options) as Group),
    manifest,
  };
}

type Manual = { order: string; amount: number; reference: string; actor: { id: string; role: string } };
type Gateway = { order: string; amount: number; authority: string; token: string;
  result: { outcome: "paid"; refId: number } | { outcome: "unknown" | "unpaid" } };

// No request handler or environment switch reaches this entry point. The
// native driver is intentional: Mongoose strips updates to immutable paths,
// including first writes of saleHash and paymentProof on a persisted parent.
export function isolatedOrderLifecycle(db: mongo.Db) {
  const store = mongoStore(db);
  guard(/^it_settlement_[a-z0-9]+$/.test(db.databaseName), "settlement test database required");

  async function complete(order: string) {
    const parent = await store.read<Pending>("orders", id(order));
    guard(parent?.settlement?.version === VERSION && parent.settlement.manifestHash &&
      parent.settlement.saleHash === parent.settlement.manifestHash, "unsealed order");
    const groups = await store.groups(parent._id);
    const seal = sealSale(parent, groups);
    guard(seal.saleHash === parent.settlement.saleHash &&
      JSON.stringify(seal.groups) === JSON.stringify(parent.settlement.groups) &&
      groups.every(group => group.settlementManifest === seal.saleHash), "incomplete seller manifest");
    return parent;
  }

  async function persist(sale: Sale) {
    const prepared = snapshot(sale);
    const { order, groups, manifest } = prepared;
    const existing = await store.read<Pending>("orders", order._id);
    if (!existing) await store.insert("orders", order);
    const parent = await store.read<Pending>("orders", order._id);
    guard(parent?.settlement?.version === VERSION && parent.settlement.manifestHash === manifest.saleHash &&
      JSON.stringify(parent.settlement.groups) === JSON.stringify(manifest.groups) &&
      parent.customer.equals(order.customer) && parent.payment.method === order.payment.method &&
      parent.payment.authority === order.payment.authority && parent.totalAmount === order.totalAmount,
    "conflicting order replay");
    if (parent.settlement.saleHash !== undefined) {
      await complete(sale.order);
      return manifest;
    }
    guard(parent.status === "pending_payment" && parent.payment.status === "pending" &&
      parent.payment.retryToken === undefined && parent.stockRestored === false, "order changed during creation");
    // Validate the entire prospective sale, including any saved groups, before
    // extending a partial write. Never replace a conflicting group on replay.
    const prior = await store.groups(order._id);
    const existingGroups = new Map(prior.map(group => [String(group._id), group]));
    const prospective = groups.map(group => existingGroups.get(String(group._id)) ?? group);
    guard(prior.every(group => manifest.groups.includes(String(group._id)) &&
      group.settlementManifest === manifest.saleHash && group.status === "pending" && group.isPaidOut === false) &&
      sealSale(parent, prospective).saleHash === manifest.saleHash, "conflicting partial sale");
    for (const group of groups) {
      if (!existingGroups.has(String(group._id))) await store.insert("supplierorders", group);
    }
    const saved = await store.groups(order._id);
    const seal = sealSale(parent, saved);
    guard(seal.saleHash === manifest.saleHash && saved.every(group =>
      group.settlementManifest === seal.saleHash && group.status === "pending" && group.isPaidOut === false),
    "unconfirmed seller groups");
    const sealed = await store.change("orders", {
      ...cancellationFence(sale.order), status: "pending_payment", stockRestored: false,
      "payment.status": "pending", "payment.method": sale.method, "payment.authority": order.payment.authority,
      "payment.retryToken": { $exists: false }, "settlement.saleHash": { $exists: false },
      "settlement.manifestHash": manifest.saleHash, "settlement.groups": manifest.groups,
      customer: order.customer, totalAmount: sale.totalAmount, items: parent.items,
    }, { $set: { "settlement.saleHash": seal.saleHash } });
    guard(sealed, "sale seal claim lost");
    await complete(sale.order);
    return manifest;
  }

  async function confirm(input: Manual | Gateway, method: "manual" | "zarinpal") {
    const manual = "actor" in input;
    guard(manual === (method === "manual"), "wrong confirmation contract");
    if (manual) {
      guard(input.actor.role === "admin" && reference(input.reference), "invalid manual evidence");
      const admin = await store.read<{ role: string; isActive: boolean }>("users", id(input.actor.id));
      guard(admin?.role === "admin" && admin.isActive === true, "admin required");
    } else {
      guard(input.result.outcome === "paid" && amount(input.result.refId) && input.result.refId > 0 &&
        reference(input.authority) && /^verify-[a-zA-Z0-9-]{1,80}$/.test(input.token), "unconfirmed gateway result");
    }
    const parent = await complete(input.order);
    const status = parent.status;
    guard(amount(input.amount) && input.amount === parent.totalAmount &&
      (manual ? ["pending_payment", "processing", "confirmed", "shipped", "delivered"].includes(status)
        : status === "pending_payment"), "payment amount or lifecycle mismatch");
    const paidAt = new Date();
    const ref = manual ? input.reference : String(input.result.outcome === "paid" && input.result.refId);
    const proof = { amount: input.amount, reference: ref, paidAt,
      ...(manual ? { admin: id(input.actor.id), role: "admin" } : { authority: input.authority }) };
    const accepted = await store.change("orders", {
      ...cancellationFence(input.order), status, stockRestored: false,
      "settlement.saleHash": parent.settlement.manifestHash, "settlement.manifestHash": parent.settlement.manifestHash,
      "settlement.paymentProof": { $exists: false }, "payment.status": "pending",
      "settlement.groups": parent.settlement.groups, items: parent.items, customer: parent.customer,
      "payment.refId": "", "payment.paidAt": null,
      "payment.method": manual ? "manual" : "zarinpal",
      "payment.authority": manual ? "" : input.authority,
      "payment.retryToken": manual ? { $exists: false } : input.token,
      "refund.refundedAt": null, "refund.refundedBy": null, totalAmount: input.amount,
    }, {
      $set: { ...paidFields(ref, paidAt), "settlement.paymentProof": proof,
        status: status === "pending_payment" ? "processing" : status },
      ...(manual ? {} : { $unset: { "payment.retryToken": "" } }),
    });
    guard(accepted, "payment claim lost or financial review required");
    return proof;
  }

  // Test-only claim for the race contract. No inventory, coupon or transfer
  // side effects. A winning state change makes the parent ineligible for credit.
  async function claimConflict(order: string, action: "cancel" | "refund") {
    const parent = await complete(order);
    guard(action === "cancel" || action === "refund", "invalid lifecycle action");
    const refund = action === "refund";
    const paid = parent.payment.status === "paid";
    guard((paid || (!refund && parent.payment.status === "pending")) &&
      parent.status !== "cancelled", "ineligible lifecycle state");
    const changed = await store.change("orders", {
      ...cancellationFence(order), status: parent.status, stockRestored: false,
      "settlement.saleHash": parent.settlement.manifestHash, "payment.status": parent.payment.status,
      "payment.retryToken": { $exists: false }, "refund.refundedAt": null,
    }, { $set: refund ? { "payment.status": "refunded", "refund.refundedAt": new Date() }
      : { status: "cancelled", ...(paid ? {} : { "payment.status": "canceled" }) } });
    guard(changed, "financial review required");
  }

  return { persist, confirmManual: (input: Manual) => confirm(input, "manual"),
    confirmGateway: (input: Gateway) => confirm(input, "zarinpal"), claimConflict };
}
