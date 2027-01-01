import { verifyDestination } from "./settlement-intake";
import { liveAdmission, openingId, verifyOpening } from "./settlement-live";
import { createHash } from "node:crypto";
import { Types, type mongo } from "mongoose";

export const VERSION = "synthetic-settlement-v1";
const durable = { writeConcern: { w: 1 as const, j: true } };
const idPattern = /^[a-f0-9]{24}$/;
const keyPattern = /^[a-zA-Z0-9_-]{1,80}$/;
type Id = Types.ObjectId;
type Row = Record<string, unknown>;
type Collection = "orders" | "supplierorders" | "suppliers" | "transactions" | "settlementoperations" | "users";
type Change = { $set?: Row; $unset?: Row; $inc?: Record<string, number> };
export interface Store {
  version?: string;
  checkoutEvidence?: (parent: Parent) => Promise<void>;
  read<T>(collection: Collection, id: string | Id): Promise<T | null>;
  groups(order: Id): Promise<Group[]>;
  insert(collection: Collection, row: Row): Promise<void>;
  change(collection: Collection, filter: Row, update: Change): Promise<boolean>;
}

// Only an explicitly supplied, isolated test database is accepted. No implicit
// connection, environment lookup, schema sync or collection/index creation job.
export function mongoStore(db: mongo.Db): Store {
  const options = db.client.options;
  if (!/^it_[a-z0-9_]{1,64}$/.test(db.databaseName) || options.hosts.length !== 1 ||
      String(options.hosts[0]) !== "127.0.0.1:27018" || !options.directConnection ||
      options.srvHost || options.credentials) {
    throw new Error("Settlement requires a direct, isolated synthetic database");
  }
  return nativeStore(db);
}

function nativeStore(db: mongo.Db, version = VERSION): Store {
  return {
    version,
    async read<T>(collection: Collection, id: string | Id) {
      return await db.collection(collection).findOne({ _id: id } as mongo.Filter<mongo.Document>) as T | null;
    },
    async groups(order) {
      return db.collection<Group>("supplierorders").find({ order }).limit(501).toArray();
    },
    async insert(collection, row) {
      const doc = version !== VERSION && collection === "transactions" ? { ...row, updatedAt: new Date() } : row;
      const result = await db.collection(collection).insertOne(doc, durable);
      if (version !== VERSION) requireEvidence(result.acknowledged && String(result.insertedId) === String(row._id),
        "unconfirmed insert");
    },
    async change(collection, filter, update) {
      const change = version !== VERSION ? { ...update, $set: { ...update.$set, updatedAt: new Date() } } : update;
      const result = await db.collection(collection).updateOne(filter, change, durable);
      return result.acknowledged && result.matchedCount === 1;
    },
  };
}

export class SettlementHold extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "SettlementHold";
  }
}
function requireEvidence(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new SettlementHold(reason);
}
function money(n: number) {
  return Number.isSafeInteger(n) && n >= 0;
}
function identity(value: unknown): string {
  const id = value instanceof Types.ObjectId ? value.toHexString() : value;
  requireEvidence(typeof id === "string" && idPattern.test(id), "invalid identity");
  return id;
}
const objectId = (id: string) => new Types.ObjectId(identity(id));
const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const present = (value: unknown) => typeof value === "string" && value.trim().length > 0 && value.length <= 256;
const absent = { $exists: false };

// Legacy routes may only act on wholly unmarked records. In particular a
// null or incomplete settlement document is a hold, never an opt-out.
export const legacyWalletOnly = { settlement: absent, isActive: true };
export const legacyLedgerOnly = {
  legacyCreditIntent: absent, legacyPayoutIntent: absent, legacyPayoutDecision: absent,
  settlementKey: absent, settlementDecision: absent, settlementOpening: absent, settlementReason: absent,
  walletRevision: absent, settlementState: absent,
};

type Line = {
  product: Id; variantId: Id | null; quantity: number; supplierPrice: number;
};
type SaleLine = Line & {
  supplier: Id; saleSourcing: string; fifoUnitCost: number | null;
  price?: number; fifoConsumedCost?: number;
};
type Group = {
  _id: Id; order: Id; supplier: Id; items: Line[]; amountOwed: number;
  settlementVersion: string; status: string; deliveredAt: Date | null; isPaidOut: boolean;
  settlementManifest?: string;
};
type Parent = {
  checkoutAttempt?: string;
  customer?: Id;
  subtotalAmount?: number;
  discount?: unknown;
  _id: Id; items: SaleLine[]; totalAmount: number; status: string; stockRestored: boolean;
  refund?: { refundedAt?: Date | null; refundedBy?: Id | null };
  payment: { status: string; method: string; paidAt: Date; authority?: string; refId?: string; retryToken?: string;
    cardPan?: string; issuance?: unknown; unpaidProof?: unknown };
  settlement: {
    version: string; saleHash: string; groups: string[]; fence?: string;
    manifestHash?: string;
    fulfillment?: string;
    salesProof?: string;
    worker?: string;
    disposition?: unknown;
    issuance?: unknown;
    nonpayment?: unknown;
    credited: Record<string, string>; claims?: Record<string, string>;
    paymentProof: { amount: number; reference: string; authority?: string; admin?: Id; role?: string; paidAt?: Date;
      currency?: string; verificationClaim?: string; binding?: string };
  };
};
type Receipt = { operation: string; revision: number; balance: number; reserve: number };
type Wallet = {
  _id: Id; user: Id; isActive: boolean; balance: number; pendingReserve: number;
  settlement: {
    version: string; opening: { id: string; balance: number; reserve: number; revision: number };
    revision: number; reservations: Record<string, number>; lastOperation?: string; receipt?: Receipt;
  };
};
type Credit = { kind: "credit"; supplier: string; order: string; suborder: string; amount: number };
type Payout = { kind: "reserve"; supplier: string; request: string; amount: number };
type Decision = { kind: "approve" | "reject"; supplier: string; request: string; amount: number; admin: string; reason?: string };
export type Command = Credit | Payout | Decision;
type Phase = "intent" | "applied" | "ledger" | "marked" | "complete";
type Operation = {
  _id: string; kind: Command["kind"]; supplier: Id; amount: number; openingId: string;
  payload: { order?: string; suborder?: string; request?: string; admin?: string; evidence?: string; reason?: string };
  binding: string; phase: Phase; result?: Receipt;
};
type Ledger = {
  createdAt?: Date;
  _id: Id; supplier: Id; amount: number; type: string; relatedOrder?: Id;
  settlementKey: string; settlementOpening: string; settlementDecision?: string; settlementReason?: string;
  settlementState: string; walletRevision: number; balanceAfter: number; status: string;
};

function lineKey(line: Line) {
  requireEvidence(money(line.supplierPrice) && money(line.quantity) && line.quantity > 0,
    "invalid sale amount");
  return [identity(line.product), line.variantId === null ? null : identity(line.variantId),
    line.quantity, line.supplierPrice];
}

// Called only at synthetic sale creation. Recovery verifies this seal against
// the complete parent snapshot and every seller group, never against Product.
export function settlementGroupId(order: string, seller: string) {
  const key = createHash("sha256").update("settlement:" + identity(order) + ":" + identity(seller)).digest("hex");
  return objectId(key.slice(0, 24));
}

