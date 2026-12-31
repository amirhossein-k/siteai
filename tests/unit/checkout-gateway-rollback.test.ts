import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  dbConnect: vi.fn(),
  requireAuth: vi.fn(),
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
  notifyOrderEvent: vi.fn(),
  recordOrderSales: vi.fn(),
  reverseOrderSales: vi.fn(),
  requestPayment: vi.fn(),
  reserveStock: vi.fn(),
  restoreStock: vi.fn(),
}));

vi.mock("@/lib/product-sales", () => ({ recordOrderSales: mocks.recordOrderSales, reverseOrderSales: mocks.reverseOrderSales }));
vi.mock("@/lib/sms-order-events", () => ({ buildSmsEventMarker: vi.fn(), fireOrderSmsEvent: vi.fn() }));
vi.mock("@/lib/dbConnect", () => ({ dbConnect: mocks.dbConnect }));
vi.mock("@/lib/auth-utils", () => ({
  requireAuth: mocks.requireAuth,
  requireRoleOrError: async () => ({ token: { id: CUSTOMER_ID } }),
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
  sendAdminOrderStatusNotification: vi.fn(),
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
import { PUT as adminUpdate } from "@/app/api/admin/orders/route";
import { POST as refund } from "@/app/api/admin/orders/refund/route";
import { cleanupAbandonedPayments } from "@/lib/payment-cleanup";
import { GET as verify } from "@/app/api/payment/verify/route";
import { POST as cancel } from "@/app/api/orders/[id]/cancel/route";
import { POST as retry } from "@/app/api/payment/retry/route";
import { NextRequest } from "next/server";
import { Types } from "mongoose";

/**
 * Session 89 — /api/checkout POST: the gateway-unavailable (502) AND the
 * gateway-unconfigured (503) paths must roll the committed order + stock
 * reservation back through the established payment-failure lifecycle, while
 * the successful and the out-of-stock paths stay byte-identical.
 *
 * The REAL rollback helper (src/lib/checkout-rollback.ts), the REAL
 * restoreOrderStock and the REAL releaseCouponUsage run here — only the
 * Mongoose primitives are mocked. The full flow is asserted at the seams:
 *   reservation → commit → gateway failure → cancel claim → stockRestored
 *   claim → variant-routed restoreStock → coupon usage released → unchanged
 *   502/503 response.
 */

const CUSTOMER_ID = "d".repeat(24);
const PRODUCT_ID = "6aaab0a2351255a9fdea54cf";
const VARIANT_ID = "6aaab0a2351255a9fdea54d0";
const SUPPLIER_ID = "6aaab0a2351255a9fdea5400";
const ORDER_ID = "6aabc47f317341a4178289ff";
const COUPON_ID = "e".repeat(24);
const CART_PRICE = 150000;
const AUTHORITY = "A00000000000000000000000000000123";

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
  // Fresh merchant config per test (the 503 test deletes it locally).
  process.env.ZARINPAL_MERCHANT_ID = "test-merchant-id";
  mocks.dbConnect.mockResolvedValue(undefined);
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
  mocks.orderCreate.mockResolvedValue({ _id: ORDER_ID });
  mocks.supplierOrderCreate.mockResolvedValue({ _id: "supplier-order" });
  mocks.orderFindByIdAndUpdate.mockResolvedValue({ _id: ORDER_ID });
  mocks.supplierFindById.mockReturnValue({
    select: () => ({ lean: async () => null }),
  });
  mocks.userFind.mockReturnValue({ select: () => ({ lean: async () => [] }) });
  mocks.requestPayment.mockResolvedValue(null); // gateway unavailable
  mocks.productFindOneAndUpdate.mockResolvedValue({ _id: PRODUCT_ID });
  mocks.inventoryMovementExists.mockResolvedValue(null);
  // Real rollback-helper seams on the Order model:
  //  - cancel claim (filter carries status: "pending_payment") → succeeds
  //  - stockRestored claim (filter carries stockRestored: false) → returns the
  //    committed items so the REAL restoreOrderStock routes the restore
  //  - releaseCouponUsage's released-claim (filter carries
  //    "discount.released") → chainable .lean() (it calls .lean() directly)
  mocks.orderFindOneAndUpdate.mockImplementation((filter: Record<string, unknown>) => {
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

describe("POST /api/checkout — gateway unavailable (502)", () => {
  it("returns 502 and rolls the committed order + reservation back", async () => {
    const res = await callCheckout(payload());

    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("درگاه پرداخت موقتاً در دسترس نیست");

    // The leak precondition: stock WAS reserved and the order WAS committed.
    expect(mocks.reserveStock).toHaveBeenCalledTimes(1);
    expect(mocks.reserveStock).toHaveBeenCalledWith(PRODUCT_ID, 2, VARIANT_ID, SUPPLIER_ID, "consignment");
    expect(mocks.orderCreate).toHaveBeenCalledTimes(1);
    expect(mocks.supplierOrderCreate).toHaveBeenCalledTimes(1);

    // Rollback step 1 — the SAME atomic cancellation claim as
    // cleanupAbandonedPayments/orders-cancel (only an unpaid pending order).
    const cancelCall = mocks.orderFindOneAndUpdate.mock.calls.find(
      ([filter]) => (filter as Record<string, unknown>).status === "pending_payment"
    );
    expect(cancelCall).toBeDefined();
    expect(cancelCall![0]).toEqual({
      settlement: { $exists: false },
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
    expect(claimCall![0]).toEqual({ _id: ORDER_ID, stockRestored: false, settlement: { $exists: false },
      "payment.retryToken": { $exists: false } });
    expect(mocks.orderFindOneAndUpdate).toHaveBeenCalledWith(
      { _id: ORDER_ID, stockRestored: false, settlement: { $exists: false }, "payment.retryToken": expect.any(String) },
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

    expect(res.status).toBe(502);
    expect(mocks.couponFindByIdAndUpdate).toHaveBeenCalledWith(COUPON_ID, {
      $inc: { usedCount: -1 },
    });
    expect(mocks.couponUsageUpdateOne).toHaveBeenCalledWith(
      { coupon: COUPON_ID, user: CUSTOMER_ID },
      { $inc: { count: -1 } }
    );
  });

  it("still answers 502 when the rollback fails (logged, never a 500)", async () => {
    mocks.orderFindOneAndUpdate.mockRejectedValue(new Error("write conflict"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await callCheckout(payload());

    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("درگاه پرداخت موقتاً در دسترس نیست");
    expect(body.error).not.toContain("write conflict");
    // Not swallowed silently — the failure is logged server-side.
    expect(errSpy).toHaveBeenCalled();
    expect(mocks.productFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mocks.orderFindById).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });
});

describe("POST /api/checkout — gateway unconfigured (503)", () => {
  it("reservation → missing merchant config → rollback → unchanged 503", async () => {
    delete process.env.ZARINPAL_MERCHANT_ID;

    const res = await callCheckout(payload());

    // The response body/status are byte-identical to the pre-fix behavior.
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe(
      "درگاه پرداخت آنلاین پیکربندی نشده است. لطفاً روش پرداخت نقدی را انتخاب کنید."
    );

    // The gateway was never called, but the leak precondition existed:
    // stock reserved + order + supplier order committed.
    expect(mocks.requestPayment).not.toHaveBeenCalled();
    expect(mocks.reserveStock).toHaveBeenCalledTimes(1);
    expect(mocks.orderCreate).toHaveBeenCalledTimes(1);
    expect(mocks.supplierOrderCreate).toHaveBeenCalledTimes(1);

    // SAME established lifecycle as the 502 path:
    expect(mocks.orderFindOneAndUpdate).toHaveBeenCalledWith(
      {
        settlement: { $exists: false },
        _id: ORDER_ID,
        status: "pending_payment",
        "payment.status": "pending", "payment.method": "zarinpal", "payment.authority": "",
        "payment.retryToken": mocks.orderCreate.mock.calls[0][0].payment.retryToken, stockRestored: false,
      },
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
  it("zarinpal: redirects with the authority and never rolls back", async () => {
    mocks.requestPayment.mockResolvedValue({
      authority: AUTHORITY,
      redirectUrl: `https://sandbox.zarinpal.com/pg/StartPay/${AUTHORITY}`,
    });

    const res = await callCheckout(payload());

    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      orderId: string;
      paymentUrl: string;
      authority: string;
    };
    expect(body.orderId).toBe(ORDER_ID);
    expect(body.authority).toBe(AUTHORITY);
    expect(body.paymentUrl).toContain(AUTHORITY);
    expect(mocks.orderFindOneAndUpdate).toHaveBeenCalledWith(expect.objectContaining({
      _id: ORDER_ID, customer: CUSTOMER_ID, "payment.authority": "",
      "payment.retryToken": mocks.orderCreate.mock.calls[0][0].payment.retryToken,
    }), { $set: { "payment.authority": AUTHORITY }, $unset: { "payment.retryToken": "" } });

    // Stock stays reserved for the pending payment — no cancellation claim,
    // no restore, no coupon release.
    expect(mocks.orderFindOneAndUpdate).toHaveBeenCalledTimes(1);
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
    mocks.orderFindOneAndUpdate.mockReturnValueOnce(query(outcome("canceled")));
  });

  it.each(["OK", "NOK"])("rejects a stale %s authority before any claim or gateway call", async status => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await callback(status, "old")).headers.get("location")).toContain("status=failed");
    expect(mocks.orderFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mocks.verifyPayment).not.toHaveBeenCalled();
    expect(mocks.productFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mocks.notifyOrderEvent).not.toHaveBeenCalled();
    log.mockRestore();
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
    if (path === "OK") mocks.orderFindOneAndUpdate.mockReturnValueOnce(query(outcome("failed")));
    mocks.productFindOneAndUpdate.mockResolvedValue(null);
    const response = path === "customer" ? await cancelOrder() : await callback(path);
    if (path === "customer") expect(await response.json()).toMatchObject({ cancelled: true, stockRestored: false });
    else expect(response.headers.get("location")).toContain(path === "OK" ? "status=failed" : "status=cancelled");
    expect(mocks.orderFindOneAndUpdate.mock.calls[0][0]).toMatchObject({
      "payment.status": "pending", "payment.authority": AUTHORITY, "payment.retryToken": { $exists: false },
    });
    expect(mocks.productFindOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.updateOne.mock.calls[0][1].$push.statusHistory.note).toContain("نیاز به بررسی");
    expect(mocks.notifyOrderEvent.mock.calls[0][0].message).toContain("نیاز به بررسی");
    expect(JSON.stringify(mocks.notifyOrderEvent.mock.calls)).not.toContain("برگردانده شد");
    expect(JSON.stringify(mocks.orderFindOneAndUpdate.mock.calls)).not.toContain("برگردانده شد");
    log.mockRestore();
  });

  it("keeps a paid order intact when cancellation loses and a duplicate callback arrives", async () => {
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
    expect(mocks.orderFindOneAndUpdate).toHaveBeenCalledTimes(4);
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
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.verifyPayment.mockResolvedValueOnce({ outcome: "paid", refId: 123 });
    mocks.orderFindOneAndUpdate.mockReturnValueOnce(query(null));
    mocks.orderFindById.mockReturnValueOnce(query(pending));
    expect((await callback("OK")).status).toBe(202);
    const [claim, commit] = mocks.orderFindOneAndUpdate.mock.calls;
    expect(commit[0]).toMatchObject({ _id: ORDER_ID, totalAmount: pending.totalAmount,
      "payment.authority": AUTHORITY, "payment.retryToken": claim[1].$set["payment.retryToken"] });
    expect(mocks.recordOrderSales).not.toHaveBeenCalled();
    expect(mocks.productFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mocks.notifyOrderEvent).not.toHaveBeenCalled();
    expect(mocks.couponFindByIdAndUpdate).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it("does not compensate a lost failure claim", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.orderFindOneAndUpdate.mockReturnValueOnce(query(null));
    expect((await callback("OK")).status).toBe(202);
    expect(mocks.verifyPayment).toHaveBeenCalledTimes(1);
    expect(mocks.productFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mocks.notifyOrderEvent).not.toHaveBeenCalled();
    expect(mocks.orderFindById).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it("publishes confirmed restoration once on a winning cancellation", async () => {
    expect((await callback("NOK")).headers.get("location")).toContain("status=cancelled");
    expect(mocks.notifyOrderEvent).toHaveBeenCalledWith(expect.objectContaining({
      notificationKey: `order_${ORDER_ID}_payment_cancelled`, message: expect.stringContaining("برگردانده شد"),
    }));
    expect(mocks.productFindOneAndUpdate).toHaveBeenCalledTimes(1);
    mocks.orderFindById.mockReturnValueOnce(query(outcome("canceled")));
    await callback("NOK");
    expect(mocks.notifyOrderEvent).toHaveBeenCalledTimes(1);
    expect(mocks.productFindOneAndUpdate).toHaveBeenCalledTimes(1);
  });

  it("fences both cancellations and retry while verification is awaiting the gateway", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    let finish!: (value: { refId: number; outcome: "paid" }) => void;
    const waiting = new Promise<{ refId: number; outcome: "paid" }>(resolve => { finish = resolve; });
    let started!: () => void;
    const reached = new Promise<void>(resolve => { started = resolve; });
    mocks.verifyPayment.mockImplementationOnce(() => { started(); return waiting; });
    mocks.orderFindOneAndUpdate.mockReturnValueOnce(query(null)).mockReturnValueOnce(query(null))
      .mockReturnValueOnce(query(null)).mockReturnValueOnce(query(outcome("paid")));
    const verification = callback("OK");
    await reached;
    expect((await cancelOrder()).status).toBe(409);
    mocks.orderFindById.mockReturnValueOnce(query(pending));
    expect((await callback("NOK")).headers.get("location")).toContain("status=failed");
    expect((await retry(new NextRequest("http://localhost/api/payment/retry", {
      method: "POST", body: JSON.stringify({ orderId: ORDER_ID }),
    }))).status).toBe(409);
    finish({ outcome: "paid", refId: 123 });
    expect((await verification).headers.get("location")).toContain("status=success");
    const calls = mocks.orderFindOneAndUpdate.mock.calls;
    for (const [filter] of calls.slice(0, 4)) {
      expect(filter).toMatchObject({ "payment.authority": AUTHORITY, "payment.retryToken": { $exists: false } });
    }
    expect(calls[4][0]["payment.retryToken"]).toBe(calls[0][1].$set["payment.retryToken"]);
    expect(calls[4][0].totalAmount).toBe(pending.totalAmount);
    expect(calls[4][1].$set["payment.status"]).toBe("paid");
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
    expect(mocks.notifyOrderEvent).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });
});

describe("Paid order administration", () => {
  const paid = { _id: ORDER_ID, customer: CUSTOMER_ID, status: "processing",
    payment: { status: "paid", authority: AUTHORITY }, stockRestored: false };
  const lookup = (order: unknown) => ({
    populate: () => ({ lean: async () => order }),
    select: () => ({ lean: async () => ({ discount: null, customer: CUSTOMER_ID }) }),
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
    stockRestored: true, payment: { status: "failed", method: "zarinpal" }, items: [line],
  };
  const fifo = { fifoUnitCost: 0, consumedCost: 0, consumed: [{ unitCost: 0, qty: 2 }] };

  beforeEach(() => {
    mocks.orderFindOne.mockReturnValue({ lean: async () => failed });
    mocks.orderFindOneAndUpdate.mockReturnValue({ lean: async () => failed });
    mocks.reserveStock.mockResolvedValue({ ...reservedProduct(), __fifoConsumption: fifo });
  });

  it("uses the original order, supplier and variant, then releases only its token after compensation", async () => {
    expect((await request()).status).toBe(502);
    expect(mocks.orderFindOne).toHaveBeenCalledWith({ _id: ORDER_ID, customer: CUSTOMER_ID });
    expect(mocks.reserveStock).toHaveBeenCalledWith(PRODUCT_ID, 2, VARIANT_ID, SUPPLIER_ID, "purchased");
    expect(mocks.requestPayment).toHaveBeenCalledWith(300000, expect.any(String), ORDER_ID, "09120000000");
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
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await request()).status).toBe(500);
    expect(log).toHaveBeenCalledWith("Error retrying payment:", expect.any(Error));
    log.mockRestore();
    expect(mocks.restoreStock).toHaveBeenCalledTimes(1);
    expect(mocks.orderFindOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.orderFindByIdAndUpdate).not.toHaveBeenCalled();
    expect(mocks.requestPayment).not.toHaveBeenCalled();
  });

  it("keeps the token on an uncertain reserve write and restores only acknowledged lines", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.orderFindOne.mockReturnValue({ lean: async () => ({ ...failed, items: [line, { ...line, product: CUSTOMER_ID }] }) });
    mocks.reserveStock.mockResolvedValueOnce({ ...reservedProduct(), __fifoConsumption: fifo })
      .mockRejectedValueOnce(new Error("unknown write outcome"));
    expect((await request()).status).toBe(500);
    expect(mocks.restoreStock).toHaveBeenCalledTimes(1);
    expect(mocks.restoreStock).toHaveBeenCalledWith(PRODUCT_ID, 2, VARIANT_ID, 0, { supplier: SUPPLIER_ID, fifo });
    expect(mocks.orderFindOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.requestPayment).not.toHaveBeenCalled();
    log.mockRestore();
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
    mocks.requestPayment.mockResolvedValue({ authority: AUTHORITY, redirectUrl: "/mock" });
    const response = await request();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ orderId: ORDER_ID, authority: AUTHORITY });
    const [claim, commit] = mocks.orderFindOneAndUpdate.mock.calls;
    expect(commit[0]).toMatchObject({ _id: ORDER_ID, customer: CUSTOMER_ID, stockRestored: true,
      "payment.retryToken": claim[1].$set["payment.retryToken"] });
    expect(commit[1].$set).toEqual({ "payment.status": "pending", "payment.authority": AUTHORITY,
      "items.0.fifoUnitCost": 0, stockRestored: false });
    expect(mocks.orderFindByIdAndUpdate).not.toHaveBeenCalled();
    expect(mocks.orderCreate).not.toHaveBeenCalled();
    expect(mocks.restoreStock).not.toHaveBeenCalled();
  });

  it("uses the held reservation for pending payment and commits only under its own token", async () => {
    mocks.orderFindOne.mockReturnValue({ lean: async () => ({ ...failed, stockRestored: false,
      payment: { status: "pending", method: "zarinpal" } }) });
    mocks.requestPayment.mockResolvedValue({ authority: AUTHORITY, redirectUrl: "/mock" });
    expect((await request()).status).toBe(200);
    expect(mocks.reserveStock).not.toHaveBeenCalled();
    expect(mocks.restoreStock).not.toHaveBeenCalled();
    const [claim, commit] = mocks.orderFindOneAndUpdate.mock.calls;
    expect(commit[0]).toMatchObject({ _id: ORDER_ID, customer: CUSTOMER_ID, stockRestored: false,
      "payment.retryToken": claim[1].$set["payment.retryToken"] });
    expect(commit[1].$set).toEqual({ "payment.status": "pending", "payment.authority": AUTHORITY, stockRestored: false });
  });

  it("refreshes existing exact FIFO evidence on a legacy re-reservation, including zero", async () => {
    mocks.orderFindOne.mockReturnValue({ lean: async () => ({
      ...failed, items: [{ ...line, saleSourcing: "purchased", fifoConsumedCost: 60 }],
    }) });
    mocks.requestPayment.mockResolvedValue({ authority: AUTHORITY, redirectUrl: "/mock" });
    expect((await request()).status).toBe(200);
    const [, commit] = mocks.orderFindOneAndUpdate.mock.calls;
    expect(commit[0]).toMatchObject({ settlement: { $exists: false } });
    expect(commit[1].$set).toMatchObject({ "items.0.fifoUnitCost": 0, "items.0.fifoConsumedCost": 0 });
  });
});

describe("POST /api/checkout — admission and compensation", () => {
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
