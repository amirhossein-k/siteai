import mongoose from "mongoose";
import { liveRequested } from "@/lib/settlement-live";
import { liveOrderAction } from "@/lib/settlement-live-actions";
import { financialReview, legacyOrderOnly } from "@/lib/settlement-order-lifecycle";
import { admitsLegacyWrite } from "@/lib/settlement-control";
import { NextResponse, NextRequest } from "next/server";
import { dbConnect } from "@/lib/dbConnect";
import {
  requireRoleOrError,
  serverError,
} from "@/lib/auth-utils";
import Order from "@/models/Order";
import SupplierOrder from "@/models/SupplierOrder";
import User from "@/models/User";
import { sendAdminOrderStatusNotification } from "@/lib/telegram";
import { notifyOrderEvent } from "@/lib/notifications";
import { finishClaimedRestoration } from "@/lib/checkout-rollback";
import { reverseOrderSales } from "@/lib/product-sales";
import { paymentReviewMessage, safeAttemptFilter } from "@/lib/payment-attempt";
import { sanitizePlainText } from "@/lib/sanitize";
import { buildSmsEventMarker, fireOrderSmsEvent } from "@/lib/sms-order-events";
import {
  parsePaginationParams,
  buildPaginatedResponse,
  escapeRegex,
} from "@/lib/pagination";

// Valid status transitions
const validTransitions: Record<string, string[]> = {
  pending_payment: ["processing", "cancelled"],
  processing: ["confirmed", "cancelled"],
  confirmed: ["shipped", "cancelled"],
  shipped: ["delivered", "cancelled"],
  delivered: [],
  cancelled: [],
};