export function sealSale(order: Pick<Parent, "_id" | "items" | "totalAmount" | "checkoutAttempt">, groups: Group[], version = VERSION) {
  requireEvidence(money(order.totalAmount) && Array.isArray(order.items) &&
    order.items.length > 0 && order.items.length <= 500 && groups.length <= 500, "invalid sale");
  const sellers = new Map<string, string[]>();
  const lines = order.items.map(line => {
    const seller = identity(line.supplier);
    const key = lineKey(line);
    requireEvidence(line.price === undefined || money(line.price), "invalid sale price");
    if (line.saleSourcing === "purchased") {
      requireEvidence(Number.isFinite(line.fifoUnitCost) && line.fifoUnitCost! >= 0, "missing FIFO proof");
      if (line.fifoConsumedCost !== undefined) {
        requireEvidence(money(line.fifoConsumedCost) &&
          line.fifoConsumedCost / line.quantity === line.fifoUnitCost, "FIFO proof mismatch");
      }
    } else {
      requireEvidence(line.saleSourcing === "consignment" && line.fifoUnitCost === null, "ambiguous sourcing");
      const items = sellers.get(seller) ?? [];
      items.push(JSON.stringify(key));
      sellers.set(seller, items);
    }
    return [seller, line.saleSourcing, line.fifoUnitCost, line.fifoConsumedCost, line.price, key];
  });
  const ids = groups.map(group => {
    const seller = identity(group.supplier);
    const items = sellers.get(seller);
    requireEvidence(group.settlementVersion === version && identity(group.order) === identity(order._id) &&
      items && Array.isArray(group.items) && group.items.length === items.length, "incomplete seller group");
    const actual = group.items.map(line => JSON.stringify(lineKey(line))).sort();
    const total = group.items.reduce((sum, line) => sum + line.quantity * line.supplierPrice, 0);
    requireEvidence(JSON.stringify(actual) === JSON.stringify(items.sort()) &&
      money(total) && total === group.amountOwed, "seller snapshot mismatch");
    sellers.delete(seller);
    return [identity(group._id), seller, total];
  }).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  requireEvidence(!sellers.size && new Set(ids.map(row => row[0])).size === ids.length, "incomplete sale");
  const snapshot = [identity(order._id), order.totalAmount, lines, ids];
  if (version !== VERSION) snapshot.push(version);
  if (order.checkoutAttempt !== undefined) {
    requireEvidence(/^[a-f0-9]{64}$/.test(order.checkoutAttempt) &&
      groups.every(group => settlementGroupId(identity(order._id), identity(group.supplier)).equals(group._id)),
    "invalid checkout linkage");
    snapshot.push(order.checkoutAttempt);
  }
  return { groups: ids.map(row => String(row[0])), saleHash: digest(snapshot) };
}

async function requireAdmin(store: Store, id: string) {
  const admin = await store.read<{ role: string; isActive: boolean }>("users", objectId(id));
  requireEvidence(admin?.role === "admin" && admin.isActive === true, "admin authorization required");
}

export function paymentBinding(order: string, saleHash: string, method: string,
  proof: Parent["settlement"]["paymentProof"]) {
  return digest([order, saleHash, method, proof.currency, proof.amount, proof.reference,
    proof.paidAt, proof.authority, proof.verificationClaim, proof.admin, proof.role]);
}

type PaymentParent = Pick<Parent, "_id" | "status" | "stockRestored" | "totalAmount" | "refund"> & {
  payment: Omit<Parent["payment"], "paidAt"> & { paidAt: Date | null };
  settlement: { saleHash?: string; manifestHash?: string; paymentProof?: Parent["settlement"]["paymentProof"] };
};

export async function paymentEvidence(store: Store, parent: PaymentParent) {
  requireEvidence(["processing", "confirmed", "shipped", "delivered"].includes(parent.status) &&
    parent.stockRestored === false && !parent.refund?.refundedAt && !parent.refund?.refundedBy &&
    parent.payment?.status === "paid", "payment not confirmed");
  return confirmedPaymentProof(store, parent);
}

// Validate the historical proof independently of current credit eligibility.
export async function confirmedPaymentProof(store: Store, parent: PaymentParent) {
  const payment = parent.payment;
  const proof = parent.settlement.paymentProof;
  requireEvidence(payment?.retryToken === undefined &&
    payment.paidAt instanceof Date && Number.isFinite(payment.paidAt.getTime()) &&
    proof && proof.amount === parent.totalAmount && present(proof.reference), "payment not confirmed");
  if (parent.settlement.manifestHash !== undefined) {
    requireEvidence(parent.settlement.saleHash && proof.currency === "IRT" && money(proof.amount) &&
      proof.binding === paymentBinding(identity(parent._id), parent.settlement.saleHash, payment.method, proof) &&
      (payment.method === "manual" ? proof.verificationClaim === undefined :
        typeof proof.verificationClaim === "string" && /^verify-[a-zA-Z0-9-]{1,80}$/.test(proof.verificationClaim) &&
        proof.admin === undefined && proof.role === undefined && proof.amount > 0 && proof.amount <= 100_000_000 &&
        /^[1-9]\d*$/.test(proof.reference) && money(Number(proof.reference))), "unbound payment proof");
    requireEvidence(proof.paidAt instanceof Date && proof.paidAt.getTime() === payment.paidAt.getTime() &&
      payment.refId === proof.reference && (payment.method === "manual"
        ? payment.authority === "" && proof.authority === undefined
        : payment.authority === proof.authority), "payment proof mismatch");
  }
  if (payment.method === "manual") {
    requireEvidence(proof.role === "admin", "manual confirmation required");
    await requireAdmin(store, identity(proof.admin));
  } else {
    requireEvidence(payment.method === "zarinpal" && present(payment.authority) &&
      payment.refId === proof.reference, "gateway proof required");
  }
  return proof.binding ?? digest([payment.method, payment.paidAt, payment.authority, proof.amount, proof.reference,
    proof.role, proof.admin]);
}

async function readSale(store: Store, order: string, requireManifest = false, fulfillment?: string) {
  const parent = await store.read<Parent>("orders", objectId(order));
  if (parent?.checkoutAttempt !== undefined) {
    requireEvidence(store.checkoutEvidence && parent.settlement?.manifestHash &&
      (parent.settlement.fulfillment === undefined || parent.settlement.fulfillment === fulfillment),
      "checkout requires its bound lifecycle");
    await store.checkoutEvidence(parent);
  } else requireEvidence(!store.checkoutEvidence, "checkout linkage required");
  requireEvidence(parent?.settlement?.version === (store.version ?? VERSION) && parent.settlement.credited &&
    Object.getPrototypeOf(parent.settlement.credited) === Object.prototype, "missing order opt-in");
  const groups = await store.groups(parent._id);
  const seal = sealSale(parent, groups, store.version);
  if (requireManifest || parent.settlement.claims !== undefined || parent.settlement.manifestHash !== undefined ||
      groups.some(group => group.settlementManifest !== undefined) ||
      parent.items.some(line => line.fifoConsumedCost !== undefined) ||
      parent.settlement.paymentProof?.binding !== undefined || parent.settlement.paymentProof?.currency !== undefined ||
      parent.settlement.paymentProof?.verificationClaim !== undefined ||
      parent.settlement.paymentProof?.paidAt !== undefined || parent.settlement.paymentProof?.authority !== undefined) {
    requireEvidence(parent.settlement.manifestHash === seal.saleHash && parent.settlement.fence === undefined &&
      parent.settlement.claims && Object.getPrototypeOf(parent.settlement.claims) === Object.prototype &&
      Object.entries(parent.settlement.claims).every(([id, key]) =>
        seal.groups.includes(id) && key === "credit:" + id) &&
      groups.every(group => group.settlementManifest === seal.saleHash) &&
      parent.items.every(line => money(line.price!) && (line.saleSourcing === "purchased"
        ? money(line.fifoConsumedCost!) : line.fifoConsumedCost === undefined)), "incomplete sale evidence");
  }
  requireEvidence(seal.saleHash === parent.settlement.saleHash &&
    JSON.stringify(seal.groups) === JSON.stringify(parent.settlement.groups), "sale seal mismatch");
  requireEvidence(Object.entries(parent.settlement.credited).every(([id, key]) =>
    seal.groups.includes(id) && key === "credit:" + id) &&
    groups.every(group => group.status === "delivered" ||
      (!parent.settlement.credited[identity(group._id)] && !parent.settlement.claims?.[identity(group._id)])),
  "invalid credit markers");
  return { parent, groups, seal };
}

