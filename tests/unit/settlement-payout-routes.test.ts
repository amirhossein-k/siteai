import { beforeEach, describe, expect, it, vi } from "vitest";
import { admitsLegacyWrite } from "@/lib/settlement-control";

vi.mock("@/lib/settlement-control", () => ({ admitsLegacyWrite: vi.fn(async () => true) }));
import { Types } from "mongoose";
import { NextRequest } from "next/server";
import { GET as wallet, POST as reserve } from "@/app/api/supplier/wallet/route";
import { GET as queue, POST as review } from "@/app/api/admin/payouts/route";
import { legacyLedgerOnly, legacyWalletOnly } from "@/lib/supplier-settlement";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(), user: vi.fn(), supplier: vi.fn(), supplierExists: vi.fn(), changeWallet: vi.fn(),
  debit: vi.fn(), ledger: vi.fn(), marked: vi.fn(), claim: vi.fn(), update: vi.fn(), create: vi.fn(),
  list: vi.fn(), notify: vi.fn(), telegram: vi.fn(),
}));
vi.mock("@/lib/auth-utils", () => ({ requireRoleOrError: mocks.auth, serverError: () => new Response(null, { status: 500 }) }));
vi.mock("@/lib/dbConnect", () => ({ dbConnect: vi.fn() }));
vi.mock("@/models/User", () => ({ default: { exists: mocks.user, find: () => query([]) } }));
vi.mock("@/models/Supplier", () => ({ default: {
  findOne: mocks.supplier, findById: mocks.supplier, exists: mocks.supplierExists,
  findOneAndUpdate: mocks.debit, updateOne: mocks.changeWallet,
} }));
vi.mock("@/models/Transaction", () => ({ default: {
  exists: mocks.marked, findById: mocks.ledger, findOne: mocks.ledger, find: mocks.list,
  findOneAndUpdate: mocks.claim, updateOne: mocks.update, create: mocks.create,
} }));
vi.mock("@/lib/notifications", () => ({ notifyOrderEvent: mocks.notify }));
vi.mock("@/lib/telegram", () => ({ sendPayoutStatusNotification: mocks.telegram }));

function query(value: unknown) {
  return {
    select: vi.fn().mockReturnThis(), sort: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(),
    populate: vi.fn().mockReturnThis(), lean: async () => value,
  };
}
const user = String(new Types.ObjectId());
const supplier = String(new Types.ObjectId());
const transactionId = String(new Types.ObjectId());
const request = { _id: transactionId, payoutRequest: transactionId, supplier, amount: -40, type: "payout", status: "pending" };
const profile = { _id: supplier, user, isActive: true, balance: 100, pendingReserve: 40,
  bankAccount: { iban: "synthetic" } };
const body = { request: transactionId, supplierId: supplier, amount: 40 };
const url = "http://localhost/api/";
const post = (body: object) => new NextRequest(url, { method: "POST", body: JSON.stringify(body) });
const decision = (action: "approve" | "reject") => review(post({ transactionId, action, reason: "test" }));

