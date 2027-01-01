import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { admitsLegacyWrite } from "@/lib/settlement-control";
import { checkoutAttempts, withIsolatedCheckout } from "@/lib/checkout-attempt";
import mongoose, { mongo } from "mongoose";
import { randomUUID } from "node:crypto";
import { GET as checkoutStatus } from "@/app/api/checkout/route";

vi.mock("@/lib/settlement-control", () => ({ admitsLegacyWrite: vi.fn(async () => true) }));

const mocks = vi.hoisted(() => ({
  executeEffects: vi.fn(),
  deliveredPayable: vi.fn(),
  dbConnect: vi.fn(),
  requireAuth: vi.fn(),
  requireRoleOrError: vi.fn(),
  fireOrderSmsEvent: vi.fn(),
  unauthorized: vi.fn(),
  serverError: vi.fn(),
  productFind: vi.fn(),
  productFindById: vi.fn(),
  productFindOneAndUpdate: vi.fn(),
  inventoryMovementExists: vi.fn(),
  orderCreate: vi.fn(),
  orderFindOne: vi.fn(),
  orderFind: vi.fn(),
  updateOne: vi.fn(),
  verifyPayment: vi.fn(),
  orderFindOneAndUpdate: vi.fn(),
  orderFindById: vi.fn(),
  orderFindByIdAndUpdate: vi.fn(),
  supplierOrderCreate: vi.fn(),
  supplierOrderDeleteMany: vi.fn(),
  supplierFindById: vi.fn(),
  userFind: vi.fn(),
  inventoryMovementCreate: vi.fn(),
  couponFindByIdAndUpdate: vi.fn(),
  couponUsageUpdateOne: vi.fn(),
  sendNewOrderNotification: vi.fn(),
  sendAdminNewOrderNotification: vi.fn(),
  sendAdminOrderStatusNotification: vi.fn(),
  notifyOrderEvent: vi.fn(),
  recordOrderSales: vi.fn(),
  reverseOrderSales: vi.fn(),
  requestPayment: vi.fn(),
  reserveStock: vi.fn(),
  restoreStock: vi.fn(),
}));

vi.mock("@/lib/checkout-effects", async importOriginal => {
  const actual = await importOriginal<typeof import("@/lib/checkout-effects")>();
  return { ...actual, checkoutEffects: () => ({
    prepare: async (body: { items: { variantId?: string }[] }, _customer: string, identities: Map<string, { sourcing: string }>) =>
      ({ subtotal: 300000, total: 300000, coupon: null, lines: [{
        product: PRODUCT_ID, variant: body.items[0].variantId ?? null, quantity: 2, price: CART_PRICE, original: CART_PRICE,
        seller: SUPPLIER_ID, source: identities.get(PRODUCT_ID)!.sourcing, wholesale: reservedProduct().variants[0].supplierPrice,
        cost: 0,
      }] }),
    execute: mocks.executeEffects, verify: async () => undefined,
  }) };
});
vi.mock("@/lib/product-sales", () => ({ recordOrderSales: mocks.recordOrderSales, reverseOrderSales: mocks.reverseOrderSales }));
vi.mock("@/lib/sms-order-events", () => ({ buildSmsEventMarker: vi.fn(), fireOrderSmsEvent: mocks.fireOrderSmsEvent }));
vi.mock("@/lib/dbConnect", () => ({ dbConnect: mocks.dbConnect }));
vi.mock("@/lib/auth-utils", () => ({
  requireAuth: mocks.requireAuth,
  requireRoleOrError: mocks.requireRoleOrError,
  unauthorized: mocks.unauthorized,
  serverError: mocks.serverError,
}));
vi.mock("@/models/Product", () => ({
  default: {
    find: mocks.productFind,
    findById: mocks.productFindById,
    // The REAL restoreOrderStock → real restoreStock runs against this seam.
    findOneAndUpdate: mocks.productFindOneAndUpdate,
  },
}));
vi.mock("@/models/Order", () => ({
  default: {
    create: mocks.orderCreate,
    findOne: mocks.orderFindOne,
    find: mocks.orderFind,
    updateOne: mocks.updateOne,
    findOneAndUpdate: mocks.orderFindOneAndUpdate,
    findById: mocks.orderFindById,
    findByIdAndUpdate: mocks.orderFindByIdAndUpdate,
  },
}));
vi.mock("@/models/SupplierOrder", () => ({
  default: {
    create: mocks.supplierOrderCreate,
    exists: mocks.deliveredPayable,
    deleteMany: mocks.supplierOrderDeleteMany,
  },
}));
vi.mock("@/models/Supplier", () => ({
  default: { findById: mocks.supplierFindById },
}));
vi.mock("@/models/User", () => ({ default: { find: mocks.userFind, findById: () => ({ select: () => ({ lean: async () => null }) }) } }));
vi.mock("@/models/InventoryMovement", () => ({
  default: {
    create: mocks.inventoryMovementCreate,
    exists: mocks.inventoryMovementExists,
  },
}));
vi.mock("@/models/Coupon", () => ({
  default: { findByIdAndUpdate: mocks.couponFindByIdAndUpdate },
}));
vi.mock("@/models/CouponUsage", () => ({
  default: { updateOne: mocks.couponUsageUpdateOne },
}));
vi.mock("@/lib/telegram", () => ({
  sendNewOrderNotification: mocks.sendNewOrderNotification,
  sendAdminNewOrderNotification: mocks.sendAdminNewOrderNotification,
  sendAdminOrderStatusNotification: mocks.sendAdminOrderStatusNotification,
}));
vi.mock("@/lib/notifications", () => ({
  notifyOrderEvent: mocks.notifyOrderEvent,
}));
vi.mock("@/lib/zarinpal", () => ({ requestPayment: mocks.requestPayment, verifyPayment: mocks.verifyPayment }));
// Keep the REAL restoreOrderStock (Order.stockRestored claim → per-item
// variant-routed restore through Product seams) and the REAL
// releaseCouponUsage — only the DB primitives are stubbed. The route's own
// reserveStock is stubbed at the same seam.
vi.mock("@/lib/inventory", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/inventory")>();
  return {
    ...actual,
    reserveStock: mocks.reserveStock,
    restoreStock: mocks.restoreStock,
  };
});

import { POST } from "@/app/api/checkout/route";
import { GET as adminDetail, PUT as adminUpdate } from "@/app/api/admin/orders/route";
import { POST as refund } from "@/app/api/admin/orders/refund/route";
import { cleanupAbandonedPayments } from "@/lib/payment-cleanup";
import { GET as verify } from "@/app/api/payment/verify/route";
import { POST as cancel } from "@/app/api/orders/[id]/cancel/route";
import { POST as retry } from "@/app/api/payment/retry/route";
import { NextRequest } from "next/server";
import { Types } from "mongoose";

// The real issuance and compensation helpers run against mocked MongoDB calls.

const CUSTOMER_ID = "d".repeat(24);
const PRODUCT_ID = "6aaab0a2351255a9fdea54cf";
const VARIANT_ID = "6aaab0a2351255a9fdea54d0";
const SUPPLIER_ID = "6aaab0a2351255a9fdea5400";
let ORDER_ID = "6aabc47f317341a4178289ff";
const COUPON_ID = "e".repeat(24);
const CART_PRICE = 150000;
const AUTHORITY = "A" + "0".repeat(32) + "123";

const ORIGINAL_MERCHANT_ID = process.env.ZARINPAL_MERCHANT_ID;

/** The product document reserveStock() returns after a successful reservation. */
function reservedProduct() {
  return {
    _id: PRODUCT_ID,
    name: "پیراهن دموی E2E",
    price: CART_PRICE,
    supplier: SUPPLIER_ID,
    sourcing: "consignment",
    isActive: true,
    hasVariants: true,
    stock: 5,
    variants: [
      {
        _id: VARIANT_ID,
        sku: "E2EDEMO-RED-M",
        price: CART_PRICE,
        supplierPrice: 110000,
        stock: 2,
        isActive: true,
        images: [],
        attributes: [
          { name: "رنگ", value: "قرمز" },
          { name: "سایز", value: "M" },
        ],
      },
    ],
  };
}

/** The lean() product read used by the reservation-failure error branch. */
function currentProduct(stock: number) {
  return {
    select: () => ({
      lean: async () => ({
        name: "پیراهن دموی E2E",
        stock,
        variants: [
          {
            _id: VARIANT_ID,
            stock,
            isActive: true,
            attributes: [
              { name: "رنگ", value: "قرمز" },
              { name: "سایز", value: "M" },
            ],
          },
        ],
      }),
    }),
  };
}

function payload(overrides: Record<string, unknown> = {}) {
  return {
    items: [
      {
        id: PRODUCT_ID,
        variantId: VARIANT_ID,
        quantity: 2,
        price: CART_PRICE,
        name: "پیراهن دموی E2E",
      },
    ],
    shippingAddress: {
      fullName: "E2E Customer",
      phone: "09120000000",
      address: "Tehran, Some Street 1",
      postalCode: "1234567890",
    },
    paymentMethod: "zarinpal",
    ...overrides,
  };
}

async function callCheckout(body: Record<string, unknown>) {
  const req = new Request("http://localhost/api/checkout", { method: "POST", body: JSON.stringify(body) });
  return POST(req as unknown as Parameters<typeof POST>[0]);
}

/** The order doc releaseCouponUsage() reads when a coupon WAS claimed. */
const ORDER_WITH_COUPON = {
  discount: { couponId: COUPON_ID, released: false },
  customer: CUSTOMER_ID,
};

beforeAll(() => {
  // The route reads the merchant id per request; every test re-seeds one in
  // beforeEach so the success/502 paths are reachable (the 503 test deletes
  // it locally — beforeEach restores it for the next test).
});

afterAll(() => {
  if (ORIGINAL_MERCHANT_ID === undefined) {
    delete process.env.ZARINPAL_MERCHANT_ID;
  } else {
    process.env.ZARINPAL_MERCHANT_ID = ORIGINAL_MERCHANT_ID;
  }
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(admitsLegacyWrite).mockResolvedValue(true);
  ORDER_ID = "6aabc47f317341a4178289ff";
  // Fresh merchant config per test (the 503 test deletes it locally).
  process.env.ZARINPAL_MERCHANT_ID = "test-merchant-id";
  mocks.dbConnect.mockResolvedValue(undefined);
  mocks.requireRoleOrError.mockResolvedValue({ token: { id: CUSTOMER_ID } });
  mocks.updateOne.mockResolvedValue({ matchedCount: 1 });
  mocks.serverError.mockImplementation(() => new Response(null, { status: 500 }));
  mocks.requireAuth.mockResolvedValue({
    id: CUSTOMER_ID,
    phone: "09120000000",
    name: "E2E Customer",
    role: "customer",
  });
  mocks.productFind.mockReturnValue({ select: () => ({ lean: async () => [reservedProduct()] }) });
  mocks.reserveStock.mockResolvedValue(reservedProduct());
  mocks.orderCreate.mockImplementation(async (order) => {
    ORDER_ID = String(order._id);
    return order;
  });
  mocks.supplierOrderCreate.mockResolvedValue({ _id: "supplier-order" });
  mocks.orderFindByIdAndUpdate.mockResolvedValue({ _id: ORDER_ID });
  mocks.supplierFindById.mockReturnValue({
    select: () => ({ lean: async () => null }),
  });
  mocks.userFind.mockReturnValue({ select: () => ({ lean: async () => [] }) });
  mocks.requestPayment.mockResolvedValue({ outcome: "definitely-not-issued", reason: "amount" });
  mocks.orderFindOne.mockImplementation(readIssued);
  mocks.productFindOneAndUpdate.mockResolvedValue({ _id: PRODUCT_ID });
  mocks.inventoryMovementExists.mockResolvedValue(null);
  // Real rollback-helper seams on the Order model:
  //  - cancel claim (filter carries status: "pending_payment") → succeeds
  //  - stockRestored claim (filter carries stockRestored: false) → returns the
  //    committed items so the REAL restoreOrderStock routes the restore
  //  - releaseCouponUsage's released-claim (filter carries
  //    "discount.released") → chainable .lean() (it calls .lean() directly)
  mocks.orderFindOneAndUpdate.mockImplementation((filter: Record<string, unknown>, update) => {
    if (update.$set?.["payment.issuance"] || update.$set?.["payment.authority"] ||
        update.$set?.["payment.issuance.authority"]) return issuanceWrite(filter, update);
    if (filter.stockRestored === false && typeof filter["payment.retryToken"] !== "string") {
      return {
        select: () => ({
          lean: async () => ({
            items: [
              { product: PRODUCT_ID, quantity: 2, variantId: VARIANT_ID },
            ],
          }),
        }),
      };
    }
    if (filter["discount.released"] !== undefined) {
      return {
        lean: async () => ({
          discount: { couponId: COUPON_ID },
          customer: CUSTOMER_ID,
        }),
      };
    }
    return Promise.resolve({ _id: ORDER_ID, status: "cancelled", payment: { status: "canceled" } });
  });
  // releaseCouponUsage reads the order: default = no coupon on the order.
  mocks.orderFindById.mockReturnValue({
    select: () => ({ lean: async () => ({ discount: null, customer: CUSTOMER_ID }) }),
  });
  mocks.restoreStock.mockResolvedValue(undefined);
  mocks.couponFindByIdAndUpdate.mockResolvedValue({});
  mocks.couponUsageUpdateOne.mockResolvedValue({});
});

