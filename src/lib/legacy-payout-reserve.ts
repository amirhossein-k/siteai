import Transaction from "@/models/Transaction";
import { legacyLedgerOnly } from "./supplier-settlement";

// Check the complete pending set before the claim. The subsequent wallet
// CAS must use these exact balance and reserve values. A concurrent change
// or an incomplete history means review, never a second attempt.
export async function matchesPendingReserve(supplier: unknown, balance: number, reserve: number, target?: string) {
  if (!Number.isSafeInteger(balance) || !Number.isSafeInteger(reserve) || reserve < 0 || reserve > balance) return false;
  const pending = await Transaction.find({ supplier, type: "payout", status: "pending" })
    .select("_id amount payoutRequest reviewedAt reviewedBy relatedOrder " + Object.keys(legacyLedgerOnly).join(" "))
    .limit(501).lean<Record<string, unknown>[]>();
  if (pending.length > 500) return false;
  let sum = 0;
  let found = !target;
  for (const row of pending) {
    if (Object.keys(legacyLedgerOnly).some(key => row[key] !== undefined) ||
        row.reviewedAt != null || row.reviewedBy != null || row.relatedOrder != null ||
        (row.payoutRequest !== undefined && row.payoutRequest !== String(row._id)) ||
        typeof row.amount !== "number" || !Number.isSafeInteger(row.amount) || row.amount >= 0) return false;
    sum -= row.amount;
    if (String(row._id) === target) found = true;
  }
  return found && sum === reserve;
}
