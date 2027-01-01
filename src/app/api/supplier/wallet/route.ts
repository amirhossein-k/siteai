import { NextResponse, NextRequest } from "next/server";
import mongoose from "mongoose";
import { dbConnect } from "@/lib/dbConnect";
import {
  requireRoleOrError,
  serverError,
} from "@/lib/auth-utils";
import Supplier from "@/models/Supplier";
import Transaction from "@/models/Transaction";
import SupplierOrder from "@/models/SupplierOrder";
import User from "@/models/User";
import { notifyOrderEvent } from "@/lib/notifications";
import { legacyLedgerOnly, legacyWalletOnly } from "@/lib/supplier-settlement";
import { financialReview } from "@/lib/settlement-order-lifecycle";
import { admitsLegacyWrite } from "@/lib/settlement-control";

function hold() {
  return NextResponse.json({ error: financialReview }, { status: 409 });
}

export async function GET(req: NextRequest) {
  const { token, error } = await requireRoleOrError(req, ["supplier"]);
  if (error) return error;

  try {
    await dbConnect();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const supplier: any = await Supplier.findOne({ user: token!.id }).lean();
    if (!supplier) {
      return NextResponse.json(
        { error: "پروفایل فروشنده یافت نشد" },
        { status: 404 }
      );
    }

    if (supplier.settlement !== undefined || supplier.isActive !== true ||
        !await User.exists({ _id: token!.id, role: "supplier", isActive: true, supplier: supplier._id }) ||
        await Transaction.exists({ supplier: supplier._id, $nor: [legacyLedgerOnly] })) return hold();
    const ledger = { supplier: supplier._id, ...legacyLedgerOnly };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const transactions: any[] = await Transaction.find(ledger)
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();

    const pendingPayouts = await SupplierOrder.countDocuments({
      supplier: supplier._id,
      status: "delivered",
      isPaidOut: false,
      settlementVersion: { $exists: false }, settlementManifest: { $exists: false }, settlementDisposition: { $exists: false },
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const payoutResult: any[] = await Transaction.aggregate([
      {
        $match: {
          ...ledger,
          type: "payout",
          status: "approved",
        },
      },
      { $group: { _id: null, total: { $sum: "$amount" } } },
    ]);
    const totalPaidOut = payoutResult.length > 0 ? Math.abs(payoutResult[0].total) : 0;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const earningsResult: any[] = await Transaction.aggregate([
      { $match: { ...ledger, type: "order_credit" } },
      { $group: { _id: null, total: { $sum: "$amount" } } },
    ]);
    const totalEarnings = earningsResult.length > 0 ? earningsResult[0].total : 0;

    const balance = supplier.balance || 0;
    const pendingReserve = supplier.pendingReserve || 0;
    if (!Number.isSafeInteger(balance) || !Number.isSafeInteger(pendingReserve) ||
        pendingReserve < 0 || pendingReserve > balance) return hold();
    // پول قابل درخواست = موجودی کل منهای رزرو درخواست‌های در انتظار تأیید
    const availableBalance = Math.max(0, balance - pendingReserve);

    const walletInfo = {
      supplierId: String(supplier._id),
      balance,
      availableBalance,
      pendingReserve,
      totalEarnings,
      totalPaidOut,
      pendingPayouts,
      bankAccount: supplier.bankAccount || {
        cardNumber: "",
        iban: "",
        ownerName: "",
      },
      businessName: supplier.businessName || "",
      contactPhone: supplier.contactPhone || "",
      recentTransactions: transactions,
    };

    return NextResponse.json(walletInfo, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    console.error("Error fetching wallet info:", error);
    return serverError();
  }
}

export async function POST(req: NextRequest) {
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
        !await User.exists({ _id: token!.id, role: "supplier", isActive: true, supplier: supplier._id }) ||
        await Transaction.exists({ supplier: supplier._id, $nor: [legacyLedgerOnly] })) return hold();
    const scope = { _id: supplier._id, user: token!.id, ...legacyWalletOnly };
    const body = await req.json();
    const { amount, note, request, supplierId } = body;
    if (request !== undefined && (typeof request !== "string" || !/^[a-f0-9]{24}$/.test(request) ||
        supplierId !== String(supplier._id) || (note !== undefined && (typeof note !== "string" || note.length > 500)))) {
      return hold();
    }

    if (!Number.isSafeInteger(amount) || amount <= 0) {
      return NextResponse.json(
        { error: "مبلغ تسویه باید بیشتر از صفر باشد" },
        { status: 400 }
      );
    }

    if (request) {
      const previous = await Transaction.findById(request).lean<{
        supplier: unknown; amount: number; type: string; payoutRequest: string; status: string;
      }>();
      if (previous) {
        if (String(previous.supplier) !== String(supplier._id) || previous.type !== "payout" ||
            previous.payoutRequest !== request || previous.amount !== -amount ||
            !["pending", "approved", "rejected"].includes(previous.status) ||
            Object.keys(legacyLedgerOnly).some(key => Object.hasOwn(previous, key))) return hold();
        const current = await Supplier.findOne(scope).select("balance pendingReserve")
          .lean<{ balance: number; pendingReserve: number }>();
        if (!current || !Number.isSafeInteger(current.balance) || !Number.isSafeInteger(current.pendingReserve) ||
            current.pendingReserve < 0 || current.pendingReserve > current.balance ||
            (previous.status === "pending" && current.pendingReserve < amount)) return hold();
        return NextResponse.json({ request, status: previous.status, pendingReserve: current.pendingReserve,
          availableBalance: current.balance - current.pendingReserve }, { headers: { "Cache-Control": "private, no-store" } });
      }
    }

    // --- Validate bank account before reserving ---
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const freshSupplier: any = await Supplier.findOne(scope).lean();
    if (!freshSupplier) return hold();
    if (!freshSupplier?.bankAccount?.iban && !freshSupplier?.bankAccount?.cardNumber) {
      return NextResponse.json(
        { error: "لطفاً ابتدا اطلاعات بانکی خود را در پروفایل تکمیل کنید" },
        { status: 400 }
      );
    }

    // --- Atomic reserve claim ---
    // Only increment pendingReserve if the supplier still has enough available
    // balance (balance - pendingReserve >= amount). The $expr guard makes this
    // race-safe: two concurrent requests can never over-reserve.
    if (!await admitsLegacyWrite()) return hold();
    if (request) {
      if (!Number.isSafeInteger(freshSupplier.balance) || !Number.isSafeInteger(freshSupplier.pendingReserve) ||
          freshSupplier.pendingReserve < 0 || amount > freshSupplier.balance - freshSupplier.pendingReserve) {
        return NextResponse.json({ error: "موجودی قابل برداشت کافی نیست" }, { status: 400 });
      }
      // The unique intent wins before the reserve. An uncertain insert, reserve
      // or finalization stays held for review, including after a lost response.
      try {
        await Transaction.create({ _id: request, payoutRequest: request, legacyPayoutIntent: true,
          supplier: supplier._id, type: "payout", amount: -amount, status: "pending",
          note: note || "درخواست تسویه حساب", balanceAfter: freshSupplier.balance });
      } catch { return hold(); }
    }
    const claimed = await Supplier.findOneAndUpdate(
      {
        ...scope,
        $expr: {
          $lte: [{ $add: ["$pendingReserve", amount] }, "$balance"],
        },
      },
      { $inc: { pendingReserve: amount } },
      { new: true }
    );

    if (!claimed) {
      if (request) return hold();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const current: any = await Supplier.findOne(scope)
        .select("balance pendingReserve")
        .lean();
      if (!current) return hold();
      const available = Math.max(
        0,
        (current?.balance || 0) - (current?.pendingReserve || 0)
      );
      return NextResponse.json(
        {
          error: `موجودی قابل برداشت کافی نیست. موجودی قابل برداشت: ${available.toLocaleString("fa-IR")} تومان`,
        },
        { status: 400 }
      );
    }

    const balance = claimed.balance || 0;

    let payoutTxn: { _id: unknown } | null = null;
    try {
      // Create a PENDING payout request (balance NOT debited yet — an admin
      // must approve it). balanceAfter snapshots the CURRENT balance (pre-approval).
      if (request) {
        const finalized = await Transaction.updateOne({
          _id: request, payoutRequest: request, supplier: supplier._id,
          type: "payout", amount: -amount, status: "pending",
          ...legacyLedgerOnly,
          legacyPayoutIntent: true,
        }, { $set: { balanceAfter: balance }, $unset: { legacyPayoutIntent: "" } });
        if (!finalized.acknowledged || finalized.matchedCount !== 1) return hold();
        payoutTxn = { _id: request };
      } else payoutTxn = await Transaction.create({
        supplier: supplier._id,
        type: "payout",
        amount: -amount,
        note: note || "درخواست تسویه حساب",
        balanceAfter: balance,
        status: "pending",
      });
    } catch (err) {
      // Only a local validation failure proves no insert was attempted.
      // Transport failures can arrive after the payout was durably written.
      if (request || !(err instanceof mongoose.Error.ValidationError)) return hold();
      const released = await Supplier.updateOne(
        { ...scope, pendingReserve: claimed.pendingReserve, balance: claimed.balance },
        { $inc: { pendingReserve: -amount } }
      );
      if (released.matchedCount !== 1) return hold();
      throw err;
    }

    // Session 80 — notify every active admin about the new payout request
    // (the sole approver). Best-effort and AFTER the pending transaction
    // committed; a notification failure can never fail the payout request.
    try {
      const admins = await User.find({ role: "admin", isActive: true })
        .select("_id")
        .lean();
      for (const admin of admins) {
        await notifyOrderEvent({
          recipient: String(admin._id),
          type: "payout_requested",
          category: "payout",
          message: `درخواست تسویه جدید از «${
            supplier.businessName || "فروشنده"
          }» به مبلغ ${new Intl.NumberFormat("fa-IR").format(amount)} تومان`,
          link: "/admin/payouts",
          notificationKey: `payout_${String(payoutTxn?._id)}_requested`,
        });
      }
    } catch (err) {
      console.error(
        "[Wallet] Admin payout notification failed (non-blocking):",
        err
      );
    }

    // claimed has { new: true } → pendingReserve ALREADY includes amount
    const reserveAfter = claimed.pendingReserve || 0;
    return NextResponse.json({
      ...(request ? { request, status: "pending" } : {}),
      message: "درخواست تسویه ثبت شد و در انتظار تأیید مدیر است",
      pendingReserve: reserveAfter,
      availableBalance: Math.max(0, balance - reserveAfter),
    });
  } catch (error) {
    console.error("Error processing payout:", error);
    return serverError();
  }
}
