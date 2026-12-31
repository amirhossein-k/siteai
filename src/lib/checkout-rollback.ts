import { legacyOrderOnly } from "@/lib/settlement-order-lifecycle";
import Order from "@/models/Order";
import { restoreOrderStock } from "@/lib/inventory";
import { releaseCouponUsage } from "@/lib/coupons";

export type ClaimedOrder = {
  settlement?: unknown;
  customer?: unknown;
  status: string;
  payment: { status: string };
  stockRestored?: boolean;
};

/** Called only after the caller wins a cancellation, payment failure or refund. */
export async function finishClaimedRestoration(
  orderId: string,
  order: ClaimedOrder,
  movement: "cancellation_restock" | "return_restock" | "admin_cancel" = "cancellation_restock"
): Promise<boolean> {
  const refund = movement === "return_restock";
  const payment = order.payment?.status;
  const eligible = refund
    ? payment === "refunded"
    : (order.status === "cancelled" && payment === "canceled") ||
      (movement === "admin_cancel" && order.status === "cancelled" && payment === "paid") ||
      (order.status === "pending_payment" && (payment === "canceled" || payment === "failed"));
  if (!eligible || order.settlement !== undefined) {
    console.error(`[Checkout] Unconfirmed cancellation for order ${orderId}`);
    return false;
  }
  if (!refund) {
    // The coupon belongs to the cancelled purchase. Release it once even if
    // stock compensation fails, before a payment retry can become eligible.
    try {
      await releaseCouponUsage(orderId);
    } catch {
      console.error(`[Checkout] Coupon release needs reconciliation for order ${orderId}`);
    }
  }

  // A prior completed cycle must not be credited or announced again.
  if (order.stockRestored === true) return true;
  let restored = false;
  try {
    restored = (refund ? await restoreOrderStock(orderId, movement) : await restoreOrderStock(orderId)) === true;
  } catch {
    // A thrown write is ambiguous. Never try to credit the same units again.
  }
  if (!restored) console.error(`[Checkout] Stock reconciliation required for order ${orderId}`);
  try {
    const recorded = await Order.updateOne(
      { _id: orderId, ...legacyOrderOnly, status: order.status, "payment.status": order.payment.status, stockRestored: restored },
      { $push: { statusHistory: {
        status: refund ? "refunded" : order.status,
        at: new Date(),
        note: restored ? "بازگردانی موجودی تأیید شد" : "بازگردانی موجودی تأیید نشد و نیاز به بررسی دارد",
      } } }
    );
    if (!recorded.matchedCount) throw new Error("Order changed during restoration");
  } catch {
    console.error(`[Checkout] Could not record restoration outcome for order ${orderId}`);
  }
  return restored;
}

/** Preserve the gateway error response. Only the winning claim may compensate. */
export async function rollbackUnavailablePaymentCheckout(orderId: string, token: string): Promise<void> {
  try {
    if (!token) return;
    const claimed = await Order.findOneAndUpdate(
      {
        _id: orderId,
        ...legacyOrderOnly,
        status: "pending_payment",
        "payment.method": "zarinpal",
        "payment.status": "pending",
        "payment.authority": "",
        "payment.retryToken": token,
        stockRestored: false,
      },
      {
        $set: { status: "cancelled", "payment.status": "canceled" },
        $unset: { "payment.retryToken": "" },
        $push: { statusHistory: {
          status: "cancelled", at: new Date(), note: "درگاه پرداخت پاسخ نداد — سفارش لغو شد",
        } },
      },
      { new: true }
    );
    if (!claimed || String(claimed._id) !== orderId || claimed.status !== "cancelled" ||
        claimed.payment?.status !== "canceled") {
      console.error(`[Checkout] Gateway cancellation unconfirmed for order ${orderId}`);
      return;
    }
    await finishClaimedRestoration(orderId, claimed);
  } catch {
    console.error(`[Checkout] Gateway cancellation needs reconciliation for order ${orderId}`);
  }
}
