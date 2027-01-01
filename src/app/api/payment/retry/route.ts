import { liveRequested } from "@/lib/settlement-live";
import { financialReview, legacyOrderOnly } from "@/lib/settlement-order-lifecycle";
import { NextResponse, NextRequest } from "next/server";
import mongoose from "mongoose";
import { dbConnect } from "@/lib/dbConnect";
import { requireAuth, unauthorized } from "@/lib/auth-utils";
import { paymentReviewMessage, safeAttemptFilter } from "@/lib/payment-attempt";
import Order from "@/models/Order";
import InventoryMovement from "@/models/InventoryMovement";
import { issueClaimedPayment } from "@/lib/checkout-rollback";
import { reserveStock, restoreStock, type FifoConsumption } from "@/lib/inventory";

/**
 * POST /api/payment/retry
 *
 * Lets a customer re-attempt payment for their own order.
 *
 * Allowed when the order is still awaiting payment AND the payment is not in
 * a terminal success/refund state:
 *   - order.status must be "pending_payment"
 *   - payment.method must be "zarinpal"
 *   - pending without an issued authority, or verified failed with restored stock
 *
 * STOCK SEMANTICS (critical):
 *   - pending without authority + stockRestored=false → the reservation is held.
 *     Retry issues a fresh Zarinpal authority WITHOUT touching stock.
 *   - verified failed + stockRestored=true → the verify callback ALREADY
 *     restored the stock via restoreOrderStock(). Retry therefore atomically
 *     RE-RESERVES every item (shared reserveStock()) before creating a new
 *     authority, so a successful retried payment always has reserved stock.
 *
 * Concurrency + crash safety:
 *   - A token scoped to the customer, order and payment state serializes
 *     both retry paths. Only that claim may commit the new authority.
 *   - A compensation failure keeps the claim for reconciliation. Never
 *     re-release stock or issue another authority on an uncertain outcome.
 */
