import { legacyOrderOnly } from "@/lib/settlement-order-lifecycle";
import Order from "@/models/Order";
import { restoreOrderStock } from "@/lib/inventory";
import { releaseCouponUsage } from "@/lib/coupons";
import { requestPayment } from "@/lib/zarinpal";
import type { FifoConsumption } from "@/lib/inventory";

type Reservation = {
  product: string;
  supplier: string;
  variantId?: string;
  quantity: number;
  fifoUnitCost?: number | null;
  fifo?: FifoConsumption;
};

type GatewayClaim = {
  _id: string;
  customer: string;
  totalAmount: number;
  "payment.retryToken": string;
  "payment.authority": string | null;
  stockRestored: boolean;
};

// Both callers own a token already. Only the worker that durably stages
// the reservation under that token may contact the gateway.
export async function issueClaimedPayment(
  claim: GatewayClaim,
  items: Reservation[],
  reservations: Reservation[],
  mobile: string,
  renewal?: Record<string, number>,
) {
  const orderId = claim._id;
  const token = claim["payment.retryToken"];
  const priorAuthority = claim["payment.authority"];
  const unknown = { outcome: "unknown" } as const;
  if (!token || !claim.customer || !items.length || items.length !== reservations.length) return unknown;
  const scope = {
    ...claim, ...legacyOrderOnly, status: "pending_payment", "payment.status": "pending", "payment.method": "zarinpal",
    items: { $size: items.length },
  };
  const lines: Record<string, unknown> = {};
  for (const [index, item] of items.entries()) {
    const path = `items.${index}`;
    const reservation = reservations[index];
    if (item.product !== reservation.product || item.supplier !== reservation.supplier ||
        item.variantId !== reservation.variantId || item.quantity !== reservation.quantity) return unknown;
    lines[`${path}.product`] = item.product;
    lines[`${path}.supplier`] = item.supplier;
    lines[`${path}.variantId`] = item.variantId ?? null;
    lines[`${path}.quantity`] = item.quantity;
    lines[`${path}.fifoUnitCost`] = item.fifoUnitCost ?? null;
  }
  const prepared = {
    ...scope, ...lines, stockRestored: false,
    "payment.issuance": { $exists: true },
    "payment.issuance.token": token, "payment.issuance.priorAuthority": priorAuthority,
    "payment.issuance.authority": { $exists: false },
  };
  try {
    const staged = await Order.findOneAndUpdate(
      { ...scope, ...lines, "payment.issuance": { $exists: false } },
      { $set: { stockRestored: false, "payment.issuance": { token, priorAuthority, reservations } } },
      { new: true, projection: { _id: 1, "payment.issuance.token": 1 } },
    );
    if (String(staged?._id) !== orderId || staged?.payment?.issuance?.token !== token) return unknown;

    const result = await requestPayment(claim.totalAmount, `سفارش #${orderId.slice(-8)}`, orderId, mobile);
    if (result.outcome === "definitely-not-issued") return { ...result, prepared };
    if (result.outcome !== "issued" || typeof result.authority !== "string" || !result.authority.trim() ||
        result.authority === priorAuthority || typeof result.redirectUrl !== "string" || !result.redirectUrl) return unknown;

    // Keep the claim while recording and independently reading back the
    // issued authority. A lost acknowledgement must never trigger a resend.
    const saved = await Order.findOneAndUpdate(prepared, {
      $set: { "payment.issuance.authority": result.authority },
    });
    if (!saved) return unknown;
    const issued = { ...prepared, "payment.issuance.authority": result.authority };
    const confirmed = await Order.findOne(issued).select("payment.issuance.authority payment.retryToken").lean<{
      payment: { issuance?: { authority?: string }; retryToken?: string };
    }>();
    if (confirmed?.payment?.issuance?.authority !== result.authority ||
        confirmed.payment.retryToken !== token) return unknown;

    const committed = await Order.findOneAndUpdate(issued, {
      $set: { "payment.authority": result.authority, ...renewal, stockRestored: false },
      $unset: { "payment.retryToken": "", "payment.issuance": "", "payment.unpaidProof": "" },
      ...(renewal ? { $push: { statusHistory: {
        status: "pending_payment", at: new Date(), note: "درخواست پرداخت مجدد — شناسه پرداخت جدید صادر شد",
      } } } : {}),
    }, { new: true, projection: { _id: 1, "payment.authority": 1, "payment.retryToken": 1 } });
    if (String(committed?._id) !== orderId || committed?.payment?.authority !== result.authority ||
        committed.payment.retryToken !== undefined) return unknown;
    return result;
  } catch {
    return unknown;
  }
}

export type ClaimedOrder = {
  settlement?: unknown;
  checkoutAttempt?: unknown;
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
  if (!eligible || order.settlement !== undefined || order.checkoutAttempt !== undefined) {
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

/** Only the exact prepared claim with a definitive local rejection may compensate. */
export async function rollbackUnavailablePaymentCheckout(orderId: string, prepared: Record<string, unknown>): Promise<boolean> {
  try {
    if (!prepared["payment.retryToken"] || prepared["payment.issuance.token"] !== prepared["payment.retryToken"]) return false;
    const claimed = await Order.findOneAndUpdate(
      {
        ...prepared,
        _id: orderId,
        ...legacyOrderOnly,
        status: "pending_payment",
        "payment.method": "zarinpal",
        "payment.status": "pending",
        "payment.authority": "",
        stockRestored: false,
      },
      {
        $set: { status: "cancelled", "payment.status": "canceled" },
        $unset: { "payment.retryToken": "", "payment.issuance": "" },
        $push: { statusHistory: {
          status: "cancelled", at: new Date(), note: "درخواست پرداخت ارسال نشد — سفارش لغو شد",
        } },
      },
      { new: true }
    );
    if (!claimed || String(claimed._id) !== orderId || claimed.status !== "cancelled" ||
        claimed.payment?.status !== "canceled") {
      console.error(`[Checkout] Gateway cancellation unconfirmed for order ${orderId}`);
      return false;
    }
    return await finishClaimedRestoration(orderId, claimed);
  } catch {
    console.error(`[Checkout] Gateway cancellation needs reconciliation for order ${orderId}`);
    return false;
  }
}
