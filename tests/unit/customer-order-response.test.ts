import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Types } from "mongoose";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Order from "@/models/Order";
import Supplier from "@/models/Supplier";
import SupplierOrder from "@/models/SupplierOrder";
import { GET as eligibleOrders } from "@/app/api/conversations/eligible-orders/route";
import { GET } from "@/app/api/orders/route";
import { OrderInvoice } from "@/components/orders/order-invoice";
import { formatPrice } from "@/lib/utils";
import { safeAttemptFilter } from "@/lib/payment-attempt";
import { issueClaimedPayment } from "@/lib/checkout-rollback";
import { requestPayment } from "@/lib/zarinpal";

vi.mock("@/lib/zarinpal", () => ({ requestPayment: vi.fn() }));
const auth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/dbConnect", () => ({ dbConnect: vi.fn() }));
vi.mock("@/lib/auth-utils", () => ({
  requireAuth: auth,
  requireRoleOrError: auth,
  unauthorized: () => new Response(null, { status: 401 }),
  serverError: () => new Response(null, { status: 500 }),
}));

const owner = new Types.ObjectId();
const id = new Types.ObjectId();
const at = new Date("2026-01-02T03:04:05Z");
const hidden = { settlement: { proof: "PRIVATE" }, metadata: "PRIVATE", __v: 9 };
const retail = {
  name: "عطر", price: 800, quantity: 2, originalPrice: 1000, discountAmount: 200,
  sku: "ROSE-50", variantLabel: "۵۰ میل", image: "/public/images/rose.png",
};
const address = { fullName: "مشتری", phone: "09120000000", address: "تهران", postalCode: "123" };
const payment = { method: "zarinpal", status: "paid", refId: "123456", paidAt: at };
const shipping = { provider: "پست", trackingCode: "1234", shippedAt: at, deliveredAt: null };
const discount = { code: "ROSE", amount: 100 };
const request = (query: string) => new NextRequest("https://example.test/api/orders?" + query);

function fixture() {
  const items = [0, null].map(fifoUnitCost => ({
    ...retail, product: new Types.ObjectId(), supplier: new Types.ObjectId(),
    variantId: new Types.ObjectId(), supplierPrice: 450, fifoUnitCost,
  }));
  const order = new Order({
    _id: id, customer: owner, items, totalAmount: 3100, subtotalAmount: 3200,
    status: "shipped", createdAt: at, updatedAt: at, shippingAddress: address,
    payment: { ...payment, authority: "PRIVATE", retryToken: "PRIVATE", cardPan: "PRIVATE" },
    discount: { ...discount, released: true, couponId: new Types.ObjectId() },
    shipping: { ...shipping, note: "PRIVATE" },
    refund: { reason: "PRIVATE" },
    statusHistory: [
      { status: "pending_payment", at, note: "سفارش ثبت شد" },
      { status: "processing", at, note: "PRIVATE", actor: "admin" },
      { status: "cancelled", at, note: "customer_cancelled", actor: "customer" },
    ],
  });
  expect(order.validateSync()).toBeUndefined();
  const raw = order.toObject();
  // Return the entire row even when projected, to exercise the JSON boundary.
  return {
    ...raw, ...hidden, customer: { _id: owner, name: "PRIVATE", phone: "PRIVATE" },
    ledger: "PRIVATE", settlementFence: "PRIVATE", creditedSuborders: ["PRIVATE"],
    items: raw.items.map((line: object, index: number) => ({
      ...line, ...hidden, sourcing: index ? "consignment" : "purchased", consumedCost: 123,
      product: { _id: new Types.ObjectId(), ...hidden }, supplier: { ...hidden },
    })),
    payment: { ...raw.payment, ...hidden }, discount: { ...raw.discount, ...hidden },
    shipping: { ...raw.shipping, ...hidden }, shippingAddress: { ...address, ...hidden },
  };
}

const expectedList = {
  _id: id.toHexString(), status: "shipped", createdAt: at.toISOString(),
  totalAmount: 3100, items: [retail, retail], payment: { status: "paid" }, shippingAddress: address,
};

