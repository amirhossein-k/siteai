import { verifyOpening } from "./settlement-live";
import { createHash } from "node:crypto";
import { Types, type mongo } from "mongoose";
import CheckoutEffect from "@/models/CheckoutEffect";
import CheckoutAttempt from "@/models/CheckoutAttempt";
import { consumeFifoLayers, type InventoryCostLayer } from "./inventory-layers";
import { getEffectivePrice } from "./product-pricing";
import { computeCouponDiscount, isCouponUsable, normalizeCouponCode, type CouponDoc } from "./coupons";
import { isCartId, isCartQuantity, MAX_CART_LINES } from "./cart-limits";
import { checkoutAttempts, type Body, type Identities, type Attempt } from "./checkout-attempt";

export const scope = "synthetic-checkout-v1";
const syntheticScope = scope;
export const durable = { writeConcern: { w: 1 as const, j: true } };
const read = { readPreference: "primary" as const, maxTimeMS: 1500 };
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const safe = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const id = (value: unknown) => value instanceof Types.ObjectId;
function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Checkout effect requires reconciliation");
}
type Row = mongo.Document;
type Layer = InventoryCostLayer;
type Line = {
  product: string; variant: string | null; seller: string; source: "purchased" | "consignment";
  quantity: number; price: number; original: number; wholesale: number;
  version: number; variantVersion: number; stock: number; available: number;
  layers: string; portions: Layer[]; cost: number;
};
type Terms = {
  id: string; code: string; type: "fixed" | "percent"; value: number; minSubtotal: number;
  maxDiscount: number; usageLimit: number; perUserLimit: number; startsAt: number | null;
  endsAt: number | null; audience: string; discount: number;
};
export type Plan = { lines: Line[]; subtotal: number; total: number; coupon: Terms | null;
  counters: { global: number; user: number } | null };
type Receipt = {
  _id: string; attempt: string; binding: string; target: string; kind: string;
  quantity: number; source: string; seller: string | null; variant: string | null;
  before: number; after: number; version: number; variantBalance: number | null;
  variantVersion: number | null; portions: Layer[]; cost: number; snapshot: string;
};
type Journal = { _id: string; attempt: string; binding: string; receipt: Receipt; proof: string };

export function planBinding(claim: Omit<Attempt, "intent">) {
  const data = [claim._id, claim.customer, claim.order, claim.owner, claim.request, claim.method, claim.plan];
  if (claim.version) data.push(claim.version);
  return hash(data);
}

function layersOf(target: Row, purchased: boolean): Layer[] {
  const layers = target.costLayers;
  check(Array.isArray(layers) && layers.length <= 128);
  const refs = new Set<string>();
  let total = 0;
  for (const layer of layers) {
    check(layer && safe(layer.qty) && safe(layer.remaining) && layer.remaining > 0 &&
      layer.remaining <= layer.qty && safe(layer.unitCost) && layer.acquiredAt instanceof Date &&
      Number.isFinite(layer.acquiredAt.getTime()) && ["opening", "receipt", "adjustment"].includes(layer.source) &&
      typeof layer.ref === "string" && layer.ref.length > 0 && layer.ref.length <= 128 && !refs.has(layer.ref));
    refs.add(layer.ref);
    total += layer.remaining;
  }
  check(purchased ? total === target.stock : layers.length === 0);
  return layers;
}

function offer(product: Row, variant: string | null) {
  const scope = checkoutAttempts()?.live?.scope ?? syntheticScope;
  check(product.checkoutScope === scope && id(product._id) && id(product.supplier) &&
    product.isActive === true && ["purchased", "consignment"].includes(product.sourcing) &&
    safe(product.stockVersion) && safe(product.stock) && Array.isArray(product.variants) &&
    product.variants.length <= 100 && product.hasVariants === !!variant);
  if (!variant) {
    check(product.variants.length === 0);
    return { target: product, path: "" };
  }
  check(Array.isArray(product.costLayers) && !product.costLayers.length);
  const seen = new Set<string>();
  let total = 0;
  for (const item of product.variants) {
    check(id(item._id) && !seen.has(String(item._id)) && safe(item.stock) &&
      safe(item.stockVersion) && typeof item.isActive === "boolean");
    seen.add(String(item._id));
    if (item.isActive) total += item.stock;
  }
  const index = product.variants.findIndex((v: Row) => String(v._id) === variant);
  check(total === product.stock && index >= 0 && product.variants[index].isActive);
  return { target: product.variants[index], path: "variants." + index + "." };
}