function issuanceWrite(filter: Record<string, unknown>, update: { $set: Record<string, unknown> }) {
  return Promise.resolve({
    _id: filter._id,
    payment: { issuance: update.$set["payment.issuance"], authority: update.$set["payment.authority"] },
  });
}

function readIssued(filter: Record<string, unknown>) {
  return { select: () => ({ lean: async () => ({ payment: {
    retryToken: filter["payment.retryToken"], issuance: { authority: filter["payment.issuance.authority"] },
  } }) }) };
}

describe("POST /api/checkout — definitive preflight rejection", () => {
  it("rolls the committed order + reservation back when no request was sent", async () => {
    const res = await callCheckout(payload());
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("مبلغ سفارش");
    // The leak precondition: stock WAS reserved and the order WAS committed.
    expect(mocks.reserveStock).toHaveBeenCalledTimes(1);
    expect(mocks.reserveStock).toHaveBeenCalledWith(PRODUCT_ID, 2, VARIANT_ID, SUPPLIER_ID, "consignment");
    expect(mocks.orderCreate).toHaveBeenCalledTimes(1);
    expect(mocks.supplierOrderCreate).toHaveBeenCalledTimes(1);

    // Rollback step 1 — the SAME atomic cancellation claim as
    // cleanupAbandonedPayments/orders-cancel (only an unpaid pending order).
    const cancelCall = mocks.orderFindOneAndUpdate.mock.calls.find(
      ([, update]) => update.$set?.status === "cancelled"
    );
    expect(cancelCall).toBeDefined();
    expect(cancelCall![0]).toMatchObject({
      settlement: { $exists: false }, customer: CUSTOMER_ID, totalAmount: 300000, "payment.issuance.token": mocks.orderCreate.mock.calls[0][0].payment.retryToken,
      _id: ORDER_ID,
      status: "pending_payment",
      "payment.status": "pending", "payment.method": "zarinpal", "payment.authority": "",
        "payment.retryToken": mocks.orderCreate.mock.calls[0][0].payment.retryToken, stockRestored: false,
    });
    const cancelUpdate = cancelCall![1] as {
      $set: Record<string, unknown>;
      $push: { statusHistory: { status: string; note: string } };
    };
    expect(cancelUpdate.$set).toEqual({
      status: "cancelled",
      "payment.status": "canceled",
    });
    expect(cancelUpdate.$push.statusHistory.status).toBe("cancelled");
    expect(cancelUpdate.$push.statusHistory.note.length).toBeGreaterThan(0);

    // Rollback step 2 — stockRestored claim, then the variant-routed restore
    // through the REAL restoreOrderStock → real restoreStock chain, landing on
    // the Product seam: units return to the VARIANT stock (not the product
    // summary alone) via the same $inc shape restoreStock uses.
    const claimCall = mocks.orderFindOneAndUpdate.mock.calls.find(
      ([filter]) => filter.stockRestored === false && filter["payment.retryToken"]?.$exists === false
    );
    expect(claimCall).toBeDefined();
    expect(claimCall![0]).toEqual({ _id: ORDER_ID, stockRestored: false, settlement: { $exists: false }, checkoutAttempt: { $exists: false },
      "payment.retryToken": { $exists: false } });
    expect(mocks.orderFindOneAndUpdate).toHaveBeenCalledWith(
      { _id: ORDER_ID, stockRestored: false, settlement: { $exists: false }, checkoutAttempt: { $exists: false }, "payment.retryToken": expect.any(String) },
      { $set: { stockRestored: true }, $unset: { "payment.retryToken": "" } }
    );
    expect(mocks.productFindOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.productFindOneAndUpdate).toHaveBeenCalledWith(
      { _id: PRODUCT_ID, "variants._id": VARIANT_ID },
      {
        $inc: {
          "variants.$.stock": 2,
          "variants.$.stockVersion": 1,
          stock: 2,
        },
      }
    );

    // Rollback step 3 — the coupon claim is released when applicable (here:
    // no coupon on the order → the idempotent release is a no-op).
    expect(mocks.couponFindByIdAndUpdate).not.toHaveBeenCalled();

    // The order is never deleted — its FIFO sale movements are committed.
    expect(mocks.supplierOrderDeleteMany).not.toHaveBeenCalled();

    // Ordering: reserve → ... → rollback restore (never restored before reserving).
    const reservedAt = mocks.reserveStock.mock.invocationCallOrder[0];
    const restoredAt = mocks.productFindOneAndUpdate.mock.invocationCallOrder[0];
    expect(reservedAt).toBeLessThan(restoredAt);
  });

  it("releases the coupon usage when the order carries a coupon claim", async () => {
    mocks.orderFindById.mockReturnValue({
      select: () => ({ lean: async () => ORDER_WITH_COUPON }),
    });

    const res = await callCheckout(payload());

    expect(res.status).toBe(400);
    expect(mocks.couponFindByIdAndUpdate).toHaveBeenCalledWith(COUPON_ID, {
      $inc: { usedCount: -1 },
    });
    expect(mocks.couponUsageUpdateOne).toHaveBeenCalledWith(
      { coupon: COUPON_ID, user: CUSTOMER_ID },
      { $inc: { count: -1 } }
    );
  });

  it("returns review when rollback loses its write acknowledgement", async () => {
    const write = mocks.orderFindOneAndUpdate.getMockImplementation()!;
    mocks.orderFindOneAndUpdate.mockImplementation((filter, update) =>
      update.$set?.status === "cancelled" ? Promise.reject(new Error("write conflict")) : write(filter, update));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await callCheckout(payload());

    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.message).toContain("دوباره پرداخت نکنید");
    expect(body.orderId).toBe(ORDER_ID);
    expect(body).not.toHaveProperty("paymentUrl");
    // Not swallowed silently — the failure is logged server-side.
    expect(errSpy).toHaveBeenCalled();
    expect(mocks.productFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mocks.orderFindById).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });
});

describe("POST /api/checkout — gateway unconfigured (503)", () => {
  it("reservation → missing merchant config → rollback → unchanged 503", async () => {
    mocks.requestPayment.mockResolvedValue({ outcome: "definitely-not-issued", reason: "configuration" });

    const res = await callCheckout(payload());

    // The response body/status are byte-identical to the pre-fix behavior.
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe(
      "درگاه پرداخت آنلاین پیکربندی نشده است. لطفاً روش پرداخت نقدی را انتخاب کنید."
    );

    // The gateway was never called, but the leak precondition existed:
    // The local provider preflight rejects before sending a network request.
    expect(mocks.requestPayment).toHaveBeenCalledTimes(1);
    expect(mocks.reserveStock).toHaveBeenCalledTimes(1);
    expect(mocks.orderCreate).toHaveBeenCalledTimes(1);
    expect(mocks.supplierOrderCreate).toHaveBeenCalledTimes(1);

    // SAME established lifecycle as the 502 path:
    expect(mocks.orderFindOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        settlement: { $exists: false },
        _id: ORDER_ID,
        status: "pending_payment",
        "payment.status": "pending", "payment.method": "zarinpal", "payment.authority": "",
        "payment.retryToken": mocks.orderCreate.mock.calls[0][0].payment.retryToken, stockRestored: false,
      }),
      expect.objectContaining({
        $set: { status: "cancelled", "payment.status": "canceled" },
      }), { new: true }
    );
    expect(mocks.productFindOneAndUpdate).toHaveBeenCalledWith(
      { _id: PRODUCT_ID, "variants._id": VARIANT_ID },
      {
        $inc: {
          "variants.$.stock": 2,
          "variants.$.stockVersion": 1,
          stock: 2,
        },
      }
    );
    // No coupon on this order → no coupon-store writes; nothing deleted.
    expect(mocks.couponFindByIdAndUpdate).not.toHaveBeenCalled();
    expect(mocks.supplierOrderDeleteMany).not.toHaveBeenCalled();

    // Ordering: reserve → rollback restore.
    const reservedAt = mocks.reserveStock.mock.invocationCallOrder[0];
    const restoredAt = mocks.productFindOneAndUpdate.mock.invocationCallOrder[0];
    expect(reservedAt).toBeLessThan(restoredAt);
  });
});

