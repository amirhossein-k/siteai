import { liveOrderAction } from "@/lib/settlement-live-actions";
import { liveRequested } from "@/lib/settlement-live";
import mongoose from "mongoose";
import { paidFields, legacyOrderOnly } from "@/lib/settlement-order-lifecycle";
import { NextResponse, NextRequest } from "next/server";
import { dbConnect } from "@/lib/dbConnect";
import Order from "@/models/Order";
import User from "@/models/User";
import { verifyPayment } from "@/lib/zarinpal";
import { paymentReviewMessage } from "@/lib/payment-attempt";
import {
  notifyOrderEvent,
  type NotificationEventInput,
} from "@/lib/notifications";
import { finishClaimedRestoration, type ClaimedOrder } from "@/lib/checkout-rollback";
import { recordOrderSales } from "@/lib/product-sales";
import { buildSmsEventMarker, fireOrderSmsEvent } from "@/lib/sms-order-events";

/**
 * Best-effort notification dispatch that can NEVER affect the payment flow.
 *
 * notifyOrderEvent() is already non-throwing internally, but this extra guard
 * makes the isolation structural: even if a future change makes it throw, a
 * notification failure can never turn a successful payment into a failed
 * redirect (or vice versa). Callers await it only to keep writes ordered.
 */
async function safeNotifyOrderEvent(input: NotificationEventInput) {
  try {
    await notifyOrderEvent(input);
  } catch {
    console.error("[Payment] notification dispatch failed (non-blocking)");
  }
}