export async function POST(req: NextRequest) {
  const token = await requireAuth(req);
  if (!token) return unauthorized();
  const review = () => NextResponse.json({ error: paymentReviewMessage }, { status: 409 });
  let ownedOrderId: string | undefined;
  const pendingReview = () => NextResponse.json({
    status: "pending", orderId: ownedOrderId, message: paymentReviewMessage,
  }, { status: 202, headers: { "Cache-Control": "no-store" } });

  try {
    await dbConnect();
    const body = await req.json();
    const orderId: unknown = body?.orderId;

    if (typeof orderId !== "string" || !mongoose.isValidObjectId(orderId)) {
      return NextResponse.json(
        { error: "شناسه سفارش نامعتبر است" },
        { status: 400 }
      );
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const order: any = await Order.findOne({
      _id: orderId,
      customer: token.id,
    }).lean();

    if (!order) {
      return NextResponse.json(
        { error: "سفارش مورد نظر یافت نشد" },
        { status: 404 }
      );
    }

    // --- Retryability validation ---
    if (liveRequested() || order.settlement !== undefined || order.checkoutAttempt !== undefined) {
      return NextResponse.json({ error: financialReview }, { status: 409 });
    }
    if (order.status !== "pending_payment") {
      return NextResponse.json(
        { error: "وضعیت سفارش اجازه پرداخت مجدد را نمی‌دهد" },
        { status: 400 }
      );
    }

    if (order.payment?.method !== "zarinpal") {
      return NextResponse.json(
        { error: "این سفارش از طریق درگاه آنلاین پرداخت نشده است" },
        { status: 400 }
      );
    }

    const paymentStatus: string = order.payment?.status || "";
    const retryableStatuses = ["pending", "failed", "canceled"];
    if (!retryableStatuses.includes(paymentStatus)) {
      return NextResponse.json(
        { error: "این سفارش قابل پرداخت مجدد نیست" },
        { status: 400 }
      );
    }

    // --- Stock handling ---
    const items = order.items || [];
    // Session 82 Phase C hardening (HIGH-2): purchased re-reservations carry
    // the FIFO consumption snapshot (fifoUnitCost) so a rollback restores the
    // EXACT layers consumed by THIS retry (never current supplierPrice), and a
    // success persists the actual re-consumed cost + a compensating movement.
    const reserved: Array<{
      product: string;
      supplier: string;
      quantity: number;
      variantId?: string;
      fifoUnitCost?: number;
      fifo?: FifoConsumption;
    }> = [];
    const fifoSnapshots: Record<string, number> = {};
    // Per-retry-cycle id: set on the payment doc while the retry is in flight
    // and used as the sale-movement sourceRef suffix (unique per cycle, so a
    // repeated request can never double-write a movement).
    const retryToken = crypto.randomUUID();
    const movementSuffix = "retry-" + retryToken;

    const attempt = safeAttemptFilter(order);
    if (!attempt || !items.length || !Number.isSafeInteger(order.totalAmount) ||
        order.totalAmount <= 0 || order.totalAmount > 100_000_000) return review();
    const wasRestored = order.stockRestored === true;
    const claim = {
      ...legacyOrderOnly,
      _id: orderId,
      customer: token.id,
      status: "pending_payment",
      totalAmount: order.totalAmount,
      ...attempt,
    };
    ownedOrderId = orderId;
    const claimed = await Order.findOneAndUpdate(claim, {
      $set: { "payment.status": "pending", "payment.retryToken": retryToken },
    }).lean();
    if (!claimed) return review();

    const ownedClaim = { ...claim, "payment.status": "pending", "payment.retryToken": retryToken };
    const rollbackReserved = async (releaseClaim = true, prepared?: Record<string, unknown>) => {
      // A failed compensation retains the token for reconciliation. Never
      // clear it in a second catch or reapply a possibly completed restore.
      const results = await Promise.allSettled(reserved.splice(0).map(r =>
        restoreStock(r.product, r.quantity, r.variantId, r.fifoUnitCost, { supplier: r.supplier, fifo: r.fifo })
      ));
      if (results.some(result => result.status === "rejected")) {
        throw new Error("Payment retry stock restoration failed");
      }
      if (!releaseClaim) return;
      const released = await Order.findOneAndUpdate(prepared ?? ownedClaim, {
        $set: { "payment.status": paymentStatus, ...(prepared ? { stockRestored: wasRestored } : {}) },
        $unset: { "payment.retryToken": "", ...(prepared ? { "payment.issuance": "" } : {}) },
      });
      if (!released) throw new Error("Payment retry claim lost");
    };

    let unavailable = false;
    try {
      if (wasRestored) {
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          const variantId = item.variantId == null ? undefined : String(item.variantId);
          const supplier = String(item.supplier);
          const sourcing = item.fifoUnitCost == null ? "consignment" : "purchased";
          const reservedProduct = await reserveStock(String(item.product), item.quantity, variantId, supplier, sourcing);
          if (!reservedProduct) {
            unavailable = true;
            break;
          }
          const fifo = reservedProduct.__fifoConsumption as FifoConsumption | undefined;
          reserved.push({ product: String(item.product), quantity: item.quantity, variantId, supplier, fifo,
            fifoUnitCost: fifo?.fifoUnitCost });
          if (fifo) {
            fifoSnapshots[`items.${i}.fifoUnitCost`] = fifo.fifoUnitCost;
            if (item.fifoConsumedCost !== undefined) {
              fifoSnapshots[`items.${i}.fifoConsumedCost`] = fifo.consumedCost;
            }
          }
        }
      }
    } catch (error) {
      // A thrown reservation may have reached MongoDB. Compensate only known
      // earlier successes and retain the claim until the write is reconciled.
      await rollbackReserved(false);
      throw error;
    }
    if (unavailable) {
      await rollbackReserved();
      return NextResponse.json({ error: "موجودی کافی برای پرداخت مجدد در دسترس نیست" }, { status: 409 });
    }

    const lines = items.map((item: { product: unknown; supplier: unknown; variantId?: unknown; quantity: number; fifoUnitCost?: number }) => ({
      product: String(item.product), supplier: String(item.supplier),
      variantId: item.variantId == null ? undefined : String(item.variantId),
      quantity: item.quantity, fifoUnitCost: item.fifoUnitCost,
    }));
    const paymentResult = await issueClaimedPayment(
      { ...ownedClaim, totalAmount: order.totalAmount, "payment.authority": order.payment.authority ?? null, stockRestored: wasRestored },
      lines, wasRestored ? reserved : lines, token.phone || "", fifoSnapshots,
    );
    if (paymentResult.outcome === "unknown") return pendingReview();
    if (paymentResult.outcome === "definitely-not-issued") {
      // Own compensation before touching inventory. A lost acknowledgement
      // leaves a fenced reservation for review, never a second restore.
      const releaseToken = "restore-" + crypto.randomUUID();
      const compensating = await Order.findOneAndUpdate(paymentResult.prepared, {
        $set: { "payment.retryToken": releaseToken },
      });
      if (!compensating) return pendingReview();
      await rollbackReserved(true, { ...paymentResult.prepared, "payment.retryToken": releaseToken });
      return NextResponse.json({ error: "درخواست پرداخت ارسال نشد. درگاه پرداخت در دسترس نیست." }, { status: 503 });
    }

    // The order and its renewed FIFO snapshots are now committed together.
    // Movement writes remain best-effort and keyed to this retry cycle.
    for (const r of reserved) {
      if (r.fifoUnitCost === undefined) continue; // consignment — no layers
      const sourceRef = `sale-${orderId}-${String(r.product)}${
        r.variantId ? "-" + String(r.variantId) : ""
      }-${movementSuffix}`;
      try {
        await InventoryMovement.create({
          product: String(r.product),
          variantId: r.variantId ?? null,
          type: "sale",
          quantity: -r.quantity,
          unitCost: Math.round(r.fifoUnitCost),
          totalCost: Math.round(r.fifoUnitCost * r.quantity),
          sourceRef,
          description: `فروش ${r.quantity} واحد (پرداخت مجدد سفارش ${String(
            orderId
          ).slice(-8)})`,
        });
      } catch (err) {
        if ((err as { code?: number })?.code !== 11000) {
          console.error("[Retry] Sale movement failed:", err);
        }
      }
    }

    return NextResponse.json(
      {
        message: "در حال انتقال به درگاه پرداخت...",
        orderId,
        paymentUrl: paymentResult.redirectUrl,
      },
      { status: 200 }
    );
  } catch {
    return ownedOrderId ? pendingReview() : review();
  }
}
