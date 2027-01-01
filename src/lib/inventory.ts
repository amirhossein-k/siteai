/**
 * Shared Atomic Inventory Helpers
 *
 * SINGLE SOURCE OF TRUTH for stock reservation and restoration.
 * Used by:
 *  - /api/checkout (reserve stock before order creation)
 *  - /api/payment/verify (restore stock on failed/cancelled payment)
 *  - /api/admin/orders (restore stock on admin cancellation)
 *
 * Concurrency model (unchanged from Session 26):
 *  - Optimistic locking via stockVersion (top-level for simple products,
 *    per-variant stockVersion for variant products)
 *  - Single-document atomic findOneAndUpdate (no multi-doc transactions)
 *  - Idempotent restoration via the Order.stockRestored atomic claim
 *
 * Variant products also keep the top-level `stock` summary in sync atomically
 * so list filters (`stock > 0`) and badges stay accurate.
 */

import Product from "@/models/Product";
import { isCartId, isCartQuantity } from "@/lib/cart-limits";
import Order from "@/models/Order";
import InventoryMovement from "@/models/InventoryMovement";
import {
  consumeFifoLayers,
  restoreLayers,
  type ConsumeFifoLayersResult,
  type InventoryCostLayer,
} from "@/lib/inventory-layers";

export interface ReservedItem {
  product: Record<string, unknown>;
  variant?: Record<string, unknown> | null;
}

/**
 * FIFO consumption snapshot attached to a successfully reserved product doc
 * (purchased sourcing only). `null`/absent on consignment reservations.
 * Checkout reads it to snapshot OrderItem.fifoUnitCost and to drive the sale
 * movement ledger.
 */
export interface FifoConsumption extends ConsumeFifoLayersResult {
  originalLayers: InventoryCostLayer[];
  /** Exact weighted unit cost = consumedCost / quantity (whole toman rounding in reports). */
  fifoUnitCost: number;
}

/** Number of optimistic-lock retries for the FIFO consumption path. */
const FIFO_RESERVE_MAX_ATTEMPTS = 5;

interface StockRecord {
  _id: unknown;
  isActive: boolean;
  stock: number;
  stockVersion?: number;
  costLayers?: InventoryCostLayer[];
}

interface StockProduct extends StockRecord {
  hasVariants?: boolean;
  sourcing?: string;
  supplier?: unknown;
  variants?: StockRecord[];
}

function versionGuard(version: number | undefined) {
  // A legacy document without a version gets its first token via $inc.
  return version === undefined ? { $exists: false } : version;
}

/** Reserve one exact offer and its FIFO layers in a single document write. */
export async function reserveStock(
  productId: string,
  quantity: number,
  variantId?: string,
  expectedSupplier?: string,
  expectedSourcing?: "purchased" | "consignment"
): Promise<Record<string, unknown> | null> {
  if (!isCartId(productId) || !isCartQuantity(quantity) ||
      (variantId !== undefined && !isCartId(variantId))) return null;

  const fields = "stock stockVersion isActive hasVariants sourcing supplier";
  let supplier = expectedSupplier;
  let sourcing = expectedSourcing;
  for (let attempt = 0; attempt < FIFO_RESERVE_MAX_ATTEMPTS; attempt++) {
    const current = variantId
      ? await Product.findOne({ _id: productId, "variants._id": variantId })
          .select(fields + " variants.$").lean<StockProduct>()
      : await Product.findById(productId)
          .select(fields + " costLayers variants._id").lean<StockProduct>();
    if (!current || current.isActive !== true || !(current.stock >= quantity)) return null;
    const mode = current.sourcing ?? "consignment";
    if (mode !== "consignment" && mode !== "purchased") return null;
    if (sourcing && sourcing !== mode) return null;
    sourcing = mode;
    const seller = String(current.supplier);
    if (!isCartId(seller) || (supplier !== undefined && supplier !== seller)) return null;
    supplier = seller;

    const target = variantId ? current.variants?.[0] : current;
    if (!target || target.isActive !== true || !(target.stock >= quantity)) return null;
    if (target.stockVersion !== undefined && (!Number.isSafeInteger(target.stockVersion) || target.stockVersion < 0)) {
      return null;
    }
    if (variantId) {
      if (current.hasVariants !== true || String(target._id) !== variantId.toLowerCase()) return null;
    } else if (current.hasVariants === true || current.variants?.length) {
      return null;
    }

    const availability = { stock: { $gte: quantity }, stockVersion: versionGuard(target.stockVersion) };
    const filter = {
      _id: productId,
      supplier,
      isActive: true,
      hasVariants: variantId ? true : { $ne: true },
      sourcing: mode === "purchased" ? "purchased" : { $in: ["consignment", null] },
      ...(variantId ? {
        stock: { $gte: quantity },
        variants: { $elemMatch: { _id: variantId, isActive: true, ...availability } },
      } : { ...availability, "variants.0": { $exists: false } }),
    };
    const inc = variantId
      ? { stock: -quantity, "variants.$.stock": -quantity, "variants.$.stockVersion": 1 }
      : { stock: -quantity, stockVersion: 1 };

    const layers = target.costLayers ?? [];
    const consumption = mode === "purchased" ? consumeFifoLayers(layers, quantity) : null;
    if (mode === "purchased" && !consumption) return null;
    const update = consumption
      ? { $inc: inc, $set: { [variantId ? "variants.$.costLayers" : "costLayers"]: consumption.layers } }
      : { $inc: inc };
    const reserved = await Product.findOneAndUpdate(filter, update, { new: true })
      .lean<Record<string, unknown>>();
    if (reserved && consumption) {
      const fifo: FifoConsumption = {
        ...consumption,
        fifoUnitCost: consumption.consumedCost / quantity,
        originalLayers: layers,
      };
      return { ...reserved, __fifoConsumption: fifo };
    }
    if (reserved || mode === "consignment") return reserved;
    // Only purchased stock retries, with a fresh read of all admission checks.
  }
  return null;
}