describe("customer order responses", () => {
  beforeEach(() => auth.mockResolvedValue({ id: String(owner) }));
  afterEach(() => vi.restoreAllMocks());

  it("returns only retail snapshots, safe history and receipt data, and renders the invoice", async () => {
    const find = vi.spyOn(Order.collection, "findOne").mockResolvedValue(fixture());
    const response = await GET(request("id=" + id));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toStrictEqual({
      ...expectedList, updatedAt: at.toISOString(), subtotalAmount: 3200, discount,
      payment: { ...payment, paidAt: at.toISOString() },
      shipping: { ...shipping, shippedAt: at.toISOString() },
      statusHistory: [
        { status: "pending_payment", at: at.toISOString(), note: "سفارش ثبت شد" },
        { status: "processing", at: at.toISOString() },
        { status: "cancelled", at: at.toISOString(), note: "customer_cancelled" },
      ],
    });
    expect(find.mock.calls[0][0]).toEqual({ _id: id, customer: owner });
    const projection = find.mock.calls[0][1]?.projection;
    expect(projection).toMatchObject({ "payment.refId": 1, "items.price": 1 });
    expect(projection).not.toHaveProperty("items");
    const invoice = renderToStaticMarkup(createElement(OrderInvoice, { order: body }));
    for (const value of [retail.variantLabel, retail.sku, discount.code, ...[1600, 3200, 100, 3100].map(formatPrice)]) {
      expect(invoice).toContain(value);
    }
  });

  it("filters both count and list by owner, escapes search and preserves pagination", async () => {
    const count = vi.spyOn(Order.collection, "countDocuments").mockResolvedValue(7);
    const find = vi.spyOn(Order.collection, "find");
    vi.mocked(find, { partial: true }).mockReturnValue({ toArray: async () => [fixture()] });
    const response = await GET(request("page=2&limit=3&status=shipped&search=a.b"));
    expect(response.status).toBe(200);
    expect(await response.json()).toStrictEqual({
      data: [expectedList], total: 7, page: 2, limit: 3, totalPages: 3,
      hasNextPage: true, hasPreviousPage: true,
    });
    expect(count.mock.calls[0][0]).toEqual(find.mock.calls[0][0]);
    expect(find.mock.calls[0][0]).toMatchObject({
      customer: owner, status: "shipped", $expr: { $regexMatch: { regex: "a\\.b" } },
    });
    expect(find.mock.calls[0][1]).toMatchObject({
      skip: 3, limit: 3, sort: { createdAt: -1 }, projection: { "items.quantity": 1 },
    });
    expect(find.mock.calls[0][1]?.projection).not.toHaveProperty("items");
  });

  it("preserves absent and null legacy values without fabricating defaults", async () => {
    const legacy = { _id: id, createdAt: at, status: "processing", totalAmount: 500,
      items: [{ name: "عطر", price: 500, quantity: 1, originalPrice: null, supplierPrice: 300 }],
      discount: null, shipping: null, payment: { status: "paid", paidAt: null } };
    vi.spyOn(Order.collection, "findOne").mockResolvedValue(legacy);
    const response = await GET(request("id=" + id));
    expect(await response.json()).toStrictEqual({
      _id: String(id), createdAt: at.toISOString(), status: "processing", totalAmount: 500,
      items: [{ name: "عطر", price: 500, quantity: 1, originalPrice: null }],
      discount: null, shipping: null, payment: { status: "paid", paidAt: null },
    });
  });

  it.each(["saved", "committed"] as const)("holds when acknowledgement is lost after the %s issuance write", async fault => {
    const authority = "A" + "0".repeat(35);
    const token = "private-claim";
    const product = String(new Types.ObjectId());
    const supplier = String(new Types.ObjectId());
    const item = { product, supplier, quantity: 2, fifoUnitCost: 0 };
    const order = new Order({
      _id: id, customer: owner, status: "pending_payment", stockRestored: false,
      items: [{ ...retail, ...item, supplierPrice: 300 }], totalAmount: 1600,
      payment: { status: "pending", method: "zarinpal", authority: "", retryToken: token },
    });
    const claim = {
      _id: String(id), customer: String(owner), totalAmount: 1600, stockRestored: false,
      "payment.retryToken": token, "payment.authority": "",
    };
    vi.mocked(requestPayment).mockClear().mockResolvedValue({ outcome: "issued", authority, redirectUrl: "/mock" });
    const write = vi.spyOn(Order.collection, "findOneAndUpdate").mockImplementation(async (filter, update) => {
      if (Array.isArray(update) || !update.$set) throw new Error("Missing issuance write");
      for (const [path, expected] of Object.entries(filter)) {
        const value = order.get(path);
        if (path === "items") {
          if (value.length !== expected.$size) return null;
        } else if (expected?.$exists !== undefined) {
          if ((value !== undefined) !== expected.$exists) return null;
        } else if (String(value) !== String(expected)) return null;
      }
      order.set(update.$set);
      for (const path of Object.keys(update.$unset ?? {})) order.set(path, undefined);
      if ((fault === "saved" && update.$set["payment.issuance.authority"]) ||
          (fault === "committed" && update.$set["payment.authority"])) throw new Error("lost acknowledgement");
      return order.toObject();
    });
    vi.spyOn(Order.collection, "findOne").mockImplementation(async () => order.toObject());
    expect(await issueClaimedPayment(claim, [item], [item], "")).toEqual({ outcome: "unknown" });
    expect(write).toHaveBeenCalledTimes(fault === "saved" ? 2 : 3);
    expect(order.validateSync()).toBeUndefined();
    expect(order.stockRestored).toBe(false);
    if (fault === "saved") {
      expect(order.payment.issuance.authority).toBe(authority);
      expect(order.payment.retryToken).toBe(token);
      expect(order.payment.issuance.reservations[0].fifoUnitCost).toBe(0);
    } else {
      expect(order.payment.authority).toBe(authority);
      expect(order.payment.retryToken).toBeUndefined();
    }
    expect(safeAttemptFilter(order.toObject())).toBeNull();
    expect(await issueClaimedPayment(claim, [item], [item], "")).toEqual({ outcome: "unknown" });
    expect(requestPayment).toHaveBeenCalledTimes(1);
  });

  it("preserves the owned proof write and exact retry predicates through Mongoose casting", async () => {
    const proof = { orderId: String(id), amount: 3100, authority: "PRIVATE", currency: "IRT", verifiedAt: at };
    const write = vi.spyOn(Order.collection, "findOneAndUpdate").mockResolvedValue(null);
    await Order.findOneAndUpdate(
      { _id: id, "payment.retryToken": "verify-test", "payment.authority": proof.authority, totalAmount: proof.amount },
      { $set: { "payment.status": "failed", "payment.unpaidProof": proof }, $unset: { "payment.retryToken": "" } }
    );
    const update = write.mock.calls[0][1];
    if (Array.isArray(update) || !update.$set) throw new Error("Missing proof update");
    const stored = update.$set;
    expect(stored["payment.status"]).toBe("failed");
    expect(stored["payment.unpaidProof"].toBSON()).toStrictEqual(proof);
    expect(stored.updatedAt).toBeInstanceOf(Date);
    const filter = safeAttemptFilter({
      _id: id, totalAmount: proof.amount, stockRestored: true,
      payment: { status: "failed", method: "zarinpal", authority: proof.authority, unpaidProof: proof },
    });
    await Order.findOneAndUpdate({ _id: id, ...filter }, { $set: { "payment.retryToken": "retry-test" } });
    expect(write.mock.calls[1][0]).toEqual({
      _id: id, totalAmount: proof.amount, stockRestored: true,
      "payment.method": "zarinpal", "payment.status": "failed", "payment.authority": proof.authority,
      "payment.retryToken": { $exists: false }, "payment.unpaidProof.amount": proof.amount,
      "payment.issuance": { $exists: false },
      "payment.unpaidProof.authority": proof.authority, "payment.unpaidProof.orderId": String(id),
      "payment.unpaidProof.verifiedAt": at, "payment.unpaidProof.currency": "IRT",
    });
  });

  it("only exposes a review flag for unresolved attempts, never the authority or proof", async () => {
    const raw = fixture();
    const proof = { orderId: String(id), amount: 3100, authority: "PRIVATE", currency: "IRT", verifiedAt: at };
    const find = vi.spyOn(Order.collection, "findOne");
    for (const [payment, stockRestored, held] of [
      [{ status: "pending", method: "zarinpal", authority: "PRIVATE" }, false, true],
      [{ status: "pending", method: "manual", authority: "" }, false, false],
      [{ status: "pending", method: "zarinpal", authority: "", retryToken: "PRIVATE" }, false, true],
      [{ status: "pending", method: "zarinpal", authority: "", issuance: {
        token: "PRIVATE", priorAuthority: "", authority: "PRIVATE",
        reservations: [{ product: "PRIVATE", supplier: "PRIVATE", quantity: 1, fifoUnitCost: 0 }],
      } }, false, true],
      [{ status: "failed", method: "zarinpal", authority: "PRIVATE" }, true, true],
      [{ status: "failed", method: "zarinpal", authority: "PRIVATE", unpaidProof: proof }, true, false],
      [{ status: "failed", method: "zarinpal", authority: "PRIVATE", unpaidProof: proof }, false, true],
    ] as const) {
      const order = new Order({
        ...raw, customer: owner, payment, stockRestored, status: "pending_payment",
        items: raw.items.map((item: typeof retail) => ({ ...item, supplier: new Types.ObjectId() })),
      });
      expect(order.validateSync()).toBeUndefined();
      find.mockResolvedValueOnce(order.toObject());
      const body = await (await GET(request("id=" + id))).json();
      expect(body.paymentReviewRequired).toBe(held ? true : undefined);
      expect(body.payment).toStrictEqual({ method: payment.method, status: payment.status, refId: "", paidAt: null });
      expect(JSON.stringify(body)).not.toMatch(/PRIVATE|authority|retryToken|unpaidProof|stockRestored/);
    }
  });

  it("exposes only the review flag for a marked checkout or interrupted refund", async () => {
    const find = vi.spyOn(Order.collection, "findOne");
    for (const fields of [
      { status: "pending_payment", checkoutAttempt: "PRIVATE", payment: { status: "pending", method: "manual" } },
      { status: "processing", settlement: { fence: "PRIVATE", disposition: { action: "refund" } } },
    ]) {
      find.mockResolvedValueOnce({ ...fixture(), ...fields });
      const body = await (await GET(request("id=" + id))).json();
      expect(body.paymentReviewRequired).toBe(true);
      expect(JSON.stringify(body)).not.toMatch(/PRIVATE|checkoutAttempt|settlement|disposition|fence/);
    }
  });

  it("drops malformed nested values even under allowed field names", async () => {
    const raw = fixture();
    vi.spyOn(Order.collection, "findOne").mockResolvedValue({
      ...raw, payment: { ...payment, refId: hidden }, shipping: { trackingCode: hidden },
      shippingAddress: { address: hidden }, discount: { code: hidden, amount: 100 },
      items: [{ ...retail, sku: hidden, image: [hidden] }],
      statusHistory: [{ status: "confirmed", at, note: hidden }, { status: hidden, at }],
    });
    const response = await GET(request("id=" + id));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(JSON.stringify(body)).not.toContain("PRIVATE");
    expect(body.payment).toEqual({ status: "paid", method: "zarinpal", paidAt: at.toISOString() });
    expect(body.statusHistory).toEqual([{ status: "confirmed", at: at.toISOString() }]);
    expect(body.items[0]).not.toHaveProperty("sku");
  });

  it("returns the same 404 for another customer's order and a missing order", async () => {
    const find = vi.spyOn(Order.collection, "findOne").mockImplementation(async filter =>
      String(filter.customer) === String(owner) && String(filter._id) === String(id) ? fixture() : null
    );
    const missing = await GET(request("id=" + new Types.ObjectId()));
    auth.mockResolvedValue({ id: String(new Types.ObjectId()) });
    const foreign = await GET(request("id=" + id));
    expect([missing.status, foreign.status]).toEqual([404, 404]);
    expect(await foreign.json()).toEqual(await missing.json());
    expect(find.mock.calls[1][0]).toEqual({ _id: id, customer: expect.any(Types.ObjectId) });
  });

  it("rejects unauthenticated requests before querying", async () => {
    auth.mockResolvedValue(null);
    const find = vi.spyOn(Order, "findOne");
    expect((await GET(request("id=" + id))).status).toBe(401);
    expect(find).not.toHaveBeenCalled();
  });
});

