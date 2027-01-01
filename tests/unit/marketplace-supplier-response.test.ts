import { beforeEach, describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";
import { NextRequest } from "next/server";
import { GET, PUT } from "@/app/api/supplier/orders/route";
import { admitsLegacyWrite } from "@/lib/settlement-control";

vi.mock("@/lib/settlement-control", () => ({ admitsLegacyWrite: vi.fn(async () => true) }));

const mocks = vi.hoisted(() => ({
  auth: vi.fn(), supplier: vi.fn(), find: vi.fn(), findOne: vi.fn(), update: vi.fn(),
  credit: vi.fn(), finalize: vi.fn(), save: vi.fn(), notify: vi.fn(), telegram: vi.fn(),
  parentExists: vi.fn(), userExists: vi.fn(), walletExists: vi.fn(), ledgerExists: vi.fn(), increment: vi.fn(),
  parentHold: vi.fn(),
  parentSnapshot: vi.fn(),
}));
vi.mock("@/lib/auth-utils", () => ({
  requireRoleOrError: mocks.auth, serverError: () => new Response(null, { status: 500 }),
}));
vi.mock("@/lib/dbConnect", () => ({ dbConnect: vi.fn() }));
vi.mock("@/models/Supplier", () => ({ default: { findOne: mocks.supplier, exists: mocks.walletExists,
  findOneAndUpdate: mocks.increment } }));
vi.mock("@/models/User", () => ({ default: { exists: mocks.userExists } }));
vi.mock("@/models/Order", () => ({ default: { exists: mocks.parentExists, updateOne: mocks.parentHold,
  findOne: mocks.parentSnapshot } }));
vi.mock("@/models/SupplierOrder", () => ({
  default: { find: mocks.find, findOne: mocks.findOne, findOneAndUpdate: mocks.update },
}));
vi.mock("@/models/Transaction", () => ({ default: { create: mocks.credit, updateOne: mocks.finalize, exists: mocks.ledgerExists } }));
vi.mock("@/lib/telegram", () => ({
  sendAdminOrderStatusNotification: mocks.telegram, sendOrderStatusNotification: mocks.telegram,
}));
vi.mock("@/lib/notifications", () => ({ notifyOrderEvent: mocks.notify }));

const supplier = new Types.ObjectId();
const other = new Types.ObjectId();
const id = new Types.ObjectId();
const parentId = new Types.ObjectId();
const product = new Types.ObjectId();
const createdAt = new Date("2026-01-01");
const privateFields = { costLayers: [{ unitCost: 999 }], fifoUnitCost: 999, stockVersion: 4, secret: "PRIVATE" };
const ownItem = {
  product, variantId: null, sku: "SKU-1", variantLabel: "۵۰ میل", image: "/public/images/a.png",
  name: "عطر", supplierPrice: 300, quantity: 2,
};
const parent = {
  _id: parentId, createdAt, totalAmount: 9999, coupon: "PRIVATE", ...privateFields,
  items: [{ ...ownItem, supplier }, { supplier: other, name: "OTHER SELLER", supplierPrice: 999 }],
  customer: { name: "مشتری", phone: "09120000000", _id: other, password: "PRIVATE" },
  shippingAddress: { fullName: "گیرنده", phone: "09120000001", address: "تهران", postalCode: "123", note: "PRIVATE" },
  settlement: { paymentProof: { verificationClaim: "PRIVATE" }, claims: { active: "PRIVATE" } },
  ledger: "PRIVATE",
  payment: { status: "paid", refId: "PRIVATE", authority: "PRIVATE", cardPan: "PRIVATE", retryToken: "PRIVATE" },
};
const suborder = {
  _id: id, supplier, order: parent, createdAt, updatedAt: createdAt, amountOwed: 600, status: "pending",
  isPaidOut: false, items: [{ ...ownItem, ...privateFields, price: 999 }], ...privateFields,
};
const scope = { _id: String(id), supplier };
const url = "http://localhost/api/supplier/orders";
const detail = () => new NextRequest(url + "?id=" + id);
const update = (status: string) => new NextRequest(url + "?id=" + id, {
  method: "PUT", body: JSON.stringify({ status, supplier: String(other) }),
});
function query(value: unknown) {
  return {
    select: vi.fn().mockReturnThis(), populate: vi.fn().mockReturnThis(),
    sort: vi.fn().mockReturnThis(), lean: async () => value,
  };
}
function checkResponse(body: unknown, list = false) {
  const json = JSON.stringify(body);
  expect(json).not.toContain("PRIVATE");
  expect(json).not.toContain("OTHER SELLER");
  expect(json).not.toContain(String(other));
  expect(json).not.toContain("fifoUnitCost");
  expect(json).not.toContain("costLayers");
  expect(json).not.toContain("stockVersion");
  expect(body).toMatchObject({
    _id: String(id), supplier: String(supplier), amountOwed: 600,
    items: [{ ...ownItem, product: String(product) }],
    order: { _id: String(parentId), createdAt: createdAt.toISOString(),
      customer: { name: "مشتری", phone: "09120000000" } },
  });
  const order = (body as { order: unknown }).order;
  expect(order).toEqual({
    _id: String(parentId), createdAt: createdAt.toISOString(),
    customer: { name: "مشتری", phone: "09120000000" },
    ...(list ? {} : { payment: { status: "paid" }, shippingAddress: {
      fullName: "گیرنده", phone: "09120000001", address: "تهران", postalCode: "123",
    } }),
  });
  expect((body as { items: unknown[] }).items).toEqual([{ ...ownItem, product: String(product) }]);
}

describe("supplier order response ownership", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(admitsLegacyWrite).mockResolvedValue(true);
    mocks.auth.mockResolvedValue({ token: { id: "seller-user" } });
    mocks.supplier.mockResolvedValue({ _id: supplier, user: "seller-user", isActive: true, balance: 100, save: mocks.save });
    mocks.userExists.mockResolvedValue({ _id: "seller-user" });
    mocks.walletExists.mockResolvedValue({ _id: supplier });
    mocks.parentHold.mockResolvedValue({ acknowledged: true, matchedCount: 1 });
    mocks.parentSnapshot.mockReturnValue(query({ items: [{ ...ownItem, supplier, saleSourcing: "consignment", fifoUnitCost: null }] }));
    mocks.ledgerExists.mockResolvedValue(null);
    mocks.finalize.mockResolvedValue({ acknowledged: true, modifiedCount: 1 });
    mocks.increment.mockResolvedValue({ balance: 700 });
    mocks.find.mockReturnValue(query([suborder]));
    mocks.findOne.mockReturnValue(query(suborder));
    mocks.update.mockResolvedValue({ _id: id });
    mocks.parentExists.mockResolvedValue({ _id: parentId });
  });

  it("limits the list to the supplier and strips parent lines, payment and shipping even from overfilled fixtures", async () => {
    const response = await GET(new NextRequest(url));
    expect(response.status).toBe(200);
    expect(mocks.find).toHaveBeenCalledWith({ supplier });
    expect(mocks.supplier).toHaveBeenCalledWith({ user: "seller-user" });
    const rows = await response.json();
    expect(rows).toHaveLength(1);
    checkResponse(rows[0], true);
  });

  it("returns only the seller's payable snapshot and necessary parent fields on detail", async () => {
    const response = await GET(detail());
    expect(response.status).toBe(200);
    expect(mocks.findOne).toHaveBeenCalledWith(scope);
    const population = mocks.findOne.mock.results[0].value.populate.mock.calls[0][0];
    expect(population.select).not.toMatch(/items|totalAmount|refId|authority|cardPan/);
    checkResponse(await response.json());
  });

  it.each([["pending", "confirmed"], ["pending", "rejected"], ["confirmed", "shipped"], ["shipped", "delivered"]])(
    "scopes the write and response for %s → %s", async (previous, status) => {
      mocks.findOne.mockReturnValueOnce(query({ ...suborder, order: parentId, status: previous }))
        .mockReturnValueOnce(query({ ...suborder, status }));
      const response = await PUT(update(status));
      expect(response.status).toBe(200);
      expect(mocks.findOne).toHaveBeenCalledTimes(2);
      expect(mocks.findOne).toHaveBeenNthCalledWith(1, scope);
      expect(mocks.findOne).toHaveBeenNthCalledWith(2, scope);
      expect(mocks.parentExists).toHaveBeenCalledWith({ _id: String(parentId), settlement: { $exists: false }, checkoutAttempt: { $exists: false },
        ...(status === "delivered" ? {
          status: { $in: ["processing", "confirmed", "shipped", "delivered"] },
          "payment.status": "paid", "payment.method": "zarinpal",
          "payment.paidAt": { $type: "date" }, "payment.refId": { $regex: "^[1-9][0-9]*$" },
          "payment.authority": { $type: "string", $ne: "" }, "payment.retryToken": { $exists: false },
          "payment.issuance": { $exists: false }, "payment.unpaidProof": { $exists: false },
          stockRestored: false, "refund.refundedAt": null, "refund.refundedBy": null,
        } : {}) });
      expect(mocks.update).toHaveBeenCalledWith({
        ...scope, order: String(parentId), status: previous, amountOwed: 600,
        ...(status === "delivered" ? { items: suborder.items, isPaidOut: false } : {}),
        settlementVersion: { $exists: false }, settlementManifest: { $exists: false },
        settlementDisposition: { $exists: false },
      }, expect.objectContaining({ status }), {
        new: true, projection: { _id: 1 },
      });
      const body = await response.json();
      expect(body.status).toBe(status);
      checkResponse(body);
      expect(mocks.credit).toHaveBeenCalledTimes(status === "delivered" ? 1 : 0);
      if (status === "delivered") {
        expect(mocks.increment).toHaveBeenCalledWith({ _id: supplier, user: "seller-user", isActive: true,
          settlement: { $exists: false }, balance: { $eq: 100, $gte: 0, $lte: Number.MAX_SAFE_INTEGER - 600 },
          pendingReserve: { $gte: 0 }, $expr: { $lte: ["$pendingReserve", "$balance"] },
        }, { $inc: { balance: 600 } }, { new: true, writeConcern: { w: 1, j: true } });
        expect(mocks.credit).toHaveBeenCalledWith([expect.objectContaining({ _id: String(id), amount: 600,
          supplier, legacyCreditIntent: true, balanceAfter: 100 })], expect.anything());
        expect(mocks.credit.mock.invocationCallOrder[0]).toBeLessThan(mocks.increment.mock.invocationCallOrder[0]);
        expect(mocks.finalize).toHaveBeenCalledWith(expect.objectContaining({ legacyCreditIntent: true }),
          { $set: { balanceAfter: 700 }, $unset: { legacyCreditIntent: "" } }, expect.anything());
        expect(mocks.save).not.toHaveBeenCalled();
      }
    }
  );

  it.each(["intent", "wallet", "ledger"])("holds a lost credit acknowledgement at %s", async phase => {
    mocks.findOne.mockReturnValue(query({ ...suborder, order: parentId, status: "shipped" }));
    const effect = phase === "intent" ? mocks.credit : phase === "wallet" ? mocks.increment : mocks.finalize;
    effect.mockRejectedValueOnce(Error("lost acknowledgement"));
    expect((await PUT(update("delivered"))).status).toBe(409);
    expect(mocks.increment).toHaveBeenCalledTimes(phase === "intent" ? 0 : 1);
    expect(mocks.finalize).toHaveBeenCalledTimes(phase === "ledger" ? 1 : 0);
    expect(mocks.notify).not.toHaveBeenCalled();
    expect(mocks.telegram).not.toHaveBeenCalled();
  });

  it("stops a payable delivery at admission even after a valid paid-parent read", async () => {
    mocks.findOne.mockReturnValue(query({ ...suborder, order: parentId, status: "shipped" }));
    vi.mocked(admitsLegacyWrite).mockResolvedValueOnce(false);
    expect((await PUT(update("delivered"))).status).toBe(409);
    expect(mocks.parentExists).toHaveBeenCalledTimes(1);
    for (const effect of [mocks.update, mocks.increment, mocks.credit, mocks.notify, mocks.telegram]) {
      expect(effect).not.toHaveBeenCalled();
    }
  });

  it("returns 404 for another seller without loading the parent or writing", async () => {
    mocks.findOne.mockReturnValue(query(null));
    expect((await GET(detail())).status).toBe(404);
    expect((await PUT(update("confirmed"))).status).toBe(404);
    expect(mocks.findOne).toHaveBeenCalledWith(scope);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.credit).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it.each([false, true])("holds a missing paid parent before credit (delivery written: %s)", async written => {
    mocks.findOne.mockReturnValue(query({ ...suborder, order: parentId, status: "shipped" }));
    if (written) mocks.parentExists.mockResolvedValueOnce({ _id: parentId });
    mocks.parentExists.mockResolvedValue(null);
    expect((await PUT(update("delivered"))).status).toBe(409);
    expect(mocks.update).toHaveBeenCalledTimes(written ? 1 : 0);
    for (const effect of [mocks.increment, mocks.credit, mocks.notify, mocks.telegram]) {
      expect(effect).not.toHaveBeenCalled();
    }
  });

  it.each(["purchased", "missing sourcing", "wrong quantity", "foreign supplier"])(
    "holds an unproven legacy payable with %s", async reason => {
      mocks.findOne.mockReturnValue(query({ ...suborder, order: parentId, status: "shipped" }));
      const line = { ...ownItem, supplier, saleSourcing: "consignment", fifoUnitCost: null };
      if (reason === "purchased") Object.assign(line, { saleSourcing: "purchased", fifoConsumedCost: 0, fifoUnitCost: 0 });
      if (reason === "missing sourcing") Object.assign(line, { saleSourcing: undefined });
      if (reason === "wrong quantity") line.quantity++;
      if (reason === "foreign supplier") line.supplier = other;
      mocks.parentSnapshot.mockReturnValue(query({ items: [line] }));
      expect((await PUT(update("delivered"))).status).toBe(409);
      for (const effect of [mocks.update, mocks.parentHold, mocks.increment, mocks.credit, mocks.notify]) {
        expect(effect).not.toHaveBeenCalled();
      }
    });

  it("holds the delivery when the parent refund wins before the legacy wallet write", async () => {
    mocks.findOne.mockReturnValue(query({ ...suborder, order: parentId, status: "shipped" }));
    mocks.parentHold.mockResolvedValue({ acknowledged: true, matchedCount: 0 });
    expect((await PUT(update("delivered"))).status).toBe(409);
    expect(mocks.parentHold).toHaveBeenCalledWith(expect.objectContaining({
      _id: String(parentId), "payment.status": "paid", stockRestored: false, "refund.refundedAt": null,
    }), { $set: { legacyCreditHold: true } });
    expect(mocks.increment).not.toHaveBeenCalled();
    expect(mocks.credit).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it("stops a lost-ownership write before any credit or notification", async () => {
    mocks.findOne.mockReturnValue(query({ ...suborder, order: parentId, status: "shipped" }));
    mocks.update.mockResolvedValue(null);
    expect((await PUT(update("delivered"))).status).toBe(409);
    expect(mocks.credit).not.toHaveBeenCalled();
    expect(mocks.telegram).not.toHaveBeenCalled();
  });

  it.each(["suborder", "parent"])("holds a protected %s before the legacy credit path", async source => {
    mocks.findOne.mockReturnValue(query({ ...suborder, order: parentId, status: "shipped",
      ...(source === "suborder" ? { settlementVersion: "synthetic-settlement-v1" } : {}) }));
    if (source === "parent") mocks.parentExists.mockResolvedValue(null);
    expect((await PUT(update("delivered"))).status).toBe(409);
    for (const effect of [mocks.update, mocks.credit, mocks.save, mocks.notify, mocks.telegram]) {
      expect(effect).not.toHaveBeenCalled();
    }
  });

  it("rejects unauthorized requests before any lookup", async () => {
    mocks.auth.mockResolvedValue({ error: new Response(null, { status: 403 }) });
    for (const response of [await GET(new NextRequest(url)), await GET(detail()), await PUT(update("confirmed"))]) {
      expect(response.status).toBe(403);
    }
    expect(mocks.supplier).not.toHaveBeenCalled();
    expect(mocks.find).not.toHaveBeenCalled();
    expect(mocks.findOne).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it.each(["marked", "inactive", "wrong owner", "marked ledger", "lost wallet claim"])(
    "holds %s before publishing a legacy credit", async reason => {
      if (reason === "marked" || reason === "inactive") mocks.supplier.mockResolvedValue({
        _id: supplier, isActive: reason !== "inactive", ...(reason === "marked" ? { settlement: null } : {}),
      });
      if (reason === "wrong owner") mocks.userExists.mockResolvedValue(null);
      if (reason === "marked ledger") mocks.ledgerExists.mockResolvedValue({ _id: id });
      if (reason === "lost wallet claim") mocks.increment.mockResolvedValue(null);
      mocks.findOne.mockReturnValue(query({ ...suborder, order: parentId, status: "shipped" }));
      expect((await PUT(update("delivered"))).status).toBe(409);
      expect(mocks.update).toHaveBeenCalledTimes(reason === "lost wallet claim" ? 1 : 0);
      expect(mocks.credit).toHaveBeenCalledTimes(reason === "lost wallet claim" ? 1 : 0);
      expect(mocks.finalize).not.toHaveBeenCalled();
      expect(mocks.notify).not.toHaveBeenCalled();
      expect(mocks.telegram).not.toHaveBeenCalled();
    });

  it("rejects invalid status transitions and preserves missing-parent compatibility", async () => {
    mocks.findOne.mockReturnValueOnce(query({ ...suborder, order: parentId }));
    expect((await PUT(update("delivered"))).status).toBe(400);
    expect(mocks.update).not.toHaveBeenCalled();
    mocks.findOne.mockReturnValue(query({ ...suborder, order: null }));
    expect((await (await GET(detail())).json()).order).toBeNull();
  });
});