/**
 * Atomically set a variant's stock to an absolute value (supplier quick-edit).
 *
 * Same optimistic-lock pattern as reserveStock():
 *   - Reads the target variant's current stockVersion
 *   - Atomically $set the new stock ONLY if the version still matches
 *     ($elemMatch binds _id + stockVersion to the same array element)
 *   - Keeps the top-level summary `stock` in sync by applying the delta
 *     atomically in the same update
 *   - $inc the variant's stockVersion + the top-level stockVersion
 *     (top-level version is auto-incremented by the Product pre-hook)
 *
 * Returns the updated product document, or null if the variant doesn't
 * exist / is inactive / stock would go negative / concurrent modification
 * (version mismatch → caller returns 409).
 */
export async function setVariantStock(
  productId: string,
  variantId: string,
  newStock: number
): Promise<Record<string, unknown> | null> {
  if (!Number.isFinite(newStock) || newStock < 0 || !Number.isInteger(newStock)) {
    return null;
  }

  // Step 1: read the variant's current stockVersion + stock (optimistic lock token)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const current: any = await Product.findOne(
    { _id: productId, "variants._id": variantId },
    { "variants.$": 1 }
  ).lean();

  if (!current) return null;
  const variant = current.variants?.[0];
  if (!variant) return null;
  if (variant.isActive === false) return null;

  const currentVersion = variant.stockVersion ?? 0;
  const currentStock = variant.stock ?? 0;
  const delta = newStock - currentStock;

  // Step 2: atomically $set the new stock ONLY if the version still matches,
  // and apply the delta to the top-level summary in the same atomic update.
  const updated = await Product.findOneAndUpdate(
    {
      _id: productId,
      variants: {
        $elemMatch: {
          _id: variantId,
          isActive: true,
          stockVersion: currentVersion,
        },
      },
    },
    {
      $set: {
        "variants.$.stock": newStock,
      },
      $inc: {
        stock: delta, // keep top-level summary in sync atomically
        "variants.$.stockVersion": 1,
      },
    },
    { new: true }
  ).lean();

  return updated as Record<string, unknown> | null;
}

/**
 * Restore stock for a single product/variant (used during rollback).
 * Simple: $inc { stock: +qty, stockVersion: 1 }
 * Variant: $inc { "variants.$.stock": +qty, "variants.$.stockVersion": 1, stock: +qty }
 *
 * Session 82 Phase C: when `fifoUnitCost` is provided (a purchased-sourcing
 * item whose sale consumed FIFO layers), the units are returned to the layers
 * at their ORIGINAL unit cost via restoreLayers() — never at the current
 * supplierPrice. The layer restore is folded into the same single-document
 * update as the stock $inc (version-guarded re-read on conflict).
 */