describe("customer support order picker", () => {
  afterEach(() => vi.restoreAllMocks());

  it("maps only owned paid and refunded orders to their suppliers without payables", async () => {
    auth.mockResolvedValue({ token: { id: String(owner) }, error: null });
    const seller = new Supplier({
      user: new Types.ObjectId(), businessName: "فروشگاه رز", contactPhone: "09120000000",
      balance: 900, bankAccount: { iban: "PRIVATE" },
    });
    expect(seller.validateSync()).toBeUndefined();
    const rows = [
      [owner, "paid"], [owner, "refunded"], [owner, "pending"], [new Types.ObjectId(), "paid"],
    ].map(([customer, status]) => {
      const item = { ...retail, supplier: seller._id, product: new Types.ObjectId(), supplierPrice: 450 };
      const order = new Order({ customer, payment: { status }, totalAmount: 1600, items: [item], createdAt: at });
      const suborder = new SupplierOrder({
        order: order._id, supplier: seller._id, items: [item], amountOwed: 900, status: "confirmed",
      });
      expect(order.validateSync()).toBeUndefined();
      expect(suborder.validateSync()).toBeUndefined();
      return { order: order.toObject(), suborder: suborder.toObject() };
    });
    const orders = vi.spyOn(Order.collection, "find");
    vi.mocked(orders, { partial: true }).mockImplementation(filter => ({
      toArray: async () => rows.filter(({ order }) =>
        String(order.customer) === String(filter.customer) &&
        filter["payment.status"].$in.includes(order.payment.status)
      ).map(({ order }) => ({ ...order, ...hidden })),
    }));
    const groups = vi.spyOn(SupplierOrder.collection, "find");
    vi.mocked(groups, { partial: true }).mockImplementation(filter => ({
      toArray: async () => rows.filter(({ suborder }) =>
        filter.order.$in.some((key: Types.ObjectId) => key.equals(suborder.order))
      ).map(({ suborder }) => ({ ...suborder, ...hidden })),
    }));
    const suppliers = vi.spyOn(Supplier.collection, "find");
    vi.mocked(suppliers, { partial: true }).mockReturnValue({
      toArray: async () => [{ ...seller.toObject(), ...hidden }],
    });
    const response = await eligibleOrders(request(""));
    expect(response.status).toBe(200);
    expect(auth).toHaveBeenCalledWith(expect.any(NextRequest), ["customer"]);
    expect(orders.mock.calls[0][0]).toEqual({ customer: owner, "payment.status": { $in: ["paid", "refunded"] } });
    expect(orders.mock.calls[0][1]).toMatchObject({
      projection: { _id: 1, totalAmount: 1, createdAt: 1 }, limit: 50, sort: { createdAt: -1 },
    });
    expect(groups.mock.calls[0][0]).toEqual({ order: { $in: [rows[0].order._id, rows[1].order._id] } });
    expect(groups.mock.calls[0][1]?.projection).toEqual({ _id: 1, order: 1, supplier: 1, status: 1 });
    expect(await response.json()).toStrictEqual(rows.slice(0, 2).map(({ order, suborder }) => ({
      orderId: String(order._id), orderShortId: String(order._id).slice(-8),
      totalAmount: 1600, createdAt: at.toISOString(),
      suppliers: [{
        supplierOrderId: String(suborder._id), supplierId: String(seller._id),
        businessName: "فروشگاه رز", status: "confirmed",
      }],
    })));
  });

  it("rejects noncustomers before loading orders", async () => {
    auth.mockResolvedValue({ error: new Response(null, { status: 403 }) });
    const find = vi.spyOn(Order, "find");
    expect((await eligibleOrders(request(""))).status).toBe(403);
    expect(find).not.toHaveBeenCalled();
  });
});
