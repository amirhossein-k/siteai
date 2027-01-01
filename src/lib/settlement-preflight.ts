import { Types, type mongo } from "mongoose";
import { reconcileWallet } from "./settlement-reconciliation";
import { safeAttemptFilter } from "./payment-attempt";
import { settlementControl } from "./settlement-control";

type Row = mongo.Document;
const limit = 500;
const id = (v: unknown) => v instanceof Types.ObjectId ? v.toHexString() : "";
const money = (v: unknown) => Number.isSafeInteger(v) && Number(v) >= 0;
const fields = {
  suppliers: "user isActive balance pendingReserve settlement updatedAt",
  users: "role supplier isActive updatedAt",
  orders: "customer items.supplier items.product items.variantId items.quantity items.price items.supplierPrice items.saleSourcing items.fifoUnitCost items.fifoConsumedCost totalAmount stockRestored status payment.method payment.status payment.authority payment.refId payment.paidAt payment.retryToken payment.issuance.token payment.unpaidProof refund.refundedAt checkoutAttempt settlement legacyCreditHold updatedAt",
  supplierorders: "supplier order items.product items.variantId items.quantity items.supplierPrice amountOwed status deliveredAt isPaidOut settlementVersion settlementManifest settlementDisposition updatedAt",
  transactions: "supplier type status amount relatedOrder balanceAfter reviewedBy reviewedAt createdAt updatedAt legacyCreditIntent legacyPayoutIntent legacyPayoutDecision settlementKey settlementDecision settlementOpening settlementReason walletRevision settlementState payoutRequest",
  settlementoperations: "supplier kind amount phase result openingId payload.suborder payload.request",
  checkoutattempts: "order state intent recovery",
  checkouteffects: "attempt",
  products: "checkoutReceipt._id",
  coupons: "checkoutReceipt._id",
  couponusages: "checkoutReceipt._id",
};

async function scan(db: mongo.Db) {
  const read = async (name: keyof typeof fields, filter: Row = {}) => {
    const projection = Object.fromEntries(fields[name].split(" ").map(key => [key, 1]));
    return db.collection(name).find(filter, { projection, readPreference: "primary", maxTimeMS: 1500 })
      .sort({ _id: 1 }).limit(limit + 1).toArray();
  };
  const receipts = { checkoutReceipt: { $exists: true } };
  const [wallets, parents, groups, ledger, operations, attempts, effects, ...targets] = await Promise.all([
    read("suppliers"),
    read("orders"), read("supplierorders"), read("transactions"), read("settlementoperations"),
    read("checkoutattempts"), read("checkouteffects"), read("products", receipts), read("coupons", receipts),
    read("couponusages", receipts),
  ]);
  const users = await read("users", { $or: [{ role: "supplier" }, { supplier: { $ne: null } },
    { _id: { $in: parents.map(order => order.customer).filter(value => value instanceof Types.ObjectId) } }] });
  return { wallets, users, parents, groups, ledger, operations, attempts, effects, targets: targets.flat() };
}

type Snapshot = Awaited<ReturnType<typeof scan>>;

function total(rows: Row[], value: (row: Row) => number) {
  let sum = 0;
  for (const row of rows) {
    const n = value(row);
    if (!money(n) || !money(sum + n)) return null;
    sum += n;
  }
  return sum;
}