describe("POST /api/checkout — success paths unchanged", () => {
  it("holds the generated order ID after an uncertain initial insert", async () => {
    mocks.orderCreate.mockRejectedValueOnce(new Error("lost acknowledgement"));
    const response = await callCheckout(payload());
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({
      status: "pending", orderId: String(mocks.orderCreate.mock.calls[0][0]._id),
      message: expect.stringContaining("دوباره پرداخت نکنید"),
    });
    expect(mocks.requestPayment).not.toHaveBeenCalled();
    expect(mocks.restoreStock).not.toHaveBeenCalled();
    expect(mocks.couponFindByIdAndUpdate).not.toHaveBeenCalled();
  });

  it.each(["unknown", "throw", "mismatched read", "lost preparation"] as const)("holds initial issuance on %s", async mode => {
    mocks.requestPayment.mockResolvedValue({ outcome: "unknown" });
    if (mode === "throw") mocks.requestPayment.mockRejectedValue(new Error("timeout"));
    if (mode === "mismatched read") {
      mocks.requestPayment.mockResolvedValue({ outcome: "issued", authority: AUTHORITY, redirectUrl: "/mock" });
      mocks.orderFindOne.mockReturnValue({ select: () => ({ lean: async () => ({
        payment: { issuance: { authority: "another" } },
      }) }) });
    }
    if (mode === "lost preparation") mocks.orderFindOneAndUpdate.mockResolvedValueOnce(null);
    const response = await callCheckout(payload());
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({
      status: "pending", orderId: ORDER_ID, message: expect.stringContaining("دوباره پرداخت نکنید"),
    });
    expect(mocks.requestPayment).toHaveBeenCalledTimes(mode === "lost preparation" ? 0 : 1);
    expect(mocks.orderFindOneAndUpdate).toHaveBeenCalledTimes(mode === "mismatched read" ? 2 : 1);
    for (const effect of [mocks.restoreStock, mocks.productFindOneAndUpdate,
      mocks.couponUsageUpdateOne, mocks.couponFindByIdAndUpdate]) expect(effect).not.toHaveBeenCalled();
  });

  it.each(["before", "after"] as const)("holds initial issuance on lost acknowledgement %s saving the authority", async when => {
    const issued = { outcome: "issued", authority: AUTHORITY, redirectUrl: "/mock" };
    mocks.requestPayment.mockResolvedValue(issued);
    const persisted: Record<string, unknown> = {};
    mocks.orderFindOneAndUpdate.mockImplementation(async (filter, update) => {
      if (update.$set["payment.issuance.authority"]) {
        if (when === "after") Object.assign(persisted, update.$set);
        throw new Error("lost write acknowledgement");
      }
      Object.assign(persisted, update.$set);
      return issuanceWrite(filter, update);
    });
    const response = await callCheckout(payload());
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({
      status: "pending", orderId: ORDER_ID, message: expect.stringContaining("دوباره پرداخت نکنید"),
    });
    expect(persisted["payment.issuance.authority"]).toBe(when === "after" ? AUTHORITY : undefined);
    expect(persisted["payment.issuance"]).toMatchObject({
      token: mocks.orderCreate.mock.calls[0][0].payment.retryToken, priorAuthority: "",
      reservations: [{ product: PRODUCT_ID, supplier: SUPPLIER_ID, variantId: VARIANT_ID, quantity: 2 }],
    });
    expect(mocks.requestPayment).toHaveBeenCalledTimes(1);
    expect(mocks.orderFindOneAndUpdate).toHaveBeenCalledTimes(2);
    expect(mocks.productFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mocks.couponUsageUpdateOne).not.toHaveBeenCalled();
  });

  it("zarinpal: redirects with the authority and never rolls back", async () => {
    mocks.requestPayment.mockResolvedValue({
      outcome: "issued", authority: AUTHORITY,
      redirectUrl: `https://sandbox.zarinpal.com/pg/StartPay/${AUTHORITY}`,
    });

    const res = await callCheckout(payload());

    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      orderId: string;
      paymentUrl: string;
    };
    expect(body.orderId).toBe(ORDER_ID);
    expect(body).not.toHaveProperty("authority");
    expect(body.paymentUrl).toContain(AUTHORITY);
    const [stage, saved, commit] = mocks.orderFindOneAndUpdate.mock.calls;
    expect(stage[0]).toMatchObject({
      _id: ORDER_ID, customer: CUSTOMER_ID, totalAmount: 300000, "payment.authority": "",
      "payment.retryToken": mocks.orderCreate.mock.calls[0][0].payment.retryToken,
      "items.0.product": PRODUCT_ID, "items.0.variantId": VARIANT_ID, "items.0.quantity": 2,
      "items.0.supplier": SUPPLIER_ID, stockRestored: false,
    });
    expect(saved[1].$set).toEqual({ "payment.issuance.authority": AUTHORITY });
    expect(commit[0]).toMatchObject({ ...saved[0], "payment.issuance.authority": AUTHORITY });
    expect(saved[0]["payment.issuance"]).toEqual({ $exists: true });
    expect(mocks.orderFindOne).toHaveBeenCalledWith(commit[0]);
    expect(commit[1].$set["payment.authority"]).toBe(AUTHORITY);
    expect(commit[1].$unset).toEqual({ "payment.retryToken": "", "payment.issuance": "", "payment.unpaidProof": "" });

    // Stock stays reserved for the pending payment — no cancellation claim,
    // no restore, no coupon release.
    expect(mocks.orderFindOneAndUpdate).toHaveBeenCalledTimes(3);
    expect(mocks.restoreStock).not.toHaveBeenCalled();
    expect(mocks.couponFindByIdAndUpdate).not.toHaveBeenCalled();
  });

  it("manual payment: 201 without any gateway call or rollback", async () => {
    const res = await callCheckout(payload({ paymentMethod: "manual" }));

    expect(res.status).toBe(201);
    const body = (await res.json()) as { orderId: string };
    expect(body.orderId).toBe(ORDER_ID);
    const created = mocks.orderCreate.mock.calls[0][0];
    expect(created.settlement).toBeUndefined();
    expect(created.items[0]).toMatchObject({ saleSourcing: "consignment", supplier: SUPPLIER_ID,
      product: PRODUCT_ID, variantId: VARIANT_ID, quantity: 2, price: CART_PRICE, supplierPrice: 110000 });
    expect(mocks.supplierOrderCreate.mock.calls[0][0]._id.toString()).toMatch(/^[a-f0-9]{24}$/);
    expect(mocks.requestPayment).not.toHaveBeenCalled();
    expect(mocks.orderFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mocks.restoreStock).not.toHaveBeenCalled();
  });
});