async function creditEvidence(store: Store, command: Credit) {
  const { parent, groups, seal } = await readSale(store, command.order);
  const group = groups.find(row => identity(row._id) === command.suborder);
  requireEvidence(group && identity(group.supplier) === command.supplier &&
    group.status === "delivered" && group.deliveredAt instanceof Date &&
    Number.isFinite(group.deliveredAt.getTime()) && group.isPaidOut === false &&
    group.amountOwed === command.amount, "suborder ineligible");
  return { parent, evidence: digest([seal.saleHash, await paymentEvidence(store, parent), group.deliveredAt]) };
}

// Future cancellation/refund must include this filter in the SAME parent CAS
// as its status change. A credited order is permanently excluded from it.
export function cancellationFence(order: string, manifested = false, version = VERSION) {
  return { _id: objectId(order), "settlement.version": version,
    "settlement.fulfillment": absent,
    "settlement.fence": absent, "settlement.claims": manifested ? {} : absent,
    ...(manifested ? {} : { "settlement.manifestHash": absent }), "settlement.credited": {} };
}

function walletEvidence(store: Store, wallet: Wallet | null): asserts wallet is Wallet {
  const state = wallet?.settlement;
  const opening = state?.opening;
  requireEvidence(wallet && wallet.isActive === true && identity(wallet.user) &&
    state?.version === (store.version ?? VERSION) && opening && present(opening.id) && money(opening.balance) &&
    opening.reserve === 0 && opening.revision === 0 && money(state.revision) &&
    money(wallet.balance) && money(wallet.pendingReserve) && wallet.pendingReserve <= wallet.balance &&
    state.reservations && Object.getPrototypeOf(state.reservations) === Object.prototype,
    "invalid wallet checkpoint");
  if (state.version !== VERSION) {
    requireEvidence(opening.balance === 0 && opening.id === openingId(state.version, identity(wallet._id),
      identity(wallet.user)), "invalid new-supplier opening");
  }
  const reserves = Object.entries(state.reservations);
  requireEvidence(reserves.every(([key, n]) => keyPattern.test(key) && money(n) && n > 0) &&
    reserves.reduce((sum, [, n]) => sum + n, 0) === wallet.pendingReserve, "unbound reserve");
  if (state.revision === 0) {
    requireEvidence(wallet.balance === opening.balance && !state.receipt && !state.lastOperation, "opening mismatch");
  } else {
    requireEvidence(present(state.lastOperation), "missing wallet history");
  }
}

function operationKey(command: Command) {
  if (command.kind === "credit") return "credit:" + identity(command.suborder);
  requireEvidence(typeof command.request === "string" && keyPattern.test(command.request) &&
    !["__proto__", "constructor", "prototype"].includes(command.request), "invalid request");
  return (command.kind === "reserve" ? "reserve:" : "decision:") + command.request;
}

function bind(command: Command, openingId: string, evidence?: string): Operation {
  const key = operationKey(command);
  const supplier = objectId(command.supplier);
  const payload = command.kind === "credit"
    ? { order: identity(command.order), suborder: command.suborder, evidence }
    : command.kind === "reserve" ? { request: command.request }
    : { request: command.request, admin: identity(command.admin),
        ...(command.reason !== undefined ? { reason: command.reason } : {}) };
  const binding = digest([key, command.kind, command.supplier, command.amount, openingId, payload]);
  return { _id: key, supplier, openingId, amount: command.amount, payload, binding, kind: command.kind, phase: "intent" };
}

function matchOperation(row: Operation | null, expected: Operation): asserts row is Operation {
  requireEvidence(row && row._id === expected._id && row.binding === expected.binding && row.kind === expected.kind &&
    identity(row.supplier) === identity(expected.supplier) && row.amount === expected.amount &&
    row.openingId === expected.openingId && JSON.stringify(row.payload) === JSON.stringify(expected.payload),
    "operation identity conflict");
}

async function insertOnce(store: Store, collection: "transactions" | "settlementoperations", row: Row) {
  try {
    await store.insert(collection, row);
  } catch (error) {
    // A duplicate is only a reason to inspect the winner. Other errors may
    // represent a lost acknowledgement and must leave the intent recoverable.
    if (!(error instanceof Error && "code" in error && error.code === 11000)) throw error;
  }
}

function ledgerId(op: Operation) {
  const key = op.payload.request ? "reserve:" + op.payload.request : op._id;
  return objectId(digest(["settlement-ledger", key]).slice(0, 24));
}
function receiptMatches(receipt: Receipt | undefined, op: Operation): receipt is Receipt {
  return receipt != null && receipt.operation === op._id && money(receipt.revision) && receipt.revision > 0 &&
    money(receipt.balance) && money(receipt.reserve) && receipt.reserve <= receipt.balance;
}
function sameReceipt(a: Receipt | undefined, b: Receipt | undefined) {
  return a && b && a.operation === b.operation && a.revision === b.revision &&
    a.balance === b.balance && a.reserve === b.reserve;
}

function claimPath(parent: Parent, suborder: string) {
  return parent.settlement.claims ? "settlement.claims." + suborder : "settlement.fence";
}

async function claimParent(store: Store, command: Credit, op: Operation, applied: boolean) {
  const { parent, evidence } = await creditEvidence(store, command);
  requireEvidence(op.payload.evidence === evidence, "payment evidence changed");
  const marker = parent.settlement.credited[command.suborder];
  const path = claimPath(parent, command.suborder);
  const fence = parent.settlement.claims?.[command.suborder] ?? parent.settlement.fence;
  if (marker !== undefined) {
    requireEvidence(marker === op._id && fence === op._id &&
      ["ledger", "marked"].includes(op.phase), "credit marker or fence mismatch");
    return;
  }
  if (fence === op._id) return;
  requireEvidence(!applied && op.phase === "intent" && fence === undefined,
    "parent fenced or missing after wallet mutation");
  const claimed = await store.change("orders", {
    _id: parent._id, status: parent.status, stockRestored: false, checkoutAttempt: parent.checkoutAttempt ?? absent,
    "settlement.fulfillment": absent, "settlement.salesProof": parent.settlement.salesProof ?? absent,
    "settlement.worker": absent, "settlement.issuance": parent.settlement.issuance ?? absent,
    "settlement.nonpayment": absent, "payment.issuance": absent, "payment.unpaidProof": absent,
    ...(parent.checkoutAttempt ? { customer: parent.customer, subtotalAmount: parent.subtotalAmount,
      discount: parent.discount ?? null } : {}),
    "settlement.disposition": absent,
    "payment.status": "paid", "payment.method": parent.payment.method,
    "payment.paidAt": parent.payment.paidAt, "payment.retryToken": absent,
    "payment.authority": parent.payment.authority ?? absent,
    "payment.refId": parent.payment.refId ?? absent,
    "settlement.paymentProof": parent.settlement.paymentProof,
    totalAmount: parent.totalAmount,
    "settlement.version": store.version ?? VERSION, "settlement.saleHash": parent.settlement.saleHash,
    ...(parent.settlement.manifestHash !== undefined ? {
      "settlement.manifestHash": parent.settlement.manifestHash,
      "settlement.groups": parent.settlement.groups, items: parent.items,
    } : {}),
    "settlement.fence": absent, [path]: absent, ["settlement.credited." + command.suborder]: absent,
    "refund.refundedAt": null, "refund.refundedBy": null,
  }, { $set: { [path]: op._id } });
  requireEvidence(claimed, "parent claim lost");
}

