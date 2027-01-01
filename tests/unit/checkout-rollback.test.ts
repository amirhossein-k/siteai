import { beforeEach, describe, expect, it, vi } from "vitest";

const { orderFindOneAndUpdate, updateOne } = vi.hoisted(() => ({
  orderFindOneAndUpdate: vi.fn(), updateOne: vi.fn(),
}));
const { restoreOrderStock } = vi.hoisted(() => ({ restoreOrderStock: vi.fn() }));
const { releaseCouponUsage } = vi.hoisted(() => ({ releaseCouponUsage: vi.fn() }));

vi.mock("@/models/Order", () => ({
  default: { findOneAndUpdate: orderFindOneAndUpdate, updateOne },
}));
vi.mock("@/lib/inventory", () => ({ restoreOrderStock }));
vi.mock("@/lib/coupons", () => ({ releaseCouponUsage }));

import { finishClaimedRestoration, rollbackUnavailablePaymentCheckout } from "@/lib/checkout-rollback";

const token = "test-claim";
const prepared = {
  customer: "a".repeat(24), totalAmount: 1000, "payment.retryToken": token,
  "payment.issuance.token": token, "payment.issuance.priorAuthority": "",
  "payment.issuance.authority": { $exists: false },
};
const ORDER_ID = "c".repeat(24);

function errSpy() {
  return vi.spyOn(console, "error").mockImplementation(() => {});
}

beforeEach(() => {
  vi.clearAllMocks();
  orderFindOneAndUpdate.mockResolvedValue({ _id: ORDER_ID, status: "cancelled", payment: { status: "canceled" } });
  restoreOrderStock.mockResolvedValue(true);
  releaseCouponUsage.mockResolvedValue(undefined);
});

