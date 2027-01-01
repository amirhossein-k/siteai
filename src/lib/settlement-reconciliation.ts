import { Types, type mongo } from "mongoose";
import { createHash } from "node:crypto";
import { legacyLedgerOnly, VERSION } from "./supplier-settlement";
import { settlementControl } from "./settlement-control";

type Row = mongo.Document;
const limit = 100;
const money = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0;
const id = (v: unknown) => v instanceof Types.ObjectId ? v.toHexString() : "";
const validDate = (v: unknown) => v instanceof Date && Number.isFinite(v.getTime());
const walletFields = { user: 1, isActive: 1, balance: 1, pendingReserve: 1, settlement: 1, updatedAt: 1 };

// Each page covers ONE wallet, including its entire linked history. Never
// page the ledger independently or present a partial balance as reconciled.
async function snapshot(db: mongo.Db, after: string, cutoff: Date) {
  const read = (name: string, filter: Row, projection: Row, count = limit + 1): Promise<Row[]> =>
    db.collection(name).find(filter, { projection, readPreference: "primary", maxTimeMS: 1500 })
      .sort({ _id: 1 }).limit(count).toArray();
  const [wallet, next] = await read("suppliers", after ? { _id: { $gt: new Types.ObjectId(after) } } : {},
    walletFields, 2);
  if (!wallet) return null;
  const supplier = wallet._id;
  const users = await read("users", { $or: [{ _id: wallet.user }, { supplier }] },
    { role: 1, isActive: 1, supplier: 1, updatedAt: 1 });
  const groups = await read("supplierorders", { supplier }, {
    supplier: 1, order: 1, amountOwed: 1, "items.product": 1, "items.variantId": 1,
    "items.quantity": 1, "items.supplierPrice": 1, status: 1, deliveredAt: 1, isPaidOut: 1,
    settlementVersion: 1, settlementManifest: 1, settlementDisposition: 1, updatedAt: 1,
  });
  const suborders = groups.map(group => group._id);
  const parents = await read("orders", { $or: [{ "items.supplier": supplier },
    { _id: { $in: groups.map(group => group.order) } }] }, {
    "items.product": 1, "items.variantId": 1, "items.supplier": 1, "items.saleSourcing": 1,
    "items.quantity": 1, "items.supplierPrice": 1, "items.price": 1, "items.fifoConsumedCost": 1,
    "items.fifoUnitCost": 1, totalAmount: 1, status: 1, payment: 1, settlement: 1, stockRestored: 1,
    "refund.refundedAt": 1, checkoutAttempt: 1, legacyCreditHold: 1, updatedAt: 1,
  });
  const ledger = await read("transactions", { $or: [{ supplier }, { relatedOrder: { $in: suborders } }] }, {
    supplier: 1, type: 1, amount: 1, balanceAfter: 1, relatedOrder: 1, status: 1, reviewedBy: 1, payoutRequest: 1,
    reviewedAt: 1, createdAt: 1, updatedAt: 1, ...Object.fromEntries(Object.keys(legacyLedgerOnly).map(k => [k, 1])),
  });
  const operations = await read("settlementoperations", { $or: [{ supplier },
    { "payload.suborder": { $in: suborders.map(id) } }] }, {
    supplier: 1, kind: 1, amount: 1, phase: 1, result: 1, openingId: 1, binding: 1, payload: 1,
  });
  const references = parents.map(p => p.payment?.refId).filter(v => typeof v === "string" && v.length > 0 && v.length < 128);
  const duplicates = await read("orders", { "payment.method": "zarinpal", "payment.refId": { $in: references } },
    { "payment.refId": 1, updatedAt: 1 });
  const rows = [users, groups, parents, ledger, operations, duplicates];
  const incomplete = rows.some(list => list.length > limit) ||
    [...parents, ...groups].some(row => !Array.isArray(row.items) || row.items.length > 500) ||
    [wallet, ...users, ...groups, ...parents, ...ledger, ...duplicates].some(row =>
      !validDate(row.updatedAt) || row.updatedAt > cutoff);
  return { wallet, users, groups, parents, ledger, operations, duplicates, incomplete, next: next ? id(supplier) : null };
}

type Snapshot = NonNullable<Awaited<ReturnType<typeof snapshot>>>;