async function checkReservation(store: Store, op: Operation, wallet: Wallet) {
  const request = op.payload.request!;
  const reserve = await store.read<Operation>("settlementoperations", "reserve:" + request);
  const expected = bind({ kind: "reserve", request, supplier: identity(op.supplier), amount: op.amount }, op.openingId);
  matchOperation(reserve, expected);
  const tx = await store.read<Ledger>("transactions", ledgerId(op));
  requireEvidence(reserve.phase === "complete" && receiptMatches(reserve.result, reserve) &&
    tx && tx.settlementKey === reserve._id && tx.settlementOpening === op.openingId &&
    tx.type === "payout" && identity(tx.supplier) === identity(op.supplier) &&
    tx.amount === -op.amount && tx.status === "pending" && tx.settlementState === "final" &&
    tx.settlementDecision === undefined && tx.settlementReason === undefined &&
    tx.walletRevision === reserve.result.revision &&
    tx.balanceAfter === reserve.result.balance && wallet.settlement.reservations[request] === op.amount,
    "missing exact reservation");
}

async function applyWallet(store: Store, wallet: Wallet, op: Operation) {
  const state = wallet.settlement;
  requireEvidence(!state.receipt, "wallet busy: reconcile active receipt");
  if (state.revision > 0) {
    const last = await store.read<Operation>("settlementoperations", state.lastOperation!);
    requireEvidence(last?.phase === "complete" && last._id !== op._id && last.openingId === op.openingId &&
      identity(last.supplier) === identity(wallet._id) &&
      sameReceipt(last.result, { operation: state.lastOperation!, revision: state.revision,
        balance: wallet.balance, reserve: wallet.pendingReserve }), "unverified wallet head");
  }
  const decision = op.kind === "approve" || op.kind === "reject";
  if (decision) await checkReservation(store, op, wallet);
  else {
    const existing = await store.read<Ledger>("transactions", ledgerId(op));
    requireEvidence(!existing, "ledger already exists without a matching receipt");
  }
  const balanceDelta = op.kind === "credit" ? op.amount : op.kind === "approve" ? -op.amount : 0;
  const reserveDelta = op.kind === "reserve" ? op.amount : decision ? -op.amount : 0;
  const receipt: Receipt = {
    operation: op._id, revision: state.revision + 1,
    balance: wallet.balance + balanceDelta, reserve: wallet.pendingReserve + reserveDelta,
  };
  requireEvidence(receiptMatches(receipt, op), "insufficient funds or unsafe wallet amount");
  const filter: Row = {
    _id: wallet._id, user: wallet.user, isActive: true, balance: wallet.balance,
    pendingReserve: wallet.pendingReserve, "settlement.version": store.version ?? VERSION,
    "settlement.opening.id": op.openingId, "settlement.revision": state.revision,
    "settlement.lastOperation": state.lastOperation ?? absent, "settlement.receipt": absent,
  };
  const update: Change = {
    $inc: { balance: balanceDelta, pendingReserve: reserveDelta, "settlement.revision": 1 },
    $set: { "settlement.receipt": receipt, "settlement.lastOperation": op._id },
  };
  if (op.payload.request) {
    const path = "settlement.reservations." + op.payload.request;
    filter[path] = decision ? op.amount : absent;
    if (decision) update.$unset = { [path]: "" };
    else update.$set![path] = op.amount;
  }
  // The caller read the wallet BEFORE reading the intent. A stale worker
  // therefore cannot apply a completed operation at a newer wallet revision.
  requireEvidence(await store.change("suppliers", filter, update), "wallet claim lost; replay required");
}

function ledgerFilter(op: Operation, result: Receipt) {
  const credit = op.kind === "credit";
  const decision = op.kind === "approve" || op.kind === "reject";
  return {
    _id: ledgerId(op), supplier: op.supplier, settlementOpening: op.openingId,
    settlementKey: decision ? "reserve:" + op.payload.request : op._id,
    type: credit ? "order_credit" : "payout", amount: credit ? op.amount : -op.amount,
    ...(credit ? { relatedOrder: objectId(op.payload.suborder!) } : {}),
    ...(decision ? { settlementDecision: op._id, reviewedBy: objectId(op.payload.admin!),
      ...(op.payload.reason !== undefined ? { settlementReason: op.payload.reason } : {}) } : {}),
    balanceAfter: result.balance, walletRevision: result.revision,
    status: op.kind === "reject" ? "rejected" : op.kind === "reserve" ? "pending" : "approved",
  };
}

async function recordLedger(store: Store, op: Operation, result: Receipt) {
  const fields = ledgerFilter(op, result);
  if (op.kind === "approve" || op.kind === "reject") {
    const { status, _id, ...recorded } = fields;
    const reserve = await store.read<Operation>("settlementoperations", fields.settlementKey);
    requireEvidence(reserve?.phase === "complete" && receiptMatches(reserve.result, reserve),
      "missing reserve operation");
    matchOperation(reserve, bind({ kind: "reserve", request: op.payload.request!,
      supplier: identity(op.supplier), amount: op.amount }, op.openingId));
    const previous = ledgerFilter(reserve, reserve.result);
    requireEvidence(status !== "pending" && _id.equals(previous._id), "invalid decision");
    await store.change("transactions", {
      ...previous, settlementDecision: absent, settlementReason: absent, settlementState: "final",
    }, { $set: { ...recorded, settlementState: "recorded", reviewedAt: new Date() } });
  } else {
    await insertOnce(store, "transactions", {
      ...fields, status: "pending", settlementState: "recorded", createdAt: new Date(),
    });
  }
  await verifyLedger(store, op, result, false);
}

async function verifyLedger(store: Store, op: Operation, result: Receipt, final: boolean) {
  const tx = await store.read<Ledger>("transactions", ledgerId(op));
  const fields: Row = ledgerFilter(op, result);
  requireEvidence(tx && tx.settlementState === (final ? "final" : "recorded") &&
    tx.status === (final ? fields.status : "pending") &&
    tx.settlementReason === op.payload.reason &&
    (op.kind === "approve" || op.kind === "reject" || tx.settlementDecision === undefined) &&
    Object.entries(fields).every(([key, value]) => key === "status" ||
      (value instanceof Types.ObjectId
        ? value.equals((tx as unknown as Row)[key] as Id)
        : (tx as unknown as Row)[key] === value)), "ledger evidence mismatch");
}