describe("rollbackUnavailablePaymentCheckout", () => {
  it("cancels the unpaid pending order and restores stock + coupon usage", async () => {
    expect(await rollbackUnavailablePaymentCheckout(ORDER_ID, prepared)).toBe(true);

    expect(orderFindOneAndUpdate).toHaveBeenCalledTimes(1);
    const [filter, update] = orderFindOneAndUpdate.mock.calls[0] as [
      Record<string, unknown>,
      { $set: Record<string, unknown>; $push: { statusHistory: Record<string, unknown> } },
    ];
    // Only the original gateway request can cancel the pending order.
    expect(filter).toEqual({
      ...prepared,
      settlement: { $exists: false }, checkoutAttempt: { $exists: false },
      _id: ORDER_ID,
      status: "pending_payment",
      "payment.status": "pending", "payment.method": "zarinpal",
      "payment.authority": "", "payment.retryToken": token, stockRestored: false,
    });
    expect(update.$set).toEqual({
      status: "cancelled",
      "payment.status": "canceled",
    });

    const history = update.$push.statusHistory;
    expect(history.note).not.toContain("موجودی");
    expect(updateOne.mock.calls[0][1].$push.statusHistory.note).toBe("بازگردانی موجودی تأیید شد");
    expect(history.status).toBe("cancelled");
    expect(history.at).toBeInstanceOf(Date);
    expect(typeof history.note).toBe("string");
    expect((history.note as string).length).toBeGreaterThan(0);

    // Inventory: the SHARED idempotent helper (variant/FIFO aware, also writes
    // the compensating cancellation_restock movements).
    expect(restoreOrderStock).toHaveBeenCalledTimes(1);
    expect(restoreOrderStock).toHaveBeenCalledWith(ORDER_ID);

    // Coupon: the idempotent order-level release (flips discount.released once).
    expect(releaseCouponUsage).toHaveBeenCalledTimes(1);
    expect(releaseCouponUsage).toHaveBeenCalledWith(ORDER_ID);
  });

  it("never deletes the order — its FIFO sale movements are already committed", async () => {
    const orderModel = (await import("@/models/Order"))
      .default as unknown as Record<string, unknown>;

    await rollbackUnavailablePaymentCheckout(ORDER_ID, prepared);

    // A delete would orphan the append-only sale movements of this order and
    // strand the admin/supplier notifications already dispatched.
    expect(orderModel.findByIdAndDelete).toBeUndefined();
    expect(orderModel.deleteOne).toBeUndefined();
    expect(orderModel.deleteMany).toBeUndefined();
  });

  it("skips all compensation when the cancellation claim fails", async () => {
    orderFindOneAndUpdate.mockRejectedValue(new Error("write conflict"));
    const spy = errSpy();

    await expect(rollbackUnavailablePaymentCheckout(ORDER_ID, prepared)).resolves.toBe(false);

    expect(restoreOrderStock).not.toHaveBeenCalled();
    expect(releaseCouponUsage).not.toHaveBeenCalled();
    expect(updateOne).not.toHaveBeenCalled();
    expect(spy).toHaveBeenCalled();
    expect(String(spy.mock.calls[0][0])).toContain(ORDER_ID);
    spy.mockRestore();
  });

  it("does nothing after a paid order or a duplicate wins the claim", async () => {
    orderFindOneAndUpdate.mockResolvedValue(null);
    await rollbackUnavailablePaymentCheckout(ORDER_ID, prepared);
    expect(restoreOrderStock).not.toHaveBeenCalled();
    expect(releaseCouponUsage).not.toHaveBeenCalled();
    expect(updateOne).not.toHaveBeenCalled();
  });

  it.each([{ fence: "credit:active" }, { credited: { seller: "credit:complete" } }])(
    "never compensates a protected order even when handed an apparently valid cancellation", async settlement => {
      const log = errSpy();
      try {
        expect(await finishClaimedRestoration(ORDER_ID, {
          status: "cancelled", payment: { status: "canceled" }, settlement,
        })).toBe(false);
        expect(restoreOrderStock).not.toHaveBeenCalled();
        expect(releaseCouponUsage).not.toHaveBeenCalled();
        expect(updateOne).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
      }
    }
  );

  it("holds an incomplete checkout marker without invoking compensation", async () => {
    const log = errSpy();
    try {
      expect(await finishClaimedRestoration(ORDER_ID, {
        status: "cancelled", payment: { status: "canceled" }, checkoutAttempt: "a".repeat(64),
      })).toBe(false);
      expect(restoreOrderStock).not.toHaveBeenCalled();
      expect(releaseCouponUsage).not.toHaveBeenCalled();
      expect(updateOne).not.toHaveBeenCalled();
    } finally { log.mockRestore(); }
  });

  it("still releases the coupon when the stock restore fails", async () => {
    restoreOrderStock.mockRejectedValue(new Error("layer conflict"));
    const spy = errSpy();

    await expect(rollbackUnavailablePaymentCheckout(ORDER_ID, prepared)).resolves.toBe(false);

    expect(releaseCouponUsage).toHaveBeenCalledWith(ORDER_ID);
    expect(String(spy.mock.calls[0][0])).toContain(ORDER_ID);
    spy.mockRestore();
  });

  it("logs coupon release failure and still confirms the stock restoration", async () => {
    releaseCouponUsage.mockRejectedValue(new Error("coupon store down"));
    const spy = errSpy();

    await expect(rollbackUnavailablePaymentCheckout(ORDER_ID, prepared)).resolves.toBe(true);

    expect(orderFindOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(restoreOrderStock).toHaveBeenCalledTimes(1);
    expect(String(spy.mock.calls[0][0])).toContain(ORDER_ID);
    spy.mockRestore();
  });

  it("logs only the order id and the failed step — no credentials", async () => {
    orderFindOneAndUpdate.mockRejectedValue(new Error("boom"));
    restoreOrderStock.mockRejectedValue(new Error("boom"));
    releaseCouponUsage.mockRejectedValue(new Error("boom"));
    const spy = errSpy();

    await rollbackUnavailablePaymentCheckout(ORDER_ID, prepared);

    const logged = spy.mock.calls.map((c) => String(c[0])).join(" | ");
    expect(logged).toContain(ORDER_ID);
    expect(logged).not.toMatch(/mongodb(\+srv)?:\/\//i);
    expect(logged.toLowerCase()).not.toContain("merchant");
    expect(logged.toLowerCase()).not.toContain("authority");
    spy.mockRestore();
  });
});
