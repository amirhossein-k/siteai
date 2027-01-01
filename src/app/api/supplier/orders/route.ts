import Order from "@/models/Order";
import { financialReview, legacyOrderOnly } from "@/lib/settlement-order-lifecycle";
import { admitsLegacyWrite } from "@/lib/settlement-control";
import { NextResponse, NextRequest } from "next/server";
import { dbConnect } from "@/lib/dbConnect";
import {
  requireRoleOrError,
  serverError,
} from "@/lib/auth-utils";
import mongoose from "mongoose";
import { z } from "zod";
import Supplier from "@/models/Supplier";
import User from "@/models/User";
import { legacyLedgerOnly, legacyWalletOnly } from "@/lib/supplier-settlement";
import SupplierOrder from "@/models/SupplierOrder";
import Transaction from "@/models/Transaction";
import { sendOrderStatusNotification, sendAdminOrderStatusNotification } from "@/lib/telegram";
import { notifyOrderEvent } from "@/lib/notifications";

const supplierStatusTransitions: Record<string, string[]> = {
  pending: ["confirmed", "rejected"],
  confirmed: ["shipped"],
  rejected: [],
  shipped: ["delivered"],
  delivered: [],
};

const orderFields = [
  "_id order supplier amountOwed status confirmedAt shippedAt deliveredAt isPaidOut createdAt updatedAt",
  "items.product items.variantId items.sku items.variantLabel items.image items.name items.supplierPrice items.quantity",
].join(" ");

const parentFields = {
  path: "order",
  select: "_id createdAt customer payment.status shippingAddress.fullName shippingAddress.phone shippingAddress.address shippingAddress.postalCode",
  populate: { path: "customer", select: "name phone -_id" },
};

const objectId = z.union([z.string(), z.instanceof(mongoose.Types.ObjectId)]).transform(String);
const timestamp = z.union([z.string(), z.date()]).transform(value =>
  value instanceof Date ? value.toISOString() : value
);
const parentSummary = z.object({
  _id: objectId,
  createdAt: timestamp,
  customer: z.object({ name: z.string(), phone: z.string() }).nullable(),
});
const supplierResponse = z.object({
  _id: objectId,
  supplier: objectId,
  status: z.enum(["pending", "confirmed", "rejected", "shipped", "delivered"]),
  createdAt: timestamp,
  updatedAt: timestamp,
  confirmedAt: timestamp.nullish(),
  shippedAt: timestamp.nullish(),
  deliveredAt: timestamp.nullish(),
  isPaidOut: z.boolean(),
  amountOwed: z.number(),
  // This is the seller's own payable unit amount from the suborder snapshot.
  items: z.array(z.object({
    product: objectId, variantId: objectId.nullish(), sku: z.string().optional(),
    variantLabel: z.string().optional(), image: z.string().optional(),
    name: z.string(), quantity: z.number(), supplierPrice: z.number(),
  })),
  order: parentSummary.extend({
    payment: z.object({ status: z.string() }).optional(),
    shippingAddress: z.object({
      fullName: z.string().optional(), phone: z.string().optional(),
      address: z.string().optional(), postalCode: z.string().optional(),
    }).optional(),
  }).nullable(),
});
const listResponse = supplierResponse.extend({ order: parentSummary.nullable() });

function missingOrder() {
  return NextResponse.json({ error: "سفارش یافت نشد" }, { status: 404 });
}

export async function GET(req: NextRequest) {
  const { token, error } = await requireRoleOrError(req, ["supplier"]);
  if (error) return error;

  try {
    await dbConnect();

    const supplier = await Supplier.findOne({ user: token!.id });
    if (!supplier) {
      return NextResponse.json(
        { error: "پروفایل فروشنده یافت نشد" },
        { status: 404 }
      );
    }

    if (supplier.settlement !== undefined || supplier.isActive !== true ||
        !await User.exists({ _id: token!.id, role: "supplier", isActive: true, supplier: supplier._id })) {
      return NextResponse.json({ error: financialReview }, { status: 409 });
    }
    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");

    if (id) {
      if (!mongoose.isValidObjectId(id)) return missingOrder();
      const supplierOrder = await SupplierOrder.findOne({ _id: id, supplier: supplier._id })
        .select(orderFields)
        .populate(parentFields)
        .lean();
      return supplierOrder ? NextResponse.json(supplierResponse.parse(supplierOrder)) : missingOrder();
    }

    const supplierOrders = await SupplierOrder.find({
      supplier: supplier._id,
    })
      .select(orderFields)
      .populate({ ...parentFields, select: "_id createdAt customer" })
      .sort({ createdAt: -1 })
      .lean();

    return NextResponse.json(supplierOrders.map(order => listResponse.parse(order)));
  } catch (error) {
    console.error("Error fetching supplier orders:", error);
    return serverError();
  }
}