async function advance(store: Store, op: Operation, next: Phase, result: Receipt) {
  requireEvidence(await store.change("settlementoperations", {
    _id: op._id, binding: op.binding, phase: op.phase,
  }, { $set: { phase: next, ...(op.phase === "intent" ? { result } : {}) } }),
  "operation advanced concurrently; replay required");
}

async function release(store: Store, op: Operation, result: Receipt) {
  if (op.kind === "credit") {
    const parent = await store.read<Parent>("orders", objectId(op.payload.order!));
    requireEvidence(parent?.settlement?.credited?.[op.payload.suborder!] === op._id, "missing credit marker");
    const path = claimPath(parent, op.payload.suborder!);
    const fence = parent.settlement.claims?.[op.payload.suborder!] ?? parent.settlement.fence;
    if (fence === op._id) {
      requireEvidence(await store.change("orders", {
        _id: parent._id, [path]: op._id,
        ["settlement.credited." + op.payload.suborder]: op._id,
      }, { $unset: { [path]: "" } }), "parent release lost");
    }
  }
  const wallet = await store.read<Wallet>("suppliers", op.supplier);
  walletEvidence(store, wallet);
  if (wallet.settlement.receipt?.operation === op._id) {
    requireEvidence(sameReceipt(wallet.settlement.receipt, result), "receipt mismatch");
    requireEvidence(await store.change("suppliers", {
      _id: op.supplier, "settlement.revision": result.revision,
      "settlement.receipt.operation": op._id, "settlement.receipt.revision": result.revision,
      balance: result.balance, pendingReserve: result.reserve,
    }, { $unset: { "settlement.receipt": "" } }), "receipt release lost");
  }
}

// A thrown write is never compensated. Replay the identical command against
// the durable intent. A busy wallet, lost CAS or inconsistent evidence is a
// hold, not a financial success. No lease can expire a claim.
export async function settle(store: Store, command: Command): Promise<Receipt | null> {
  requireEvidence(["credit", "reserve", "approve", "reject"].includes(command.kind) &&
    money(command.amount) && (command.amount > 0 || command.kind === "credit"), "invalid toman amount");
  const fields = command.kind === "credit" ? ["kind", "supplier", "order", "suborder", "amount"]
    : command.kind === "reserve" ? ["kind", "supplier", "request", "amount"]
    : ["kind", "supplier", "request", "amount", "admin", ...(command.reason !== undefined ? ["reason"] : [])];
  requireEvidence(Object.keys(command).length === fields.length &&
    fields.every(key => Object.hasOwn(command, key)), "unexpected command payload");
  if (command.kind === "approve" || command.kind === "reject") {
    requireEvidence(command.reason === undefined || (present(command.reason) &&
      command.reason.trim() === command.reason), "invalid decision evidence");
    await requireAdmin(store, command.admin);
  }
  const supplier = objectId(command.supplier);
  const wallet = await store.read<Wallet>("suppliers", supplier);
  walletEvidence(store, wallet);
  const evidence = command.kind === "credit" ? (await creditEvidence(store, command)).evidence : undefined;
  if (command.amount === 0) return null;
  const expected = bind(command, wallet.settlement.opening.id, evidence);
  let op = await store.read<Operation>("settlementoperations", expected._id);
  if (!op) {
    if (command.kind === "reserve") {
      requireEvidence(command.amount <= wallet.balance - wallet.pendingReserve, "insufficient available balance");
    }
    if (command.kind === "approve" || command.kind === "reject") {
      await checkReservation(store, expected, wallet);
    }
    await insertOnce(store, "settlementoperations", expected);
    op = await store.read<Operation>("settlementoperations", expected._id);
  }
  matchOperation(op, expected);
  for (let step = 0; step < 7; step++) {
    const current = await store.read<Wallet>("suppliers", supplier);
    walletEvidence(store, current);
    requireEvidence(current.settlement.opening.id === expected.openingId, "checkpoint changed");
    op = await store.read<Operation>("settlementoperations", expected._id);
    matchOperation(op, expected);
    const slot = current.settlement.receipt;
    if (op.phase === "complete") {
      requireEvidence(receiptMatches(op.result, op), "missing final result");
      requireEvidence(op.result.revision <= current.settlement.revision &&
        (op.result.revision !== current.settlement.revision ||
          (current.settlement.lastOperation === op._id && current.balance === op.result.balance &&
            current.pendingReserve === op.result.reserve)), "unverified final wallet revision");
      // A settled payout supersedes its original pending ledger snapshot.
      if (op.kind !== "reserve" || slot?.operation === op._id) {
        await verifyLedger(store, op, op.result, true);
      } else {
        const decision = await store.read<Operation>("settlementoperations", "decision:" + op.payload.request);
        if (decision?.phase === "complete") {
          requireEvidence(receiptMatches(decision.result, decision) &&
            decision.openingId === op.openingId && identity(decision.supplier) === command.supplier &&
            decision.amount === op.amount && decision.payload.request === op.payload.request &&
            (decision.kind === "approve" || decision.kind === "reject"), "unverified payout decision");
          matchOperation(decision, bind({ kind: decision.kind, supplier: command.supplier,
            request: op.payload.request!, amount: op.amount, admin: identity(decision.payload.admin),
            reason: decision.payload.reason }, op.openingId));
          await verifyLedger(store, decision, decision.result, true);
        } else {
          await checkReservation(store, op, current);
        }
      }
      await release(store, op, op.result);
      return op.result;
    }
    if (command.kind === "credit") await claimParent(store, command, op, slot?.operation === op._id);
    if (op.phase === "intent") {
      requireEvidence(op.result === undefined, "ambiguous intent result");
    }
    if (!slot && op.phase === "intent") {
      await applyWallet(store, current, op);
      continue;
    }
    requireEvidence(receiptMatches(slot, op) && slot.revision === current.settlement.revision &&
      slot.balance === current.balance && slot.reserve === current.pendingReserve &&
      current.settlement.lastOperation === op._id, "wallet receipt missing or owned by another operation");
    if (op.phase === "intent") {
      await advance(store, op, "applied", slot);
      continue;
    }
    requireEvidence(sameReceipt(slot, op.result), "operation receipt mismatch");
    if (op.phase === "applied") {
      await recordLedger(store, op, slot);
      await advance(store, op, "ledger", slot);
    } else if (op.phase === "ledger") {
      await verifyLedger(store, op, slot, false);
      if (command.kind === "credit") {
        const path = "settlement.credited." + command.suborder;
        const { parent } = await creditEvidence(store, command);
        const marked = await store.change("orders", {
          _id: parent._id, [claimPath(parent, command.suborder)]: op._id,
          [path]: absent,
        }, { $set: { [path]: op._id } });
        if (!marked) {
          const parent = await store.read<Parent>("orders", objectId(command.order));
          requireEvidence(parent?.settlement?.credited?.[command.suborder] === op._id &&
            (parent.settlement.claims?.[command.suborder] ?? parent.settlement.fence) === op._id, "credit marker missing");
        }
      }
      await advance(store, op, "marked", slot);
    } else {
      requireEvidence(op.phase === "marked", "unknown settlement phase");
      const fields = ledgerFilter(op, slot);
      await store.change("transactions", {
        ...fields, status: "pending", settlementState: "recorded",
      }, { $set: { status: fields.status, settlementState: "final" } });
      await verifyLedger(store, op, slot, true);
      await advance(store, op, "complete", slot);
    }
  }
  throw new SettlementHold("incomplete operation; reconciliation required");
}

