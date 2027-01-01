import { liveRequested } from "./settlement-live";
import { legacyOrderOnly } from "@/lib/settlement-order-lifecycle";
import Order from "@/models/Order";
import { finishClaimedRestoration } from "@/lib/checkout-rollback";
import { safeAttemptFilter } from "@/lib/payment-attempt";

/**
 * Abandoned Payment Cleanup
 *
 * SINGLE SOURCE OF TRUTH for cancelling abandoned pending-payment orders.
 * Used by:
 *  - /api/payment/cleanup (manual trigger / cron webhook)
 *
 * Behavior:
 *  - Finds orders with status="pending_payment" whose updatedAt is older than
 *    maxAgeHours (default 24h). updatedAt (not createdAt) is used so that a
 *    freshly-retried order gets a fresh 24h window — retry bumps updatedAt via
 *    Mongoose timestamps, preventing cleanup from cancelling an order that the
 *    customer is actively re-paying.
 *  - For each, atomically claims the cancellation (status → "cancelled",
 *    payment.status → "canceled") so concurrent/duplicate runs never
 *    double-process an order.
 *  - Restores stock via finishClaimedRestoration() — the shared, variant-aware,
 *    stockRestored-idempotent helper. No duplicated inventory logic.
 *
 * Returns the number of orders actually cancelled.
 */
export async function cleanupAbandonedPayments(
  maxAgeHours: number = 24
): Promise<number> {
  const cutoff = new Date(Date.now() - maxAgeHours * 60 * 60 * 1000);

  if (liveRequested()) return 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const abandoned: any[] = await Order.find({
    ...legacyOrderOnly,
    status: "pending_payment",
    updatedAt: { $lt: cutoff },
  })
    .select("_id totalAmount stockRestored payment.status payment.authority payment.method payment.retryToken payment.unpaidProof payment.issuance.token")
    .lean();

  let cleaned = 0;

  for (const order of abandoned) {
    const attempt = safeAttemptFilter(order);
    if (!attempt) continue;
    // Atomic claim: only transition orders still pending payment.
    // This prevents double-cancellation + double-restore from concurrent runs.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const claimed: any = await Order.findOneAndUpdate(
      {
        _id: order._id,
        ...legacyOrderOnly,
        status: "pending_payment",
        updatedAt: { $lt: cutoff },
        ...attempt,
      },
      {
        $set: {
          status: "cancelled",
          "payment.status": "canceled",
        },
        $push: {
          statusHistory: {
            status: "cancelled",
            at: new Date(),
            note: "پرداخت رها شده — سفارش به‌صورت خودکار لغو شد",
          },
        },
      },
      { new: true }
    ).lean();

    if (!claimed) continue; // another run claimed it (or order moved on)

    // Count confirmed cancellations even if inventory needs reconciliation.
    cleaned++;
    await finishClaimedRestoration(String(order._id), claimed);
  }

  return cleaned;
}