function summarize(data: Snapshot) {
  const { wallets, users, parents, groups, ledger, operations, attempts, effects, targets } = data;
  const ids = (rows: Row[]) => new Set(rows.map(row => id(row._id)).filter(Boolean));
  const sellers = ids(wallets);
  const customers = ids(users.filter(u => u.role === "customer"));
  const orders = ids(parents);
  const suborders = ids(groups);
  const attemptIds = new Set(attempts.map(row => row._id));
  const mock = parents.filter(row => id(row._id) && row.payment?.authority === "E2E_MOCK_" + id(row._id));
  const mockIds = ids(mock);
  const refs = new Set<string>();
  const issues = new Set<string>();
  const unknown = parents.filter(row => {
    const p = row.payment;
    if (p?.method === "zarinpal" && p.status === "paid" && typeof p.refId === "string" && p.refId) {
      if (refs.has(p.refId)) issues.add("duplicate_payment_reference");
      refs.add(p.refId);
    }
    if (!p || p.issuance !== undefined || p.retryToken !== undefined || !money(row.totalAmount)) return true;
    if (p.status === "refunded") return !(row.refund?.refundedAt instanceof Date) ||
      !Number.isFinite(row.refund.refundedAt.getTime()) || row.refund.refundedAt > row.updatedAt || row.stockRestored !== true;
    if (p.method === "manual") return p.status !== "canceled" || row.stockRestored !== true || !!p.authority;
    if (p.method !== "zarinpal") return true;
    if (p.status === "failed") return !safeAttemptFilter(row as Parameters<typeof safeAttemptFilter>[0]);
    return p.status !== "paid" || typeof p.authority !== "string" || !p.authority.trim() ||
      typeof p.refId !== "string" || !/^[1-9][0-9]{0,30}$/.test(p.refId) ||
      !(p.paidAt instanceof Date) || !Number.isFinite(p.paidAt.getTime()) || p.paidAt > row.updatedAt ||
      p.unpaidProof !== undefined || row.stockRestored !== false || row.refund?.refundedAt != null ||
      !["processing", "confirmed", "shipped", "delivered"].includes(row.status);
  });
  const pending = ledger.filter(tx => tx.type === "payout" && tx.status === "pending");
  const approved = ledger.filter(tx => tx.type === "payout" && tx.status === "approved");
  const orphaned = {
    users: users.filter(u => (u.role === "supplier" || u.supplier != null) && !sellers.has(id(u.supplier))).length,
    orders: parents.filter(o => !customers.has(id(o.customer)) || !o.items.length ||
      o.items.some((line: Row) => !sellers.has(id(line.supplier)))).length,
    groups: groups.filter(g => !orders.has(id(g.order)) || !sellers.has(id(g.supplier))).length,
    ledger: ledger.filter(tx => !sellers.has(id(tx.supplier)) ||
      (tx.type === "order_credit" && !suborders.has(id(tx.relatedOrder)))).length,
    operations: operations.filter(op => !sellers.has(id(op.supplier)) ||
      (op.kind === "credit" && !suborders.has(op.payload?.suborder))).length,
    attempts: attempts.filter(a => a.state === "committed" && !orders.has(id(a.order))).length,
    effects: effects.filter(e => !attemptIds.has(e.attempt)).length,
  };
  if (Object.values(orphaned).some(Boolean)) issues.add("orphaned_records");
  if (!wallets.length) issues.add("no_wallet");
  if (wallets.some(w => !id(w._id)) || parents.some(o => !id(o._id)) || groups.some(g => !id(g._id))) {
    issues.add("invalid_identity");
  }
  const reports = wallets.map(wallet => {
    const supplier = id(wallet._id);
    const ownGroups = groups.filter(g => id(g.supplier) === supplier);
    const linked = new Set(ownGroups.map(g => id(g.order)));
    const ownParents = parents.filter(o => linked.has(id(o._id)) ||
      o.items.some((line: Row) => id(line.supplier) === supplier));
    const own = (row: Row) => id(row.supplier) === supplier;
    const report = reconcileWallet({ wallet, groups: ownGroups, parents: ownParents,
      users: users.filter(u => own(u) || id(u._id) === id(wallet.user)), ledger: ledger.filter(own),
      operations: operations.filter(own), duplicates: [], incomplete: false, next: null });
    for (const issue of report.discrepancies) issues.add(issue);
    return report;
  });
  const lines: Row[] = parents.flatMap(o => o.items);
  if (lines.some(line => !sellers.has(id(line.supplier)) || !["purchased", "consignment"].includes(line.saleSourcing))) {
    issues.add("unknown_sourcing");
  }
  const purchased = lines.filter(line => line.saleSourcing === "purchased");
  const held = {
    walletReceipts: wallets.filter(w => w.settlement?.receipt !== undefined).length,
    operations: operations.filter(op => op.phase !== "complete").length,
    creditClaims: ledger.filter(tx => tx.legacyCreditIntent !== undefined).length,
    payoutClaims: ledger.filter(tx => tx.legacyPayoutIntent !== undefined || tx.legacyPayoutDecision !== undefined).length,
    attempts: attempts.filter(a => !["committed", "abandoned"].includes(a.state) || a.recovery !== undefined).length,
    checkoutReceipts: targets.length,
    orders: parents.filter(o => o.legacyCreditHold !== undefined || o.settlement?.fence !== undefined ||
      o.settlement?.worker !== undefined || o.settlement?.fulfillment !== undefined ||
      Object.keys(o.settlement?.claims ?? {}).length).length,
  };
  if (Object.values(held).some(Boolean)) issues.add("outstanding_operation");
  if (unknown.length) issues.add("payment_review");
  if (mock.length || attempts.length || wallets.some(w => w.settlement !== undefined) ||
      parents.some(o => o.checkoutAttempt !== undefined || o.settlement !== undefined)) issues.add("test_or_marked_records");
  const totals = {
    balance: total(wallets, w => w.balance), reserve: total(wallets, w => w.pendingReserve),
    pending: total(pending, tx => tx.amount < 0 ? -tx.amount : NaN),
    approvedDebits: total(approved, tx => tx.amount < 0 ? -tx.amount : NaN),
    purchasedCost: total(purchased, line => line.fifoConsumedCost),
    mockOrderAmount: total(mock, order => order.totalAmount),
    unknownPaymentAmount: total(unknown, order => order.totalAmount),
    // A matched sale is still only a candidate until external evidence and
    // test-data classification are independently reviewed.
    candidatePayable: reports.length > 0 && issues.size === 1 && issues.has("opening_unverified")
      ? total(reports, report => report.history.obligationTotal ?? NaN) : null,
  };
  if (Object.entries(totals).some(([name, value]) => name !== "candidatePayable" && value === null)) {
    issues.add("invalid_or_overflowing_total");
  }
  return {
    status: "held", opening: "unverified", bankTransfer: "unverified", testClassification: "unverified",
    counts: { wallets: wallets.length, nonzeroBalance: wallets.filter(w => money(w.balance) && w.balance > 0).length,
      nonzeroReserve: wallets.filter(w => money(w.pendingReserve) && w.pendingReserve > 0).length,
      transactions: ledger.length, pending: pending.length, approvedDebits: approved.length,
      orders: parents.length, unknownPayments: unknown.length, mockOrders: mock.length,
      mockGroups: groups.filter(g => mockIds.has(id(g.order))).length,
      purchasedLines: purchased.length, consignmentLines: lines.filter(line => line.saleSourcing === "consignment").length,
      operations: operations.length },
    totals, orphaned, held, discrepancies: [...issues].sort(),
  };
}