type Session = Readonly<{ id: string; role: "supplier" | "admin" }>;
type Fulfillment = "confirmed" | "rejected" | "shipped" | "delivered";
type Request = { request: string; amount: number };
type Review = { request: string; action: "approve" | "reject"; reason: string };

// The session is supplied by the isolated caller, separately from the command.
// No HTTP handler calls this factory. The explicit mode is deliberately not
// derived from an environment variable or an order, supplier or request field.
export function isolatedSettlement(db: mongo.Db, mode: "isolated-test",
  checkout?: { assertScope: () => void; evidence: NonNullable<Store["checkoutEvidence"]> }) {
  requireEvidence(mode === "isolated-test" && process.env.NODE_ENV === "test" &&
    (checkout ? /^it_checkout_[a-z0-9]+$/ : /^it_settlement_[a-z0-9]+$/).test(db.databaseName),
    "isolated settlement test required");
  return settlementService(db, mongoStore(db), checkout);
}

type CheckoutLink = { assertScope: () => void; evidence: NonNullable<Store["checkoutEvidence"]> };
export async function liveSettlement(db: mongo.Db, checkout: CheckoutLink) {
  const { version } = await liveAdmission(db);
  const store = nativeStore(db, version);
  return { store, service: settlementService(db, store, checkout) };
}

