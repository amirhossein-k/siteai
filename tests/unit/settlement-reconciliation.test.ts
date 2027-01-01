import { beforeEach, describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";
import { NextRequest } from "next/server";
import { GET } from "@/app/api/admin/settlement/reconciliation/route";
import { reconcileWallet } from "@/lib/settlement-reconciliation";
import { inspectCutover, liveSettlementAdapter } from "@/lib/settlement-cutover";
import { generateKeyPairSync, sign } from "node:crypto";
import type { mongo } from "mongoose";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(), admin: vi.fn(), connect: vi.fn(), control: vi.fn(), collection: vi.fn(),
  write: vi.fn(), find: vi.fn(),
}));
vi.mock("@/lib/auth-utils", () => ({ requireRoleOrError: mocks.auth }));
vi.mock("@/lib/dbConnect", () => ({ dbConnect: mocks.connect }));
vi.mock("@/models/User", () => ({ default: { exists: mocks.admin } }));
vi.mock("@/lib/settlement-control", () => ({ settlementControl: mocks.control }));

const now = new Date("2025-01-01T00:00:00.000Z");
const supplier = new Types.ObjectId();
const user = new Types.ObjectId();
const order = new Types.ObjectId();
const group = new Types.ObjectId();
const admin = new Types.ObjectId();
const line = { product: new Types.ObjectId(), variantId: null, quantity: 2, supplierPrice: 10 };
const base = { updatedAt: now, createdAt: now };
const credit = { ...base, _id: new Types.ObjectId(), supplier, type: "order_credit", amount: 20,
  balanceAfter: 120, relatedOrder: group, status: "pending" };
const payout = { ...base, _id: new Types.ObjectId(), supplier, type: "payout", amount: -40,
  balanceAfter: 120, status: "pending" };
function fixture() {
  return {
    wallet: { ...base, _id: supplier, user, isActive: true, balance: 120, pendingReserve: 40 },
    users: [{ ...base, _id: user, supplier, isActive: true, role: "supplier" }],
    parents: [{ ...base, _id: order, status: "processing", stockRestored: false, totalAmount: 50,
      payment: { status: "paid", method: "zarinpal", authority: "PRIVATE", paidAt: now, refId: "123" },
      items: [{ ...line, supplier, saleSourcing: "consignment", fifoUnitCost: null, price: 25 }] }],
    groups: [{ ...base, _id: group, supplier, order, items: [line], amountOwed: 20,
      status: "delivered", deliveredAt: now, isPaidOut: false }],
    ledger: [credit, payout], operations: [], duplicates: [{ ...base, _id: order, payment: { refId: "123" } }],
    incomplete: false, next: null,
  };
}
const request = (query = "") => GET(new NextRequest("http://localhost/api/admin/settlement/reconciliation" + query));
function database(data = fixture()) {
  const rows: Record<string, unknown[]> = {
    suppliers: [data.wallet], users: data.users, orders: data.parents, supplierorders: data.groups,
    transactions: data.ledger, settlementoperations: data.operations,
    checkoutattempts: [], checkouteffects: [], products: [], coupons: [], couponusages: [],
  };
  mocks.collection.mockImplementation((name: string) => ({
    find: (filter: object, options: object) => {
      mocks.find(name, filter, options);
      return { sort: () => ({ limit: (n: number) => ({
        toArray: async () => (name === "orders" && "payment.refId" in filter ? data.duplicates : rows[name])
          .slice(0, n).map(row => ({ ...row as object })),
      }) }) };
    },
    updateOne: mocks.write, insertOne: mocks.write, deleteOne: mocks.write, bulkWrite: mocks.write,
  }));
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue({ token: { id: String(admin) } });
  mocks.admin.mockResolvedValue({ _id: admin });
  mocks.connect.mockResolvedValue({ connection: { db: { collection: mocks.collection } } });
  mocks.control.mockResolvedValue({ state: "frozen", epoch: "test" });
  database();
});