export async function restoreStock(
  productId: string,
  quantity: number,
  variantId?: string,
  fifoUnitCost?: number,
  reservation?: { supplier: string; fifo?: FifoConsumption }
): Promise<void> {
  const scope = reservation ? {
    supplier: reservation.supplier,
    sourcing: reservation.fifo || fifoUnitCost !== undefined ? "purchased" : { $in: ["consignment", null] },
    ...(variantId ? { hasVariants: true } : { hasVariants: { $ne: true }, "variants.0": { $exists: false } }),
  } : {};
  if (reservation?.fifo || fifoUnitCost !== undefined) {
    await restoreStockWithLayers(productId, quantity, variantId, fifoUnitCost ?? 0, scope, reservation?.fifo);
    return;
  }
  if (variantId) {
    const restored = await Product.findOneAndUpdate(
      { _id: productId, ...scope, "variants._id": variantId },
      {
        $inc: {
          "variants.$.stock": quantity,
          "variants.$.stockVersion": 1,
          stock: quantity,
        },
      }
    );
    if (!restored) throw new Error("Reserved variant unavailable for restoration");
    return;
  }
  const update = { $inc: { stock: quantity, stockVersion: 1 } };
  const restored = reservation
    ? await Product.findOneAndUpdate({ _id: productId, ...scope }, update)
    : await Product.findByIdAndUpdate(productId, update);
  if (!restored) throw new Error("Reserved product unavailable for restoration");
}

// An uncommitted checkout still has the full FIFO snapshot. Add back just
// the consumed portions, preserving intervening receipts and other sales.
function restoreReservationLayers(current: InventoryCostLayer[], fifo: FifoConsumption) {
  const layers = current.map(layer => ({ ...layer }));
  const original = [...fifo.originalLayers].sort((a, b) => a.acquiredAt.getTime() - b.acquiredAt.getTime());
  for (const [index, consumed] of fifo.consumed.entries()) {
    const source = original[index];
    const existing = layers.find(layer =>
      layer.ref === source.ref && layer.source === source.source && layer.unitCost === source.unitCost &&
      layer.qty === source.qty && layer.acquiredAt.getTime() === source.acquiredAt.getTime() &&
      layer.remaining + consumed.qty <= layer.qty
    );
    if (existing) existing.remaining += consumed.qty;
    else layers.push({ ...source, remaining: consumed.qty });
  }
  return layers.sort((a, b) => a.acquiredAt.getTime() - b.acquiredAt.getTime());
}

/** Restore stock AND return units to their FIFO layer at the snapshot cost. */
async function restoreStockWithLayers(
  productId: string,
  quantity: number,
  variantId: string | undefined,
  fifoUnitCost: number,
  scope: Record<string, unknown>,
  reservation?: FifoConsumption
): Promise<void> {
  const MAX_ATTEMPTS = 5;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let current: any = null;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    // The snapshot fifoUnitCost can be fractional (multi-layer sale); the
    // layer model requires whole-toman costs — round to the nearest toman
    // (matches the movement ledger's unitCost rounding).
    const roundedCost = Math.round(fifoUnitCost);
    if (variantId) {
      current = await Product.findOne(
        { _id: productId, "variants._id": variantId },
        { "variants.$": 1 }
      ).lean();
      const variant = current?.variants?.[0];
      if (!variant) throw new Error("Reserved variant unavailable for FIFO restoration");
      const currentVersion = variant.stockVersion ?? 0;
      const layers = (variant.costLayers ?? []) as InventoryCostLayer[];
      const newLayers = reservation
        ? restoreReservationLayers(layers, reservation)
        : restoreLayers(layers, quantity, roundedCost, { source: "adjustment" });
      const updated = await Product.findOneAndUpdate(
        {
          _id: productId,
          ...scope,
          variants: {
            $elemMatch: { _id: variantId, stockVersion: currentVersion },
          },
        },
        {
          $inc: {
            "variants.$.stock": quantity,
            "variants.$.stockVersion": 1,
            stock: quantity,
          },
          $set: { "variants.$.costLayers": newLayers },
        },
        { new: true }
      ).lean();
      if (updated) return;
    } else {
      current = await Product.findById(productId)
        .select("stock stockVersion costLayers")
        .lean();
      if (!current) throw new Error("Reserved product unavailable for FIFO restoration");
      const currentVersion = current.stockVersion ?? 0;
      const layers = (current.costLayers ?? []) as InventoryCostLayer[];
      const newLayers = reservation
        ? restoreReservationLayers(layers, reservation)
        : restoreLayers(layers, quantity, roundedCost, { source: "adjustment" });
      const updated = await Product.findOneAndUpdate(
        {
          _id: productId,
          ...scope,
          stockVersion: currentVersion,
        },
        {
          $inc: { stock: quantity, stockVersion: 1 },
          $set: { costLayers: newLayers },
        },
        { new: true }
      ).lean();
      if (updated) return;
    }
    // Version conflict → re-read + retry.
  }
  throw new Error("Reservation restoration exceeded the FIFO retry limit");
}