// A bounded, whole-dataset check. Never return partial totals or use two
// matching reads as proof of a global freeze or permission to activate.
export async function financialPreflight(db: mongo.Db, cutoff: Date) {
  const start = await settlementControl();
  if (start.state !== "frozen") return { status: "incomplete", reason: "freeze_required" };
  const first = await scan(db);
  if (Object.values(first).some(rows => rows.length > limit) ||
      [...first.parents, ...first.groups].reduce((n, row) => n + (row.items?.length ?? 0), 0) > 5000 ||
      [...first.parents, ...first.groups].some(row => !Array.isArray(row.items) || row.items.length > limit ||
        row.items.some((item: unknown) => !item || typeof item !== "object" || Array.isArray(item))) ||
      [...first.wallets, ...first.users, ...first.parents, ...first.groups, ...first.ledger]
        .some(row => !(row.updatedAt instanceof Date) || !(row.updatedAt <= cutoff))) {
    return { status: "incomplete", reason: "coverage_or_cutoff" };
  }
  const second = await scan(db);
  const end = await settlementControl();
  if (end.state !== "frozen" || end.epoch !== start.epoch || JSON.stringify(first) !== JSON.stringify(second)) {
    return { status: "incomplete", reason: "concurrent_change" };
  }
  return { ...summarize(first), epoch: start.epoch, cutoff: cutoff.toISOString() };
}