describe("financial preflight", () => {
  function summaryData() {
    const data = fixture();
    const customer = new Types.ObjectId();
    data.users.push({ ...base, _id: customer, supplier: new Types.ObjectId(), isActive: true, role: "customer" });
    Reflect.deleteProperty(data.users[1], "supplier");
    Object.assign(data.parents[0], { customer });
    return data;
  }

  it("reports only aggregate evidence and never certifies an opening or a transfer", async () => {
    database(summaryData());
    const body = await (await request("?summary=1")).json();
    expect(body).toMatchObject({ status: "held", opening: "unverified", bankTransfer: "unverified",
      counts: { wallets: 1, nonzeroBalance: 1, nonzeroReserve: 1, transactions: 2, pending: 1, orders: 1 },
      totals: { balance: 120, reserve: 40, pending: 40, candidatePayable: 20 },
      discrepancies: ["opening_unverified"] });
    expect(JSON.stringify(body)).not.toContain("PRIVATE");
    expect(JSON.stringify(body)).not.toContain(String(supplier));
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("separates zero-cost purchases, mock payments, orphans and interrupted decisions", async () => {
    const data = summaryData();
    const parent = data.parents[0];
    parent.payment.authority = "E2E_MOCK_" + order;
    parent.items.push({ ...parent.items[0], product: new Types.ObjectId() });
    Object.assign(parent.items[1], { saleSourcing: "purchased", fifoUnitCost: 0, fifoConsumedCost: 0 });
    data.ledger.push({ ...credit, _id: new Types.ObjectId(), supplier: new Types.ObjectId() });
    data.ledger[1] = { ...payout };
    Object.assign(data.ledger[1], { legacyPayoutDecision: "approve" });
    database(data);
    const body = await (await request("?summary=1")).json();
    expect(body).toMatchObject({ counts: { purchasedLines: 1, mockOrders: 1, mockGroups: 1 },
      orphaned: { ledger: 1 }, held: { payoutClaims: 1 },
      totals: { purchasedCost: 0, mockOrderAmount: 50, candidatePayable: null } });
    expect(body.discrepancies).toContain("outstanding_operation");
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("holds uncertain payment and refuses partial totals or a changed epoch", async () => {
    const data = summaryData();
    data.parents[0].payment.status = "pending";
    database(data);
    expect(await (await request("?summary=1")).json()).toMatchObject({ counts: { unknownPayments: 1 },
      totals: { candidatePayable: null } });
    mocks.control.mockResolvedValueOnce({ state: "frozen", epoch: "test" }).mockResolvedValueOnce({ state: "frozen", epoch: "new" });
    expect(await (await request("?summary=1")).json()).toEqual({ status: "incomplete", reason: "concurrent_change" });
    data.ledger = Array.from({ length: 501 }, () => credit);
    database(data);
    expect(await (await request("?summary=1")).json()).toEqual({ status: "incomplete", reason: "coverage_or_cutoff" });
  });

  it("refuses a summary outside a frozen epoch and rejects ambiguous options", async () => {
    mocks.control.mockResolvedValue({ state: "disabled" });
    expect(await (await request("?summary=1")).json()).toEqual({ status: "incomplete", reason: "freeze_required" });
    expect((await request("?summary=1&summary=1")).status).toBe(400);
    expect(mocks.find).not.toHaveBeenCalled();
  });
});

describe("C2 reporting", () => {
  it("verifies independent opening and process evidence only for the exact frozen history", async () => {
    const keys = Array.from({ length: 3 }, () => generateKeyPairSync("ed25519"));
    const publicKey = (index: number) => keys[index].publicKey.export({ type: "spki", format: "pem" }).toString();
    const at = Date.now();
    const policy = { epoch: "test", artifact: "a".repeat(64), cutoff: new Date(at).toISOString(),
      run: "b".repeat(64), processes: [{ id: "worker", key: publicKey(0) }], suppliers: [String(supplier)],
      supervisorKey: publicKey(1), reviewerKey: publicKey(2) };
    const stamp = ["marloo-settlement-v1", policy.epoch, policy.artifact, policy.cutoff, policy.run];
    const proof = (index: number, fields: unknown[]) => ({ at, signature: sign(null,
      Buffer.from(JSON.stringify([...stamp, ...fields, at])), keys[index].privateKey).toString("hex") });
    const digest = reconcileWallet(fixture()).history.digest;
    const process = { ...proof(0, ["process", "worker", "guarded", true, true]), id: "worker",
      mode: "guarded" as const, epoch: policy.epoch, artifact: policy.artifact, stopped: true, drained: true };
    const evidence = {
      processes: [process], intake: { ...proof(1, ["intake", true, true, true, ["worker"], policy.suppliers]),
        stopped: true, terminated: true, drained: true },
      approvals: [{ ...proof(2, ["opening", String(supplier), 100, digest]), supplier: String(supplier), opening: 100, digest }],
    };
    const db = { collection: mocks.collection } as unknown as mongo.Db;
    const review = (input = evidence) => inspectCutover(db, policy, input);
    expect(liveSettlementAdapter.admit()).toBe(false);
    expect(await liveSettlementAdapter.inspect()).toEqual({ state: "held", live: false });
    expect(await inspectCutover(db, { ...policy, reviewerKey: policy.supervisorKey.trim() }, {
      ...evidence, approvals: [{ ...evidence.approvals[0], ...proof(1, ["opening", String(supplier), 100, digest]) }],
    })).toEqual({ state: "held", live: false });
    vi.stubEnv("NODE_ENV", "production");
    try {
      expect(await review()).toEqual({ state: "held", live: false });
      expect(mocks.collection).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
    expect(await review()).toMatchObject({ state: "review", live: false,
      verified: [{ opening: 100, digest, reservations: [{ amount: 40 }] }] });
    for (const invalid of [
      { ...evidence, processes: [] }, { ...evidence, approvals: [] },
      { ...evidence, intake: { ...evidence.intake, terminated: false } },
      { ...evidence, intake: { ...evidence.intake, drained: false } },
      { ...evidence, approvals: [{ ...evidence.approvals[0], opening: 99 }] },
      { ...evidence, approvals: [{ ...evidence.approvals[0], signature: "0".repeat(128) }] },
      { ...evidence, intake: { ...evidence.intake, signature: "0".repeat(128) } },
      ...[{ epoch: "old" }, { artifact: "wrong" }, { drained: false }, { at: at - 61_000 }]
        .map(fields => ({ ...evidence, processes: [{ ...process, ...fields }] })),
    ]) expect(await review(invalid)).toEqual({ state: "held", live: false });
    const changed = fixture();
    changed.wallet.balance++;
    database(changed);
    expect(await review()).toEqual({ state: "held", live: false });
    mocks.control.mockResolvedValue({ state: "draining", epoch: "test" });
    expect(await review()).toEqual({ state: "held", live: false });
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("requires admin role and a current active admin before any history reads", async () => {
    mocks.auth.mockResolvedValueOnce({ error: new Response(null, { status: 401 }) });
    expect((await request()).status).toBe(401);
    expect(mocks.connect).not.toHaveBeenCalled();
    mocks.admin.mockResolvedValueOnce(null);
    expect((await request()).status).toBe(403);
    expect(mocks.auth).toHaveBeenCalledWith(expect.any(NextRequest), ["admin"]);
    expect(mocks.admin).toHaveBeenCalledWith({ _id: String(admin), role: "admin", isActive: true });
    expect(mocks.collection).not.toHaveBeenCalled();
  });

  it.each(["?opening=120", "?after=bad", "?after=" + supplier, "?cutoff=bad", "?cutoff=a&cutoff=b"])(
    "rejects untrusted opening or malformed pagination %s", async query => {
      expect((await request(query)).status).toBe(400);
      expect(mocks.collection).not.toHaveBeenCalled();
    });

  it("reads in both directions twice with no writes or confidential output", async () => {
    const response = await request();
    expect(response.headers.get("cache-control")).toContain("no-store");
    const body = await response.json();
    expect(body).toMatchObject({ status: "held", supplier: String(supplier), opening: "unverified",
      discrepancies: ["opening_unverified"], counts: { obligations: 1, credits: 1, pending: 1 } });
    expect(JSON.stringify(body)).not.toMatch(/PRIVATE|authority|token|paymentProof|refId/);
    expect(mocks.find).toHaveBeenCalledTimes(14);
    expect(mocks.find).toHaveBeenCalledWith("transactions", { $or: [{ supplier }, { relatedOrder: { $in: [group] } }] },
      expect.objectContaining({ maxTimeMS: 1500, readPreference: "primary" }));
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("binds continuation to the cutoff and frozen epoch", async () => {
    const query = "?after=" + new Types.ObjectId() + "&cutoff=" + new Date().toISOString();
    expect((await request(query)).status).toBe(400);
    expect((await request(query + "&epoch=old")).status).toBe(409);
    expect((await request(query + "&epoch=test")).status).toBe(200);
    expect(mocks.find).toHaveBeenCalledWith("suppliers", { _id: { $gt: expect.any(Types.ObjectId) } },
      expect.objectContaining({ maxTimeMS: 1500 }));
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("holds an unpaid delivered group and its unmatched credit without exposing the authority", () => {
    const data = fixture();
    data.parents[0].payment.status = "pending";
    const result = reconcileWallet(data);
    expect(result.counts.obligations).toBe(0);
    expect(result.discrepancies).toEqual(expect.arrayContaining([
      "outstanding_claim", "payment_or_delivery_unverified", "unmatched_or_duplicate_credit",
    ]));
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
  });

  it("holds missing, duplicate and foreign credits, incomplete groups and a wrong reserve", () => {
    const data = fixture();
    expect(reconcileWallet({ ...data, ledger: [payout] }).discrepancies).toContain("missing_credit");
    expect(reconcileWallet({ ...data, ledger: [credit, credit, payout] }).discrepancies).toContain("unmatched_or_duplicate_credit");
    expect(reconcileWallet({ ...data, ledger: [{ ...credit, supplier: user }] }).discrepancies).toContain("ledger_identity_or_amount");
    expect(reconcileWallet({ ...data, groups: [] }).discrepancies).toContain("group_coverage");
    expect(reconcileWallet({ ...data, parents: [] }).discrepancies).toContain("orphan_group");
    expect(reconcileWallet({ ...data, duplicates: [...data.duplicates, ...data.duplicates] }).discrepancies).toContain("duplicate_payment_reference");
    expect(reconcileWallet({ ...data, wallet: { ...data.wallet, pendingReserve: 41 } }).discrepancies).toContain("reserve_mismatch");
  });

  it("excludes purchased zero FIFO and refuses to infer missing historical sourcing", () => {
    const data = fixture();
    const item = data.parents[0].items[0];
    const parents = [{ ...data.parents[0], items: [{ ...item, saleSourcing: "purchased", fifoUnitCost: 0, fifoConsumedCost: 0 }] }];
    const result = reconcileWallet({ ...data, parents, groups: [], ledger: [], wallet: { ...data.wallet, pendingReserve: 0 } });
    expect(result.counts.obligations).toBe(0);
    expect(result.discrepancies).toEqual(["opening_unverified"]);
    data.parents[0].items[0].saleSourcing = "";
    expect(reconcileWallet(data).discrepancies).toContain("unknown_sourcing");
  });

  it("distinguishes an approved debit from transfer and flags mixed markers and an incorrect opening", () => {
    const data = fixture();
    const result = reconcileWallet({ ...data,
      wallet: { ...data.wallet, balance: 80, pendingReserve: 0, settlement: {
        opening: { id: "opening", balance: 100, reserve: 0, revision: 0 }, revision: 0, receipt: { operation: "private" },
      } },
      ledger: [credit, { ...payout, status: "approved", reviewedAt: now, reviewedBy: admin, balanceAfter: 80 }],
    });
    expect(result.counts.approvedDebits).toBe(1);
    expect(result.bankTransfer).toBe("unverified");
    expect(result.discrepancies).toEqual(expect.arrayContaining(["bank_transfer_unverified", "protocol_marker_review",
      "outstanding_operation", "opening_or_reservation_mismatch"]));
  });

  it("rejects incomplete coverage and a changed control epoch or history", async () => {
    const data = fixture();
    database({ ...data, ledger: Array(101).fill(credit) });
    expect((await (await request()).json()).status).toBe("incomplete");
    mocks.control.mockResolvedValueOnce({ state: "frozen", epoch: "old" });
    expect(await (await request()).json()).toEqual({ status: "incomplete", reason: "concurrent_change" });
    database(data);
    mocks.find.mockImplementation((name: string) => {
      if (name === "settlementoperations") data.wallet.balance++;
    });
    expect(await (await request()).json()).toEqual({ status: "incomplete", reason: "concurrent_change" });
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("requires a frozen epoch and refuses to publish a report when reads fail", async () => {
    mocks.control.mockResolvedValueOnce({ state: "draining", epoch: "test" });
    expect(await (await request()).json()).toEqual({ status: "incomplete", reason: "freeze_required" });
    expect(mocks.collection).not.toHaveBeenCalled();
    mocks.find.mockImplementationOnce(() => { throw new Error("private diagnostic"); });
    const response = await request();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: "incomplete", reason: "read_failed" });
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("checks the wallet's revision chain, outstanding intent and per-request reserve", () => {
    const data = fixture();
    const operation = { _id: "reserve:one", supplier, amount: 40, kind: "reserve", openingId: "start",
      phase: "applied", payload: { request: "one" },
      result: { operation: "reserve:one", revision: 2, balance: 120, reserve: 40 } };
    const result = reconcileWallet({ ...data, operations: [operation],
      wallet: { ...data.wallet, settlement: { revision: 2, opening: { id: "start", balance: 99, revision: 0, reserve: 0 },
        lastOperation: operation._id, reservations: { wrong: 40 } } } });
    expect(result.discrepancies).toEqual(expect.arrayContaining(["revision_mismatch", "outstanding_operation",
      "opening_or_receipt_mismatch", "opening_or_reservation_mismatch", "operation_ledger_mismatch"]));
  });
})