/**
 * Use the existing payment claim to exclude duplicate restores and retries.
 * Only publish stockRestored after every stock write is acknowledged. A
 * failed or interrupted restore keeps its claim for manual reconciliation.
 */
export async function restoreOrderStock(
  orderId: string,
  movementType: "cancellation_restock" | "return_restock" = "cancellation_restock"
): Promise<boolean> {
  const token = "restore-" + crypto.randomUUID();
  const scope = { _id: orderId, stockRestored: false, settlement: { $exists: false }, checkoutAttempt: { $exists: false } };
  try {
    const claimed = await Order.findOneAndUpdate(
      { ...scope, "payment.retryToken": { $exists: false } },
      { $set: { "payment.retryToken": token } },
      { new: true }
    ).select("items").lean<{ items: Array<{
      product: unknown; supplier?: unknown; quantity: number; variantId?: unknown; fifoUnitCost?: number | null;
    }> }>();
    if (!claimed) return false;
    if (!claimed.items?.length) throw new Error("Missing order lines for restoration");

    const stockUpdates = claimed.items.map(async item => {
      const fifoUnitCost = item.fifoUnitCost ?? undefined;
      await restoreStock(
        String(item.product),
        item.quantity,
        item.variantId == null ? undefined : String(item.variantId),
        fifoUnitCost,
        item.supplier ? { supplier: String(item.supplier) } : undefined
      );
      void recordRestoreMovement(orderId, item, fifoUnitCost, movementType);
    });

    const results = await Promise.allSettled(stockUpdates);
    if (results.some(result => result.status === "rejected")) {
      throw new Error("One or more order stock writes failed");
    }
    const completed = await Order.findOneAndUpdate(
      { ...scope, "payment.retryToken": token },
      { $set: { stockRestored: true }, $unset: { "payment.retryToken": "" } }
    );
    if (!completed) throw new Error("Lost order restoration claim");
    return true;
  } catch (error) {
    console.error(`[Inventory] Failed to restore stock for order ${orderId}:`, error);
    return false;
  }
}

/** Append-only restock movement for a FIFO restore (unique per order+item). */
async function recordRestoreMovement(
  orderId: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  item: any,
  fifoUnitCost: number | undefined,
  movementType: "cancellation_restock" | "return_restock"
): Promise<void> {
  if (fifoUnitCost === undefined) return; // consignment/pre-cutover — no layer restore
  try {
    const sourceRef = `${movementType}-${orderId}-${String(item.product)}${item.variantId ? "-" + String(item.variantId) : ""}`;
    const exists = await InventoryMovement.exists({ sourceRef });
    if (exists) return;
    await InventoryMovement.create({
      product: item.product,
      variantId: item.variantId ?? null,
      type: movementType,
      quantity: item.quantity,
      unitCost: Math.round(fifoUnitCost),
      totalCost: Math.round(fifoUnitCost * item.quantity),
      sourceRef,
      description:
        movementType === "return_restock"
          ? `بازگشت کالا به انبار (بازپرداخت سفارش ${String(orderId).slice(-8)})`
          : `بازگشت موجودی به انبار (لغو/عدم پرداخت سفارش ${String(orderId).slice(-8)})`,
    });
  } catch (err) {
    // Fail-silent: a ledger write must never break a committed restoration.
    if ((err as { code?: number })?.code !== 11000) {
      console.error("[Inventory] Restock movement failed:", err);
    }
  }
}
