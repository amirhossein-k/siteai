import { beforeEach, describe, expect, it, vi } from "vitest";

const { orderFind, orderFindOneAndUpdate, updateOne } = vi.hoisted(() => ({
  orderFind: vi.fn(), updateOne: vi.fn(),
  orderFindOneAndUpdate: vi.fn(),
}));
const { restoreOrderStock } = vi.hoisted(() => ({ restoreOrderStock: vi.fn() }));
const { releaseCouponUsage } = vi.hoisted(() => ({ releaseCouponUsage: vi.fn() }));

vi.mock("@/models/Order", () => ({
  default: { find: orderFind, findOneAndUpdate: orderFindOneAndUpdate, updateOne },
}));
vi.mock("@/lib/inventory", () => ({ restoreOrderStock }));
vi.mock("@/lib/coupons", () => ({ releaseCouponUsage }));

import { cleanupAbandonedPayments } from "@/lib/payment-cleanup";

const O1 = "a".repeat(24);
const O2 = "b".repeat(24);
const manual = { stockRestored: false, payment: { method: "manual", status: "pending", authority: "" } };

function leanOf(value: unknown) {
  return { lean: vi.fn().mockResolvedValue(value) };
}

/** Query-like stub for the Order.find(...).select("_id").lean() chain. */
function findSelectLean(ids: unknown[]) {
  return { select: () => leanOf(ids) };
}

beforeEach(() => {
  vi.clearAllMocks();
  restoreOrderStock.mockResolvedValue(true);
});

