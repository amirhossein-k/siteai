import { liveRequested } from "@/lib/settlement-live";
import { withLiveSettlement } from "@/lib/settlement-live-actions";
import { NextResponse, NextRequest } from "next/server";
import mongoose from "mongoose";
import { dbConnect } from "@/lib/dbConnect";
import { requireRoleOrError, serverError } from "@/lib/auth-utils";
import Supplier from "@/models/Supplier";
import Transaction from "@/models/Transaction";
import { sanitizePlainText } from "@/lib/sanitize";
import { notifyOrderEvent } from "@/lib/notifications";
import { sendPayoutStatusNotification } from "@/lib/telegram";
import User from "@/models/User";
import { legacyLedgerOnly, legacyWalletOnly } from "@/lib/supplier-settlement";
import { financialReview } from "@/lib/settlement-order-lifecycle";
import { matchesPendingReserve } from "@/lib/legacy-payout-reserve";
import { admitsLegacyWrite } from "@/lib/settlement-control";

function hold() {
  return NextResponse.json({ error: financialReview }, { status: 409 });
}

/**
 * Admin payout approval queue (Session 33).
 *
 * GET  /api/admin/payouts?status=pending   — list payout requests (supplier +
 *                                            bank account populated), newest first
 * POST /api/admin/payouts                  — { transactionId, action: "approve"|"reject", reason? }
 *
 * Authorization: admin only (requireRoleOrError → 401/403).
 *
 * Claim the exact pending request before touching the wallet. A held
 * decision stays pending and excluded from ordinary reads and writes.
 * Publish the final status only after the wallet acknowledges the delta.
 * An interrupted claim requires reconciliation, never a blind retry.
 */
export async function GET(req: NextRequest) {
  const { token, error } = await requireRoleOrError(req, ["admin"]);
  if (error) return error;

  try {
    await dbConnect();

    if (!await User.exists({ _id: token!.id, role: "admin", isActive: true })) return hold();
    const { searchParams } = new URL(req.url);
    const status = searchParams.get("status");

    if (liveRequested()) {
      const result = await withLiveSettlement(mongoose.connection.db!, service => service.payoutQueue(
        { id: token!.id, role: "admin" }, status));
      return NextResponse.json(result, { headers: { "Cache-Control": "private, no-store" } });
    }
    const filter: Record<string, unknown> = { type: "payout", ...legacyLedgerOnly };
    if (status && ["pending", "approved", "rejected"].includes(status)) {
      filter.status = status;
    }

    const requests = await Transaction.find(filter)
      .sort({ createdAt: -1 })
      .limit(200)
      .populate({
        path: "supplier",
        match: { settlement: { $exists: false } },
        select: "businessName user bankAccount balance pendingReserve",
        populate: { path: "user", select: "name phone" },
      })
      .lean();

    return NextResponse.json(requests.filter(row => row.supplier));
  } catch (error) {
    if (liveRequested()) return hold();
    console.error("Error fetching payouts:", error);
    return serverError();
  }
}

