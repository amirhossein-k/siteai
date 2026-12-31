import { financialReview, legacyOrderOnly } from "@/lib/settlement-order-lifecycle";
import { NextResponse, NextRequest } from "next/server";
import mongoose from "mongoose";
import { dbConnect } from "@/lib/dbConnect";
import { requireAuth, unauthorized, serverError } from "@/lib/auth-utils";
import Order from "@/models/Order";
import InventoryMovement from "@/models/InventoryMovement";
import { requestPayment } from "@/lib/zarinpal";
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
 *   - payment.status must be one of: pending | failed | canceled
 *
 * STOCK SEMANTICS (critical):
 *   - pending + stockRestored=false  → the checkout reservation is STILL HELD.
 *     Retry issues a fresh Zarinpal authority WITHOUT touching stock.
 *   - failed/canceled + stockRestored=true → the verify callback ALREADY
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
    if (order.settlement !== undefined) return NextResponse.json({ error: financialReview }, { status: 409 });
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

    const wasRestored = order.stockRestored === true;
    // A failed payment with no completed stock restoration is not eligible
    // for a retry, even in the gap before the restoration claim is acquired.
    const eligible = wasRestored ? paymentStatus !== "pending" : paymentStatus === "pending";
    if (!eligible || !items.length) {
      return NextResponse.json({ error: "وضعیت رزرو سفارش نامعتبر است" }, { status: 409 });
    }
    const claim = {
      ...legacyOrderOnly,
      _id: orderId,
      customer: token.id,
      status: "pending_payment",
      "payment.status": paymentStatus,
      "payment.method": "zarinpal",
      "payment.authority": order.payment.authority ?? null,
      stockRestored: wasRestored,
      "payment.retryToken": { $exists: false },
    };
    const claimed = await Order.findOneAndUpdate(claim, {
      $set: { "payment.status": "pending", "payment.retryToken": retryToken },
    }).lean();
    if (!claimed) {
      return NextResponse.json({ error: "پرداخت مجدد در حال پردازش است" }, { status: 409 });
    }

    const ownedClaim = { ...claim, "payment.status": "pending", "payment.retryToken": retryToken };
    const rollbackReserved = async (releaseClaim = true) => {
      // A failed compensation retains the token for reconciliation. Never
      // clear it in a second catch or reapply a possibly completed restore.
      const results = await Promise.allSettled(reserved.splice(0).map(r =>
        restoreStock(r.product, r.quantity, r.variantId, r.fifoUnitCost, { supplier: r.supplier, fifo: r.fifo })
      ));
      if (results.some(result => result.status === "rejected")) {
        throw new Error("Payment retry stock restoration failed");
      }
      if (!releaseClaim) return;
      const released = await Order.findOneAndUpdate(ownedClaim, {
        $set: { "payment.status": paymentStatus },
        $unset: { "payment.retryToken": "" },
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

    // --- Request a fresh Zarinpal authority ---
    const orderDesc = `سفارش #${orderId.slice(-8)}`;
    const paymentResult = await requestPayment(order.totalAmount, orderDesc, orderId, token.phone || "")
      .catch(async error => {
        await rollbackReserved();
        throw error;
      });
    if (!paymentResult) {
      await rollbackReserved();
      return NextResponse.json(
        { error: "درگاه پرداخت موقتاً در دسترس نیست. لطفاً دقایقی بعد تلاش کنید." },
        { status: 502 }
      );
    }

    // --- FINAL ATOMIC UPDATE: only here is stockRestored set to false,
    // together with the new authority. payment.status is already "pending"
    // (set by the claim), which the verify callback's success path requires.
    const committed = await Order.findOneAndUpdate(ownedClaim, {
      $set: {
        "payment.status": "pending",
        "payment.authority": paymentResult.authority,
        ...fifoSnapshots,
        stockRestored: false,
      },
      // Release only this attempt’s claim.
      $unset: { "payment.retryToken": "" },
      $push: {
        statusHistory: {
          status: "pending_payment",
          at: new Date(),
          note: "درخواست پرداخت مجدد — شناسه پرداخت جدید صادر شد",
        },
      },
    });

    if (!committed) {
      // Only compensate this attempt's new stock. A conditional release
      // cannot unset a different owner's token.
      await rollbackReserved();
      return NextResponse.json({ error: "وضعیت سفارش تغییر کرده است" }, { status: 409 });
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
        authority: paymentResult.authority,
      },
      { status: 200 }
    );
  } catch (error) {
    console.error("Error retrying payment:", error);
    return serverError();
  }
}