function checkRevisions(data: Snapshot, issues: Set<string>) {
  const { wallet, operations, ledger } = data;
  const state = wallet.settlement;
  if (!state?.opening || typeof state.opening.id !== "string" || !state.opening.id || !money(state.opening.balance)) {
    issues.add("opening_mismatch");
    return;
  }
  let balance = state.opening.balance;
  let reserve = 0;
  const pending = new Map<string, number>();
  const expectedLedger = new Map<string, Row>();
  const requests = new Set<string>();
  for (const op of [...operations].sort((a, b) => a.result?.revision - b.result?.revision)) {
    const request = op.payload?.request;
    if (typeof op._id !== "string" || !op._id || !money(op.amount) || !op.amount) {
      issues.add("operation_mismatch");
      continue;
    }
    if (op.kind === "credit") {
      balance += op.amount;
      expectedLedger.set(String(op._id), op);
    } else if (op.kind === "reserve" && typeof request === "string" && request && !requests.has(request)) {
      requests.add(request);
      pending.set(request, op.amount);
      reserve += op.amount;
      expectedLedger.set(String(op._id), op);
    } else if (["approve", "reject"].includes(op.kind) && pending.get(request) === op.amount) {
      pending.delete(request);
      reserve -= op.amount;
      if (op.kind === "approve") balance -= op.amount;
      expectedLedger.set("reserve:" + request, op);
    } else issues.add("operation_mismatch");
    if (!money(balance) || !money(reserve) || reserve > balance ||
        balance !== op.result?.balance || reserve !== op.result?.reserve) issues.add("opening_or_receipt_mismatch");
  }
  if (balance !== wallet.balance || reserve !== wallet.pendingReserve ||
      pending.size !== Object.keys(state.reservations ?? {}).length ||
      [...pending].some(([key, amount]) => state.reservations?.[key] !== amount)) {
    issues.add("opening_or_reservation_mismatch");
  }
  for (const tx of ledger) {
    const op = expectedLedger.get(tx.settlementKey);
    if (!op || tx.settlementOpening !== state.opening.id || tx.settlementState !== "final" ||
        tx.walletRevision !== op.result?.revision || tx.balanceAfter !== op.result?.balance ||
        tx.amount !== (op.kind === "credit" ? op.amount : -op.amount) ||
        (op.kind === "credit" ? id(tx.relatedOrder) !== op.payload?.suborder :
          op.kind !== "reserve" && tx.settlementDecision !== op._id)) issues.add("operation_ledger_mismatch");
    expectedLedger.delete(tx.settlementKey);
  }
  if (expectedLedger.size) issues.add("operation_ledger_mismatch");
}

function lineKey(line: Row) {
  if (!id(line.product) || (line.variantId != null && !id(line.variantId)) ||
      !money(line.quantity) || !line.quantity || !money(line.supplierPrice)) return "";
  return [id(line.product), id(line.variantId), line.quantity, line.supplierPrice].join(":");
}

