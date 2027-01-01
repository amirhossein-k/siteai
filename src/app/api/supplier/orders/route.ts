import { liveRequested, liveAdmission } from "@/lib/settlement-live";
import { withLiveSettlement } from "@/lib/settlement-live-actions";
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
const payableLine = z.object({
  product: objectId.pipe(z.string().regex(/^[a-f0-9]{24}$/)),
  variantId: objectId.pipe(z.string().regex(/^[a-f0-9]{24}$/)).nullish(),
  quantity: z.number().int().positive().safe(),
  supplierPrice: z.number().int().nonnegative().safe(),
});

function payableSnapshot(items: unknown, seller: string, lines: unknown, amount: number) {
  if (!Array.isArray(items) || items.length > 500) return false;
  const owned = items.filter(item => String(item?.supplier) === seller);
  if (owned.some(item => item.saleSourcing === "purchased"
    ? !Number.isSafeInteger(item.fifoConsumedCost) || item.fifoConsumedCost < 0 ||
      item.fifoConsumedCost / item.quantity !== item.fifoUnitCost
    : item.saleSourcing !== "consignment" || item.fifoUnitCost !== null || item.fifoConsumedCost !== undefined)) return false;
  const expected = z.array(payableLine).max(500).safeParse(owned.filter(item => item.saleSourcing === "consignment"));
  const actual = z.array(payableLine).max(500).safeParse(lines);
  if (!expected.success || !actual.success) return false;
  const keys = (rows: z.output<typeof payableLine>[]) => rows.map(row =>
    JSON.stringify([row.product, row.variantId ?? null, row.quantity, row.supplierPrice])).sort();
  return expected.data.reduce((sum, line) => sum + line.quantity * line.supplierPrice, 0) === amount &&
    JSON.stringify(keys(expected.data)) === JSON.stringify(keys(actual.data));
}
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

    if ((!liveRequested() && supplier.settlement !== undefined) || supplier.isActive !== true ||
        !await User.exists({ _id: token!.id, role: "supplier", isActive: true, supplier: supplier._id })) {
      return NextResponse.json({ error: financialReview }, { status: 409 });
    }
    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");
    const version = liveRequested() ? (await liveAdmission(mongoose.connection.db!)).version : undefined;
    if (version && supplier.settlement?.version !== version) {
      return NextResponse.json({ error: financialReview }, { status: 409 });
    }
    const groupFilter = version ? { settlementVersion: version } : {};

    if (id) {
      if (!mongoose.isValidObjectId(id)) return missingOrder();
      const supplierOrder = await SupplierOrder.findOne({ _id: id, supplier: supplier._id, ...groupFilter })
        .select(orderFields)
        .populate(parentFields)
        .lean();
      return supplierOrder ? NextResponse.json(supplierResponse.parse(supplierOrder)) : missingOrder();
    }

    const supplierOrders = await SupplierOrder.find({
      supplier: supplier._id, ...groupFilter,
    })
      .select(orderFields)
      .populate({ ...parentFields, select: "_id createdAt customer" })
      .sort({ createdAt: -1 })
      .lean();

    return NextResponse.json(supplierOrders.map(order => listResponse.parse(order)));
  } catch (error) {
    if (liveRequested()) return NextResponse.json({ error: financialReview }, { status: 409 });
    console.error("Error fetching supplier orders:", error);
    return serverError();
  }
}