describe("Payment verification and cancellation ownership", () => {
  const pending = {
    _id: ORDER_ID, customer: CUSTOMER_ID, totalAmount: 300000, status: "pending_payment",
    items: [{ product: PRODUCT_ID, variantId: VARIANT_ID, quantity: 2, supplier: SUPPLIER_ID }],
    stockRestored: false, payment: { method: "zarinpal", authority: AUTHORITY, status: "pending" },
  };
  const query = (value: unknown) => ({ select: () => ({ lean: async () => value }), lean: async () => value });
  const callback = (status: string, authority = AUTHORITY) => verify(new NextRequest(
    `http://localhost/api/payment/verify?orderId=${ORDER_ID}&Authority=${authority}&Status=${status}`
  ));
  const cancelOrder = () => cancel(new NextRequest("http://localhost/api/orders/" + ORDER_ID + "/cancel", {
    method: "POST",
  }), { params: Promise.resolve({ id: ORDER_ID }) });
  const outcome = (status: string) => ({ ...pending, payment: { ...pending.payment, status } });

  beforeEach(() => {
    mocks.orderFindById.mockReturnValueOnce(query(pending));
    mocks.orderFindOne.mockReturnValue(query(pending));
    mocks.verifyPayment.mockResolvedValue({ outcome: "unpaid" });
    mocks.orderFindOneAndUpdate.mockReturnValueOnce(query(pending));
  });

  it.each(["OK", "NOK"])("rejects a stale %s authority before any claim or gateway call", async status => {
    const response = await callback(status, "old");
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ status: "pending", message: expect.stringContaining("دوباره پرداخت نکنید") });
    expect(mocks.orderFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mocks.verifyPayment).not.toHaveBeenCalled();
    expect(mocks.productFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mocks.notifyOrderEvent).not.toHaveBeenCalled();
  });

  it.each(["pending", "paid"])("holds a checkout-only %s marker before gateway verification or retry", async status => {
    const marked = { ...pending, checkoutAttempt: "a".repeat(64),
      payment: { ...pending.payment, status, refId: "12345" } };
    mocks.orderFindById.mockReset().mockReturnValue(query(marked));
    mocks.orderFindOne.mockReturnValue(query(marked));
    expect((await callback("OK")).status).toBe(202);
    expect((await retry(new NextRequest("http://localhost/api/payment/retry", {
      method: "POST", body: JSON.stringify({ orderId: ORDER_ID }),
    }))).status).toBe(409);
    expect(mocks.orderFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mocks.verifyPayment).not.toHaveBeenCalled();
    expect(mocks.requestPayment).not.toHaveBeenCalled();
    expect(mocks.restoreStock).not.toHaveBeenCalled();
  });

  it.each(["verify", "cancel", "retry", "admin", "refund"])(
    "holds an opted-in order on the legacy %s path without compensating or notifying", async action => {
      const protectedOrder = { ...pending, settlement: { fence: "credit:active" } };
      mocks.orderFindById.mockReset();
      mocks.orderFindById.mockReturnValue(action === "admin" ? protectedOrder : query(protectedOrder));
      mocks.orderFindOne.mockReturnValue(query(protectedOrder));
      mocks.orderFindOneAndUpdate.mockReset();
      mocks.orderFindOneAndUpdate.mockReturnValue(query(null));
      const request = (path: string, method: string, body: object) =>
        new NextRequest("http://localhost/api/" + path, { method, body: JSON.stringify(body) });
      const result = action === "verify" ? await callback("OK")
        : action === "cancel" ? await cancelOrder()
        : action === "retry" ? await retry(request("payment/retry", "POST", { orderId: ORDER_ID }))
        : action === "admin" ? await adminUpdate(request("admin/orders?id=" + ORDER_ID, "PUT", { status: "cancelled" }))
        : await refund(request("admin/orders/refund", "POST", { orderId: ORDER_ID, reason: "test" }));
      expect(result.status).toBe(action === "verify" ? 202 : 409);
      if (action === "refund") {
        expect(mocks.orderFindOneAndUpdate.mock.calls[0][0]).toMatchObject({ settlement: { $exists: false } });
      } else {
        expect(mocks.orderFindOneAndUpdate).not.toHaveBeenCalled();
      }
      for (const effect of [mocks.notifyOrderEvent, mocks.recordOrderSales, mocks.reverseOrderSales,
        mocks.productFindOneAndUpdate, mocks.restoreStock, mocks.couponFindByIdAndUpdate,
        mocks.couponUsageUpdateOne, mocks.verifyPayment, mocks.requestPayment, mocks.updateOne]) {
        expect(effect).not.toHaveBeenCalled();
      }
    }
  );

  it.each(["NOK", "OK", "customer"])("reports incomplete %s restoration separately from cancellation", async path => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    if (path === "customer") {
      mocks.orderFindOne.mockReturnValue(query({ ...pending, payment: { method: "manual", status: "pending" } }));
      mocks.orderFindOneAndUpdate.mockReset().mockReturnValueOnce(query(outcome("canceled")))
        .mockReturnValueOnce(query({ items: pending.items })).mockResolvedValueOnce({ _id: ORDER_ID });
    } else mocks.orderFindOneAndUpdate.mockReturnValueOnce(query(outcome("failed")));
    mocks.productFindOneAndUpdate.mockResolvedValue(null);
    const response = path === "customer" ? await cancelOrder() : await callback(path);
    if (path === "customer") expect(await response.json()).toMatchObject({ cancelled: true, stockRestored: false });
    else expect(response.status).toBe(202);
    expect(mocks.orderFindOneAndUpdate.mock.calls[0][0]).toMatchObject({
      "payment.status": "pending", "payment.authority": path === "customer" ? null : AUTHORITY,
      "payment.retryToken": { $exists: false },
    });
    expect(mocks.productFindOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.updateOne.mock.calls[0][1].$push.statusHistory.note).toContain("نیاز به بررسی");
    expect(mocks.notifyOrderEvent.mock.calls[0][0].message).toContain("نیاز به بررسی");
    expect(JSON.stringify(mocks.notifyOrderEvent.mock.calls)).not.toContain("برگردانده شد");
    expect(JSON.stringify(mocks.orderFindOneAndUpdate.mock.calls)).not.toContain("برگردانده شد");
    log.mockRestore();
  });

  it.each([{ issuance: { token: "held" } }, { unpaidProof: { authority: AUTHORITY } }])(
    "holds contradictory paid replay evidence %j without a redirect or side effects", async evidence => {
      mocks.orderFindById.mockReset().mockReturnValue(query({
        ...pending, payment: { ...outcome("paid").payment, refId: "123", ...evidence },
      }));
      const response = await callback("NOK");
      expect(response.status).toBe(202);
      expect(response.headers.get("location")).toBeNull();
      expect(mocks.orderFindOneAndUpdate).not.toHaveBeenCalled();
      expect(mocks.verifyPayment).not.toHaveBeenCalled();
      expect(mocks.recordOrderSales).not.toHaveBeenCalled();
      expect(mocks.notifyOrderEvent).not.toHaveBeenCalled();
    });

  it("keeps a paid order intact when cancellation loses and a duplicate callback arrives", async () => {
    mocks.orderFindOne.mockReturnValue(query({ ...pending, payment: { method: "manual", status: "pending" } }));
    mocks.orderFindOneAndUpdate.mockReset().mockReturnValueOnce(query(null));
    expect((await cancelOrder()).status).toBe(409);
    mocks.orderFindById.mockReset().mockReturnValue(query({ ...pending, payment: { ...outcome("paid").payment, refId: "123" } }));
    expect((await callback("OK")).headers.get("location")).toContain("status=success");
    expect(mocks.orderFindOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.verifyPayment).not.toHaveBeenCalled();
    expect(mocks.productFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mocks.orderFindById).toHaveBeenCalledTimes(1);
    expect(mocks.notifyOrderEvent).not.toHaveBeenCalled();
  });

  it("retains the verification claim on an unknown result and fences subsequent operations", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.verifyPayment.mockResolvedValueOnce({ outcome: "unknown" });
    const res = await callback("OK");
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ status: "pending", orderId: ORDER_ID });
    expect(mocks.orderFindOneAndUpdate).toHaveBeenCalledTimes(1);
    const [filter, update] = mocks.orderFindOneAndUpdate.mock.calls[0];
    expect(filter).toMatchObject({ _id: ORDER_ID, "payment.authority": AUTHORITY, "payment.status": "pending",
      "payment.retryToken": { $exists: false }, stockRestored: false });
    expect(update).toEqual({ $set: { "payment.retryToken": expect.stringMatching(/^verify-/) } });
    expect(mocks.verifyPayment).toHaveBeenCalledWith(pending.totalAmount, AUTHORITY);
    const locked = { ...pending, payment: { ...pending.payment, retryToken: update.$set["payment.retryToken"] } };
    mocks.orderFindById.mockReturnValue(query(locked));
    mocks.orderFindOne.mockReturnValue(query(locked));
    mocks.orderFind.mockReturnValue(query([locked]));
    mocks.orderFindOneAndUpdate.mockImplementation(scope =>
      query(scope["payment.retryToken"]?.$exists === false ? null : locked));
    expect((await callback("OK")).status).toBe(202);
    expect((await callback("NOK")).status).toBe(202);
    expect((await cancelOrder()).status).toBe(409);
    expect((await retry(new NextRequest("http://localhost/api/payment/retry", {
      method: "POST", body: JSON.stringify({ orderId: ORDER_ID }),
    }))).status).toBe(409);
    expect(await cleanupAbandonedPayments()).toBe(0);
    expect(mocks.verifyPayment).toHaveBeenCalledTimes(1);
    expect(mocks.orderFindOneAndUpdate).toHaveBeenCalledTimes(1);
    for (const [guard] of mocks.orderFindOneAndUpdate.mock.calls) {
      expect(guard["payment.retryToken"]).toEqual({ $exists: false });
    }
    for (const effect of [mocks.productFindOneAndUpdate, mocks.restoreStock, mocks.reserveStock,
      mocks.updateOne, mocks.orderFindByIdAndUpdate, mocks.couponFindByIdAndUpdate, mocks.couponUsageUpdateOne,
      mocks.recordOrderSales, mocks.inventoryMovementCreate, mocks.requestPayment, mocks.notifyOrderEvent]) {
      expect(effect).not.toHaveBeenCalled();
    }
    log.mockRestore();
  });

  it("does not apply a paid result when the final claim loses ownership", async () => {
    mocks.verifyPayment.mockResolvedValueOnce({ outcome: "paid", refId: 123 });
    mocks.orderFindOneAndUpdate.mockReset().mockReturnValueOnce(query(pending)).mockReturnValueOnce(query(null));
    mocks.orderFindById.mockReturnValueOnce(query(pending));
    expect((await callback("OK")).status).toBe(202);
    const [claim, commit] = mocks.orderFindOneAndUpdate.mock.calls;
    expect(commit[0]).toMatchObject({ _id: ORDER_ID, totalAmount: pending.totalAmount,
      "payment.authority": AUTHORITY, "payment.retryToken": claim[1].$set["payment.retryToken"] });
    expect(mocks.recordOrderSales).not.toHaveBeenCalled();
    expect(mocks.productFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mocks.notifyOrderEvent).not.toHaveBeenCalled();
    expect(mocks.couponFindByIdAndUpdate).not.toHaveBeenCalled();
  });

  it.each(["paid", "unpaid"] as const)("holds an unacknowledged %s write without repeating effects", async outcome => {
    mocks.verifyPayment.mockResolvedValueOnce({ outcome, refId: 123 });
    mocks.orderFindOneAndUpdate.mockReset().mockReturnValueOnce(query(pending))
      .mockReturnValueOnce({ lean: async () => { throw new Error("lost acknowledgement"); } });
    const response = await callback("NOK");
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ status: "pending" });
    const [claim, commit] = mocks.orderFindOneAndUpdate.mock.calls;
    expect(commit[0]).toMatchObject({
      _id: ORDER_ID, totalAmount: pending.totalAmount, "payment.method": "zarinpal",
      "payment.authority": AUTHORITY, "payment.retryToken": claim[1].$set["payment.retryToken"],
    });
    expect(mocks.orderFindOneAndUpdate).toHaveBeenCalledTimes(2);
    for (const effect of [mocks.recordOrderSales, mocks.productFindOneAndUpdate, mocks.couponFindByIdAndUpdate,
      mocks.couponUsageUpdateOne, mocks.notifyOrderEvent, mocks.fireOrderSmsEvent, mocks.requestPayment]) {
      expect(effect).not.toHaveBeenCalled();
    }
  });

  it("does not compensate a lost failure claim", async () => {
    mocks.orderFindOneAndUpdate.mockReset().mockReturnValueOnce(query(pending)).mockReturnValueOnce(query(null));
    expect((await callback("OK")).status).toBe(202);
    expect(mocks.verifyPayment).toHaveBeenCalledTimes(1);
    expect(mocks.productFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mocks.notifyOrderEvent).not.toHaveBeenCalled();
    expect(mocks.orderFindById).toHaveBeenCalledTimes(1);
  });

  it.each(["NOK", "OK"])("publishes confirmed restoration once only after verified nonpayment on %s", async status => {
    mocks.orderFindOneAndUpdate.mockReturnValueOnce(query(outcome("failed")));
    expect((await callback(status)).headers.get("location")).toContain("status=failed");
    expect(mocks.verifyPayment).toHaveBeenCalledWith(pending.totalAmount, AUTHORITY);
    const [claim, failure] = mocks.orderFindOneAndUpdate.mock.calls;
    expect(failure[0]).toMatchObject({ _id: ORDER_ID, "payment.method": "zarinpal",
      totalAmount: pending.totalAmount, "payment.authority": AUTHORITY,
      "payment.retryToken": claim[1].$set["payment.retryToken"] });
    expect(failure[1].$set["payment.unpaidProof"]).toEqual({
      orderId: ORDER_ID, amount: pending.totalAmount, authority: AUTHORITY, currency: "IRT", verifiedAt: expect.any(Date),
    });
    expect(mocks.notifyOrderEvent).toHaveBeenCalledWith(expect.objectContaining({
      notificationKey: `order_${ORDER_ID}_payment_failed`, message: expect.stringContaining("برگردانده شد"),
    }));
    expect(mocks.productFindOneAndUpdate).toHaveBeenCalledTimes(1);
    mocks.orderFindById.mockReturnValueOnce(query(outcome("failed")));
    expect((await callback("NOK")).status).toBe(202);
    expect(mocks.verifyPayment).toHaveBeenCalledTimes(1);
    expect(mocks.notifyOrderEvent).toHaveBeenCalledTimes(1);
    expect(mocks.productFindOneAndUpdate).toHaveBeenCalledTimes(1);
  });

  it.each(["OK", "NOK"])("fences admin advancement, cancellation and retry while %s awaits a paid result", async status => {
    let finish!: (value: { refId: number; outcome: "paid" }) => void;
    const waiting = new Promise<{ refId: number; outcome: "paid" }>(resolve => { finish = resolve; });
    let started!: () => void;
    const reached = new Promise<void>(resolve => { started = resolve; });
    mocks.verifyPayment.mockImplementationOnce(() => { started(); return waiting; });
    mocks.orderFindOneAndUpdate.mockReset().mockReturnValueOnce(query(pending)).mockReturnValueOnce(query(null))
      .mockReturnValueOnce(query(outcome("paid")));
    const verification = callback(status);
    await reached;
    const activeToken = mocks.orderFindOneAndUpdate.mock.calls[0][1].$set["payment.retryToken"];
    mocks.orderFindById.mockReturnValueOnce({ ...pending, payment: { ...pending.payment, retryToken: activeToken } });
    expect((await adminUpdate(new NextRequest("http://localhost/api/admin/orders?id=" + ORDER_ID, {
      method: "PUT", body: JSON.stringify({ status: "processing" }),
    }))).status).toBe(409);
    expect(mocks.sendAdminOrderStatusNotification).not.toHaveBeenCalled();
    expect(mocks.notifyOrderEvent).not.toHaveBeenCalled();
    expect(mocks.fireOrderSmsEvent).not.toHaveBeenCalled();
    expect((await cancelOrder()).status).toBe(409);
    mocks.orderFindById.mockReturnValueOnce(query(pending));
    expect((await callback("NOK")).status).toBe(202);
    expect((await retry(new NextRequest("http://localhost/api/payment/retry", {
      method: "POST", body: JSON.stringify({ orderId: ORDER_ID }),
    }))).status).toBe(409);
    finish({ outcome: "paid", refId: 123 });
    expect((await verification).headers.get("location")).toContain("status=success");
    const calls = mocks.orderFindOneAndUpdate.mock.calls;
    expect(calls).toHaveLength(3);
    for (const [filter] of calls.slice(0, 2)) {
      expect(filter).toMatchObject({ "payment.authority": AUTHORITY, "payment.retryToken": { $exists: false } });
    }
    expect(calls[2][0]["payment.retryToken"]).toBe(calls[0][1].$set["payment.retryToken"]);
    expect(calls[2][0].totalAmount).toBe(pending.totalAmount);
    expect(calls[2][1].$set["payment.status"]).toBe("paid");
    expect(mocks.recordOrderSales).toHaveBeenCalledTimes(1);
    expect(mocks.productFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mocks.couponFindByIdAndUpdate).not.toHaveBeenCalled();
    expect(mocks.requestPayment).not.toHaveBeenCalled();
    expect(mocks.notifyOrderEvent).toHaveBeenCalledTimes(1);
    expect(mocks.notifyOrderEvent.mock.calls[0][0].type).toBe("payment_paid");
    mocks.orderFindById.mockReturnValueOnce(query({ ...pending, payment: { ...outcome("paid").payment, refId: "123" } }));
    expect((await callback("OK")).headers.get("location")).toContain("status=success");
    expect(mocks.recordOrderSales).toHaveBeenCalledTimes(1);
    expect(mocks.verifyPayment).toHaveBeenCalledTimes(1);
    expect(mocks.fireOrderSmsEvent).toHaveBeenCalledTimes(1);
    expect(mocks.notifyOrderEvent).toHaveBeenCalledTimes(1);
  });

  it.each(["OK", "NOK"])("keeps the claim when %s verification times out", async status => {
    mocks.verifyPayment.mockRejectedValueOnce(new Error("timeout"));
    expect((await callback(status)).status).toBe(202);
    expect(mocks.orderFindOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.orderFindOneAndUpdate.mock.calls[0][1].$set["payment.retryToken"]).toMatch(/^verify-/);
    for (const effect of [mocks.notifyOrderEvent, mocks.fireOrderSmsEvent, mocks.recordOrderSales,
      mocks.productFindOneAndUpdate, mocks.couponFindByIdAndUpdate, mocks.couponUsageUpdateOne]) {
      expect(effect).not.toHaveBeenCalled();
    }
  });

  it("holds an issued authority across cancel, admin cancel, cleanup and retry even before verification", async () => {
    mocks.orderFindById.mockReset().mockResolvedValue({ ...pending, status: "processing" });
    mocks.orderFind.mockReturnValue(query([pending]));
    expect((await cancelOrder()).status).toBe(409);
    expect((await adminUpdate(new NextRequest("http://localhost/api/admin/orders?id=" + ORDER_ID, {
      method: "PUT", body: JSON.stringify({ status: "cancelled" }),
    }))).status).toBe(409);
    expect(await cleanupAbandonedPayments()).toBe(0);
    expect((await retry(new NextRequest("http://localhost/api/payment/retry", {
      method: "POST", body: JSON.stringify({ orderId: ORDER_ID }),
    }))).status).toBe(409);
    for (const effect of [mocks.orderFindOneAndUpdate, mocks.requestPayment, mocks.reserveStock,
      mocks.productFindOneAndUpdate, mocks.couponFindByIdAndUpdate, mocks.couponUsageUpdateOne,
      mocks.notifyOrderEvent, mocks.fireOrderSmsEvent, mocks.reverseOrderSales]) {
      expect(effect).not.toHaveBeenCalled();
    }
  });

  it("preserves role checks and hides foreign orders before either cancellation or retry", async () => {
    mocks.requireRoleOrError.mockResolvedValueOnce({ error: new Response(null, { status: 403 }) });
    expect((await cancelOrder()).status).toBe(403);
    expect(mocks.requireRoleOrError).toHaveBeenCalledWith(expect.any(NextRequest), ["customer"]);
    expect(mocks.orderFindOne).not.toHaveBeenCalled();
    mocks.orderFindOne.mockReturnValue(query(null));
    expect((await cancelOrder()).status).toBe(404);
    expect((await retry(new NextRequest("http://localhost/api/payment/retry", {
      method: "POST", body: JSON.stringify({ orderId: ORDER_ID }),
    }))).status).toBe(404);
    expect(mocks.orderFindOne).toHaveBeenCalledWith({ _id: ORDER_ID, customer: CUSTOMER_ID });
    expect(mocks.orderFindOneAndUpdate).not.toHaveBeenCalled();
  });
});