function terms(c: Row, customer: string, subtotal: number): Terms {
  const scope = checkoutAttempts()?.live?.scope ?? syntheticScope;
  check(c.checkoutScope === scope && id(c._id) && c.isActive === true &&
    /^[A-Z0-9_-]{3,50}$/.test(c.code) && ["fixed", "percent"].includes(c.type) &&
    [c.value, c.minSubtotal, c.maxDiscount, c.usageLimit, c.perUserLimit, c.usedCount, c.checkoutRevision].every(safe) &&
    c.value > 0 && subtotal >= c.minSubtotal &&
    (c.type === "fixed" || (c.value <= 100 && safe(subtotal * c.value))) &&
    [c.startsAt, c.endsAt].every(d => d === null || (d instanceof Date && Number.isFinite(d.getTime()))));
  const audience = c.eligibility;
  check(audience && Array.isArray(audience.assignedUsers) && audience.assignedUsers.length <= 1000 &&
    audience.assignedUsers.every(id) && Array.isArray(audience.groups) && !audience.groups.length &&
    (audience.mode === "public" || (audience.mode === "assigned_users" &&
      audience.assignedUsers.some((user: Types.ObjectId) => String(user) === customer))));
  const discount = computeCouponDiscount(c as CouponDoc, subtotal);
  check(safe(discount));
  return { id: String(c._id), code: c.code, type: c.type, value: c.value, minSubtotal: c.minSubtotal,
    maxDiscount: c.maxDiscount, usageLimit: c.usageLimit, perUserLimit: c.perUserLimit,
    startsAt: c.startsAt?.getTime() ?? null, endsAt: c.endsAt?.getTime() ?? null,
    audience: hash(audience), discount };
}

function portions(layers: Layer[], quantity: number) {
  const result = consumeFifoLayers(layers, quantity);
  check(result && safe(result.consumedCost));
  const sorted = [...layers].sort((a, b) => a.acquiredAt.getTime() - b.acquiredAt.getTime());
  return { cost: result.consumedCost, remaining: result.layers,
    portions: result.consumed.map((part, i) => ({ ...sorted[i], remaining: part.qty })) };
}

function restore(current: Layer[], parts: Layer[]) {
  const next = current.map(layer => ({ ...layer }));
  for (const part of parts) {
    const found = next.find(row => row.ref === part.ref);
    if (!found) next.push({ ...part });
    else {
      check(hash({ ...found, remaining: part.remaining }) === hash(part) &&
        found.remaining + part.remaining <= found.qty);
      found.remaining += part.remaining;
    }
  }
  check(next.length <= 128);
  return next.sort((a, b) => a.acquiredAt.getTime() - b.acquiredAt.getTime());
}