export async function POST(req: NextRequest) {
  const { token, error } = await requireRoleOrError(req, ["admin"]);
  if (error) return error;

  try {
    await dbConnect();

    if (!await User.exists({ _id: token!.id, role: "admin", isActive: true })) return hold();
    const body = await req.json();
    const transactionId: unknown = body?.transactionId;
    const action: unknown = body?.action;

    if (
      typeof transactionId !== "string" ||
      !mongoose.isValidObjectId(transactionId)
    ) {
      return NextResponse.json(
        { error: "شناسه درخواست تسویه نامعتبر است" },
        { status: 400 }
      );
    }

    if (action !== "approve" && action !== "reject") {
      return NextResponse.json(
        { error: "عملیات باید approve یا reject باشد" },
        { status: 400 }
      );
    }

    const reasonRaw: unknown = body?.reason;
    const reason =
      typeof reasonRaw === "string" ? reasonRaw.trim().slice(0, 500) : "";

    if (action === "reject" && !reason) {
      return NextResponse.json(
        { error: "دلیل رد درخواست تسویه الزامی است" },
        { status: 400 }
      );
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const request: any = await Transaction.findById(transactionId).lean();
    if (!request) {
      return NextResponse.json(
        { error: "درخواست تسویه یافت نشد" },
        { status: 404 }
      );
    }

    if (request.type !== "payout") {
      return NextResponse.json(
        { error: "این تراکنش یک درخواست تسویه نیست" },
        { status: 400 }
      );
    }

    if (liveRequested()) {
      const key = request.settlementKey;
      if (typeof key !== "string" || !/^reserve:[a-f0-9]{24}$/.test(key) ||
          request.settlementState !== "final" || String(request._id) !== transactionId) return hold();
      const result = await withLiveSettlement(mongoose.connection.db!, service =>
        service.decidePayout({ id: token!.id, role: "admin" }, {
          request: key.slice(8), action, reason: reason || "approve",
        }, transactionId));
      if (!result.receipt) return hold();
      return NextResponse.json({ _id: transactionId, status: result.state === "debited" ? "approved" : "rejected",
        balanceAfter: result.receipt.balance, bankTransfer: "unverified" });
    }
    if (Object.keys(legacyLedgerOnly).some(key => request[key] !== undefined) ||
        !Number.isSafeInteger(request.amount) || request.amount >= 0) return hold();
    const amount = -request.amount;
    const supplierId = String(request.supplier);
    const wallet = { _id: supplierId, ...legacyWalletOnly, pendingReserve: { $gte: amount },
      balance: { $gte: amount } };
    if (!await Supplier.exists(wallet) ||
        await Transaction.exists({ supplier: supplierId, $nor: [legacyLedgerOnly] })) return hold();
    const payout = { _id: transactionId, type: "payout", supplier: supplierId, amount: -amount, ...legacyLedgerOnly };
    if (!await admitsLegacyWrite()) return hold();

    const snapshot = await Supplier.findOne(wallet).select("balance pendingReserve")
      .lean<{ balance: number; pendingReserve: number }>();
    if (!snapshot || !await matchesPendingReserve(supplierId, snapshot.balance, snapshot.pendingReserve, transactionId)) {
      return hold();
    }
    if (request.relatedOrder != null || request.reviewedBy != null || request.reviewedAt != null ||
        (request.payoutRequest !== undefined && request.payoutRequest !== transactionId)) return hold();
    const sanitizedReason = sanitizePlainText(reason);
    if (action === "reject" && !sanitizedReason) return hold();
    const reviewedAt = new Date();
    const claimed = await Transaction.findOneAndUpdate({
      ...payout, status: "pending", reviewedBy: null, reviewedAt: null, relatedOrder: null,
      payoutRequest: request.payoutRequest ?? { $exists: false },
    }, { $set: { legacyPayoutDecision: action, reviewedBy: token!.id, reviewedAt,
      ...(action === "reject" ? { rejectionReason: sanitizedReason } : {}) } },
    { new: true, writeConcern: { w: 1, j: true } }).lean();
    if (!claimed) return hold();

    const updatedSupplier = await Supplier.findOneAndUpdate({
      ...wallet, balance: snapshot.balance, pendingReserve: snapshot.pendingReserve, $expr: { $lte: ["$pendingReserve", "$balance"] },
    }, { $inc: { pendingReserve: -amount, ...(action === "approve" ? { balance: -amount } : {}) } },
    { new: true, writeConcern: { w: 1, j: true } }).lean<{ balance: number; pendingReserve: number }>();
    if (!updatedSupplier || !Number.isSafeInteger(updatedSupplier.balance) ||
        !Number.isSafeInteger(updatedSupplier.pendingReserve) || updatedSupplier.pendingReserve < 0 ||
        updatedSupplier.pendingReserve !== snapshot.pendingReserve - amount ||
        updatedSupplier.balance !== snapshot.balance - (action === "approve" ? amount : 0)) return hold();

    const status = action === "approve" ? "approved" : "rejected";
    const recorded = await Transaction.updateOne({
      ...payout, status: "pending", legacyPayoutDecision: action, reviewedBy: token!.id, reviewedAt,
    }, { $set: { status, balanceAfter: updatedSupplier.balance }, $unset: { legacyPayoutDecision: "" } },
    { writeConcern: { w: 1, j: true } });
    if (!recorded.acknowledged || recorded.modifiedCount !== 1) return hold();

    const finalTx = await Transaction.findOne({ ...payout, status, reviewedBy: token!.id, reviewedAt })
      .populate({
        path: "supplier", match: { settlement: { $exists: false } },
        select: "businessName user bankAccount balance pendingReserve telegramChatId",
        populate: { path: "user", select: "name phone" },
      }).lean<{ supplier: { user?: { _id: unknown }; telegramChatId?: string }; balanceAfter: number }>();
    if (!finalTx || !finalTx.supplier || finalTx.balanceAfter !== updatedSupplier.balance) return hold();

    if (action === "reject") {
      // Session 45: notify the supplier AFTER the reject commit (claim + reserve
      // release both done above). notifyOrderEvent() never throws and the
      // telegram callback is fire-and-forget — a delivery failure can never
      // fail the payout operation. No money state is touched here. The whole
      // block is additionally wrapped so a notification-side throw can never
      // convert an already-committed reject into a 500.
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const rejectSupplier: any = await Supplier.findById(supplierId)
          .select("user telegramChatId")
          .lean();
        if (rejectSupplier?.user) {
          await notifyOrderEvent({
            recipient: String(rejectSupplier.user),
            type: "payout_rejected",
            category: "payout",
            message: `درخواست تسویه ${amount} تومان شما رد شد${sanitizedReason ? " — " + sanitizedReason : ""}`,
            link: "/supplier/wallet",
            notificationKey: `payout_${transactionId}_rejected`,
            telegram: rejectSupplier.telegramChatId
              ? () =>
                  sendPayoutStatusNotification(
                    rejectSupplier.telegramChatId,
                    amount,
                    "rejected",
                    sanitizedReason || undefined
                  )
              : undefined,
          });
        }
      } catch (notifyErr) {
        console.error("[payouts] reject notification failed (already committed):", notifyErr);
      }

      return NextResponse.json({ ...finalTx, supplier: supplierId });
    }

    // Session 45: notify the supplier AFTER the approve commit (claim + debit +
    // balanceAfter all done above). notifyOrderEvent() never throws and the
    // telegram callback is fire-and-forget — a delivery failure can never fail
    // the payout operation. No money state is touched here. The whole block is
    // additionally wrapped so a notification-side throw can never convert an
    // already-committed approve into a 500.
    try {
      const approveSupplier = finalTx.supplier;
      const chatId = approveSupplier.telegramChatId;
      if (approveSupplier?.user) {
        await notifyOrderEvent({
          recipient: String(approveSupplier.user._id),
          type: "payout_approved",
          category: "payout",
          message: `درخواست تسویه ${amount} تومان شما تأیید شد`,
          link: "/supplier/wallet",
          notificationKey: `payout_${transactionId}_approved`,
          telegram: chatId
            ? () =>
                sendPayoutStatusNotification(
                  chatId,
                  amount,
                  "approved"
                )
            : undefined,
        });
      }
    } catch (notifyErr) {
      console.error("[payouts] approve notification failed (already committed):", notifyErr);
    }

    const supplier = { ...finalTx.supplier };
    delete supplier.telegramChatId;
    return NextResponse.json({ ...finalTx, supplier });
  } catch {
    return hold();
  }
}