describe("cleanupAbandonedPayments", () => {
  it("returns 0 when there are no abandoned orders", async () => {
    orderFind.mockReturnValue(findSelectLean([]));
    expect(await cleanupAbandonedPayments()).toBe(0);
    expect(restoreOrderStock).not.toHaveBeenCalled();
    expect(releaseCouponUsage).not.toHaveBeenCalled();
  });

  it("queries only pending_payment orders older than the cutoff", async () => {
    orderFind.mockReturnValue(findSelectLean([]));
    await cleanupAbandonedPayments();

    const [filter] = orderFind.mock.calls[0] as [Record<string, unknown>];
    expect(filter.status).toBe("pending_payment");
    expect(filter.settlement).toEqual({ $exists: false });
    const cutoff = (filter.updatedAt as { $lt: Date }).$lt;
    expect(cutoff).toBeInstanceOf(Date);
  });

  it("uses a 24h cutoff by default and honors maxAgeHours", async () => {
    orderFind.mockReturnValue(findSelectLean([]));

    await cleanupAbandonedPayments();
    const defaultCutoff = (orderFind.mock.calls[0][0] as {
      updatedAt: { $lt: Date };
    }).updatedAt.$lt;
    expect(Math.abs(Date.now() - 24 * 60 * 60 * 1000 - defaultCutoff.getTime())).toBeLessThan(60_000);

    await cleanupAbandonedPayments(1);
    const hourCutoff = (orderFind.mock.calls[1][0] as {
      updatedAt: { $lt: Date };
    }).updatedAt.$lt;
    expect(Math.abs(Date.now() - 60 * 60 * 1000 - hourCutoff.getTime())).toBeLessThan(60_000);
  });

  it("claims and cleans each abandoned order", async () => {
    orderFind.mockReturnValue(findSelectLean([{ _id: O1, ...manual }, { _id: O2, ...manual }]));
    orderFindOneAndUpdate.mockReturnValue(leanOf({ _id: O1, status: "cancelled", payment: { status: "canceled" } }));

    const count = await cleanupAbandonedPayments();

    expect(count).toBe(2);
    expect(restoreOrderStock).toHaveBeenCalledTimes(2);
    expect(restoreOrderStock).toHaveBeenCalledWith(O1);
    expect(restoreOrderStock).toHaveBeenCalledWith(O2);
    expect(releaseCouponUsage).toHaveBeenCalledWith(O1);
    expect(releaseCouponUsage).toHaveBeenCalledWith(O2);
  });

  it("counts a confirmed cancellation even if stock remains unresolved", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    orderFind.mockReturnValue(findSelectLean([{ _id: O1, ...manual }]));
    orderFindOneAndUpdate.mockReturnValue(leanOf({ _id: O1, status: "cancelled", payment: { status: "canceled" } }));
    restoreOrderStock.mockResolvedValue(false);
    expect(await cleanupAbandonedPayments()).toBe(1);
    expect(orderFindOneAndUpdate.mock.calls[0][0]).toMatchObject({
      "payment.authority": "", "payment.method": "manual", updatedAt: orderFind.mock.calls[0][0].updatedAt,
    });
    expect(orderFindOneAndUpdate.mock.calls[0][1].$push.statusHistory.note).not.toContain("موجودی");
    expect(updateOne.mock.calls[0][1].$push.statusHistory.note).toContain("نیاز به بررسی");
    expect(releaseCouponUsage).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it("rechecks expiry, authority and retry state before canceling a scanned candidate", async () => {
    const payment = { method: "zarinpal", authority: "", status: "pending" };
    orderFind.mockReturnValue(findSelectLean([{ _id: O1, payment, stockRestored: false }]));
    orderFindOneAndUpdate.mockImplementation(filter => {
      const current = { updatedAt: new Date(), authority: "new", retryToken: "in-flight" };
      const rejected = current.updatedAt >= filter.updatedAt.$lt &&
        filter["payment.authority"] !== current.authority &&
        filter["payment.retryToken"].$exists === false && !!current.retryToken;
      return leanOf(rejected ? null : { _id: O1, status: "cancelled", payment: { status: "canceled" } });
    });
    expect(await cleanupAbandonedPayments()).toBe(0);
    expect(restoreOrderStock).not.toHaveBeenCalled();
    expect(releaseCouponUsage).not.toHaveBeenCalled();
    expect(updateOne).not.toHaveBeenCalled();
  });

  it("skips orders another run already claimed", async () => {
    orderFind.mockReturnValue(findSelectLean([{ _id: O1, ...manual }, { _id: O2, ...manual }]));
    orderFindOneAndUpdate.mockReturnValue(leanOf(null)); // claim always loses

    const count = await cleanupAbandonedPayments();

    expect(count).toBe(0);
    expect(restoreOrderStock).not.toHaveBeenCalled();
    expect(releaseCouponUsage).not.toHaveBeenCalled();
  });

  it("skips issued authorities and historical failures without definitive proof", async () => {
    orderFind.mockReturnValue(findSelectLean(["pending", "failed", "canceled"].map(status => ({
      _id: O1, payment: { method: "zarinpal", authority: "old", status }, stockRestored: status !== "pending",
    }))));
    expect(await cleanupAbandonedPayments()).toBe(0);
    expect(orderFindOneAndUpdate).not.toHaveBeenCalled();
    expect(releaseCouponUsage).not.toHaveBeenCalled();
    expect(restoreOrderStock).not.toHaveBeenCalled();
  });

  it("claims a pending no-authority payment with exact guards and a Persian note", async () => {
    orderFind.mockReturnValue(findSelectLean([{ _id: O1, ...manual }]));
    orderFindOneAndUpdate.mockReturnValue(leanOf({ _id: O1, status: "cancelled", payment: { status: "canceled" } }));

    await cleanupAbandonedPayments();

    const [filter, update] = orderFindOneAndUpdate.mock.calls[0] as [
      Record<string, unknown>,
      Record<string, unknown>
    ];
    expect(filter).toEqual({
      settlement: { $exists: false }, checkoutAttempt: { $exists: false },
      _id: O1,
      status: "pending_payment",
      "payment.status": "pending", stockRestored: false, "payment.unpaidProof": { $exists: false },
      "payment.issuance": { $exists: false },
      updatedAt: orderFind.mock.calls[0][0].updatedAt,
      "payment.retryToken": { $exists: false }, "payment.authority": "", "payment.method": "manual",
    });
    const set = update.$set as Record<string, unknown>;
    expect(set.status).toBe("cancelled");
    expect(set["payment.status"]).toBe("canceled");
    const pushed = (update.$push as { statusHistory: { status: string } })
      .statusHistory;
    expect(pushed.status).toBe("cancelled");
  });
});