// No independently approved opening or verified transfer record exists in
// this schema. A consistent history therefore remains held, even at zero.
export function reconcileWallet(data: Snapshot) {
  const { wallet, users, groups, parents, ledger, operations, duplicates } = data;
  const supplier = id(wallet._id);
  const issues = new Set<string>(["opening_unverified"]);
  const counts = { parents: parents.length, groups: groups.length, obligations: 0, credits: 0,
    adjustments: 0, pending: 0, approvedDebits: 0, rejected: 0, operations: operations.length };
  if (!supplier || !id(wallet.user) || wallet.isActive !== true || users.length !== 1 ||
      id(users[0]._id) !== id(wallet.user) || id(users[0].supplier) !== supplier ||
      users[0].role !== "supplier" || users[0].isActive !== true) issues.add("wallet_identity");
  if (!money(wallet.balance) || !money(wallet.pendingReserve) || wallet.pendingReserve > wallet.balance) {
    issues.add("invalid_wallet");
  }
  const state = wallet.settlement;
  if (state !== undefined || operations.length) checkRevisions(data, issues);
  if (state !== undefined && (state?.version !== VERSION ||
      typeof state.reservations !== "object" || !state.reservations || Array.isArray(state.reservations))) {
    issues.add("invalid_enrollment");
  }
  if (state !== undefined || operations.length || ledger.some(tx =>
    Object.keys(legacyLedgerOnly).some(key => tx[key] !== undefined))) issues.add("protocol_marker_review");
  if (state?.receipt !== undefined || operations.some(op => op.phase !== "complete")) issues.add("outstanding_operation");
  if (state !== undefined && (!money(state?.revision) || state.revision !== operations.length ||
      !money(state.opening?.balance) || state.opening?.revision !== 0 || state.opening?.reserve !== 0 ||
      operations.some(op => id(op.supplier) !== supplier || op.openingId !== state.opening?.id ||
        !money(op.amount) || !op.amount || op.result?.operation !== op._id ||
        !money(op.result?.balance) || !money(op.result?.reserve) || op.result.reserve > op.result.balance) ||
      operations.map(op => op.result?.revision).sort((a, b) => a - b).some((n, i) => n !== i + 1) ||
      operations.find(op => op.result?.revision === state.revision)?._id !== state.lastOperation)) {
    issues.add("revision_mismatch");
  }
  const obligations = new Map<string, number>();
  const seen = new Set<string>();
  for (const parent of parents) {
    const orders = groups.filter(group => id(group.order) === id(parent._id));
    const payment = parent.payment;
    if (parent.legacyCreditHold !== undefined) issues.add("legacy_credit_review");
    if (parent.checkoutAttempt !== undefined || parent.settlement !== undefined || orders.some(g => g.settlementVersion !== undefined ||
        g.settlementManifest !== undefined || g.settlementDisposition !== undefined)) issues.add("protocol_marker_review");
    if (payment?.retryToken !== undefined || payment?.issuance !== undefined ||
        (payment?.method === "zarinpal" && payment.status === "pending" && payment.authority) ||
        parent.settlement?.fence !== undefined || parent.settlement?.worker !== undefined ||
        parent.settlement?.fulfillment !== undefined ||
        Object.keys(parent.settlement?.claims ?? {}).length) issues.add("outstanding_claim");
    if (!Array.isArray(parent.items) || !parent.items.length || parent.items.length > 500 || !money(parent.totalAmount)) {
      issues.add("invalid_sale");
      continue;
    }
    const lines = parent.items.filter((line: Row) => id(line.supplier) === supplier);
    const expected: string[] = [];
    let amount = 0;
    for (const line of lines) {
      const key = lineKey(line);
      if (!key || !money(line.price)) issues.add("invalid_sale");
      if (line.saleSourcing === "purchased") {
        if (!money(line.fifoConsumedCost) || line.fifoConsumedCost / line.quantity !== line.fifoUnitCost) {
          issues.add("missing_fifo_evidence");
        }
      } else if (line.saleSourcing === "consignment" && line.fifoUnitCost === null && line.fifoConsumedCost === undefined) {
        expected.push(key);
        amount += line.quantity * line.supplierPrice;
      } else issues.add("unknown_sourcing");
    }
    if (!lines.length || orders.length !== Number(expected.length > 0)) issues.add("group_coverage");
    for (const group of orders) {
      const key = id(group._id);
      seen.add(key);
      if (!key || id(group.supplier) !== supplier || !Array.isArray(group.items) ||
          group.items.length > 500 || !money(amount) || group.amountOwed !== amount ||
          JSON.stringify(group.items.map(lineKey).sort()) !== JSON.stringify(expected.sort())) {
        issues.add("group_mismatch");
        continue;
      }
      if (group.isPaidOut !== false) issues.add("payout_evidence_missing");
      if (group.status !== "delivered") continue;
      const paid = payment?.method === "zarinpal" && payment.status === "paid" && validDate(payment.paidAt) &&
        typeof payment.authority === "string" && payment.authority.trim() &&
        typeof payment.refId === "string" && /^[1-9][0-9]{0,30}$/.test(payment.refId) &&
        payment.unpaidProof === undefined && parent.stockRestored === false && !parent.refund?.refundedAt &&
        ["processing", "confirmed", "shipped", "delivered"].includes(parent.status);
      if (!paid || !validDate(group.deliveredAt) || payment.paidAt > group.deliveredAt) {
        issues.add("payment_or_delivery_unverified");
      } else if (amount > 0) obligations.set(key, amount);
    }
  }
  if (seen.size !== groups.length) issues.add("orphan_group");
  if (new Set(duplicates.map(row => row.payment?.refId)).size !== duplicates.length) issues.add("duplicate_payment_reference");
  counts.obligations = obligations.size;
  const payable = [...obligations.values()].reduce((sum, amount) => sum + amount, 0);
  if (!money(payable)) issues.add("invalid_sale");
  let reserve = 0;
  let previous: number | undefined;
  const ordered = [...ledger].sort((a, b) => Number(a.createdAt) - Number(b.createdAt) || id(a._id).localeCompare(id(b._id)));
  for (const tx of ordered) {
    if (!id(tx._id) || id(tx.supplier) !== supplier || !Number.isSafeInteger(tx.amount) ||
        !money(tx.balanceAfter) || !validDate(tx.createdAt)) issues.add("ledger_identity_or_amount");
    let delta = 0;
    if (tx.type === "order_credit") {
      if (tx.legacyCreditIntent !== undefined) {
        issues.add("outstanding_operation");
        continue;
      }
      counts.credits++;
      const key = id(tx.relatedOrder);
      if (!obligations.has(key) || obligations.get(key) !== tx.amount || id(tx.supplier) !== supplier ||
          (tx.status !== "pending" && tx.status !== "approved")) issues.add("unmatched_or_duplicate_credit");
      obligations.delete(key);
      delta = tx.amount;
    } else if (tx.type === "payout") {
      if (tx.legacyPayoutIntent !== undefined || tx.legacyPayoutDecision !== undefined) issues.add("outstanding_operation");
      if (tx.amount >= 0 || tx.relatedOrder != null) issues.add("invalid_payout");
      if (tx.status === "pending") {
        counts.pending++;
        reserve -= tx.amount;
        if (tx.reviewedAt != null || tx.reviewedBy != null) issues.add("pending_decision_conflict");
      } else if (tx.status === "approved" || tx.status === "rejected") {
        if (!id(tx.reviewedBy) || !validDate(tx.reviewedAt)) issues.add("decision_evidence_missing");
        if (tx.status === "approved") {
          counts.approvedDebits++;
          delta = tx.amount;
          issues.add("bank_transfer_unverified");
        } else counts.rejected++;
      } else issues.add("invalid_payout");
    } else if (tx.type === "adjustment") {
      counts.adjustments++;
      issues.add("adjustment_evidence_missing");
      delta = tx.amount;
    } else issues.add("invalid_ledger_type");
    if (previous !== undefined && previous + delta !== tx.balanceAfter) issues.add("balance_chain_mismatch");
    previous = tx.balanceAfter;
  }
  if (obligations.size) issues.add("missing_credit");
  if (!money(reserve) || reserve !== wallet.pendingReserve) issues.add("reserve_mismatch");
  if (previous !== undefined && previous !== wallet.balance) issues.add("balance_mismatch");
  const history = {
    obligationTotal: money(payable) ? payable : null,
    firstBalance: ordered.length && money(ordered[0].balanceAfter) && Number.isSafeInteger(ordered[0].amount)
      ? ordered[0].balanceAfter - (ordered[0].type === "payout" && ordered[0].status !== "approved"
        ? 0 : ordered[0].amount) : null,
    balance: money(wallet.balance) ? wallet.balance : null,
    reserve: money(wallet.pendingReserve) ? wallet.pendingReserve : null,
    available: money(wallet.balance) && money(wallet.pendingReserve) && wallet.pendingReserve <= wallet.balance
      ? wallet.balance - wallet.pendingReserve : null,
    openingId: typeof state?.opening?.id === "string" && /^[a-f0-9]{24}$/.test(state.opening.id) ? state.opening.id : null,
    recordedOpening: money(state?.opening?.balance) ? state.opening.balance : null,
    ledger: ledger.map(tx => ({ id: id(tx._id), amount: Number.isSafeInteger(tx.amount) ? tx.amount : null,
      balanceAfter: money(tx.balanceAfter) ? tx.balanceAfter : null,
      status: ["pending", "approved", "rejected"].includes(tx.status) ? tx.status : "unknown" })),
    reservations: ledger.filter(tx => tx.type === "payout" && tx.status === "pending").map(tx => ({
      id: id(tx._id), amount: Number.isSafeInteger(tx.amount) && tx.amount < 0 ? -tx.amount : null,
      uncertain: tx.legacyPayoutIntent !== undefined || tx.legacyPayoutDecision !== undefined || tx.settlementState === "recorded",
    })),
    held: operations.filter(op => op.phase !== "complete").map(op => ({
      id: typeof op._id === "string" && /^(credit|reserve|decision):[a-f0-9]{24}$/.test(op._id) ? op._id : null,
      kind: ["credit", "reserve", "approve", "reject"].includes(op.kind) ? op.kind : "unknown",
      phase: ["intent", "applied", "ledger", "marked"].includes(op.phase) ? op.phase : "unknown",
      amount: money(op.amount) ? op.amount : null,
    })),
    activeReceipt: state?.receipt !== undefined,
    digest: createHash("sha256").update(JSON.stringify([wallet, users, parents, groups, ledger, operations, duplicates])).digest("hex"),
  };
  return { supplier, status: data.incomplete ? "incomplete" : "held", counts, history,
    discrepancies: [...issues].sort(), opening: "unverified", bankTransfer: "unverified" };
}

export async function reconciliationPage(db: mongo.Db, after: string, cutoff: Date) {
  const start = await settlementControl();
  if (start.state !== "frozen") return { status: "incomplete", reason: "freeze_required" };
  const first = await snapshot(db, after, cutoff);
  const second = await snapshot(db, after, cutoff);
  const end = await settlementControl();
  if (end.state !== "frozen" || start.epoch !== end.epoch || JSON.stringify(first) !== JSON.stringify(second)) {
    return { status: "incomplete", reason: "concurrent_change" };
  }
  if (!first) return { status: "incomplete", reason: "no_wallet", next: null, epoch: start.epoch };
  return { ...reconcileWallet(first), epoch: start.epoch, cutoff: cutoff.toISOString(), next: first.next };
}