describe("legacy payout isolation", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(admitsLegacyWrite).mockResolvedValue(true);
    mocks.auth.mockResolvedValue({ token: { id: user } });
    mocks.user.mockResolvedValue({ _id: user });
    mocks.supplier.mockReturnValue({ ...profile, ...query(profile) });
    mocks.supplierExists.mockResolvedValue({ _id: supplier });
    mocks.marked.mockResolvedValue(null);
    mocks.ledger.mockReturnValue(query(request));
    mocks.list.mockReturnValue(query([request, { ...request, supplier: null }]));
    mocks.claim.mockReturnValue(query(request));
    mocks.debit.mockReturnValue({ ...profile, ...query({ ...profile, balance: 60 }) });
    mocks.changeWallet.mockResolvedValue({ matchedCount: 1 });
    mocks.update.mockResolvedValue({ matchedCount: 1 });
    mocks.create.mockResolvedValue([request]);
    mocks.update.mockResolvedValue({ acknowledged: true, modifiedCount: 1 });
    mocks.list.mockReturnValue(query([request]));
  });

  it.each(["marked wallet", "marked ledger", "inactive", "foreign link"])("holds %s before reserving", async reason => {
    if (reason === "marked wallet") mocks.supplier.mockReturnValue({ ...profile, settlement: null });
    if (reason === "inactive") mocks.supplier.mockReturnValue({ ...profile, isActive: false });
    if (reason === "marked ledger") mocks.marked.mockResolvedValue({ _id: transactionId });
    if (reason === "foreign link") mocks.user.mockResolvedValue(null);
    expect((await reserve(post(body))).status).toBe(409);
    expect(mocks.debit).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it("holds marked wallet reads and excludes protected payouts from the queue", async () => {
    mocks.supplier.mockReturnValue(query({ ...profile, settlement: {} }));
    expect((await wallet(new NextRequest(url))).status).toBe(409);
    expect(mocks.list).not.toHaveBeenCalled();
    mocks.list.mockReturnValue(query([request, { ...request, supplier: null }]));
    expect(await (await queue(new NextRequest(url))).json()).toEqual([request]);
    expect(mocks.list).toHaveBeenCalledWith({ type: "payout", ...legacyLedgerOnly });
    expect(mocks.list.mock.results[0].value.populate).toHaveBeenCalledWith(expect.objectContaining({
      match: { settlement: { $exists: false } },
    }));
  });

  it("blocks competing payout decisions and reserve writes before any mutation", async () => {
    vi.mocked(admitsLegacyWrite).mockResolvedValue(false);
    mocks.ledger.mockImplementation((key: string) => query(key === transactionId ? request : null));
    const results = await Promise.all([decision("approve"), decision("reject"), reserve(post({ ...body, request: String(new Types.ObjectId()) }))]);
    expect(results.map(response => response.status)).toEqual([409, 409, 409]);
    expect(admitsLegacyWrite).toHaveBeenCalledTimes(3);
    for (const effect of [mocks.claim, mocks.debit, mocks.changeWallet, mocks.update, mocks.create, mocks.notify, mocks.telegram]) {
      expect(effect).not.toHaveBeenCalled();
    }
  });

  it("claims only an active owned legacy wallet against available balance", async () => {
    mocks.ledger.mockReturnValueOnce(query(null));
    mocks.debit.mockReturnValueOnce({ ...profile, pendingReserve: 80 });
    expect((await reserve(post(body))).status).toBe(200);
    expect(mocks.debit).toHaveBeenCalledWith({ _id: supplier, user, ...legacyWalletOnly, balance: 100, pendingReserve: 40,
      $expr: { $lte: [{ $add: ["$pendingReserve", 40] }, "$balance"] } },
    { $inc: { pendingReserve: 40 } }, { new: true, writeConcern: { w: 1, j: true } });
    expect(mocks.create).toHaveBeenCalledWith([expect.objectContaining({ supplier, amount: -40, status: "pending" })], expect.anything());
  });

  it("binds a keyed payout before reserving and replays without another debit", async () => {
    mocks.ledger.mockReturnValueOnce(query(null));
    mocks.debit.mockReturnValueOnce({ ...profile, pendingReserve: 80 });
    expect(await (await reserve(post(body))).json()).toMatchObject({ request: transactionId, status: "pending" });
    expect(mocks.create).toHaveBeenCalledWith([expect.objectContaining({ _id: transactionId, legacyPayoutIntent: true })], expect.anything());
    expect(mocks.create.mock.invocationCallOrder[0]).toBeLessThan(mocks.debit.mock.invocationCallOrder[0]);
    mocks.ledger.mockReturnValue(query({ ...request, payoutRequest: transactionId }));
    expect((await reserve(post(body))).status).toBe(200);
    mocks.supplier.mockReturnValueOnce(profile).mockReturnValueOnce(query({ ...profile, pendingReserve: 0 }));
    expect((await reserve(post(body))).status).toBe(409);
    expect((await reserve(post({ ...body, amount: 41 }))).status).toBe(409);
    expect((await reserve(post({ ...body, supplierId: user }))).status).toBe(409);
    expect(mocks.debit).toHaveBeenCalledTimes(1);
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });

  it("holds an interrupted keyed reservation without attempting compensation", async () => {
    mocks.ledger.mockReturnValueOnce(query(null));
    mocks.debit.mockReturnValueOnce({ ...profile, pendingReserve: 80 });
    mocks.update.mockRejectedValueOnce(Error("lost acknowledgement"));
    expect((await reserve(post(body))).status).toBe(409);
    mocks.marked.mockResolvedValue({ _id: transactionId });
    expect((await reserve(post(body))).status).toBe(409);
    expect(mocks.debit).toHaveBeenCalledTimes(1);
    expect(mocks.changeWallet).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it("does not reserve after an ambiguous intent insert", async () => {
    mocks.ledger.mockReturnValueOnce(query(null));
    mocks.create.mockRejectedValue(new Error("lost acknowledgement"));
    expect((await reserve(post(body))).status).toBe(409);
    expect(mocks.debit).not.toHaveBeenCalled();
    expect(mocks.changeWallet).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it("rejects unkeyed requests and mismatched pending totals", async () => {
    expect((await reserve(post({ amount: 40 }))).status).toBe(409);
    mocks.list.mockReturnValue(query([{ ...request, amount: -20 }]));
    expect((await decision("approve")).status).toBe(409);
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.debit).not.toHaveBeenCalled();
  });

  it.each(["approve", "reject"] as const)("fences every %s mutation and stops a lost wallet claim", async action => {
    mocks.debit.mockReturnValue(query(null));
    expect((await decision(action)).status).toBe(409);
    expect(mocks.claim).toHaveBeenCalledWith(expect.objectContaining({ _id: transactionId, supplier,
      type: "payout", amount: -40, status: "pending", ...legacyLedgerOnly }),
      { $set: expect.objectContaining({ legacyPayoutDecision: action }) }, expect.anything());
    expect(mocks.debit.mock.calls[0][0]).toMatchObject({ _id: supplier, ...legacyWalletOnly,
      balance: 100, pendingReserve: 40 });
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
    expect(mocks.telegram).not.toHaveBeenCalled();
  });

  it.each(["approve", "reject"] as const)("publishes %s only after the exact wallet delta", async action => {
    const balance = action === "approve" ? 60 : 100;
    mocks.debit.mockReturnValue(query({ ...profile, balance, pendingReserve: 0 }));
    const status = action === "approve" ? "approved" : "rejected";
    mocks.ledger.mockReturnValueOnce(query(request)).mockReturnValueOnce(query({ ...request, supplier: profile, status, balanceAfter: balance }));
    expect((await decision(action)).status).toBe(200);
    expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ legacyPayoutDecision: action, status: "pending" }),
      { $set: { status, balanceAfter: balance }, $unset: { legacyPayoutDecision: "" } }, expect.anything());
    expect(mocks.debit.mock.invocationCallOrder[0]).toBeLessThan(mocks.update.mock.invocationCallOrder[0]);
  });

  it("does not announce or retry an uncertain decision", async () => {
    mocks.debit.mockReturnValue(query({ ...profile, balance: 60, pendingReserve: 0 }));
    mocks.update.mockRejectedValueOnce(Error("lost acknowledgement"));
    expect((await decision("approve")).status).toBe(409);
    mocks.ledger.mockReturnValue(query({ ...request, legacyPayoutDecision: "approve" }));
    expect((await decision("reject")).status).toBe(409);
    expect(mocks.debit).toHaveBeenCalledTimes(1);
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it.each(Object.keys(legacyLedgerOnly))("rejects a partial ledger marker %s before the decision", async field => {
    mocks.ledger.mockReturnValue(query({ ...request, [field]: null }));
    expect((await decision("approve")).status).toBe(409);
    expect((await decision("reject")).status).toBe(409);
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.debit).not.toHaveBeenCalled();
    expect(mocks.changeWallet).not.toHaveBeenCalled();
  });

  it("rejects an inactive administrator and a marked supplier before claiming a legacy payout", async () => {
    mocks.user.mockResolvedValueOnce(null);
    expect((await decision("reject")).status).toBe(409);
    mocks.supplierExists.mockResolvedValue(null);
    expect((await decision("approve")).status).toBe(409);
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });
});