export function checkoutEffects(db: mongo.Db) {
  const products = db.collection("products");
  const coupons = db.collection("coupons");
  const usage = db.collection("couponusages");
  const journal = db.collection<Journal>(CheckoutEffect.collection.name);
  const attempts = db.collection<Attempt>(CheckoutAttempt.collection.name);
  const movements = db.collection("inventorymovements");
  const scope = checkoutAttempts()?.live?.scope ?? syntheticScope;
  function isolated() {
    const context = checkoutAttempts();
    check(context?.db === db && (context.live ? process.env.NODE_ENV === "production" &&
      context.live.scope === scope : process.env.NODE_ENV === "test" && scope === syntheticScope));
  }

  async function userCounter(coupon: Terms, customer: Types.ObjectId) {
    const pair = { coupon: new Types.ObjectId(coupon.id), user: customer };
    const matching = await usage.find(pair, read).limit(2).toArray();
    check(matching.length <= 1);
    const row = matching[0];
    if (row) check(row.checkoutScope === scope && String(row._id) === hash([coupon.id, customer]).slice(0, 24) &&
      safe(row.checkoutRevision) && safe(row.count) && row.count <= row.checkoutRevision);
    return row;
  }

  async function prepare(body: Body, customer: string, identities: Identities): Promise<Plan> {
    isolated();
    check((await db.command({ buildInfo: 1 })).versionArray?.[0] === 7);
    check(body.items.length > 0 && body.items.length <= MAX_CART_LINES);
    const lines: Line[] = [];
    const snapshots = new Map<string, Row>();
    let subtotal = 0;
    let payable = 0;
    for (const item of [...body.items].sort((a, b) =>
      (a.id + (a.variantId ?? "")).localeCompare(b.id + (b.variantId ?? "")))) {
      check(isCartId(item.id) && isCartQuantity(item.quantity) && safe(item.price) &&
        !lines.some(l => l.product === item.id && l.variant === (item.variantId ?? null)));
      const current = snapshots.get(item.id) ?? await products.findOne({ _id: new Types.ObjectId(item.id) }, read);
      check(current && current.checkoutReceipt === undefined && Array.isArray(current.variants));
      const product = { ...current, variants: current.variants.map((v: Row) => ({ ...v })) } as Row;
      const variant = item.variantId ?? null;
      const { target } = offer(product, variant);
      const owner = identities.get(item.id);
      check(owner && owner.supplier === String(product.supplier) && owner.sourcing === product.sourcing &&
        target.stock >= item.quantity && product.stock >= item.quantity);
      if (checkoutAttempts()?.live && product.sourcing === "consignment") {
        const seller = await db.collection("suppliers").findOne({ _id: product.supplier,
          "settlement.version": checkoutAttempts()!.live!.version, isActive: true }, read);
        check(seller && id(seller.user) && !seller.settlement.receipt && seller.settlement.opening?.balance === 0 &&
          seller.settlement.opening.reserve === 0 && seller.settlement.opening.revision === 0 &&
          safe(seller.balance) && safe(seller.pendingReserve) && seller.pendingReserve <= seller.balance &&
          await db.collection("users").findOne({ _id: seller.user, role: "supplier", isActive: true,
            supplier: product.supplier }, read));
        await verifyOpening(db, product.supplier, seller.user, checkoutAttempts()!.live!.version);
      }
      const price = getEffectivePrice(target.price, product.discount);
      const wholesale = target.supplierPrice ?? product.supplierPrice;
      check(safe(target.price) && safe(wholesale) && price.finalPrice === item.price &&
        safe(price.discountAmount) && (!price.active || safe(target.price * price.discountValue)));
      const layers = layersOf(target, owner.sourcing === "purchased");
      const fifo = owner.sourcing === "purchased" ? portions(layers, item.quantity) : null;
      lines.push({ product: item.id, variant, seller: owner.supplier, source: owner.sourcing,
        quantity: item.quantity, price: item.price, original: target.price, wholesale,
        version: product.stockVersion, variantVersion: target.stockVersion, stock: product.stock,
        available: target.stock, layers: hash(layers), portions: fifo?.portions ?? [], cost: fifo?.cost ?? 0 });
      subtotal += item.price * item.quantity;
      if (!fifo) payable += wholesale * item.quantity;
      check(safe(subtotal) && safe(payable) && safe(product.stockVersion + 1) && safe(target.stockVersion + 1));
      target.stock -= item.quantity;
      target.stockVersion++;
      if (variant) {
        product.stock -= item.quantity;
        product.stockVersion++;
      }
      snapshots.set(item.id, product);
    }
    let coupon: Terms | null = null;
    let counters: Plan["counters"] = null;
    if (body.couponCode) {
      const rows = await coupons.find({ code: normalizeCouponCode(body.couponCode) }, read).limit(2).toArray();
      check(rows.length === 1 && rows[0].checkoutReceipt === undefined && isCouponUsable(rows[0] as CouponDoc));
      coupon = terms(rows[0], customer, subtotal);
      check(rows[0].usedCount <= rows[0].checkoutRevision);
      const user = await userCounter(coupon, new Types.ObjectId(customer));
      check(!user?.checkoutReceipt && (!coupon.perUserLimit || !user || user.count < coupon.perUserLimit));
      counters = { global: rows[0].checkoutRevision, user: user?.checkoutRevision ?? 0 };
      check(!coupon.usageLimit || rows[0].usedCount < coupon.usageLimit);
    }
    const total = subtotal - (coupon?.discount ?? 0);
    if (checkoutAttempts()?.live && body.paymentMethod === "zarinpal") check(total > 0 && total <= 100_000_000);
    return { lines, subtotal, coupon, counters, total };
  }

  type Effect = { kind: "stock"; line: Line } | { kind: "sales"; line: Line } | { kind: "global" | "user"; coupon: Terms };
  function operations(plan: Plan): Effect[] {
    const list: Effect[] = plan.lines.map(line => ({ kind: "stock", line }));
    if (plan.coupon) list.push({ kind: "global", coupon: plan.coupon }, { kind: "user", coupon: plan.coupon });
    return list;
  }

  function identity(claim: Attempt, effect: Effect, reverse: boolean, disposition?: string) {
    const target = "line" in effect ? effect.line.product : effect.kind === "global" ? effect.coupon.id
      : hash([effect.coupon.id, claim.customer]).slice(0, 24);
    const binding = hash(disposition ? [claim.intent, effect, reverse, disposition] : [claim.intent, effect, reverse]);
    const line = "line" in effect ? effect.line : null;
    return { _id: hash([claim._id, binding]), attempt: claim._id, binding, target,
      quantity: line?.quantity ?? 1, source: line?.source ?? "coupon",
      seller: line?.seller ?? null, variant: line?.variant ?? null,
      kind: (disposition ? "post-" : "") + (reverse ? "reverse-" + effect.kind : effect.kind) };
  }

  async function movement(receipt: Receipt, line: Line, reverse: boolean, write: boolean) {
    for (const part of receipt.portions) {
      const sourceRef = hash([receipt._id, part.ref]);
      const row = { _id: new Types.ObjectId(sourceRef.slice(0, 24)), sourceRef,
        product: new Types.ObjectId(line.product), variantId: line.variant ? new Types.ObjectId(line.variant) : null,
        type: reverse ? receipt.kind === "refund-stock" ? "return_restock" : "cancellation_restock" : "sale",
        quantity: (reverse ? 1 : -1) * part.remaining,
        unitCost: part.unitCost, totalCost: part.remaining * part.unitCost };
      let stored = await movements.findOne({ _id: row._id }, read);
      if (!stored) {
        check(write);
        const inserted = await movements.insertOne({ ...row, createdAt: new Date() }, durable);
        check(inserted.acknowledged && row._id.equals(inserted.insertedId));
        stored = await movements.findOne({ _id: row._id }, read);
      }
      check(stored && Object.entries(row).every(([key, value]) => hash(stored[key]) === hash(value)));
    }
  }

  function stockChange(row: Row, line: Line, reverse: boolean) {
    const { target, path } = offer(row, line.variant);
    check(String(row.supplier) === line.seller && row.sourcing === line.source);
    const current = layersOf(target, line.source === "purchased");
    check(row.stockVersion >= line.version && target.stockVersion >= line.variantVersion);
    if (!reverse) {
      check(row.stockVersion === line.version && row.stock === line.stock &&
        target.stockVersion === line.variantVersion && target.stock === line.available &&
        hash(current) === line.layers && target.price === line.original &&
        (target.supplierPrice ?? row.supplierPrice) === line.wholesale &&
        getEffectivePrice(target.price, row.discount).finalPrice === line.price);
    }
    const delta = reverse ? line.quantity : -line.quantity;
    const after = row.stock + delta;
    const balance = target.stock + delta;
    const version = row.stockVersion + 1;
    const variantVersion = target.stockVersion + 1;
    check([after, balance, version, variantVersion].every(safe));
    const remaining = line.source === "consignment" ? [] : reverse ? restore(current, line.portions)
      : portions(current, line.quantity).remaining;
    const fields = { stock: after, stockVersion: version, [path + "stock"]: balance,
      [path + "stockVersion"]: variantVersion, [path + "costLayers"]: remaining };
    return { fields, proof: { before: row.stock, after, version, variantBalance: line.variant ? balance : null,
      variantVersion: line.variant ? variantVersion : null, portions: line.portions, cost: line.cost,
      snapshot: hash(remaining) } };
  }

  async function apply(claim: Attempt, effect: Effect, reverse: boolean, mode: "apply" | "finish" | "verify" | "inspect",
    disposition?: string, permittedReceipt?: string | string[] | Receipt): Promise<Receipt | "user-limit"> {
    const spec = identity(claim, effect, reverse, disposition);
    if (disposition && reverse && effect.kind === "stock") {
      const parent = await db.collection("orders").findOne({ _id: claim.order, checkoutAttempt: claim.intent,
        "settlement.disposition.binding": disposition }, read);
      check(parent);
      if (parent.settlement.disposition.action === "refund") spec.kind = "refund-stock";
    }
    const target = new Types.ObjectId(spec.target);
    const collection = "line" in effect ? products : effect.kind === "global" ? coupons : usage;
    const saved = await journal.findOne({ _id: spec._id }, read);
    let row = await collection.findOne({ _id: target }, read);
    if (effect.kind === "user") {
      const pair = { coupon: new Types.ObjectId(effect.coupon.id), user: claim.customer };
      const matching = await userCounter(effect.coupon, claim.customer);
      check(!!matching === !!row && (!row || target.equals(matching._id)));
      if (!row && !saved && !reverse && mode === "apply") {
        row = { _id: target, ...pair, checkoutScope: scope, count: 0, checkoutRevision: 0 };
      }
    }
    check(row && row.checkoutScope === scope);
    const activeReceipt = row.checkoutReceipt;
    const permitted = mode === "verify" && activeReceipt && permittedReceipt &&
      (typeof permittedReceipt === "string" || Array.isArray(permittedReceipt)
        ? [permittedReceipt].flat().includes(activeReceipt._id)
        : hash(activeReceipt) === hash(permittedReceipt));
    const active = permitted ? undefined : activeReceipt;
    check(active === undefined || (active !== null && typeof active === "object" && !Array.isArray(active)));
    const field = effect.kind === "global" ? "usedCount" : effect.kind === "sales" ? "soldCount" : "count";
    const version = "line" in effect ? row.stockVersion : row.checkoutRevision;
    const balance = effect.kind === "stock" ? row.stock : row[field];
    check(safe(version) && safe(balance));
    if ("line" in effect) {
      const { target: item } = offer(row, effect.line.variant);
      check(String(row.supplier) === effect.line.seller && row.sourcing === effect.line.source);
      layersOf(item, row.sourcing === "purchased");
    } else if (effect.kind === "global") {
      check(hash(terms(row, String(claim.customer), claim.plan.subtotal)) === hash(effect.coupon));
    } else {
      check(claim.customer.equals(row.user) && String(row.coupon) === effect.coupon.id);
    }
    if (!("line" in effect)) {
      const limit = effect.kind === "global" ? effect.coupon.usageLimit : effect.coupon.perUserLimit;
      check(balance <= version && (!limit || balance <= limit));
    }

    // Keep an immutable pre-write anchor for post-order effects. If a
    // finalized journal disappears, a changed revision cannot be mistaken
    // for an untouched target on recovery.
    const anchorId = hash(["before", spec._id]);
    const anchor = disposition ? await journal.findOne({ _id: anchorId }, read) : null;
    if (anchor) {
      check(anchor.attempt === claim._id && anchor.binding === spec.binding && anchor.proof === hash(anchor.receipt) &&
        anchor.receipt._id === anchorId && anchor.receipt.kind === "before-" + spec.kind &&
        anchor.receipt.target === spec.target && anchor.receipt.binding === spec.binding &&
        safe(anchor.receipt.version) && safe(anchor.receipt.before));
      if (!saved && !active) check(version === anchor.receipt.version && balance === anchor.receipt.before);
    } else if (disposition) check(!saved && !active && mode === "apply");
    let receipt: Receipt;
    if (saved || active) {
      receipt = saved?.receipt ?? active;
      check(receipt && Object.entries(spec).every(([key, value]) => receipt[key as keyof Receipt] === value) &&
        safe(receipt.version) && safe(receipt.before) && safe(receipt.after) && receipt.version <= version);
      if (saved) {
        check(saved.binding === spec.binding && saved.attempt === claim._id && saved.proof === hash(receipt));
      }
      if (anchor) check(receipt.version === anchor.receipt.version + 1 && receipt.before === anchor.receipt.before);
      if (effect.kind === "stock") {
        check(hash(receipt.portions) === hash(effect.line.portions) && receipt.cost === effect.line.cost &&
          (reverse || (receipt.before === effect.line.stock && receipt.version === effect.line.version + 1 &&
            receipt.variantBalance === (effect.line.variant ? effect.line.available - effect.line.quantity : null) &&
            receipt.variantVersion === (effect.line.variant ? effect.line.variantVersion + 1 : null))) &&
          receipt.after === receipt.before + (reverse ? effect.line.quantity : -effect.line.quantity));
      } else if (effect.kind === "sales") {
        check(receipt.after === receipt.before + (reverse ? -1 : 1) * effect.line.quantity &&
          receipt.cost === 0 && receipt.snapshot === hash(effect.line) && !receipt.portions.length);
      } else check(receipt.after === receipt.before + (reverse ? -1 : 1) && receipt.cost === 0 &&
        receipt.snapshot === hash(effect.coupon) && !receipt.portions.length);
      if (active || version === receipt.version) {
        check(version === receipt.version && balance === receipt.after && (!active || hash(active) === hash(receipt)));
        if (effect.kind === "stock") {
          const { target: item } = offer(row, effect.line.variant);
          check(hash(item.costLayers) === receipt.snapshot && (!effect.line.variant ||
            (item.stock === receipt.variantBalance && item.stockVersion === receipt.variantVersion)));
        }
      }
      if (mode === "verify") check(saved && !active);
      if (mode === "inspect") {
        // The atomic stock write may precede its movements and journal. Verify
        // the entire active receipt against its pre-write anchor without writing.
        check(active && anchor && receipt.kind === "refund-stock" && receipt.version === version &&
          hash(anchor.receipt) === hash({ ...receipt, _id: anchorId, kind: "before-refund-stock",
            version: receipt.version - 1, after: receipt.before }));
        return receipt;
      }
    } else {
      check(mode === "apply");
      const filter: Row = { _id: target, checkoutScope: scope, checkoutReceipt: { $exists: false } };
      let fields: Row;
      if (effect.kind === "stock") {
        const change = stockChange(row, effect.line, reverse);
        fields = change.fields;
        receipt = { ...spec, ...change.proof };
        Object.assign(filter, { supplier: row.supplier, sourcing: row.sourcing, isActive: true,
          stock: row.stock, stockVersion: version, hasVariants: row.hasVariants, variants: row.variants,
          costLayers: row.costLayers, price: row.price, supplierPrice: row.supplierPrice,
          discount: row.discount ?? null });
      } else if (effect.kind === "sales") {
        const after = balance + (reverse ? -1 : 1) * effect.line.quantity;
        check(safe(after) && safe(version + 1));
        fields = { soldCount: after, stockVersion: version + 1 };
        receipt = { ...spec, before: balance, after, version: version + 1, variantBalance: null,
          variantVersion: null, portions: [], cost: 0, snapshot: hash(effect.line) };
        Object.assign(filter, { supplier: row.supplier, sourcing: row.sourcing, isActive: true,
          stockVersion: version, soldCount: balance, variants: row.variants, hasVariants: row.hasVariants });
      } else {
        const limit = effect.kind === "global" ? effect.coupon.usageLimit : effect.coupon.perUserLimit;
        if (!reverse && effect.kind === "global") check(isCouponUsable(row as CouponDoc));
        if (!reverse && limit && balance >= limit) {
          if (effect.kind === "user") {
            // This attempt never issued a user write. Persist the observed
            // limit so recovery can distinguish it from a missing receipt.
            const denied: Receipt = { ...spec, kind: "user-limit", before: balance, after: balance,
              version, variantBalance: null, variantVersion: null, portions: [], cost: 0,
              snapshot: hash(effect.coupon) };
            await persist(spec, denied);
            return "user-limit" as const;
          }
          check(false);
        }
        const after = balance + (reverse ? -1 : 1);
        check(safe(after) && safe(version + 1));
        fields = { [field]: after, checkoutRevision: version + 1 };
        receipt = { ...spec, before: balance, after, version: version + 1, variantBalance: null,
          variantVersion: null, portions: [], cost: 0, snapshot: hash(effect.coupon) };
        Object.assign(filter, { checkoutRevision: version, [field]: balance });
        if (effect.kind === "global") {
          for (const key of ["code", "type", "value", "minSubtotal", "maxDiscount", "startsAt", "endsAt",
            "isActive", "usageLimit", "perUserLimit", "eligibility"]) filter[key] = row[key];
        } else Object.assign(filter, { coupon: row.coupon, user: claim.customer });
      }
      if (disposition && !anchor) {
        const before = { ...receipt, _id: anchorId, kind: "before-" + spec.kind, version, after: balance };
        await persist(before, before);
      }
      if (effect.kind === "user" && version === 0 && balance === 0 && !await usage.findOne({ _id: target }, read)) {
        const inserted = await usage.insertOne({ ...row, ...fields, checkoutReceipt: receipt }, durable);
        check(inserted.acknowledged && target.equals(inserted.insertedId));
      } else {
        const changed = await collection.updateOne(filter, { $set: { ...fields, checkoutReceipt: receipt } }, durable);
        check(changed.acknowledged && changed.matchedCount === 1);
      }
      // Never use an in-memory result as proof of the write.
      return apply(claim, effect, reverse, "finish", disposition);
    }

    if (effect.kind === "stock") await movement(receipt, effect.line, reverse, !!active && !saved);
    if (!saved) await persist(spec, receipt);
    if (active) {
      const cleared = await collection.updateOne({ _id: target, checkoutScope: scope, checkoutReceipt: receipt,
        ...("line" in effect ? { supplier: row.supplier, sourcing: row.sourcing, variants: row.variants,
          costLayers: row.costLayers } : effect.kind === "user" ? { coupon: row.coupon, user: claim.customer } : {}),
        ["line" in effect ? "stockVersion" : "checkoutRevision"]: receipt.version,
        [effect.kind === "stock" ? "stock" : field]: receipt.after }, { $unset: { checkoutReceipt: "" } }, durable);
      check(cleared.acknowledged && cleared.matchedCount === 1);
    }
    return receipt;
  }

  async function persist(spec: Pick<Receipt, "_id" | "attempt" | "binding">, receipt: Receipt) {
    const record = { _id: spec._id, attempt: spec.attempt, binding: spec.binding, receipt, proof: hash(receipt) };
    const inserted = await journal.insertOne(record, durable);
    check(inserted.acknowledged && inserted.insertedId === spec._id);
    const stored = await journal.findOne({ _id: spec._id }, read);
    check(stored && stored.attempt === spec.attempt && stored.binding === spec.binding &&
      stored.proof === record.proof && hash(stored.receipt) === record.proof);
  }

  async function applyReceipt(claim: Attempt, effect: Effect, reverse: boolean): Promise<Receipt> {
    const result = await apply(claim, effect, reverse, "finish");
    check(result !== "user-limit");
    return result;
  }

  async function execute(claim: Attempt) {
    isolated();
    const active = await attempts.findOne({
      _id: claim._id, owner: claim.owner, intent: claim.intent, customer: claim.customer,
      order: claim.order, state: "applying", recovery: { $exists: false }, plan: claim.plan,
    }, read);
    check(active && claim.intent === planBinding(claim));
    const reserved = [];
    for (const effect of operations(claim.plan)) {
      const result = await apply(claim, effect, false, "apply");
      if (result === "user-limit") {
        // A proven limit rejection is distinct from a failed or uncertain write.
        await apply(claim, { kind: "global", coupon: claim.plan.coupon! }, true, "apply");
        throw new Error("Per-user limit reached");
      }
      if (effect.kind === "stock") {
        const line = effect.line;
        const product = await products.findOne({ _id: new Types.ObjectId(line.product) }, read);
        check(product && product.stockVersion === result.version && product.checkoutReceipt === undefined);
        const fifo = line.source === "purchased" ? {
          consumedCost: result.cost, fifoUnitCost: result.cost / line.quantity,
          consumed: result.portions.map(p => ({ unitCost: p.unitCost, qty: p.remaining, totalCost: p.remaining * p.unitCost })),
          originalLayers: result.portions, layers: [],
        } : undefined;
        reserved.push({ product, quantity: line.quantity, variantId: line.variant ?? undefined,
          fifo, fifoUnitCost: fifo?.fifoUnitCost, pricedAt: new Date() });
      }
    }
    return reserved;
  }

  async function verify(claim: Attempt, postOrder = false) {
    isolated();
    check(claim.plan && claim.plan.lines.length > 0 && claim.plan.lines.length <= MAX_CART_LINES &&
      planBinding(claim) === claim.intent && safe(claim.plan.total));
    const current = postOrder ? await db.collection("orders").findOne({ _id: claim.order,
      checkoutAttempt: claim.intent }, read) : null;
    for (const effect of operations(claim.plan)) {
      check(!await journal.findOne({ _id: identity(claim, effect, true)._id }, read));
      const fence = current?.settlement?.fence;
      const permitted = fence && current?.settlement?.disposition?.binding === fence
        ? [identity(claim, effect, true, fence)._id,
          ...(effect.kind === "stock" && current.settlement.disposition.action === "refund"
            ? [identity(claim, { kind: "sales", line: effect.line }, true, fence)._id] : [])]
        : fence && current?.settlement?.paymentProof?.binding === fence && effect.kind === "stock"
          ? identity(claim, { kind: "sales", line: effect.line }, false, fence)._id : undefined;
      await apply(claim, effect, false, "verify", undefined, permitted);
    }
  }

  // Only an already sealed order with an owned disposition may reach this
  // path. Reversals have distinct identities from pre-order abandonment.
  async function reverseOrder(claim: Attempt, binding: string, refund: boolean, verifyOnly = false) {
    isolated();
    const order = await db.collection("orders").findOne({ _id: claim.order, customer: claim.customer,
      checkoutAttempt: claim.intent, "settlement.fence": binding, "settlement.disposition.binding": binding,
      "settlement.disposition.action": refund ? "refund" : "cancel" }, read);
    if (!order && verifyOnly) {
      const final = await db.collection("orders").findOne({ _id: claim.order, customer: claim.customer,
        checkoutAttempt: claim.intent, "settlement.disposition.binding": binding, stockRestored: true,
        "settlement.fence": { $exists: false }, status: "cancelled",
        "payment.status": refund ? "refunded" : "canceled" }, read);
      check(final && final.settlement.saleHash === final.settlement.manifestHash && planBinding(claim) === claim.intent);
    } else {
      check(order && order.stockRestored === false && order.settlement.saleHash === order.settlement.manifestHash &&
        planBinding(claim) === claim.intent);
    }
    const list = operations(claim.plan).filter(effect => !refund || effect.kind === "stock");
    for (const effect of list.reverse()) {
      await apply(claim, effect, false, "verify", undefined, identity(claim, effect, true, binding)._id);
      if (!verifyOnly) await apply(claim, effect, true, "apply", binding);
      await apply(claim, effect, true, "verify", binding);
    }
  }

  async function recover(claim: Attempt, abandon: boolean, recovery: string) {
    isolated();
    const active = await attempts.findOne({
      _id: claim._id, state: abandon ? "abandoning" : claim.state, recovery, owner: claim.owner,
      intent: claim.intent, customer: claim.customer, order: claim.order, plan: claim.plan,
    }, read);
    check(active && planBinding(claim) === claim.intent);
    const applied: Effect[] = [];
    for (const effect of operations(claim.plan)) {
      const spec = identity(claim, effect, false);
      const collection = "line" in effect ? products : effect.kind === "global" ? coupons : usage;
      const row = await collection.findOne({ _id: new Types.ObjectId(spec.target) }, read);
      const saved = await journal.findOne({ _id: spec._id }, read);
      if (effect.kind === "user" && saved?.receipt.kind === "user-limit") {
        const denied = saved.receipt;
        check(abandon && row && !row.checkoutReceipt && row.checkoutScope === scope &&
          claim.customer.equals(row.user) && String(row.coupon) === effect.coupon.id &&
          saved.attempt === claim._id && saved.binding === spec.binding && saved.proof === hash(denied) &&
          denied._id === spec._id && denied.target === spec.target && denied.binding === spec.binding &&
          denied.snapshot === hash(effect.coupon) && safe(denied.version) && row.checkoutRevision >= denied.version &&
          safe(denied.before) && denied.before === denied.after && effect.coupon.perUserLimit > 0 &&
          denied.before >= effect.coupon.perUserLimit);
        continue;
      }
      if (!saved && row?.checkoutReceipt?._id !== spec._id) {
        check(row?.checkoutReceipt === undefined && (row || effect.kind === "user"));
        if ("line" in effect) {
          check(row?.stockVersion === effect.line.version && row.stock === effect.line.stock &&
            String(row.supplier) === effect.line.seller && row.sourcing === effect.line.source);
          const { target } = offer(row, effect.line.variant);
          check(target.stockVersion === effect.line.variantVersion && hash(target.costLayers) === effect.line.layers);
        } else {
          check((row?.checkoutRevision ?? 0) === claim.plan.counters?.[effect.kind]);
          if (effect.kind === "user") await userCounter(effect.coupon, claim.customer);
          else check(row && hash(terms(row, String(claim.customer), claim.plan.subtotal)) === hash(effect.coupon));
        }
        continue;
      }
      const reversal = identity(claim, effect, true);
      if (row?.checkoutReceipt?._id === reversal._id || await journal.findOne({ _id: reversal._id }, read)) {
        check(abandon && saved && saved.proof === hash(saved.receipt) && saved.binding === spec.binding &&
          saved.attempt === claim._id && saved.receipt._id === spec._id &&
          saved.receipt.binding === spec.binding && saved.receipt.kind === effect.kind);
        if (effect.kind === "stock") await movement(saved.receipt, effect.line, false, false);
        await apply(claim, effect, true, "finish");
        continue;
      }
      await applyReceipt(claim, effect, false);
      applied.push(effect);
    }
    if (abandon) {
      for (const effect of applied.reverse()) await apply(claim, effect, true, "apply");
    }
  }
  async function sales(claim: Attempt, payment: string, reversal?: string, verifyOnly = false) {
    isolated();
    const order = await db.collection("orders").findOne({ _id: claim.order, customer: claim.customer,
      checkoutAttempt: claim.intent, "settlement.paymentProof.binding": payment,
      $or: [{ "payment.status": "paid", "settlement.fence": reversal ?? payment, stockRestored: false },
        ...(verifyOnly && reversal ? [{ "payment.status": "refunded", "settlement.disposition.binding": reversal,
          "settlement.fence": { $exists: false }, stockRestored: true }] : []),
        ...(verifyOnly && !reversal ? [{ "payment.status": "paid", "settlement.salesProof": payment,
          "settlement.fence": { $exists: false }, stockRestored: false }] : [])] }, read);
    check(order && planBinding(claim) === claim.intent && order.settlement.saleHash === order.settlement.manifestHash);
    for (const line of claim.plan.lines) {
      const effect = { kind: "sales" as const, line };
      if (reversal && !verifyOnly) {
        const product = await products.findOne({ _id: new Types.ObjectId(line.product) }, read);
        const active = product?.checkoutReceipt;
        if (active?.kind === "refund-stock") {
          // A refund restores stock only after all sales reversals have completed.
          // A product can have multiple variants, so bind the receipt to its own line.
          const restored = claim.plan.lines.find(item => item.product === line.product && item.variant === active.variant);
          check(restored && order.settlement.disposition?.action === "refund" &&
            order.settlement.disposition.binding === reversal && order.settlement.salesProof === payment);
          const stock = await apply(claim, { kind: "stock", line: restored }, true, "inspect", reversal);
          check(stock !== "user-limit");
          const sale = await apply(claim, effect, false, "verify", payment, stock);
          const reversed = await apply(claim, effect, true, "verify", reversal, stock);
          check(sale !== "user-limit" && reversed !== "user-limit" &&
            sale.version < reversed.version && reversed.version < stock.version &&
            (reversed.version + 1 !== stock.version || reversed.after === product?.soldCount));
          continue;
        }
      }
      if (reversal) await apply(claim, effect, false, "verify", payment, identity(claim, effect, true, reversal)._id);
      if (!verifyOnly) await apply(claim, effect, !!reversal, "apply", reversal ?? payment);
      await apply(claim, effect, !!reversal, "verify", reversal ?? payment);
    }
  }
  return { prepare, execute, verify, recover, reverseOrder, sales };
}