describe("Paid order administration", () => {
  const paid = { _id: ORDER_ID, customer: CUSTOMER_ID, status: "processing",
    payment: { status: "paid", authority: AUTHORITY }, stockRestored: false };
  const lookup = (order: unknown) => ({
    populate: () => ({ lean: async () => order }),
    select: () => ({ lean: async () => ({ discount: null, customer: CUSTOMER_ID }) }),
  });

  const advance = (status: string) => adminUpdate(new NextRequest("http://localhost/api/admin/orders?id=" + ORDER_ID, {
    method: "PUT", body: JSON.stringify({ status }),
  }));
  const online = { ...paid, totalAmount: 300000, payment: { ...paid.payment, method: "zarinpal", refId: "123" } };
  it.each([
    ["pending_payment", "processing", { status: "pending" }],
    ["pending_payment", "processing", { status: "pending", retryToken: "verify-1" }],
    ["processing", "confirmed", { status: "failed" }],
    ["confirmed", "shipped", { retryToken: "restore-1" }],
    ["shipped", "delivered", { issuance: { token: "issue" } }],
    ["processing", "confirmed", { refId: "" }],
    ["processing", "confirmed", { authority: "" }],
  ] as const)("holds %s → %s for unsettled payment %j", async (status, target, payment) => {
    mocks.orderFindById.mockResolvedValue({ ...online, status, payment: { ...online.payment, ...payment } });
    const response = await advance(target);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining("بررسی") });
    for (const effect of [mocks.orderFindOneAndUpdate, mocks.notifyOrderEvent, mocks.sendAdminOrderStatusNotification,
      mocks.fireOrderSmsEvent, mocks.reverseOrderSales, mocks.productFindOneAndUpdate]) expect(effect).not.toHaveBeenCalled();
  });

  it.each(["manual", "zarinpal"] as const)("fences %s fulfillment against an intervening payment claim", async method => {
    const manual = method === "manual";
    const order = { ...online, status: manual ? "pending_payment" : "processing",
      payment: { method, status: manual ? "pending" : "paid", authority: manual ? "" : AUTHORITY,
        refId: manual ? "" : "123" } };
    mocks.orderFindById.mockResolvedValueOnce(order).mockReturnValueOnce(lookup(order));
    mocks.orderFindOneAndUpdate.mockReturnValueOnce({ lean: async () => null });
    const target = manual ? "processing" : "confirmed";
    expect((await advance(target)).status).toBe(409);
    expect(mocks.orderFindOneAndUpdate.mock.calls[0][0]).toMatchObject({
      _id: ORDER_ID, status: order.status, "payment.method": method, "payment.status": order.payment.status,
      "payment.authority": order.payment.authority, "payment.retryToken": { $exists: false },
      "payment.issuance": { $exists: false }, stockRestored: false,
      ...(manual ? {} : { "payment.refId": "123", totalAmount: order.totalAmount }),
    });
    expect(mocks.sendAdminOrderStatusNotification).not.toHaveBeenCalled();
    expect(mocks.notifyOrderEvent).not.toHaveBeenCalled();
    mocks.orderFindOneAndUpdate.mockReturnValueOnce({ lean: async () => ({ ...order, status: target }) });
    mocks.orderFindById.mockReturnValueOnce(order).mockReturnValueOnce(lookup(order));
    expect((await advance(target)).status).toBe(200);
    expect(mocks.sendAdminOrderStatusNotification).toHaveBeenCalledTimes(1);
    expect(mocks.productFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it("cancels a verified, restored attempt without another stock credit", async () => {
    const proof = { orderId: ORDER_ID, amount: 300000, authority: AUTHORITY, currency: "IRT", verifiedAt: new Date() };
    const failed = { ...paid, status: "pending_payment", stockRestored: true, totalAmount: proof.amount,
      payment: { method: "zarinpal", status: "failed", authority: AUTHORITY, unpaidProof: proof } };
    const cancelled = { ...failed, status: "cancelled", payment: { ...failed.payment, status: "canceled" } };
    mocks.orderFindById.mockReturnValueOnce(failed).mockReturnValue(lookup(cancelled));
    mocks.orderFindOneAndUpdate.mockReturnValueOnce({ lean: async () => cancelled });
    const response = await adminUpdate(new NextRequest("http://localhost/api/admin/orders?id=" + ORDER_ID, {
      method: "PUT", body: JSON.stringify({ status: "cancelled" }),
    }));
    expect(response.status).toBe(200);
    const [filter, update] = mocks.orderFindOneAndUpdate.mock.calls[0];
    expect(filter).toMatchObject({
      _id: ORDER_ID, status: "pending_payment", totalAmount: proof.amount, stockRestored: true,
      "payment.status": "failed", "payment.authority": AUTHORITY, "payment.retryToken": { $exists: false },
      "payment.unpaidProof.orderId": ORDER_ID, "payment.unpaidProof.amount": proof.amount,
      "payment.unpaidProof.authority": AUTHORITY, "payment.unpaidProof.verifiedAt": proof.verifiedAt,
      "payment.unpaidProof.currency": "IRT",
    });
    expect(update.$set).toEqual({ status: "cancelled", "payment.status": "canceled" });
    expect(mocks.productFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mocks.reverseOrderSales).not.toHaveBeenCalled();
  });

  it("holds competing cancellation and refund even when the parent already appears paid", async () => {
    mocks.orderFindById.mockResolvedValue(online);
    vi.mocked(admitsLegacyWrite).mockResolvedValue(false);
    const results = await Promise.all([advance("cancelled"), refund(new NextRequest(
      "http://localhost/api/admin/orders/refund", {
        method: "POST", body: JSON.stringify({ orderId: ORDER_ID, reason: "test" }),
      },
    ))]);
    expect(results.map(response => response.status)).toEqual([409, 409]);
    expect(admitsLegacyWrite).toHaveBeenCalledTimes(2);
    for (const effect of [mocks.orderFindOneAndUpdate, mocks.reverseOrderSales, mocks.productFindOneAndUpdate,
      mocks.couponUsageUpdateOne, mocks.notifyOrderEvent, mocks.fireOrderSmsEvent, mocks.sendAdminOrderStatusNotification]) {
      expect(effect).not.toHaveBeenCalled();
    }
  });

  it("allows explicit paid admin cancellation with the original authority and a free token", async () => {
    mocks.orderFindById.mockReturnValueOnce(paid).mockReturnValue(lookup(paid));
    mocks.orderFindOneAndUpdate.mockReturnValueOnce({ lean: async () => ({ ...paid, status: "cancelled" }) });
    const res = await adminUpdate(new NextRequest("http://localhost/api/admin/orders?id=" + ORDER_ID, {
      method: "PUT", body: JSON.stringify({ status: "cancelled" }),
    }));
    expect(res.status).toBe(200);
    expect(mocks.orderFindOneAndUpdate.mock.calls[0][0]).toMatchObject({
      "payment.status": "paid", "payment.authority": AUTHORITY, "payment.retryToken": { $exists: false },
    });
    expect(mocks.productFindOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.reverseOrderSales).toHaveBeenCalledWith(ORDER_ID);
  });

  it.each(["marked", "legacy credit", "historic delivery", "ordinary"])("reports admin disposition holds for %s", async mode => {
    const order = { ...paid, ...(mode === "marked" ? { checkoutAttempt: "a".repeat(64) } : {}),
      ...(mode === "legacy credit" ? { legacyCreditHold: true } : {}) };
    mocks.orderFindById.mockReturnValueOnce(lookup(order));
    if (mode === "historic delivery") mocks.deliveredPayable.mockResolvedValueOnce({ _id: new Types.ObjectId() });
    const response = await adminDetail(new NextRequest("http://localhost/api/admin/orders?id=" + ORDER_ID));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ dispositionHeld: mode !== "ordinary", financialReviewRequired: mode === "marked" });
    expect(mocks.orderFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it.each(["historic delivery", "lost credit race"])("holds a legacy refund on %s", async reason => {
    if (reason === "historic delivery") mocks.deliveredPayable.mockResolvedValueOnce({ _id: new Types.ObjectId() });
    else {
      mocks.orderFindOneAndUpdate.mockReturnValueOnce({ lean: async () => null });
      mocks.orderFindById.mockReturnValueOnce({ select: () => ({ lean: async () => ({ ...paid, legacyCreditHold: true }) }) });
    }
    const response = await refund(new NextRequest("http://localhost/api/admin/orders/refund", {
      method: "POST", body: JSON.stringify({ orderId: ORDER_ID, reason: "test" }),
    }));
    expect(response.status).toBe(409);
    if (reason === "historic delivery") expect(mocks.orderFindOneAndUpdate).not.toHaveBeenCalled();
    else expect(mocks.orderFindOneAndUpdate.mock.calls[0][0]).toMatchObject({ legacyCreditHold: { $exists: false } });
    expect(mocks.reverseOrderSales).not.toHaveBeenCalled();
    expect(mocks.productFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mocks.notifyOrderEvent).not.toHaveBeenCalled();
  });

  it("keeps coupon usage on a paid refund and does not restore already returned stock", async () => {
    const refunded = { ...paid, payment: { status: "refunded" }, stockRestored: true };
    mocks.orderFindOneAndUpdate.mockReturnValueOnce({ lean: async () => refunded });
    mocks.orderFindById.mockReturnValue(lookup(refunded));
    const res = await refund(new NextRequest("http://localhost/api/admin/orders/refund", {
      method: "POST", body: JSON.stringify({ orderId: ORDER_ID, reason: "test" }),
    }));
    expect(res.status).toBe(200);
    expect(mocks.orderFindOneAndUpdate.mock.calls[0][0]).toMatchObject({ "payment.status": "paid" });
    expect(mocks.productFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mocks.couponFindByIdAndUpdate).not.toHaveBeenCalled();
    expect(mocks.orderFindById).toHaveBeenCalledTimes(1);
    expect(mocks.reverseOrderSales).toHaveBeenCalledWith(ORDER_ID);
  });
});

describe("POST /api/payment/retry — scoped claims and compensation", () => {
  const request = () => retry(new NextRequest("http://localhost/api/payment/retry", {
    method: "POST", body: JSON.stringify({ orderId: ORDER_ID }),
  }));
  const line = {
    product: new Types.ObjectId(PRODUCT_ID), variantId: new Types.ObjectId(VARIANT_ID),
    supplier: new Types.ObjectId(SUPPLIER_ID), quantity: 2, fifoUnitCost: 0,
  };
  const failed = {
    _id: ORDER_ID, customer: CUSTOMER_ID, totalAmount: 300000, status: "pending_payment",
    stockRestored: true, payment: { status: "failed", method: "zarinpal", authority: "old-authority",
      unpaidProof: { orderId: ORDER_ID, amount: 300000, authority: "old-authority", currency: "IRT", verifiedAt: new Date() },
    }, items: [line],
  };
  const fifo = { fifoUnitCost: 0, consumedCost: 0, consumed: [{ unitCost: 0, qty: 2 }] };

  beforeEach(() => {
    mocks.orderFindOne.mockImplementation(filter => filter["payment.issuance.authority"] ? readIssued(filter) : { lean: async () => failed });
    mocks.orderFindOneAndUpdate.mockImplementation((filter, update) => update.$set?.["payment.retryToken"]
      ? { lean: async () => failed } : issuanceWrite(filter, update));
    mocks.reserveStock.mockResolvedValue({ ...reservedProduct(), __fifoConsumption: fifo });
  });

  it("uses the original order, supplier and variant, then releases only its token after compensation", async () => {
    mocks.reserveStock.mockResolvedValueOnce({ ...reservedProduct(), __fifoConsumption: fifo }).mockResolvedValueOnce(null);
    mocks.orderFindOne.mockReturnValue({ lean: async () => ({ ...failed, items: [line, { ...line, product: CUSTOMER_ID }] }) });
    expect((await request()).status).toBe(409);
    expect(mocks.orderFindOne).toHaveBeenCalledWith({ _id: ORDER_ID, customer: CUSTOMER_ID });
    expect(mocks.reserveStock).toHaveBeenCalledWith(PRODUCT_ID, 2, VARIANT_ID, SUPPLIER_ID, "purchased");
    expect(mocks.requestPayment).not.toHaveBeenCalled();
    expect(mocks.restoreStock).toHaveBeenCalledWith(PRODUCT_ID, 2, VARIANT_ID, 0, { supplier: SUPPLIER_ID, fifo });
    const [claim, release] = mocks.orderFindOneAndUpdate.mock.calls;
    expect(claim[0]).toMatchObject({ _id: ORDER_ID, customer: CUSTOMER_ID, stockRestored: true,
      "payment.status": "failed", "payment.retryToken": { $exists: false } });
    expect(release[0]).toMatchObject({ _id: ORDER_ID, customer: CUSTOMER_ID, stockRestored: true,
      "payment.status": "pending", "payment.retryToken": claim[1].$set["payment.retryToken"] });
    expect(release[1]).toEqual({ $set: { "payment.status": "failed" }, $unset: { "payment.retryToken": "" } });
    expect(mocks.restoreStock.mock.invocationCallOrder[0]).toBeLessThan(mocks.orderFindOneAndUpdate.mock.invocationCallOrder[1]);
  });

  it("never clears a claim after partial compensation fails or repeats the first credit", async () => {
    mocks.orderFindOne.mockReturnValue({ lean: async () => ({ ...failed, items: [line, { ...line, product: CUSTOMER_ID }] }) });
    mocks.reserveStock.mockResolvedValueOnce({ ...reservedProduct(), __fifoConsumption: fifo }).mockResolvedValueOnce(null);
    mocks.restoreStock.mockRejectedValueOnce(new Error("restoration interrupted"));
    expect((await request()).status).toBe(202);
    expect(mocks.restoreStock).toHaveBeenCalledTimes(1);
    expect(mocks.orderFindOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.orderFindByIdAndUpdate).not.toHaveBeenCalled();
    expect(mocks.requestPayment).not.toHaveBeenCalled();
  });

  it("keeps the token on an uncertain reserve write and restores only acknowledged lines", async () => {
    mocks.orderFindOne.mockReturnValue({ lean: async () => ({ ...failed, items: [line, { ...line, product: CUSTOMER_ID }] }) });
    mocks.reserveStock.mockResolvedValueOnce({ ...reservedProduct(), __fifoConsumption: fifo })
      .mockRejectedValueOnce(new Error("unknown write outcome"));
    expect((await request()).status).toBe(202);
    expect(mocks.restoreStock).toHaveBeenCalledTimes(1);
    expect(mocks.restoreStock).toHaveBeenCalledWith(PRODUCT_ID, 2, VARIANT_ID, 0, { supplier: SUPPLIER_ID, fifo });
    expect(mocks.orderFindOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.requestPayment).not.toHaveBeenCalled();
  });

  it("rejects a failed payment with no completed stock restore and a losing concurrent claim", async () => {
    mocks.orderFindOne.mockReturnValueOnce({ lean: async () => ({ ...failed, stockRestored: false }) });
    expect((await request()).status).toBe(409);
    expect(mocks.orderFindOneAndUpdate).not.toHaveBeenCalled();
    mocks.orderFindOneAndUpdate.mockReturnValue({ lean: async () => null });
    expect((await request()).status).toBe(409);
    expect(mocks.reserveStock).not.toHaveBeenCalled();
    expect(mocks.requestPayment).not.toHaveBeenCalled();
  });

  it("commits renewed FIFO cost and authority together without replacing order identity", async () => {
    mocks.requestPayment.mockResolvedValue({ outcome: "issued", authority: AUTHORITY, redirectUrl: "/mock" });
    const response = await request();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ orderId: ORDER_ID, paymentUrl: "/mock" });
    expect(body).not.toHaveProperty("authority");
    const [claim, stage, , commit] = mocks.orderFindOneAndUpdate.mock.calls;
    expect(commit[0]).toMatchObject({ _id: ORDER_ID, customer: CUSTOMER_ID, stockRestored: false,
      "payment.retryToken": claim[1].$set["payment.retryToken"] });
    expect(commit[1].$set).toEqual({ "payment.authority": AUTHORITY,
      "items.0.fifoUnitCost": 0, stockRestored: false });
    expect(commit[1].$unset).toEqual({ "payment.retryToken": "", "payment.unpaidProof": "", "payment.issuance": "" });
    expect(claim[0]).toMatchObject({ "payment.unpaidProof.authority": "old-authority",
      "payment.unpaidProof.orderId": ORDER_ID, "payment.unpaidProof.amount": 300000,
      "payment.unpaidProof.verifiedAt": failed.payment.unpaidProof.verifiedAt, "payment.unpaidProof.currency": "IRT" });
    expect(stage[0]).toMatchObject({ ...claim[0], "payment.status": "pending",
      "payment.retryToken": claim[1].$set["payment.retryToken"] });
    expect(commit[0]["payment.issuance"]).toEqual({ $exists: true });
    expect(stage[1].$set["payment.issuance"].reservations).toEqual([
      { product: PRODUCT_ID, supplier: SUPPLIER_ID, variantId: VARIANT_ID, quantity: 2, fifoUnitCost: 0, fifo },
    ]);
    expect(mocks.requestPayment).toHaveBeenCalledWith(300000, expect.any(String), ORDER_ID, "09120000000");
    expect(mocks.orderFindByIdAndUpdate).not.toHaveBeenCalled();
    expect(mocks.orderCreate).not.toHaveBeenCalled();
    expect(mocks.restoreStock).not.toHaveBeenCalled();
  });

  it("uses the held reservation for pending payment and commits only under its own token", async () => {
    mocks.orderFindOne.mockReturnValueOnce({ lean: async () => ({ ...failed, stockRestored: false,
      payment: { status: "pending", method: "zarinpal" } }) });
    mocks.requestPayment.mockResolvedValue({ outcome: "issued", authority: AUTHORITY, redirectUrl: "/mock" });
    expect((await request()).status).toBe(200);
    expect(mocks.reserveStock).not.toHaveBeenCalled();
    expect(mocks.restoreStock).not.toHaveBeenCalled();
    const [claim, stage, , commit] = mocks.orderFindOneAndUpdate.mock.calls;
    expect(commit[0]).toMatchObject({ _id: ORDER_ID, customer: CUSTOMER_ID, stockRestored: false,
      "payment.retryToken": claim[1].$set["payment.retryToken"] });
    expect(stage[1].$set.stockRestored).toBe(false);
    expect(commit[1].$set).toEqual({ "payment.authority": AUTHORITY, stockRestored: false });
  });

  it.each(["failed", "canceled"])("holds historical %s without proof even after stock restoration", async status => {
    mocks.orderFindOne.mockReturnValue({ lean: async () => ({
      ...failed, payment: { status, method: "zarinpal", authority: "old-authority" },
    }) });
    expect((await request()).status).toBe(409);
    expect(mocks.orderFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mocks.reserveStock).not.toHaveBeenCalled();
    expect(mocks.requestPayment).not.toHaveBeenCalled();
  });

  it.each([{ amount: 1 }, { orderId: CUSTOMER_ID }, { authority: "another" }, { currency: "IRR" },
    { verifiedAt: null }])("holds mismatched nonpayment evidence %j", async mismatch => {
    mocks.orderFindOne.mockReturnValue({ lean: async () => ({
      ...failed, payment: { ...failed.payment, unpaidProof: { ...failed.payment.unpaidProof, ...mismatch } },
    }) });
    expect((await request()).status).toBe(409);
    expect(mocks.orderFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mocks.requestPayment).not.toHaveBeenCalled();
    expect(mocks.reserveStock).not.toHaveBeenCalled();
  });

  it("only releases a newly reserved FIFO line after a definitive rejection and a compensation claim", async () => {
    const write = mocks.orderFindOneAndUpdate.getMockImplementation()!;
    mocks.orderFindOneAndUpdate.mockImplementation((filter, update) =>
      update.$set?.["payment.retryToken"]?.startsWith("restore-") ? Promise.resolve(failed) : write(filter, update));
    mocks.requestPayment.mockResolvedValue({ outcome: "definitely-not-issued", reason: "configuration" });
    expect((await request()).status).toBe(503);
    const [, stage, restore, release] = mocks.orderFindOneAndUpdate.mock.calls;
    expect(restore[0]).toMatchObject({ stockRestored: false, "payment.issuance.token": stage[1].$set["payment.issuance"].token });
    expect(release[0]["payment.retryToken"]).toBe(restore[1].$set["payment.retryToken"]);
    expect(release[1].$set).toEqual({ stockRestored: true, "payment.status": "failed" });
    expect(mocks.restoreStock).toHaveBeenCalledExactlyOnceWith(PRODUCT_ID, 2, VARIANT_ID, 0, { supplier: SUPPLIER_ID, fifo });
    expect(mocks.restoreStock.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.orderFindOneAndUpdate.mock.invocationCallOrder[2]);
    expect(mocks.restoreStock.mock.invocationCallOrder[0]).toBeLessThan(mocks.orderFindOneAndUpdate.mock.invocationCallOrder[3]);
  });

  it("rejects a second retry while the first issuance is pending", async () => {
    let done!: (value: { outcome: "unknown" }) => void;
    const wait = new Promise<{ outcome: "unknown" }>(resolve => { done = resolve; });
    let reached!: () => void;
    const started = new Promise<void>(resolve => { reached = resolve; });
    mocks.requestPayment.mockImplementationOnce(() => { reached(); return wait; });
    const first = request();
    await started;
    const stage = mocks.orderFindOneAndUpdate.mock.calls[1][1].$set;
    const held = { ...failed, stockRestored: stage.stockRestored, payment: {
      ...failed.payment, status: "pending", issuance: stage["payment.issuance"], retryToken: stage["payment.issuance"].token,
    } };
    mocks.orderFindOne.mockReturnValue({ lean: async () => held });
    expect((await request()).status).toBe(409);
    expect(held.stockRestored).toBe(false);
    expect(held.payment.issuance.reservations[0]).toMatchObject({ fifo, fifoUnitCost: 0 });
    done({ outcome: "unknown" });
    expect((await first).status).toBe(202);
    expect(mocks.requestPayment).toHaveBeenCalledTimes(1);
    expect(mocks.reserveStock).toHaveBeenCalledTimes(1);
    expect(mocks.restoreStock).not.toHaveBeenCalled();
  });

  it.each(["unknown", "throw", "reused authority", "lost commit"] as const)("holds issuance on %s", async mode => {
    mocks.requestPayment.mockResolvedValue({ outcome: "unknown" });
    if (mode === "throw") mocks.requestPayment.mockRejectedValueOnce(new Error("timeout"));
    if (mode === "reused authority") mocks.requestPayment.mockResolvedValueOnce({ outcome: "issued", authority: "old-authority", redirectUrl: "/mock" });
    if (mode === "lost commit") {
      mocks.requestPayment.mockResolvedValueOnce({ outcome: "issued", authority: AUTHORITY, redirectUrl: "/mock" });
      mocks.orderFindOneAndUpdate.mockReturnValueOnce({ lean: async () => failed })
        .mockImplementationOnce(issuanceWrite).mockResolvedValueOnce(null);
    }
    const response = await request();
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ orderId: ORDER_ID, message: expect.stringContaining("دوباره پرداخت نکنید") });
    expect(mocks.reserveStock).toHaveBeenCalledTimes(1);
    expect(mocks.requestPayment).toHaveBeenCalledTimes(1);
    expect(mocks.restoreStock).not.toHaveBeenCalled();
    expect(mocks.orderFindOneAndUpdate).toHaveBeenCalledTimes(mode === "lost commit" ? 3 : 2);
    expect(mocks.inventoryMovementCreate).not.toHaveBeenCalled();
  });

  it("refreshes existing exact FIFO evidence on a legacy re-reservation, including zero", async () => {
    mocks.orderFindOne.mockReturnValueOnce({ lean: async () => ({
      ...failed, items: [{ ...line, saleSourcing: "purchased", fifoConsumedCost: 60 }],
    }) });
    mocks.requestPayment.mockResolvedValue({ outcome: "issued", authority: AUTHORITY, redirectUrl: "/mock" });
    expect((await request()).status).toBe(200);
    const [, stage, saved, commit] = mocks.orderFindOneAndUpdate.mock.calls;
    expect(stage[0]).toMatchObject({ settlement: { $exists: false } });
    expect(saved[0]).toMatchObject({ settlement: { $exists: false } });
    expect(commit[0]).toMatchObject({ settlement: { $exists: false } });
    expect(commit[1].$set).toMatchObject({ "items.0.fifoUnitCost": 0, "items.0.fifoConsumedCost": 0 });
  });
});