export async function PUT(req: NextRequest) {
  let creditStarted = false;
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

    if (liveRequested()) {
      if (!/^[a-f0-9]{24}$/.test(id) || !supplier.settlement) return missingOrder();
      const { status } = await req.json();
      if (!["confirmed", "rejected", "shipped", "delivered"].includes(status)) {
        return NextResponse.json({ error: financialReview }, { status: 409 });
      }
      creditStarted = true;
      const result = await withLiveSettlement(mongoose.connection.db!, service =>
        service.transition({ id: token!.id, role: "supplier" }, id, status));
      const updated = await SupplierOrder.findOne({ _id: id, supplier: supplier._id })
        .select(orderFields).populate(parentFields).lean();
      if (!updated) return missingOrder();
      return NextResponse.json({ ...supplierResponse.parse(updated), settlementState: result.state });
    }
    const walletScope = { _id: supplier._id, user: token!.id, ...legacyWalletOnly };
    if ((supplier.settlement !== undefined && !liveRequested()) || supplier.isActive !== true ||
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
      .select("order status amountOwed items isPaidOut settlementVersion settlementManifest settlementDisposition")
      .lean<{ items: unknown; isPaidOut: boolean; settlementVersion?: unknown; settlementManifest?: unknown; settlementDisposition?: unknown }>();
    if (!stored) return missingOrder();
    if (stored.settlementVersion !== undefined || stored.settlementManifest !== undefined ||
        stored.settlementDisposition !== undefined) {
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
    let parentItems: unknown;
    if (newStatus === "delivered" && rawOrder.amountOwed > 0) {
      const parent = await Order.findOne({ _id: rawOrder.order, ...legacyOrderOnly, ...paidParent })
        .select("items").lean<{ items: unknown }>();
      if (!Number.isSafeInteger(supplier.balance) || supplier.balance < 0 ||
          !parent || stored.isPaidOut !== false ||
          !payableSnapshot(parent.items, String(supplier._id), stored.items, rawOrder.amountOwed)) {
        return NextResponse.json({ error: financialReview }, { status: 409 });
      }
      if (await Transaction.exists({ type: "order_credit", relatedOrder: id })) {
        return NextResponse.json({ error: financialReview }, { status: 409 });
      }
      parentItems = parent.items;
    }
    creditStarted = Boolean(parentItems);
    const changed = await SupplierOrder.findOneAndUpdate({
      ...scope, order: rawOrder.order, status: currentStatus, amountOwed: rawOrder.amountOwed,
      ...(parentItems ? { items: stored.items, isPaidOut: false } : {}),
      settlementVersion: { $exists: false }, settlementManifest: { $exists: false },
      settlementDisposition: { $exists: false },
    }, updateFields, { new: true, projection: { _id: 1 } });
    if (!changed) return NextResponse.json({ error: financialReview }, { status: 409 });

    if (newStatus === "delivered") {
      const amount = rawOrder.amountOwed || 0;
      if (amount > 0) {
        // The permanent hold competes with the refund/cancel CAS on this
        // same parent. A lost acknowledgement must never clear the hold.
        if (!await Order.exists({ _id: rawOrder.order, ...legacyOrderOnly, ...paidParent })) {
          return NextResponse.json({ error: financialReview }, { status: 409 });
        }
        const fenced = await Order.updateOne({
          _id: rawOrder.order, ...legacyOrderOnly, ...paidParent, items: parentItems,
          $or: [{ legacyCreditHold: { $exists: false } }, { legacyCreditHold: true }],
        }, { $set: { legacyCreditHold: true } });
        if (!fenced.acknowledged || fenced.matchedCount !== 1) {
          return NextResponse.json({ error: financialReview }, { status: 409 });
        }
        // Use the suborder as the unique ledger identity. A failed or
        // ambiguous wallet write leaves the intent visible to reconciliation.
        const entry = { _id: id, supplier: supplier._id, type: "order_credit", amount, relatedOrder: id };
        await Transaction.create([{ ...entry, legacyCreditIntent: true, balanceAfter: supplier.balance,
          note: `اعتبار بابت تحویل سفارش #${id.slice(-6)}` }], { writeConcern: { w: 1, j: true } });
        const credited = await Supplier.findOneAndUpdate({ ...walletScope,
          balance: { $eq: supplier.balance, $gte: 0, $lte: Number.MAX_SAFE_INTEGER - amount },
          pendingReserve: { $gte: 0 },
          $expr: { $lte: ["$pendingReserve", "$balance"] },
        }, { $inc: { balance: amount } }, { new: true, writeConcern: { w: 1, j: true } });
        if (!credited || !Number.isSafeInteger(credited.balance) || credited.balance !== supplier.balance + amount) {
          return NextResponse.json({ error: financialReview }, { status: 409 });
        }
        const recorded = await Transaction.updateOne({
          ...entry, ...legacyLedgerOnly, legacyCreditIntent: true,
        }, { $set: { balanceAfter: credited.balance }, $unset: { legacyCreditIntent: "" } },
        { writeConcern: { w: 1, j: true } });
        if (!recorded.acknowledged || recorded.modifiedCount !== 1) {
          return NextResponse.json({ error: financialReview }, { status: 409 });
        }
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
        delivered: rawOrder.amountOwed > 0
          ? `سفارش #${mainOrderId.slice(-8)} تحویل شد. مبلغ ${new Intl.NumberFormat("fa-IR").format(rawOrder.amountOwed)} تومان به کیف پول شما اضافه شد.`
          : `سفارش #${mainOrderId.slice(-8)} تحویل شد. این سفارش اعتبار فروشنده ندارد.`,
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
  } catch {
    if (creditStarted) return NextResponse.json({ error: financialReview }, { status: 409 });
    console.error("Error updating supplier order");
    return NextResponse.json(
      { error: "خطا در بروزرسانی سفارش" },
      { status: 500 }
    );
  }
}