/**
 * Payment Verification Callback (GET)
 *
 * Zarinpal redirects the user here after payment attempt.
 * This endpoint:
 * 1. Cross-checks the authority against the stored order
 * 2. Prevents duplicate verification (already-paid orders)
 * 3. Verifies the transaction server-side with Zarinpal
 * 4. Updates order/payment status accordingly
 * 5. Redirects to the payment result page with the outcome
 *
 * CONCURRENCY SAFETY:
 * - Uses findOneAndUpdate with conditional filters as an atomic claim pattern
 * - Prevents double-stock-restoration via the stockRestored flag on Order
 * - Prevents duplicate payment success processing via payment.status check
 */
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const authority = searchParams.get("Authority");
  const status = searchParams.get("Status");
  const orderId = searchParams.get("orderId");

  // An unresolved callback must never lead to a retry or a failed-payment redirect.
  const pendingReview = () => {
    return NextResponse.json({
      status: "pending", orderId: orderId && /^[a-f0-9]{24}$/i.test(orderId) ? orderId : null,
      message: paymentReviewMessage,
    }, { status: 202, headers: { "Cache-Control": "no-store" } });
  };
  if (!authority || !authority.trim() || !orderId || !/^[a-f0-9]{24}$/i.test(orderId) ||
      (status !== "OK" && status !== "NOK") ||
      ["Authority", "Status", "orderId"].some(key => searchParams.getAll(key).length !== 1)) {
    return pendingReview();
  }
  try {
    await dbConnect();
    const order = await Order.findById(orderId).select("payment status totalAmount settlement checkoutAttempt").lean<{
      totalAmount: number;
      settlement?: unknown;
      checkoutAttempt?: unknown;
      payment: { method: string; authority: string; status: string; refId?: string; retryToken?: string;
        issuance?: unknown; unpaidProof?: unknown };
    }>();
    if (liveRequested()) {
      if (!order) return pendingReview();
      if (order.checkoutAttempt === undefined || order.settlement === undefined ||
          order.payment?.method !== "zarinpal" || order.payment.authority !== authority) return pendingReview();
      const result = await liveOrderAction(mongoose.connection.db!, orderId, { kind: "verify", authority });
      if (result.status !== "paid") return pendingReview();
      return NextResponse.redirect(new URL("/payment/result?status=success&orderId=" + orderId, req.url));
    }
    if (!order || order.settlement !== undefined || order.checkoutAttempt !== undefined ||
        order.payment?.method !== "zarinpal" || order.payment.authority !== authority ||
        !Number.isSafeInteger(order.totalAmount) || order.totalAmount <= 0 ||
        order.payment.retryToken !== undefined || order.payment.issuance !== undefined ||
        order.payment.unpaidProof !== undefined) {
      return pendingReview();
    }
    if (order.payment.status === "paid") {
      if (typeof order.payment.refId !== "string" || !order.payment.refId.trim()) return pendingReview();
      return NextResponse.redirect(new URL(
        `/payment/result?status=success&orderId=${orderId}&refId=${encodeURIComponent(order.payment.refId)}`, req.url
      ));
    }

    if (order.payment.status !== "pending") return pendingReview();
    const pending = {
      ...legacyOrderOnly,
      _id: orderId,
      totalAmount: order.totalAmount,
      status: "pending_payment",
      "payment.status": "pending",
      "payment.method": "zarinpal",
      "payment.authority": authority,
      "payment.retryToken": { $exists: false },
      "payment.unpaidProof": { $exists: false },
      "payment.issuance": { $exists: false },
      stockRestored: false,
    };

    // Both OK and NOK are hints only. An unconfirmed write leaves
    // this token in place for reconciliation instead of admitting a retry.
    const token = "verify-" + crypto.randomUUID();
    const verifying = await Order.findOneAndUpdate(pending, {
      $set: { "payment.retryToken": token },
    }, { new: true }).select("totalAmount").lean<{ totalAmount: number }>();
    if (!verifying || verifying.totalAmount !== order.totalAmount) return pendingReview();
    const owned = { ...pending, "payment.retryToken": token, totalAmount: verifying.totalAmount };
    const result = await verifyPayment(verifying.totalAmount, authority);
    if (result.outcome === "unknown") return pendingReview();
    if (result.outcome === "unpaid") {
      const claimed = await Order.findOneAndUpdate(owned, {
        $set: {
          "payment.status": "failed",
          "payment.unpaidProof": {
            orderId: orderId.toLowerCase(), authority, amount: verifying.totalAmount,
            currency: "IRT", verifiedAt: new Date(),
          },
        },
        $unset: { "payment.retryToken": "" },
        $push: { statusHistory: {
          status: "pending_payment", at: new Date(), note: "پرداخت تأیید نشد",
        } },
      }, { new: true }).lean<ClaimedOrder>();
      if (!claimed) return pendingReview();
      {
        const restored = await finishClaimedRestoration(orderId, claimed);

        // Notify the customer that payment failed (in-app, best-effort)
        const custId = claimed.customer ? String(claimed.customer) : null;
        if (custId) {
          await safeNotifyOrderEvent({
            recipient: custId,
            type: "payment_failed",
            category: "payment",
            message: `پرداخت سفارش شما #${String(orderId).slice(
              -8
            )} ناموفق بود. ${restored ? "موجودی به انبار برگردانده شد." : "بازگردانی موجودی نیاز به بررسی دارد."}`,
            relatedOrder: String(orderId),
            link: `/orders/${String(orderId)}`,
            notificationKey: `order_${orderId}_payment_failed`,
          });
        }

        // Session 80 — notify every active admin (money-at-risk event). Runs
        // AFTER the failure state committed; a notification failure can never
        // affect the redirect. Templated message, no customer PII.
        try {
          const admins = await User.find({ role: "admin", isActive: true })
            .select("_id")
            .lean();
          for (const admin of admins) {
            await safeNotifyOrderEvent({
              recipient: String(admin._id),
              type: "payment_failed",
              category: "payment",
              message: `پرداخت سفارش #${String(orderId).slice(
                -8
              )} ناموفق بود.`,
              relatedOrder: String(orderId),
              link: `/admin/orders/${String(orderId)}`,
              notificationKey: `order_${orderId}_admin_payment_failed`,
            });
          }
        } catch {
          console.error("[Payment] Admin failure notification failed (non-blocking)");
        }
        if (!restored) return pendingReview();
      }

      return NextResponse.redirect(
        new URL(
          `/payment/result?status=failed&orderId=${orderId}`,
          req.url
        )
      );
    }

    if (result.outcome !== "paid" || !Number.isSafeInteger(result.refId) || result.refId <= 0) {
      return pendingReview();
    }
    // --- Payment verified successfully — update order ---
    // Atomic claim: only process if payment is still "pending"
    // This prevents duplicate successful verification
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const successClaimed: any = await Order.findOneAndUpdate(
      owned,
      {
        $unset: { "payment.retryToken": "" },
        $set: {
          ...paidFields(String(result.refId), new Date()),
          "payment.cardPan": result.cardPan || "",
        },
        // Session 91 — durable PAYMENT_SUCCESS marker committed in the SAME
        // atomic claim that flips pending→paid, so the event survives a crash
        // between the payment commit and SMS processing.
        $push: {
          smsEvents: buildSmsEventMarker(orderId, "PAYMENT_SUCCESS"),
          statusHistory: {
            status: "processing",
            at: new Date(),
            note: `پرداخت آنلاین انجام شد. کد پیگیری: ${result.refId}${
              result.cardPan ? ` — کارت: ****${result.cardPan}` : ""
            }`,
          },
        },
        status: "processing",
      },
      { new: true }
    ).lean();

    if (!successClaimed) {
      // A lost claim cannot be treated as an unpaid order.
      // Fetch the current state to redirect appropriately
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const current: any = await Order.findById(orderId)
        .select("payment.status payment.refId payment.authority payment.method totalAmount payment.retryToken payment.issuance.token payment.unpaidProof settlement checkoutAttempt")
        .lean();

      if (current?.settlement !== undefined || current?.checkoutAttempt !== undefined) return pendingReview();
      if (current?.payment?.status === "paid" && current.payment.method === "zarinpal" &&
          current.payment.issuance === undefined && current.payment.unpaidProof === undefined &&
          current.totalAmount === order.totalAmount && current.payment.retryToken === undefined &&
          current.payment.authority === authority && current.payment.refId === String(result.refId)) {
        return NextResponse.redirect(
          new URL(
            `/payment/result?status=success&orderId=${orderId}&refId=${current.payment.refId}`,
            req.url
          )
        );
      }

      return pendingReview();
    }

    // Notify the customer that payment succeeded (in-app, best-effort)
    const custId = successClaimed.customer
      ? String(successClaimed.customer)
      : null;

    // Session 56 — best-sellers counter. The pending→paid claim above is
    // exactly-once (duplicate callbacks redirect via !successClaimed above
    // and never reach here), so soldCount accrues exactly once per paid order.
    // Fail-silent — a counter failure can never fail a committed payment.
    await recordOrderSales(orderId);

    // Session 91 — PAYMENT_SUCCESS business SMS (best-effort, non-blocking).
    // The durable marker was pushed in the SAME atomic claim above; this only
    // fires the send. Never throws; a failure cannot fail the payment. Phone
    // comes from the server-side customer record (auth source of truth).
    void (async () => {
      try {
        const custPhone = custId
          ? await User.findById(custId).select("phone").lean()
          : null;
        await fireOrderSmsEvent({
          orderId,
          event: "PAYMENT_SUCCESS",
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          order: successClaimed as any,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          phone: (custPhone as any)?.phone || "",
          customerName: "",
        });
      } catch {
        // Isolated — never fail the payment redirect.
        console.error("[Payment] PAYMENT_SUCCESS SMS failed (non-blocking)");
      }
    })();

    if (custId) {
      await safeNotifyOrderEvent({
        recipient: custId,
        type: "payment_paid",
        category: "payment",
        message: `پرداخت سفارش شما #${String(orderId).slice(
          -8
        )} با موفقیت انجام شد. کد پیگیری: ${result.refId}`,
        relatedOrder: String(orderId),
        link: `/orders/${String(orderId)}`,
        notificationKey: `order_${orderId}_payment_paid`,
      });
    }

    return NextResponse.redirect(
      new URL(
        `/payment/result?status=success&orderId=${orderId}&refId=${result.refId}`,
        req.url
      )
    );
  } catch {
    return pendingReview();
  }
}