describe("C3-A guarded checkout", () => {
  const url = "http://localhost/api/checkout";
  const db = new mongo.MongoClient("mongodb://127.0.0.1:27018/it_checkout_route?directConnection=true").db();
  const post = (key?: string, data: Record<string, unknown> = payload({ paymentMethod: "manual" }), customer = CUSTOMER_ID) =>
    POST(new NextRequest(url, { method: "POST", body: JSON.stringify(data),
      headers: key ? { "x-checkout-attempt": key, "x-checkout-customer": customer } : {} }));

  it("keeps the legacy path default-off and never accepts a guarded key as legacy", async () => {
    expect(await (await checkoutStatus(new NextRequest(url))).json()).toEqual({ status: "disabled" });
    expect((await post(randomUUID())).status).toBe(409);
    expect(mocks.reserveStock).not.toHaveBeenCalled();
  });

  it.each(["manual", "simple", "zarinpal", "order loss", "suborder loss", "reservation loss", "admission loss", "purchased", "movement loss", "race"])(
    "admits only once and keeps uncertainty fenced on %s", async mode => {
      const key = randomUUID();
      const gateway = vi.fn(async () => { throw new Error("unknown outcome"); });
      const old = Object.getOwnPropertyDescriptor(mongoose.connection, "db");
      const data = payload({
        paymentMethod: mode === "zarinpal" ? "zarinpal" : "manual",
        ...(mode === "simple" ? { items: [{ id: PRODUCT_ID, price: CART_PRICE, quantity: 2 }] } : {}),
      });
      const simple = { ...reservedProduct(), hasVariants: false, variants: [], supplierPrice: 110000 };
      if (mode === "simple") {
        mocks.productFind.mockReturnValue({ select: () => ({ lean: async () => [simple] }) });
      }
      const receipts = { findOne: vi.fn(), insertOne: vi.fn(), updateOne: vi.fn() };
      const version = vi.spyOn(db, "command").mockResolvedValue({ versionArray: [7] });
      const orders = { findOne: vi.fn(), updateOne: vi.fn() };
      const collection = vi.spyOn(db, "collection").mockImplementation(name =>
        (name === "orders" ? orders : name === "supplierorders" ? {
          find: () => ({ limit: () => ({ toArray: async () => mocks.supplierOrderCreate.mock.calls.map(call => call[0][0]) }) }),
        } : receipts) as unknown as mongo.Collection);
      Object.defineProperty(mongoose.connection, "db", { value: db, configurable: true });
      try {
        await withIsolatedCheckout(db, async () => {
          expect(checkoutAttempts()).toBeDefined();
          expect((await post(key, data, "a".repeat(24))).status).toBe(409);
          expect((await checkoutStatus(new NextRequest(url, { headers: {
            "x-checkout-attempt": key, "x-checkout-customer": "a".repeat(24),
          } }))).status).toBe(409);
          expect(receipts.findOne).not.toHaveBeenCalled();
          expect((await post()).status).toBe(409);
          expect((await post("bad")).status).toBe(409);
          expect((await post(key, payload({ items: [] }))).status).toBe(400);
          vi.mocked(admitsLegacyWrite).mockResolvedValueOnce(false);
          expect((await post(key, data)).status).toBe(409);
          expect(admitsLegacyWrite).toHaveBeenLastCalledWith(false);
          expect(mocks.reserveStock).not.toHaveBeenCalled();
          expect(receipts.insertOne).not.toHaveBeenCalled();
          receipts.insertOne.mockImplementation(async claim => {
            if (receipts.insertOne.mock.calls.length > 1) throw new Error("duplicate");
            receipts.findOne.mockResolvedValue(claim);
            if (mode === "admission loss") throw new Error("lost acknowledgement");
            return { acknowledged: true, insertedId: claim._id };
          });
          receipts.updateOne.mockImplementation(async (claim, update) => {
            const persisted = { ...claim, ...update.$set };
            for (const field of Object.keys(update.$unset ?? {})) delete persisted[field];
            receipts.findOne.mockResolvedValue(persisted);
            return { acknowledged: true, matchedCount: 1 };
          });
          orders.findOne.mockImplementation(async filter => {
            const order = mocks.orderCreate.mock.calls[0]?.[0][0];
            return order && String(order._id) === String(filter._id) && order.checkoutAttempt === filter.checkoutAttempt
              ? order : null;
          });
          orders.updateOne.mockImplementation(async (_filter, update) => {
            const order = mocks.orderCreate.mock.calls[0][0][0];
            if (update.$set?.["settlement.saleHash"]) order.settlement.saleHash = update.$set["settlement.saleHash"];
            if (update.$set?.["settlement.issuance"]) order.settlement.issuance = update.$set["settlement.issuance"];
            if (update.$set?.["settlement.fence"]) order.settlement.fence = update.$set["settlement.fence"];
            if (update.$unset?.["payment.retryToken"] !== undefined) delete order.payment.retryToken;
            return { acknowledged: true, matchedCount: 1 };
          });
          mocks.supplierOrderCreate.mockImplementation(async group => group);
          mocks.orderCreate.mockImplementation(async documents => {
            Object.assign(documents[0].payment, { refId: "", paidAt: null, authority: "" });
            return documents;
          });
          if (mode === "order loss") mocks.orderCreate.mockRejectedValueOnce(new Error("lost"));
          if (mode === "suborder loss") mocks.supplierOrderCreate.mockRejectedValueOnce(new Error("lost"));
          mocks.executeEffects.mockImplementation(async () => {
            if (mode === "reservation loss" || mode === "movement loss") throw new Error("lost");
            if (mode === "simple") return [{ product: simple, quantity: 2, pricedAt: new Date() }];
            const purchased = mode === "purchased";
            return [{ product: { ...reservedProduct(), sourcing: purchased ? "purchased" : "consignment" },
              quantity: 2, variantId: VARIANT_ID, pricedAt: new Date(),
              fifo: purchased ? { fifoUnitCost: 0, consumedCost: 0 } : undefined }];
          });
          if (mode === "purchased" || mode === "movement loss") {
            const product = { ...reservedProduct(), sourcing: "purchased", __fifoConsumption: {
              fifoUnitCost: 0, consumedCost: 0, consumed: [{ qty: 2, unitCost: 0, totalCost: 0 }],
            } };
            mocks.productFind.mockReturnValue({ select: () => ({ lean: async () => [product] }) });
            mocks.reserveStock.mockResolvedValue(product);
            vi.mocked(admitsLegacyWrite).mockImplementation(async purchased => purchased === true);
          }
          if (mode === "race") {
            let release!: () => void;
            const bothValidated = new Promise<void>(resolve => { release = resolve; });
            let arrivals = 0;
            vi.mocked(admitsLegacyWrite).mockImplementation(async () => {
              if (++arrivals === 2) release();
              await bothValidated;
              return true;
            });
          }
          const responses = await Promise.all(mode === "race" ? [post(key, data), post(key, data)] : [post(key, data)]);
          const first = responses.find(response => response.status === 201) ?? responses[0];
          const committed = ["manual", "simple", "purchased", "race"].includes(mode);
          expect(first.status).toBe(committed ? 201 : 202);
          if (mode === "race") {
            expect(responses.filter(response => response.status === 201)).toHaveLength(1);
            expect(responses.every(response => [200, 201, 202].includes(response.status))).toBe(true);
          }
          const result = await first.json();
          expect(result.status).toBe(committed ? "committed" : "pending");
          expect(first.headers.get("cache-control")).toContain("no-store");
          expect(JSON.stringify(result)).not.toMatch(/authority|fingerprint|owner|intent|token/);
          // A replay must survive a sold-out cart and an intervening freeze.
          mocks.productFind.mockClear();
          vi.mocked(admitsLegacyWrite).mockResolvedValue(false);
          expect(await (await post(key, data)).json()).toEqual(result);
          expect(mocks.productFind).not.toHaveBeenCalled();
          expect(await (await checkoutStatus(new NextRequest(url, { headers: {
            "x-checkout-attempt": key, "x-checkout-customer": CUSTOMER_ID,
          } }))).json()).toEqual(result);
          expect((await post(key, { ...data, couponCode: "changed" })).status).toBe(409);
          expect(receipts.insertOne).toHaveBeenCalledTimes(mode === "race" ? 2 : 1);
          expect(mocks.executeEffects).toHaveBeenCalledTimes(mode === "admission loss" ? 0 : 1);
          expect(mocks.reserveStock).not.toHaveBeenCalled();
          expect(mocks.inventoryMovementCreate).not.toHaveBeenCalled();
          expect(mocks.orderCreate).toHaveBeenCalledTimes(["reservation loss", "admission loss", "movement loss"].includes(mode) ? 0 : 1);
          expect(gateway).toHaveBeenCalledTimes(mode === "zarinpal" ? 1 : 0);
          expect(mocks.requestPayment).not.toHaveBeenCalled();
          for (const effect of [mocks.restoreStock, mocks.couponUsageUpdateOne, mocks.supplierOrderDeleteMany,
            mocks.notifyOrderEvent, mocks.fireOrderSmsEvent, mocks.sendAdminNewOrderNotification]) expect(effect).not.toHaveBeenCalled();
          if (committed) expect(result.orderId).toBe(String(receipts.insertOne.mock.calls[0][0].order));
          if (mode === "simple") {
            expect(mocks.orderCreate.mock.calls[0][0][0].items[0].variantId).toBeNull();
            expect(mocks.supplierOrderCreate.mock.calls[0][0][0].items[0].variantId).toBeNull();
          }
          if (mode === "purchased") {
            expect(mocks.orderCreate.mock.calls[0][0][0].items[0]).toMatchObject({
              saleSourcing: "purchased", fifoConsumedCost: 0, fifoUnitCost: 0,
            });
            expect(mocks.supplierOrderCreate).not.toHaveBeenCalled();
          }
          if (mode !== "admission loss") {
            expect(receipts.insertOne.mock.invocationCallOrder[0]).toBeLessThan(mocks.executeEffects.mock.invocationCallOrder[0]);
          }
          if (committed) expect(mocks.orderCreate.mock.calls[0][1]).toEqual({ writeConcern: { w: 1, j: true } });
        }, gateway);
      } finally {
        if (old) Object.defineProperty(mongoose.connection, "db", old);
        else Reflect.deleteProperty(mongoose.connection, "db");
        collection.mockRestore();
        version.mockRestore();
      }
    });
});