function settlementService(db: mongo.Db, store: Store, checkout?: CheckoutLink) {
  if (checkout) {
    checkout.assertScope();
    store.checkoutEvidence = checkout.evidence;
  }

  async function seller(session: Session) {
    checkout?.assertScope();
    requireEvidence(session?.role === "supplier", "seller authentication required");
    const user = await store.read<{ role: string; isActive: boolean; supplier: Id }>("users", objectId(session.id));
    requireEvidence(user?.role === "supplier" && user.isActive === true, "active seller required");
    const wallet = await store.read<Wallet>("suppliers", objectId(identity(user.supplier)));
    walletEvidence(store, wallet);
    if (store.version !== VERSION) await verifyOpening(db, wallet._id, wallet.user, wallet.settlement.version);
    requireEvidence(identity(wallet.user) === session.id && identity(wallet._id) === identity(user.supplier),
      "seller ownership mismatch");
    return wallet;
  }

  async function admin(session: Session) {
    checkout?.assertScope();
    requireEvidence(session?.role === "admin", "admin authentication required");
    await requireAdmin(store, session.id);
  }

  async function activeWallet(id: Id) {
    checkout?.assertScope();
    const wallet = await store.read<Wallet>("suppliers", id);
    walletEvidence(store, wallet);
    if (store.version !== VERSION) await verifyOpening(db, wallet._id, wallet.user, wallet.settlement.version);
    const user = await store.read<{ role: string; isActive: boolean; supplier: Id }>("users", wallet.user);
    requireEvidence(user?.role === "supplier" && user.isActive === true && identity(user.supplier) === identity(id),
      "seller ownership mismatch");
    return wallet;
  }

  async function credit(parent: Parent, group: Group) {
    const receipt = await settle(store, {
      kind: "credit", order: identity(parent._id), suborder: identity(group._id),
      supplier: identity(group.supplier), amount: group.amountOwed,
    });
    return receipt ? { state: "credited" as const, receipt } : { state: "no-payable" as const };
  }

  async function releaseFulfillment(parent: Parent, group: Group, next: Fulfillment) {
    const suborder = identity(group._id);
    const fulfillment = "fulfill:" + suborder + ":" + next;
    const saved = await readSale(store, identity(parent._id), true, fulfillment);
    requireEvidence(saved.parent.settlement.fulfillment === fulfillment &&
      saved.groups.some(row => identity(row._id) === suborder && identity(row.supplier) === identity(group.supplier) &&
        row.status === next && (next !== "delivered" || row.deliveredAt instanceof Date && Number.isFinite(row.deliveredAt.getTime()))),
    "unconfirmed fulfillment");
    requireEvidence(await store.change("orders", {
      _id: parent._id, checkoutAttempt: parent.checkoutAttempt, "settlement.fulfillment": fulfillment,
      "settlement.saleHash": parent.settlement.saleHash, "settlement.fence": absent, "settlement.disposition": absent,
      "settlement.paymentProof": parent.settlement.paymentProof ?? absent,
      "settlement.salesProof": parent.settlement.salesProof ?? absent, "payment.status": parent.payment.status,
      stockRestored: false, "refund.refundedAt": null, "refund.refundedBy": null,
    }, { $unset: { "settlement.fulfillment": "" } }), "fulfillment release lost");
  }

  async function transition(session: Session, suborder: string, next: Fulfillment) {
    const wallet = await seller(session);
    const group = await store.read<Group>("supplierorders", objectId(suborder));
    requireEvidence(group && identity(group.supplier) === identity(wallet._id), "seller order unavailable");
    requireEvidence(["confirmed", "rejected", "shipped", "delivered"].includes(next), "invalid fulfillment");
    const fulfillment = "fulfill:" + suborder + ":" + next;
    const { parent, groups } = await readSale(store, identity(group.order), true, fulfillment);
    const current = groups.find(row => identity(row._id) === suborder);
    requireEvidence(current && identity(current.supplier) === identity(wallet._id) &&
      current.isPaidOut === false && parent.stockRestored === false &&
      !parent.refund?.refundedAt && !parent.refund?.refundedBy && parent.status !== "cancelled",
    "fulfillment on hold");
    const pending = parent.payment.status === "pending";
    if (pending) {
      requireEvidence(parent.status === "pending_payment" && parent.payment.retryToken === undefined &&
        parent.payment.paidAt === null && parent.payment.refId === "" &&
        parent.settlement.paymentProof === undefined && parent.settlement.fence === undefined &&
        Object.keys(parent.settlement.claims!).length === 0 &&
        Object.keys(parent.settlement.credited).length === 0, "uncertain payment");
    } else {
      await paymentEvidence(store, parent);
    }
    // Delivery is the durable trigger. An exact callback replay resumes the
    // same credit even if the process died before creating its intent.
    const replay = current.status === next && (next === "delivered" || parent.settlement.fulfillment === fulfillment);
    if (!replay) {
      const previous = { confirmed: "pending", rejected: "pending", shipped: "confirmed", delivered: "shipped" };
      requireEvidence(Object.hasOwn(previous, next) && current.status === previous[next] &&
        current.deliveredAt === null && parent.settlement.fence === undefined &&
        parent.settlement.claims?.[suborder] === undefined &&
        parent.settlement.credited[suborder] === undefined, "invalid fulfillment transition");
      const dates = { confirmed: "confirmedAt", shipped: "shippedAt", delivered: "deliveredAt" };
      const update: Row = { status: next };
      if (next !== "rejected") update[dates[next]] = new Date();
      if (parent.checkoutAttempt && !parent.settlement.fulfillment) {
        requireEvidence(await store.change("orders", {
          _id: parent._id, checkoutAttempt: parent.checkoutAttempt, status: parent.status, stockRestored: false,
          "settlement.saleHash": parent.settlement.saleHash, "settlement.manifestHash": parent.settlement.manifestHash,
          "settlement.fence": absent, "settlement.fulfillment": absent, "settlement.disposition": absent,
          "settlement.salesProof": parent.settlement.salesProof ?? absent,
          "settlement.paymentProof": parent.settlement.paymentProof ?? absent,
          "payment.status": parent.payment.status, "payment.method": parent.payment.method,
          "payment.authority": parent.payment.authority, "payment.retryToken": absent,
          "payment.refId": parent.payment.refId, "payment.paidAt": parent.payment.paidAt,
          "payment.issuance": absent, "payment.unpaidProof": absent, "settlement.nonpayment": absent,
          "settlement.worker": absent, "settlement.issuance": parent.settlement.issuance ?? absent,
          customer: parent.customer, items: parent.items, totalAmount: parent.totalAmount,
          subtotalAmount: parent.subtotalAmount, discount: parent.discount ?? null,
          "refund.refundedAt": null, "refund.refundedBy": null,
          ["settlement.claims." + suborder]: absent, ["settlement.credited." + suborder]: absent,
        }, { $set: { "settlement.fulfillment": fulfillment } }), "parent fulfillment claim lost");
      }
      const changed = await store.change("supplierorders", {
        _id: current._id, order: parent._id, supplier: wallet._id, status: previous[next],
        settlementVersion: store.version ?? VERSION, settlementManifest: parent.settlement.manifestHash,
        amountOwed: current.amountOwed, items: current.items, isPaidOut: false, deliveredAt: null,
      }, { $set: update });
      requireEvidence(changed, "fulfillment claim lost");
    }
    if (parent.checkoutAttempt && (!replay || parent.settlement.fulfillment === fulfillment)) {
      await releaseFulfillment(parent, current, next);
    }
    if (next !== "delivered") return { state: next };
    if (pending) {
      // Re-read after the delivery CAS. If payment arrived concurrently, its
      // callback may already have scanned the groups before delivery.
      const latest = (await readSale(store, identity(parent._id), true)).parent;
      if (latest.payment.status === "pending" && latest.status === "pending_payment" &&
          latest.payment.retryToken === undefined && !latest.settlement.paymentProof &&
          Object.keys(latest.settlement.claims!).length === 0 && !Object.keys(latest.settlement.credited).length &&
          !latest.refund?.refundedAt && !latest.refund?.refundedBy && !latest.stockRestored) {
        return { state: "awaiting-payment" as const };
      }
    }
    return credit(parent, current);
  }

  // The trusted worker needs only the order ID. The persisted proof is the
  // authority for recovery, including after a lost payment acknowledgement.
  async function recoverPaid(order: string) {
    checkout?.assertScope();
    // A worker can stop after the delivery CAS but before clearing its parent
    // claim. Only a persisted matching delivery may be finished by dispatch.
    if (store.checkoutEvidence) {
      const current = await store.read<Parent>("orders", objectId(order));
      const fence = current?.settlement?.fulfillment;
      if (fence !== undefined) {
        const suborder = /^fulfill:([a-f0-9]{24}):delivered$/.exec(fence)?.[1];
        requireEvidence(suborder, "unresolved fulfillment");
        const { parent, groups } = await readSale(store, order, true, fence);
        await paymentEvidence(store, parent);
        const delivered = groups.find(group => identity(group._id) === suborder);
        requireEvidence(delivered?.status === "delivered" && delivered.isPaidOut === false, "delivery unconfirmed");
        await activeWallet(delivered.supplier);
        await releaseFulfillment(parent, delivered, "delivered");
      }
    }
    const { parent, groups } = await readSale(store, order, true);
    await paymentEvidence(store, parent);
    // Checkout caps the cart at 100 lines. Reject a larger manifest up
    // front instead of silently abandoning the remaining groups.
    requireEvidence(groups.length <= 100, "dispatch limit exceeded; reconciliation required");
    const results = [];
    for (const group of groups) {
      if (group.status !== "delivered") continue;
      try {
        await activeWallet(group.supplier);
        results.push(await credit(parent, group));
      } catch {
        // A write may have committed. Keep its evidence and continue with
        // other sellers. Never retry a delta or report a credit on uncertainty.
        results.push({ state: "held" as const, suborder: identity(group._id),
          reason: "seller reconciliation required" });
      }
    }
    return results;
  }

  async function onPaid(session: Session, order: string) {
    await admin(session);
    return recoverPaid(order);
  }

  // The client must retain one globally unique 24-hex key for the lifetime
  // of a request. The core binds it to the seller, opening and exact amount.
  async function requestPayout(session: Session, input: Request, expectedSupplier?: string) {
    const wallet = await seller(session);
    if (store.version !== VERSION) requireEvidence(identity(wallet._id) === expectedSupplier, "supplier mismatch");
    requireEvidence(Object.keys(input).length === 2 && Object.hasOwn(input, "request") &&
      Object.hasOwn(input, "amount") && typeof input.request === "string" && idPattern.test(input.request) &&
      money(input.amount) && input.amount > 0, "invalid payout request");
    const command: Payout = { kind: "reserve", request: input.request, amount: input.amount,
      supplier: identity(wallet._id) };
    const receipt = await settle(store, command);
    const decision = await store.read<Operation>("settlementoperations", "decision:" + input.request);
    if (decision) {
      requireEvidence(decision.phase === "complete" && receiptMatches(decision.result, decision) &&
        (decision.kind === "approve" || decision.kind === "reject") && present(decision.payload.reason),
      "decision pending reconciliation");
      matchOperation(decision, bind({ kind: decision.kind, supplier: command.supplier,
        request: input.request, amount: input.amount, admin: identity(decision.payload.admin),
        reason: decision.payload.reason }, wallet.settlement.opening.id));
      await verifyLedger(store, decision, decision.result, true);
      const current = await activeWallet(wallet._id);
      requireEvidence(current.settlement.opening.id === decision.openingId &&
        current.settlement.revision >= decision.result.revision &&
        current.settlement.reservations[input.request] === undefined &&
        current.settlement.receipt?.operation !== decision._id, "decision pending reconciliation");
      return { state: decision.kind === "approve" ? "debited" : "rejected", receipt: decision.result };
    }
    return { state: "pending", receipt };
  }

  async function decidePayout(session: Session, input: Review, transactionId?: string) {
    await admin(session);
    requireEvidence(Object.keys(input).length === 3 && Object.hasOwn(input, "request") &&
      Object.hasOwn(input, "action") && Object.hasOwn(input, "reason") &&
      typeof input.request === "string" && idPattern.test(input.request) &&
      (input.action === "approve" || input.action === "reject") && present(input.reason) &&
      input.reason.trim() === input.reason, "invalid payout decision");
    const reserve = await store.read<Operation>("settlementoperations", "reserve:" + input.request);
    requireEvidence(reserve?.phase === "complete" && reserve.kind === "reserve" &&
      reserve.payload.request === input.request, "missing payout request");
    if (store.version !== VERSION) {
      requireEvidence(transactionId === String(ledgerId(reserve)), "payout identity mismatch");
      if (input.action === "approve") await verifyDestination(db, String(reserve.supplier));
    }
    const wallet = await activeWallet(reserve.supplier);
    matchOperation(reserve, bind({ kind: "reserve", supplier: identity(wallet._id),
      request: input.request, amount: reserve.amount }, wallet.settlement.opening.id));
    const receipt = await settle(store, { kind: input.action, request: input.request,
      supplier: identity(wallet._id), amount: reserve.amount, admin: session.id, reason: input.reason });
    // A debit is internal accounting only. There is no bank transfer here.
    return { state: input.action === "approve" ? "debited" : "rejected", receipt };
  }

  // Review the full bounded ledger. A clean result never authorizes migration or a bank transfer.
  async function dryRun(supplier: string, opening: { id: string; balance: number }) {
    const held = { state: "held" as const, supplier, reason: "wallet or ledger reconciliation required" };
    try {
      const wallet = await activeWallet(objectId(supplier));
      const state = wallet.settlement;
      requireEvidence(opening.id === state.opening.id && opening.balance === state.opening.balance &&
        !state.receipt && state.revision <= 500, "unverified opening or active receipt");
      const query = { supplier: wallet._id };
      const ops = await db.collection<Operation>("settlementoperations").find(query, { readPreference: "primary", maxTimeMS: 1500 }).limit(501).toArray();
      const entries = await db.collection<Ledger>("transactions").find(query, { readPreference: "primary", maxTimeMS: 1500 }).limit(501).toArray();
      requireEvidence(ops.length === state.revision && entries.length <= 500, "incomplete history");
      const pending = new Map<string, number>();
      const ledger = new Map<string, Operation>();
      let balance = opening.balance;
      let reserve = 0;
      ops.sort((a, b) => (a.result?.revision ?? 0) - (b.result?.revision ?? 0));
      for (const [index, op] of ops.entries()) {
        requireEvidence(op.phase === "complete" && money(op.amount) && op.amount > 0 &&
          receiptMatches(op.result, op) &&
          op.result.revision === index + 1, "unresolved operation");
        const request = op.payload.request!;
        if (op.kind === "credit") {
          const command: Credit = { kind: "credit", supplier, amount: op.amount,
            order: op.payload.order!, suborder: op.payload.suborder! };
          const { parent, evidence } = await creditEvidence(store, command);
          requireEvidence(parent.settlement.claims && !parent.settlement.claims[command.suborder] &&
            parent.settlement.credited[command.suborder] === op._id, "unconfirmed parent credit");
          matchOperation(op, bind(command, opening.id, evidence));
          balance += op.amount;
        } else if (op.kind === "reserve") {
          matchOperation(op, bind({ kind: "reserve", supplier, request, amount: op.amount }, opening.id));
          requireEvidence(!pending.has(request), "duplicate reserve");
          pending.set(request, op.amount);
          reserve += op.amount;
        } else {
          requireEvidence((op.kind === "approve" || op.kind === "reject") &&
            typeof op.payload.reason === "string" && present(op.payload.reason) &&
            op.payload.reason.trim() === op.payload.reason &&
            pending.get(request) === op.amount, "unmatched payout decision");
          matchOperation(op, bind({ kind: op.kind, supplier, request, amount: op.amount,
            admin: identity(op.payload.admin), reason: op.payload.reason }, opening.id));
          pending.delete(request);
          reserve -= op.amount;
          if (op.kind === "approve") balance -= op.amount;
        }
        requireEvidence(op.result.balance === balance && op.result.reserve === reserve, "receipt mismatch");
        ledger.set(String(ledgerId(op)), op);
      }
      requireEvidence(entries.length === ledger.size && entries.every(entry => ledger.has(String(entry._id))) &&
        balance === wallet.balance && reserve === wallet.pendingReserve &&
        pending.size === Object.keys(state.reservations).length &&
        [...pending].every(([key, amount]) => state.reservations[key] === amount) &&
        ops.at(-1)?._id === state.lastOperation, "wallet history conflict");
      for (const op of ledger.values()) await verifyLedger(store, op, op.result!, true);
      const latest = await activeWallet(wallet._id);
      requireEvidence(JSON.stringify(latest) === JSON.stringify(wallet), "wallet changed during review");
      return { state: "verified" as const, openingBasis: "caller-supplied" as const,
        supplier, revision: state.revision, balance, reserve,
        available: balance - reserve, pending: pending.size };
    } catch {
      return held;
    }
  }

  async function walletView(session: Session) {
    const wallet = await seller(session);
    const result = await dryRun(identity(wallet._id), wallet.settlement.opening);
    requireEvidence(result.state === "verified", "wallet pending reconciliation");
    const rows = await db.collection<Ledger>("transactions").find({ supplier: wallet._id },
      { readPreference: "primary", maxTimeMS: 1500 }).sort({ walletRevision: -1 }).limit(501).toArray();
    const current = await activeWallet(wallet._id);
    requireEvidence(rows.length <= 500 && current.settlement.revision === result.revision &&
      !current.settlement.receipt && current.balance === result.balance && current.pendingReserve === result.reserve,
      "wallet changed during review");
    return { supplierId: identity(wallet._id), balance: result.balance, pendingReserve: result.reserve,
      availableBalance: result.available, pendingPayouts: result.pending,
      totalPaidOut: -rows.filter(tx => tx.type === "payout" && tx.status === "approved").reduce((n, tx) => n + tx.amount, 0),
      totalEarnings: rows.filter(tx => tx.type === "order_credit").reduce((n, tx) => n + tx.amount, 0),
      recentTransactions: rows.slice(0, 50).map(tx => ({ _id: String(tx._id), amount: tx.amount, type: tx.type,
        status: tx.status, balanceAfter: tx.balanceAfter, createdAt: tx.createdAt })) };
  }

  async function payoutQueue(session: Session, status: string | null) {
    await admin(session);
    requireEvidence(store.version !== VERSION && (!status || ["pending", "approved", "rejected"].includes(status)),
      "invalid queue");
    const rows = await db.collection<Ledger>("transactions").find({
      type: "payout", settlementState: "final", ...(status ? { status } : {}),
    }, { readPreference: "primary", maxTimeMS: 1500 }).sort({ createdAt: -1 }).limit(201).toArray();
    requireEvidence(rows.length <= 200, "queue requires reconciliation");
    const result = [];
    for (const tx of rows) {
      const wallet = await activeWallet(tx.supplier);
      const op = await store.read<Operation>("settlementoperations", tx.settlementDecision ?? tx.settlementKey);
      requireEvidence(op?.phase === "complete" && receiptMatches(op.result, op) &&
        op.openingId === wallet.settlement.opening.id && !wallet.settlement.receipt &&
        String(ledgerId(op)) === String(tx._id), "unconfirmed payout");
      await verifyLedger(store, op, op.result, true);
      const profile = await db.collection("suppliers").findOne({ _id: wallet._id, user: wallet.user,
        "settlement.version": store.version, "settlement.revision": wallet.settlement.revision },
        { projection: { businessName: 1, bankAccount: 1 }, maxTimeMS: 1500, readPreference: "primary" });
      requireEvidence(profile, "missing profile");
      result.push({ _id: String(tx._id), type: tx.type, amount: tx.amount, status: tx.status,
        createdAt: tx.createdAt, balanceAfter: tx.balanceAfter, bankTransfer: "unverified",
        supplier: { _id: String(wallet._id), businessName: profile.businessName, bankAccount: await verifyDestination(db, String(wallet._id)),
          balance: wallet.balance, pendingReserve: wallet.pendingReserve } });
    }
    return result;
  }

  return { transition, onPaid, recoverPaid, requestPayout, decidePayout, dryRun, walletView, payoutQueue };
}