export async function PUT(req: NextRequest) {
  const { token, error } = await requireRoleOrError(req, ["supplier"]);
  if (error) return error;

  try {
    await dbConnect();

    const supplier = await Supplier.findOne({ user: token!.id });
    if (!supplier) {
      return NextResponse.json(
        { error: "پروفایل فروشنده یافت نشد" },
        { status: 404 }
      );
    }

    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");

    if (!id) {
      return NextResponse.json(
        { error: "شناسه سفارش الزامی است" },
        { status: 400 }
      );
    }

    const walletScope = { _id: supplier._id, user: token!.id, ...legacyWalletOnly };
    if (supplier.settlement !== undefined || supplier.isActive !== true ||
        !await User.exists({ _id: token!.id, role: "supplier", isActive: true, supplier: supplier._id }) ||
        !await Supplier.exists(walletScope) ||
        await Transaction.exists({ supplier: supplier._id, $nor: [legacyLedgerOnly] })) {
      return NextResponse.json({ error: financialReview }, { status: 409 });
    }
    const body = await req.json();
    const { status: newStatus } = body;

    if (!newStatus) {
      return NextResponse.json(
        { error: "وضعیت جدید الزامی است" },
        { status: 400 }
      );
    }

    if (!mongoose.isValidObjectId(id)) return missingOrder();
    const scope = { _id: id, supplier: supplier._id };
    const stored = await SupplierOrder.findOne(scope)
      .select("order status amountOwed settlementVersion settlementManifest")
      .lean<{ settlementVersion?: unknown; settlementManifest?: unknown }>();
    if (!stored) return missingOrder();
    if (stored.settlementVersion !== undefined || stored.settlementManifest !== undefined) {
      return NextResponse.json({ error: financialReview }, { status: 409 });
    }
    const rawOrder = z.object({ order: objectId, status: z.string(), amountOwed: z.number() }).parse(stored);

    const currentStatus = rawOrder.status;
    // A missing or opted-in parent can never authorize a legacy credit.
    // A delivery that would credit a legacy wallet needs actual payment
    // evidence. A manual/COD status alone cannot authorize a credit.
    const paidParent = newStatus === "delivered" && rawOrder.amountOwed > 0 ? {
      status: { $in: ["processing", "confirmed", "shipped", "delivered"] },
      "payment.status": "paid", "payment.method": "zarinpal",
      "payment.paidAt": { $type: "date" }, "payment.refId": { $regex: "^[1-9][0-9]*$" },
      "payment.authority": { $type: "string", $ne: "" },
      "payment.retryToken": { $exists: false }, stockRestored: false,
      "payment.issuance": { $exists: false }, "payment.unpaidProof": { $exists: false },
      "refund.refundedAt": null, "refund.refundedBy": null,
    } : {};
    if (!await Order.exists({ _id: rawOrder.order, ...legacyOrderOnly, ...paidParent })) {
      return NextResponse.json({ error: financialReview }, { status: 409 });
    }
    const allowedTransitions = supplierStatusTransitions[currentStatus];
    if (!allowedTransitions || !allowedTransitions.includes(newStatus)) {
      return NextResponse.json(
        {
          error: `امکان تغییر وضعیت از "${currentStatus}" به "${newStatus}" وجود ندارد`,
        },
        { status: 400 }
      );
    }

    const updateFields: Record<string, unknown> = {
      status: newStatus,
    };
    if (newStatus === "confirmed") {
      updateFields.confirmedAt = new Date();
    } else if (newStatus === "shipped") {
      updateFields.shippedAt = new Date();
    } else if (newStatus === "delivered") {
      updateFields.deliveredAt = new Date();
    }

    if (newStatus === "delivered" && (!Number.isSafeInteger(rawOrder.amountOwed) ||
        rawOrder.amountOwed < 0 || !await admitsLegacyWrite())) {
      return NextResponse.json({ error: financialReview }, { status: 409 });
    }
    const changed = await SupplierOrder.findOneAndUpdate({
      ...scope, order: rawOrder.order, status: currentStatus, amountOwed: rawOrder.amountOwed,
      settlementVersion: { $exists: false }, settlementManifest: { $exists: false },
    }, updateFields, { new: true, projection: { _id: 1 } });
    if (!changed) return NextResponse.json({ error: financialReview }, { status: 409 });

    if (newStatus === "delivered") {
      const amount = rawOrder.amountOwed || 0;
      if (amount > 0) {
        // A later cancellation can still race the separate legacy wallet
        // write. Hold a changed parent and require reconciliation.
        if (!await Order.exists({ _id: rawOrder.order, ...legacyOrderOnly, ...paidParent })) {
          return NextResponse.json({ error: financialReview }, { status: 409 });
        }
        const credited = await Supplier.findOneAndUpdate(walletScope, { $inc: { balance: amount } }, { new: true });
        if (!credited) return NextResponse.json({ error: financialReview }, { status: 409 });

        await Transaction.create({
          supplier: supplier._id,
          type: "order_credit",
          amount: amount,
          relatedOrder: id,
          note: `اعتبار بابت تحویل سفارش #${id.slice(-6)}`,
          balanceAfter: credited.balance,
        });
      }
    }

    const mainOrderId = String(rawOrder.order || id);

    sendAdminOrderStatusNotification(
      mainOrderId,
      newStatus,
      supplier.businessName || "فروشنده",
      body.note
    );

    // In-app notification is the source of truth; telegram remains an adapter.
    // notifyOrderEvent() never throws — a notification can never fail the
    // status transition or the wallet credit above.
    if (
      newStatus === "confirmed" ||
      newStatus === "shipped" ||
      newStatus === "delivered" ||
      newStatus === "rejected"
    ) {
      const notificationTypes: Record<string, string> = {
        confirmed: "order_confirmed",
        shipped: "order_shipped",
        delivered: "order_delivered",
        rejected: "order_rejected",
      };
      const notifType = notificationTypes[newStatus] || "new_order";

      const statusMessages: Record<string, string> = {
        confirmed: `وضعیت سفارش #${mainOrderId.slice(-8)} به «تأیید شده» تغییر یافت.`,
        shipped: `وضعیت سفارش #${mainOrderId.slice(-8)} به «ارسال شده» تغییر یافت.`,
        delivered: `وضعیت سفارش #${mainOrderId.slice(-8)} به «تحویل شده» تغییر یافت. مبلغ ${new Intl.NumberFormat("fa-IR").format(rawOrder.amountOwed || 0)} تومان به کیف پول شما اضافه شد.`,
        rejected: `وضعیت سفارش #${mainOrderId.slice(-8)} به «رد شده» تغییر یافت.`,
      };

      await notifyOrderEvent({
        recipient: String(supplier.user),
        type: notifType,
        category: "order",
        message:
          statusMessages[newStatus] ||
          `وضعیت سفارش #${mainOrderId.slice(-8)} بروزرسانی شد.`,
        relatedOrder: mainOrderId,
        link: `/supplier/orders/${id}`,
        notificationKey: `order_${mainOrderId}_${notifType}`,
        telegram: supplier.telegramChatId
          ? () =>
              sendOrderStatusNotification(
                supplier.telegramChatId,
                mainOrderId,
                newStatus,
                body.note
              )
          : undefined,
      });
    }

    const updated = await SupplierOrder.findOne(scope)
      .select(orderFields)
      .populate(parentFields)
      .lean();

    return updated ? NextResponse.json(supplierResponse.parse(updated)) : missingOrder();
  } catch (error) {
    console.error("Error updating supplier order:", error);
    return NextResponse.json(
      { error: "خطا در بروزرسانی سفارش" },
      { status: 500 }
    );
  }
}