describe("POST /api/checkout — admission and compensation", () => {
  it.each(["manual", "zarinpal"])("holds a frozen consignment checkout before reserving for %s", async paymentMethod => {
    vi.mocked(admitsLegacyWrite).mockResolvedValueOnce(false);
    expect((await callCheckout(payload({ paymentMethod }))).status).toBe(409);
    expect(admitsLegacyWrite).toHaveBeenCalledWith(false);
    expectNoEffects();
  });

  it("admits only purchased stock with explicit zero FIFO evidence during a freeze", async () => {
    mocks.inventoryMovementCreate.mockResolvedValue({});
    vi.mocked(admitsLegacyWrite).mockImplementation(async purchased => purchased === true);
    const product = { ...reservedProduct(), sourcing: "purchased", __fifoConsumption: {
      fifoUnitCost: 0, consumedCost: 0, consumed: [{ qty: 2, unitCost: 0, totalCost: 0 }],
    } };
    mocks.productFind.mockReturnValue({ select: () => ({ lean: async () => [product] }) });
    mocks.reserveStock.mockResolvedValue(product);
    expect((await callCheckout(payload({ paymentMethod: "manual" }))).status).toBe(201);
    expect(admitsLegacyWrite).toHaveBeenCalledWith(true);
    expect(mocks.reserveStock).toHaveBeenCalledWith(PRODUCT_ID, 2, VARIANT_ID, SUPPLIER_ID, "purchased");
    expect(mocks.orderCreate.mock.calls[0][0].items[0]).toMatchObject({
      saleSourcing: "purchased", fifoConsumedCost: 0, fifoUnitCost: 0,
    });
    expect(mocks.supplierOrderCreate).not.toHaveBeenCalled();
    expect(mocks.requestPayment).not.toHaveBeenCalled();
  });

  const valid = payload().items[0];
  const secondId = "f".repeat(24);
  const second = { ...valid, id: secondId };
  const submit = (items: unknown) => callCheckout(payload({ items, couponCode: "SAVE" }));

  function expectNoEffects() {
    for (const effect of [
      mocks.reserveStock, mocks.restoreStock, mocks.productFindOneAndUpdate,
      mocks.orderCreate, mocks.orderFindOneAndUpdate, mocks.orderFindByIdAndUpdate,
      mocks.supplierOrderCreate, mocks.supplierOrderDeleteMany, mocks.inventoryMovementCreate,
      mocks.couponFindByIdAndUpdate, mocks.couponUsageUpdateOne, mocks.requestPayment,
      mocks.notifyOrderEvent, mocks.sendNewOrderNotification, mocks.sendAdminNewOrderNotification,
    ]) expect(effect).not.toHaveBeenCalled();
  }

  it.each([0, -1, 0.1, "2", null, 101, Number.MAX_SAFE_INTEGER + 1])(
    "rejects quantity %s anywhere in the cart before side effects", async quantity => {
      expect((await submit([valid, { ...second, quantity }])).status).toBe(400);
      expect(mocks.dbConnect).not.toHaveBeenCalled();
      expectNoEffects();
    }
  );

  it("rejects malformed, oversized, duplicate and unsafe monetary payloads before connecting", async () => {
    for (const items of [
      null, {}, [], [null], Array(101).fill(valid), [valid, { ...valid, id: valid.id.toUpperCase() }],
      ...[{ id: "invalid" }, { id: { $ne: null } }, { variantId: "" }, { variantId: null },
        { variantId: "bad" }, { price: -1 }, { price: "10" }, { price: null },
        { price: Number.MAX_SAFE_INTEGER }, { price: 1e99 }].map(change => [valid, { ...second, ...change }]),
    ]) expect((await submit(items)).status).toBe(400);
    for (const body of ["{", '{"items":[{"price":1e999}]}', JSON.stringify(payload()) + " ".repeat(262145)]) {
      const req = new Request("http://localhost/api/checkout", { method: "POST", body });
      expect((await POST(req as Parameters<typeof POST>[0])).status).toBe(400);
    }
    expect(mocks.dbConnect).not.toHaveBeenCalled();
    expectNoEffects();
  });

  it("checks all offers before reserving even the first valid line", async () => {
    const product = { ...reservedProduct(), _id: secondId };
    for (const [line, change, status] of [
      [{ ...second, variantId: undefined }, {}, 400],
      [{ ...second, variantId: PRODUCT_ID }, {}, 400],
      [second, { hasVariants: false, variants: [] }, 400],
      [second, { isActive: false }, 409],
      [second, { sourcing: "other" }, 409],
      [second, { stock: 1 }, 409],
      [second, { variants: [{ ...product.variants[0], stock: 1 }] }, 409],
      [second, { variants: [{ ...product.variants[0], isActive: false }] }, 409],
      [second, { discount: { type: "percent", value: 10, isActive: true } }, 409],
    ] as const) {
      mocks.productFind.mockReturnValue({ select: () => ({ lean: async () => [reservedProduct(), { ...product, ...change }] }) });
      expect((await submit([valid, line])).status).toBe(status);
      expectNoEffects();
    }
  });

  it("checks combined variant quantities against the summary before any write", async () => {
    const product = reservedProduct();
    const variants = [product.variants[0], { ...product.variants[0], _id: secondId }];
    mocks.productFind.mockReturnValue({ select: () => ({ lean: async () => [{ ...product, variants, stock: 3 }] }) });
    expect((await submit([valid, { ...valid, variantId: secondId }])).status).toBe(409);
    expectNoEffects();
  });

  it("accepts two distinct variants and charges the verified discount on each", async () => {
    const product = reservedProduct();
    const variants = [product.variants[0], { ...product.variants[0], _id: secondId, sku: "SECOND" }];
    const priced = { ...product, variants, discount: { type: "percent", value: 10, isActive: true } };
    mocks.productFind.mockReturnValue({ select: () => ({ lean: async () => [priced] }) });
    mocks.reserveStock.mockResolvedValue(priced);
    const line = { ...valid, price: 135000 };
    const response = await callCheckout(payload({ paymentMethod: "manual", items: [line, { ...line, variantId: secondId }] }));
    expect(response.status).toBe(201);
    expect(mocks.orderCreate.mock.calls[0][0]).toMatchObject({
      totalAmount: 540000,
      items: [
        { variantId: VARIANT_ID, price: 135000, originalPrice: CART_PRICE, discountAmount: 15000 },
        { variantId: secondId, price: 135000, originalPrice: CART_PRICE, discountAmount: 15000 },
      ],
    });
  });

  it("restores only the successful earlier reservation on a later CAS loss", async () => {
    mocks.productFind.mockReturnValue({ select: () => ({ lean: async () => [reservedProduct(), { ...reservedProduct(), _id: secondId }] }) });
    mocks.reserveStock.mockResolvedValueOnce(reservedProduct()).mockResolvedValueOnce(null);
    mocks.productFindById.mockReturnValue(currentProduct(0));
    expect((await submit([valid, second])).status).toBe(409);
    expect(mocks.restoreStock.mock.calls).toEqual([[PRODUCT_ID, 2, VARIANT_ID, undefined, { supplier: SUPPLIER_ID, fifo: undefined }]]);
    expect(mocks.orderCreate).not.toHaveBeenCalled();
    expect(mocks.requestPayment).not.toHaveBeenCalled();
  });

  it("never credits a reservation twice if rollback itself fails", async () => {
    mocks.reserveStock.mockResolvedValue({ ...reservedProduct(), isActive: false });
    mocks.restoreStock.mockRejectedValueOnce(new Error("lost reservation"));
    expect((await submit([valid])).status).toBe(500);
    expect(mocks.restoreStock).toHaveBeenCalledTimes(1);
    expect(mocks.orderCreate).not.toHaveBeenCalled();
  });

  it("rolls back both exact lines once when the price changes during reservation", async () => {
    const fifo = { fifoUnitCost: 52.5, consumedCost: 105, consumed: [{ unitCost: 0, qty: 1 }, { unitCost: 105, qty: 1 }] };
    const changed = { ...reservedProduct(), _id: secondId, sourcing: "purchased", __fifoConsumption: fifo,
      discount: { type: "percent", value: 5, isActive: true } };
    mocks.productFind.mockReturnValue({ select: () => ({ lean: async () => [reservedProduct(), { ...reservedProduct(), _id: secondId, sourcing: "purchased" }] }) });
    mocks.reserveStock.mockResolvedValueOnce(reservedProduct()).mockResolvedValueOnce(changed);
    expect((await submit([valid, second])).status).toBe(409);
    expect(mocks.restoreStock.mock.calls).toEqual([
      [PRODUCT_ID, 2, VARIANT_ID, undefined, { supplier: SUPPLIER_ID, fifo: undefined }],
      [secondId, 2, VARIANT_ID, 52.5, { supplier: SUPPLIER_ID, fifo }],
    ]);
    expect(mocks.orderCreate).not.toHaveBeenCalled();
    expect(mocks.requestPayment).not.toHaveBeenCalled();
    expect(mocks.notifyOrderEvent).not.toHaveBeenCalled();
  });
});

describe("POST /api/checkout — reservation failure unchanged", () => {
  it("keeps the 409 out-of-stock message and creates nothing", async () => {
    mocks.reserveStock.mockResolvedValue(null);
    mocks.productFindById.mockReturnValue(currentProduct(0));

    const res = await callCheckout(payload());

    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("به اتمام رسیده است");
    expect(mocks.orderCreate).not.toHaveBeenCalled();
    expect(mocks.orderFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mocks.restoreStock).not.toHaveBeenCalled();
  });
});
