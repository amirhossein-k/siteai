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
  return {
    async read<T>(collection: Collection, id: string | Id) {
      return await db.collection(collection).findOne({ _id: id } as mongo.Filter<mongo.Document>) as T | null;
    },
    async groups(order) {
      return db.collection<Group>("supplierorders").find({ order }).limit(501).toArray();
    },
    async insert(collection, row) {
      await db.collection(collection).insertOne(row, durable);
    },
    async change(collection, filter, update) {
      const result = await db.collection(collection).updateOne(filter, update, durable);
      return result.matchedCount === 1;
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
  _id: Id; items: SaleLine[]; totalAmount: number; status: string; stockRestored: boolean;
  refund?: { refundedAt?: Date | null; refundedBy?: Id | null };
  payment: { status: string; method: string; paidAt: Date; authority?: string; refId?: string; retryToken?: string };
  settlement: {
    version: string; saleHash: string; groups: string[]; fence?: string;
    manifestHash?: string;
    credited: Record<string, string>;
    paymentProof: { amount: number; reference: string; authority?: string; admin?: Id; role?: string; paidAt?: Date };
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
type Decision = { kind: "approve" | "reject"; supplier: string; request: string; amount: number; admin: string };
export type Command = Credit | Payout | Decision;
type Phase = "intent" | "applied" | "ledger" | "marked" | "complete";
type Operation = {
  _id: string; kind: Command["kind"]; supplier: Id; amount: number; openingId: string;
  payload: { order?: string; suborder?: string; request?: string; admin?: string; evidence?: string };
  binding: string; phase: Phase; result?: Receipt;
};
type Ledger = {
  _id: Id; supplier: Id; amount: number; type: string; relatedOrder?: Id;
  settlementKey: string; settlementOpening: string; settlementDecision?: string;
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
export function sealSale(order: Pick<Parent, "_id" | "items" | "totalAmount">, groups: Group[]) {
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
    requireEvidence(group.settlementVersion === VERSION && identity(group.order) === identity(order._id) &&
      items && Array.isArray(group.items) && group.items.length === items.length, "incomplete seller group");
    const actual = group.items.map(line => JSON.stringify(lineKey(line))).sort();
    const total = group.items.reduce((sum, line) => sum + line.quantity * line.supplierPrice, 0);
    requireEvidence(JSON.stringify(actual) === JSON.stringify(items.sort()) &&
      money(total) && total === group.amountOwed, "seller snapshot mismatch");
    sellers.delete(seller);
    return [identity(group._id), seller, total];
  }).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  requireEvidence(!sellers.size && new Set(ids.map(row => row[0])).size === ids.length, "incomplete sale");
  return { groups: ids.map(row => String(row[0])), saleHash: digest([identity(order._id), order.totalAmount, lines, ids]) };
}

async function requireAdmin(store: Store, id: string) {
  const admin = await store.read<{ role: string; isActive: boolean }>("users", objectId(id));
  requireEvidence(admin?.role === "admin" && admin.isActive === true, "admin authorization required");
}

async function paymentEvidence(store: Store, parent: Parent) {
  const payment = parent.payment;
  const proof = parent.settlement.paymentProof;
  requireEvidence(["processing", "confirmed", "shipped", "delivered"].includes(parent.status) &&
    parent.stockRestored === false && !parent.refund?.refundedAt && !parent.refund?.refundedBy &&
    payment?.status === "paid" && payment.retryToken === undefined &&
    payment.paidAt instanceof Date && Number.isFinite(payment.paidAt.getTime()) &&
    proof && proof.amount === parent.totalAmount && present(proof.reference), "payment not confirmed");
  if (parent.settlement.manifestHash !== undefined) {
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
  return digest([payment.method, payment.paidAt, payment.authority, proof.amount, proof.reference,
    proof.role, proof.admin]);
}

async function creditEvidence(store: Store, command: Credit) {
  const parent = await store.read<Parent>("orders", objectId(command.order));
  requireEvidence(parent?.settlement?.version === VERSION && parent.settlement.credited &&
    Object.getPrototypeOf(parent.settlement.credited) === Object.prototype, "missing order opt-in");
  const groups = await store.groups(parent._id);
  const seal = sealSale(parent, groups);
  if (parent.settlement.manifestHash !== undefined || groups.some(group => group.settlementManifest !== undefined) ||
      parent.items.some(line => line.fifoConsumedCost !== undefined) ||
      parent.settlement.paymentProof?.paidAt !== undefined || parent.settlement.paymentProof?.authority !== undefined) {
    requireEvidence(parent.settlement.manifestHash === seal.saleHash &&
      groups.every(group => group.settlementManifest === seal.saleHash) &&
      parent.items.every(line => money(line.price!) && (line.saleSourcing === "purchased"
        ? money(line.fifoConsumedCost!) : line.fifoConsumedCost === undefined)), "incomplete sale evidence");
  }
  requireEvidence(seal.saleHash === parent.settlement.saleHash &&
    JSON.stringify(seal.groups) === JSON.stringify(parent.settlement.groups), "sale seal mismatch");
  requireEvidence(Object.entries(parent.settlement.credited).every(([id, key]) =>
    seal.groups.includes(id) && key === "credit:" + id), "invalid credit markers");
  const group = groups.find(row => identity(row._id) === command.suborder);
  requireEvidence(group && identity(group.supplier) === command.supplier &&
    group.status === "delivered" && group.deliveredAt instanceof Date &&
    Number.isFinite(group.deliveredAt.getTime()) && group.isPaidOut === false &&
    group.amountOwed === command.amount, "suborder ineligible");
  return { parent, evidence: digest([seal.saleHash, await paymentEvidence(store, parent), group.deliveredAt]) };
}

// Future cancellation/refund must include this filter in the SAME parent CAS
// as its status change. A credited order is permanently excluded from it.
export function cancellationFence(order: string) {
  return { _id: objectId(order), "settlement.version": VERSION,
    "settlement.fence": absent, "settlement.credited": {} };
}

function walletEvidence(wallet: Wallet | null): asserts wallet is Wallet {
  const state = wallet?.settlement;
  const opening = state?.opening;
  requireEvidence(wallet && wallet.isActive === true && identity(wallet.user) &&
    state?.version === VERSION && opening && present(opening.id) && money(opening.balance) &&
    opening.reserve === 0 && opening.revision === 0 && money(state.revision) &&
    money(wallet.balance) && money(wallet.pendingReserve) && wallet.pendingReserve <= wallet.balance &&
    state.reservations && Object.getPrototypeOf(state.reservations) === Object.prototype,
    "invalid wallet checkpoint");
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
    : { request: command.request, admin: identity(command.admin) };
  const binding = digest([key, command.kind, command.supplier, command.amount, openingId, payload]);
  return { _id: key, supplier, openingId, amount: command.amount, payload, binding, kind: command.kind, phase: "intent" };
}

function matchOperation(row: Operation | null, expected: Operation): asserts row is Operation {
  requireEvidence(row && row.binding === expected.binding && row.kind === expected.kind &&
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

async function claimParent(store: Store, command: Credit, op: Operation, applied: boolean) {
  const { parent, evidence } = await creditEvidence(store, command);
  requireEvidence(op.payload.evidence === evidence, "payment evidence changed");
  const marker = parent.settlement.credited[command.suborder];
  if (marker !== undefined) {
    requireEvidence(marker === op._id && parent.settlement.fence === op._id &&
      ["ledger", "marked"].includes(op.phase), "credit marker or fence mismatch");
    return;
  }
  if (parent.settlement.fence === op._id) return;
  requireEvidence(!applied && op.phase === "intent" && parent.settlement.fence === undefined,
    "parent fenced or missing after wallet mutation");
  const claimed = await store.change("orders", {
    _id: parent._id, status: parent.status, stockRestored: false,
    "payment.status": "paid", "payment.method": parent.payment.method,
    "payment.paidAt": parent.payment.paidAt, "payment.retryToken": absent,
    "payment.authority": parent.payment.authority ?? absent,
    "payment.refId": parent.payment.refId ?? absent,
    "settlement.paymentProof": parent.settlement.paymentProof,
    totalAmount: parent.totalAmount,
    "settlement.version": VERSION, "settlement.saleHash": parent.settlement.saleHash,
    ...(parent.settlement.manifestHash !== undefined ? {
      "settlement.manifestHash": parent.settlement.manifestHash,
      "settlement.groups": parent.settlement.groups, items: parent.items,
    } : {}),
    "settlement.fence": absent, ["settlement.credited." + command.suborder]: absent,
    "refund.refundedAt": null, "refund.refundedBy": null,
  }, { $set: { "settlement.fence": op._id } });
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
    tx.settlementDecision === undefined && tx.walletRevision === reserve.result.revision &&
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
    pendingReserve: wallet.pendingReserve, "settlement.version": VERSION,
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
    ...(decision ? { settlementDecision: op._id, reviewedBy: objectId(op.payload.admin!) } : {}),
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
    const previous = ledgerFilter(reserve, reserve.result);
    requireEvidence(status !== "pending" && _id.equals(previous._id), "invalid decision");
    await store.change("transactions", {
      ...previous, settlementDecision: absent, settlementState: "final",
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
    if (parent.settlement.fence === op._id) {
      requireEvidence(await store.change("orders", {
        _id: parent._id, "settlement.fence": op._id,
        ["settlement.credited." + op.payload.suborder]: op._id,
      }, { $unset: { "settlement.fence": "" } }), "parent release lost");
    }
  }
  const wallet = await store.read<Wallet>("suppliers", op.supplier);
  walletEvidence(wallet);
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
    : ["kind", "supplier", "request", "amount", "admin"];
  requireEvidence(Object.keys(command).length === fields.length &&
    fields.every(key => Object.hasOwn(command, key)), "unexpected command payload");
  if (command.kind === "approve" || command.kind === "reject") {
    await requireAdmin(store, command.admin);
  }
  const supplier = objectId(command.supplier);
  const wallet = await store.read<Wallet>("suppliers", supplier);
  walletEvidence(wallet);
  const evidence = command.kind === "credit" ? (await creditEvidence(store, command)).evidence : undefined;
  if (command.amount === 0) return null;
  const expected = bind(command, wallet.settlement.opening.id, evidence);
  let op = await store.read<Operation>("settlementoperations", expected._id);
  if (!op) {
    if (command.kind === "approve" || command.kind === "reject") {
      await checkReservation(store, expected, wallet);
    }
    await insertOnce(store, "settlementoperations", expected);
    op = await store.read<Operation>("settlementoperations", expected._id);
  }
  matchOperation(op, expected);
  for (let step = 0; step < 7; step++) {
    const current = await store.read<Wallet>("suppliers", supplier);
    walletEvidence(current);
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
            ["approve", "reject"].includes(decision.kind), "unverified payout decision");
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
        const marked = await store.change("orders", {
          _id: objectId(command.order), "settlement.fence": op._id, [path]: absent,
        }, { $set: { [path]: op._id } });
        if (!marked) {
          const parent = await store.read<Parent>("orders", objectId(command.order));
          requireEvidence(parent?.settlement?.credited?.[command.suborder] === op._id &&
            parent.settlement.fence === op._id, "credit marker missing");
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