export async function GET(req: NextRequest) {
  const { error } = await requireRoleOrError(req, ["admin"]);
  if (error) return error;

  try {
    await dbConnect();

    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");

    // If ?id= is provided, return a single order
    if (id) {
      const order = await Order.findById(id)
        .populate("customer", "name phone")
        .lean<{ _id: unknown; settlement?: unknown; checkoutAttempt?: unknown; legacyCreditHold?: unknown }>();

      if (!order) {
        return NextResponse.json(
          { error: "سفارش یافت نشد" },
          { status: 404 }
        );
      }

      const financialReviewRequired = order.settlement !== undefined || order.checkoutAttempt !== undefined;
      const dispositionHeld = financialReviewRequired || order.legacyCreditHold !== undefined ||
        !!await SupplierOrder.exists({ order: order._id, status: "delivered", amountOwed: { $gt: 0 } });
      return NextResponse.json({ ...order, financialReviewRequired, dispositionHeld },
        { headers: { "Cache-Control": "private, no-store" } });
    }

    // --- List orders with search + status filter + pagination ---
    const status = searchParams.get("status");
    const search = searchParams.get("search");

    const filter: Record<string, unknown> = {};

    // Status filter
    if (status) {
      filter.status = status;
    }

    // Search — matches order id, customer name, or customer phone.
    // customer is an ObjectId ref at query time, so resolve matching user ids
    // first (dotted-path filters like "customer.name" never match).
    if (search) {
      const safeSearch = escapeRegex(search);
      const regex = new RegExp(safeSearch, "i");
      const customerIds = await User.find({
        $or: [{ name: regex }, { phone: regex }],
      }).distinct("_id");
      filter.$or = [
        {
          $expr: {
            $regexMatch: {
              input: { $toString: "$_id" },
              regex: safeSearch,
              options: "i",
            },
          },
        },
        { customer: { $in: customerIds } },
      ];
    }

    const { page, limit, skip } = parsePaginationParams(searchParams);

    // Session 57 — column sorting: newest (default) / oldest.
    const sort = searchParams.get("sort");
    const sortOption: Record<string, 1 | -1> =
      sort === "oldest" ? { createdAt: 1 } : { createdAt: -1 };

    const [total, orders] = await Promise.all([
      Order.countDocuments(filter),
      Order.find(filter)
        .populate("customer", "name phone")
        .sort(sortOption)
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);

    return NextResponse.json(
      buildPaginatedResponse(orders, total, page, limit)
    );
  } catch (error) {
    console.error("Error fetching orders:", error);
    return serverError();
  }
}

export async function PUT(req: NextRequest) {
  const { token, error } = await requireRoleOrError(req, ["admin"]);
  if (error) return error;

  try {
    await dbConnect();

    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");

    if (!id) {
      return NextResponse.json(
        { error: "شناسه سفارش الزامی است" },
        { status: 400 }
      );
    }

    const body = await req.json();
    const { status, note, shipping } = body;

    if (typeof status !== "string" || !status) {
      return NextResponse.json(
        { error: "وضعیت جدید الزامی است" },
        { status: 400 }
      );
    }

    // Session 57 — shipping metadata is only meaningful on shipped/delivered.
    // Reject it on every other transition so admins can't attach tracking
    // where it doesn't belong.
    if (shipping != null && !["shipped", "delivered"].includes(status)) {
      return NextResponse.json(
        { error: "اطلاعات ارسال فقط هنگام «ارسال» یا «تحویل» قابل ثبت است" },
        { status: 400 }
      );
    }

    // Find the order to validate transition
    const order = await Order.findById(id);
    if (!order) {
      return NextResponse.json(
        { error: "سفارش یافت نشد" },
        { status: 404 }
      );
    }

    if (liveRequested()) {
      const actor = { id: token!.id, role: "admin" as const };
      const result = await liveOrderAction(mongoose.connection.db!, id, status === "cancelled"
        ? { kind: "cancel", actor }
        : { kind: "advance", actor, status, shipping: shipping ? {
          provider: sanitizePlainText(String(shipping.provider ?? "")).slice(0, 100),
          trackingCode: sanitizePlainText(String(shipping.trackingCode ?? "")).slice(0, 100),
        } : undefined });
      if (result.status !== status || status === "pending") return NextResponse.json({ error: financialReview }, { status: 409 });
      return NextResponse.json({ status, ...(status === "cancelled" ? { stockRestored: true } : {}) });
    }
    // Validate status transition
    if (order.settlement !== undefined || order.checkoutAttempt !== undefined) {
      return NextResponse.json({ error: financialReview }, { status: 409 });
    }
    const allowedTransitions = validTransitions[order.status];
    if (!allowedTransitions || !allowedTransitions.includes(status)) {
      return NextResponse.json(
        {
          error: `امکان تغییر وضعیت از "${
            order.status
          }" به "${status}" وجود ندارد`,
        },
        { status: 400 }
      );
    }

    // --- Atomic transition claim (Session 57) ---
    // Replace the previous read-modify-write (findById → mutate → save) with a
    // conditional findOneAndUpdate on the CURRENT status: two concurrent admin
    // requests can no longer both win the same transition or double-append the
    // history. A lost claim returns 409 below.
    //
    // Unpaid cancellation requires a free, safe attempt at the write boundary.
    // A verified failure is eligible only after restoration is complete.
    const update: Record<string, unknown> = {
      $set: {
        status,
        ...(status === "cancelled" && ["pending", "failed"].includes(order.payment?.status)
          ? { "payment.status": "canceled" }
          : {}),
      },
      $push: {
        statusHistory: {
          status,
          at: new Date(),
          note: typeof note === "string" ? sanitizePlainText(note).slice(0, 500) : "",
          actor: "admin",
        },
      },
    };

    // Session 57 — attach shipping metadata on shipped/delivered.
    if (status === "shipped" || status === "delivered") {
      const shippingSet: Record<string, unknown> = {};
      if (status === "shipped") {
        shippingSet["shipping.shippedAt"] = new Date();
        if (shipping && typeof shipping === "object") {
          const s = shipping as Record<string, unknown>;
          if (typeof s.provider === "string")
            shippingSet["shipping.provider"] = sanitizePlainText(s.provider).slice(0, 100);
          if (typeof s.trackingCode === "string")
            shippingSet["shipping.trackingCode"] = sanitizePlainText(s.trackingCode).slice(0, 100);
          if (typeof s.note === "string")
            shippingSet["shipping.note"] = sanitizePlainText(s.note).slice(0, 500);
        }
      } else if (status === "delivered") {
        shippingSet["shipping.deliveredAt"] = new Date();
      }
      Object.assign(update.$set as Record<string, unknown>, shippingSet);

      // Session 91 — durable ORDER_SHIPPED / ORDER_DELIVERED marker committed
      // IN the same atomic transition write that flips the status, so the SMS
      // event survives a crash between the transition and its processing.
      (update.$push as { smsEvents: unknown }).smsEvents = buildSmsEventMarker(
        id,
        status === "shipped" ? "ORDER_SHIPPED" : "ORDER_DELIVERED"
      );
    }

    // Every transition must still own the observed payment state at the write.
    const claimFilter: Record<string, unknown> = { _id: id, status: order.status, ...legacyOrderOnly };
    const payment = order.payment;
    const paid = payment?.status === "paid";
    const refundedCancel = status === "cancelled" && payment?.status === "refunded";
    if (paid || refundedCancel) {
      const onlineFulfillment = status !== "cancelled" && payment.method === "zarinpal";
      if (onlineFulfillment && (typeof payment.authority !== "string" || !payment.authority.trim() ||
          typeof payment.refId !== "string" || !payment.refId.trim() ||
          !Number.isSafeInteger(order.totalAmount) || order.totalAmount <= 0)) {
        return NextResponse.json({ error: paymentReviewMessage }, { status: 409 });
      }
      if (payment.retryToken !== undefined || payment.issuance !== undefined ||
          (status !== "cancelled" && (order.stockRestored !== false || payment.unpaidProof !== undefined ||
            !["manual", "zarinpal"].includes(payment.method)))) {
        return NextResponse.json({ error: paymentReviewMessage }, { status: 409 });
      }
      Object.assign(claimFilter, {
        "payment.status": payment.status, "payment.method": payment.method ?? null,
        "payment.retryToken": { $exists: false }, "payment.issuance": { $exists: false },
        "payment.authority": payment.authority ?? null,
        ...(onlineFulfillment ? { "payment.refId": payment.refId } : {}),
        ...(status !== "cancelled" ? { stockRestored: false, totalAmount: order.totalAmount,
          "payment.unpaidProof": { $exists: false } } : {}),
      });
    } else {
      const attempt = safeAttemptFilter(order);
      if (!attempt || (status !== "cancelled" && payment?.method !== "manual")) {
        return NextResponse.json({ error: paymentReviewMessage }, { status: 409 });
      }
      Object.assign(claimFilter, attempt);
    }

    if (status === "cancelled") {
      if (order.legacyCreditHold !== undefined || !await admitsLegacyWrite() ||
          await SupplierOrder.exists({ order: id, status: "delivered", amountOwed: { $gt: 0 } })) {
        return NextResponse.json({ error: financialReview }, { status: 409 });
      }
      claimFilter.legacyCreditHold = { $exists: false };
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const claimed: any = await Order.findOneAndUpdate(claimFilter, update, {
      new: true,
    }).lean();

    if (!claimed) {
      const current = await Order.findById(id).select("settlement checkoutAttempt legacyCreditHold")
        .lean<{ settlement?: unknown; checkoutAttempt?: unknown; legacyCreditHold?: unknown }>();
      if (current?.settlement !== undefined || current?.checkoutAttempt !== undefined ||
          (status === "cancelled" && current?.legacyCreditHold !== undefined)) {
        return NextResponse.json({ error: financialReview }, { status: 409 });
      }
      return NextResponse.json({ error: paymentReviewMessage }, { status: 409 });
    }

    // Session 91 — ORDER_SHIPPED / ORDER_DELIVERED business SMS (best-effort,
    // non-blocking). The durable marker was pushed in the SAME atomic claim
    // above; this fires the send. Never throws; a failure cannot fail the
    // status transition. Phone from the server-side customer record.
    if (status === "shipped" || status === "delivered") {
      void (async () => {
        try {
          const custPhone = order.customer
            ? await User.findById(order.customer).select("phone").lean()
            : null;
          await fireOrderSmsEvent({
            orderId: id,
            event: status === "shipped" ? "ORDER_SHIPPED" : "ORDER_DELIVERED",
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            order: claimed as any,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            phone: (custPhone as any)?.phone || "",
            customerName: "",
          });
        } catch (err) {
          // Isolated — never fail the transition.
          console.error("[AdminOrders] order SMS failed (non-blocking):", err);
        }
      })();
    }

    if (status === "cancelled" && claimed.payment?.status !== "refunded") {
      await finishClaimedRestoration(id, claimed, "admin_cancel");
    }

    // Session 56 — a PAID order cancelled by admin is no longer a valid sale:
    // reverse the best-sellers counter (fail-silent; exactly-once — the
    // cancelled transition is reachable only once per order). Pending cancels
    // were never counted, so they are skipped. Mirrors the refund reversal.
    if (status === "cancelled" && order.payment?.status === "paid") {
      await reverseOrderSales(id);
    }

    // Notify admin about admin's own status change (for awareness)
    sendAdminOrderStatusNotification(
      id,
      status,
      "مدیر سیستم",
      typeof note === "string" ? sanitizePlainText(note).slice(0, 500) : ""
    );

    // --- Notify the CUSTOMER about order status changes (in-app, best-effort) ---
    // In-app is the source of truth; telegram adapter only applies to
    // supplier-side events. notifyOrderEvent() never throws, so a notification
    // can never fail the status transition above.
    const customerId = order.customer ? String(order.customer) : null;
    if (customerId) {
      const customerNotifs: Record<
        string,
        { type: string; message: string }
      > = {
        confirmed: {
          type: "order_confirmed",
          message: `سفارش شما #${id.slice(-8)} تأیید شد.`,
        },
        shipped: {
          type: "order_shipped",
          message: `سفارش شما #${id.slice(-8)} ارسال شد.`,
        },
        delivered: {
          type: "order_delivered",
          message: `سفارش شما #${id.slice(-8)} تحویل شد.`,
        },
        cancelled: {
          type: "order_cancelled",
          message: `سفارش شما #${id.slice(-8)} لغو شد.`,
        },
      };
      const cfg = customerNotifs[status];
      if (cfg) {
        await notifyOrderEvent({
          recipient: customerId,
          type: cfg.type,
          category: "order",
          message: cfg.message,
          relatedOrder: id,
          link: `/orders/${id}`,
          notificationKey: `order_${id}_${cfg.type}`,
        });
      }
    }

    // Return populated order
    const updatedOrder = await Order.findById(order._id)
      .populate("customer", "name phone")
      .lean();

    return NextResponse.json(updatedOrder);
  } catch (error) {
    console.error("Error updating order:", error);
    return serverError();
  }
}
