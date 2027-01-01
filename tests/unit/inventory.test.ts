import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  productFindById,
  productFindOne,
  productFindOneAndUpdate,
  productFindByIdAndUpdate,
  orderFindOneAndUpdate,
} = vi.hoisted(() => ({
  productFindById: vi.fn(),
  productFindOne: vi.fn(),
  productFindOneAndUpdate: vi.fn(),
  productFindByIdAndUpdate: vi.fn(),
  orderFindOneAndUpdate: vi.fn(),
}));

vi.mock("@/models/Product", () => ({
  default: {
    findById: productFindById,
    findOne: productFindOne,
    findOneAndUpdate: productFindOneAndUpdate,
    findByIdAndUpdate: productFindByIdAndUpdate,
  },
}));
vi.mock("@/models/Order", () => ({
  default: { findOneAndUpdate: orderFindOneAndUpdate },
}));

import {
  reserveStock,
  type FifoConsumption,
  restoreOrderStock,
  restoreStock,
  setVariantStock,
} from "@/lib/inventory";

const PID = "a".repeat(24);
const VID = "b".repeat(24);
const supplier = "c".repeat(24);
const simple = { _id: PID, stock: 10, stockVersion: 3, isActive: true, supplier };
const variantProduct = {
  ...simple, hasVariants: true,
  variants: [{ _id: VID, stock: 5, stockVersion: 2, isActive: true }],
};

function selection(value: unknown) {
  return { select: () => leanOf(value) };
}

function leanOf(value: unknown) {
  return { lean: vi.fn().mockResolvedValue(value) };
}

beforeEach(() => {
  vi.resetAllMocks();
  productFindOneAndUpdate.mockResolvedValue({ _id: PID });
  productFindByIdAndUpdate.mockResolvedValue({ _id: PID });
  // restoreOrderStock is fail-silent and logs to console.error; keep the
  // suite output readable.
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("reserveStock (simple product)", () => {
  it("returns null when the product is missing", async () => {
    productFindById.mockReturnValue({
      select: () => ({ lean: vi.fn().mockResolvedValue(null) }),
    });
    expect(await reserveStock(PID, 1)).toBeNull();
    expect(productFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it("returns null when stock is insufficient", async () => {
    productFindById.mockReturnValue({
      select: () =>
        ({ lean: vi.fn().mockResolvedValue({ _id: PID, stock: 1, stockVersion: 0 }) }),
    });
    expect(await reserveStock(PID, 2)).toBeNull();
    expect(productFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it("reserves atomically with the optimistic-lock filter", async () => {
    productFindById.mockReturnValue({
      select: () =>
        leanOf(simple),
    });
    productFindOneAndUpdate.mockReturnValue(
      leanOf({ _id: PID, stock: 8, stockVersion: 4 })
    );

    const result = await reserveStock(PID, 2);

    expect(result).not.toBeNull();
    const [filter, update, options] = productFindOneAndUpdate.mock.calls[0] as [
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, unknown>
    ];
    expect(filter).toEqual({
      _id: PID,
      stock: { $gte: 2 },
      stockVersion: 3,
      isActive: true,
      supplier,
      hasVariants: { $ne: true },
      "variants.0": { $exists: false },
      sourcing: { $in: ["consignment", null] },
    });
    expect(update).toEqual({ $inc: { stock: -2, stockVersion: 1 } });
    expect(options).toEqual({ new: true });
  });
});

describe("reserveStock (variant product)", () => {
  it("returns null when the variant is missing or the product is gone", async () => {
    productFindOne.mockReturnValue(selection(null));
    expect(await reserveStock(PID, 1, VID)).toBeNull();
    expect(productFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it("returns null for an inactive variant", async () => {
    productFindOne.mockReturnValue(selection({
      ...variantProduct, variants: [{ ...variantProduct.variants[0], isActive: false }],
    }));
    expect(await reserveStock(PID, 1, VID)).toBeNull();
  });

  it("returns null when the variant stock is insufficient", async () => {
    productFindOne.mockReturnValue(selection(variantProduct));
    expect(await reserveStock(PID, 6, VID)).toBeNull();
  });

  it("reserves via $elemMatch on the same variant element", async () => {
    productFindOne.mockReturnValue(selection(variantProduct));
    productFindOneAndUpdate.mockReturnValue(leanOf({ _id: PID }));

    const result = await reserveStock(PID, 2, VID);
    expect(result).not.toBeNull();

    const [filter, update] = productFindOneAndUpdate.mock.calls[0] as [
      Record<string, unknown>,
      Record<string, unknown>
    ];
    const elemMatch = (filter.variants as { $elemMatch: Record<string, unknown> })
      .$elemMatch;
    expect(filter).toMatchObject({
      _id: PID, isActive: true, supplier, hasVariants: true,
      sourcing: { $in: ["consignment", null] }, stock: { $gte: 2 },
    });
    expect(elemMatch).toEqual({
      _id: VID,
      isActive: true,
      stock: { $gte: 2 },
      stockVersion: 2,
    });
    const inc = update.$inc as Record<string, number>;
    expect(inc["variants.$.stock"]).toBe(-2);
    expect(inc["variants.$.stockVersion"]).toBe(1);
    expect(inc.stock).toBe(-2); // top-level summary stays in sync
  });
});

describe("reservation admission and FIFO", () => {
  const opening = [
    { qty: 1, remaining: 1, unitCost: 0, acquiredAt: new Date("2025-01-01"), source: "opening", ref: "A" },
    { qty: 4, remaining: 4, unitCost: 105, acquiredAt: new Date("2025-01-02"), source: "receipt", ref: "B" },
  ];
  const purchased = { ...simple, stock: 5, sourcing: "purchased", costLayers: opening };
  it("refuses invalid IDs and quantities before any query", async () => {
    for (const qty of [0, -1, 0.1, NaN, Infinity, 101, Number.MAX_SAFE_INTEGER + 1]) {
      expect(await reserveStock(PID, qty)).toBeNull();
    }
    expect(await reserveStock("invalid", 1)).toBeNull();
    expect(await reserveStock(PID, 1, "")).toBeNull();
    expect(productFindById).not.toHaveBeenCalled();
    expect(productFindOne).not.toHaveBeenCalled();
  });

  it("never consumes summary stock or a different offer", async () => {
    for (const product of [variantProduct, { ...variantProduct, hasVariants: false }, { ...simple, isActive: false }]) {
      productFindById.mockReturnValue(selection(product));
      expect(await reserveStock(PID, 1)).toBeNull();
    }
    for (const product of [simple, { ...variantProduct, isActive: false }, { ...variantProduct, stock: 0 },
      { ...variantProduct, hasVariants: false }, { ...variantProduct, variants: [{ ...variantProduct.variants[0], _id: PID }] }]) {
      productFindOne.mockReturnValue(selection(product));
      expect(await reserveStock(PID, 1, VID)).toBeNull();
    }
    expect(productFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it("allows only one contender for the last unit using the same read version", async () => {
    const last = { ...simple, stock: 1 };
    productFindById.mockReturnValue(selection(last));
    productFindOneAndUpdate.mockReturnValueOnce(leanOf({ ...last, stock: 0 })).mockReturnValueOnce(leanOf(null));
    const results = await Promise.all([reserveStock(PID, 1), reserveStock(PID, 1)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(productFindOneAndUpdate).toHaveBeenCalledTimes(2);
    for (const [filter] of productFindOneAndUpdate.mock.calls) {
      expect(filter).toMatchObject({ stock: { $gte: 1 }, stockVersion: 3, isActive: true, supplier });
    }
  });

  it("guards absent legacy stockVersion separately from an initialized token", async () => {
    productFindById.mockReturnValue(selection({ ...simple, stockVersion: undefined }));
    productFindOneAndUpdate.mockReturnValue(leanOf(simple));
    await reserveStock(PID, 1);
    expect(productFindOneAndUpdate.mock.calls[0][0].stockVersion).toEqual({ $exists: false });
  });

  it("rereads fresh FIFO after a CAS conflict and uses the new costs", async () => {
    const fresh = { ...purchased, stockVersion: 4, stock: 4, costLayers: [opening[1]] };
    productFindById.mockReturnValueOnce(selection(purchased)).mockReturnValueOnce(selection(fresh));
    productFindOneAndUpdate.mockReturnValueOnce(leanOf(null)).mockReturnValueOnce(leanOf({ ...fresh, stock: 2 }));
    const result = await reserveStock(PID, 2);
    expect(result?.__fifoConsumption).toMatchObject({ fifoUnitCost: 105 });
    expect(productFindOneAndUpdate.mock.calls[0][0]).toMatchObject({ stockVersion: 3, sourcing: "purchased" });
    expect(productFindOneAndUpdate.mock.calls[1][0]).toMatchObject({ stockVersion: 4, sourcing: "purchased" });
    expect(productFindOneAndUpdate.mock.calls[1][1].$set.costLayers).toEqual([{ ...opening[1], remaining: 2 }]);
  });

  it("restores multi-cost FIFO portions and preserves a concurrent receipt", async () => {
    productFindById.mockReturnValue(selection(purchased));
    productFindOneAndUpdate.mockReturnValue(leanOf({ ...purchased, stock: 3 }));
    const result = await reserveStock(PID, 2);
    expect(result?.__fifoConsumption).toMatchObject({ fifoUnitCost: 52.5 });
    const receipt = { ...opening[1], ref: "C", acquiredAt: new Date("2025-01-03") };
    productFindById.mockReturnValue(selection({ ...purchased, stockVersion: 5,
      costLayers: [{ ...opening[1], remaining: 3 }, receipt] }));
    await restoreStock(PID, 2, undefined, 52.5, { supplier, fifo: result?.__fifoConsumption as FifoConsumption });
    expect(productFindOneAndUpdate.mock.calls[1][0]).toMatchObject({ _id: PID, stockVersion: 5, supplier, sourcing: "purchased" });
    expect(productFindOneAndUpdate.mock.calls[1][1]).toEqual({
      $inc: { stock: 2, stockVersion: 1 }, $set: { costLayers: [...opening, receipt] },
    });
  });

  it("consumes only the selected variant's FIFO and restores a zero-cost unit", async () => {
    const variant = { ...variantProduct.variants[0], costLayers: opening };
    const product = { ...variantProduct, sourcing: "purchased", variants: [variant] };
    productFindOne.mockReturnValue(selection(product));
    productFindOneAndUpdate.mockReturnValue(leanOf(product));
    const result = await reserveStock(PID, 1, VID);
    expect(result?.__fifoConsumption).toMatchObject({ fifoUnitCost: 0 });
    expect(productFindOneAndUpdate.mock.calls[0][0]).toMatchObject({ sourcing: "purchased", supplier,
      variants: { $elemMatch: { _id: VID, stockVersion: 2, isActive: true, stock: { $gte: 1 } } } });
    expect(productFindOneAndUpdate.mock.calls[0][1].$set["variants.$.costLayers"]).toEqual([opening[1]]);
    productFindOne.mockReturnValue(leanOf({ variants: [{ ...variant, stockVersion: 3, costLayers: [opening[1]] }] }));
    await restoreStock(PID, 1, VID, 0, { supplier, fifo: result?.__fifoConsumption as FifoConsumption });
    expect(productFindOneAndUpdate.mock.calls[1][1].$set["variants.$.costLayers"]).toEqual(opening);
  });

  it("reports a missing reservation on rollback without selecting a different seller", async () => {
    productFindOneAndUpdate.mockResolvedValue(null);
    await expect(restoreStock(PID, 1, VID, undefined, { supplier })).rejects.toThrow("unavailable");
    expect(productFindOneAndUpdate.mock.calls[0][0]).toMatchObject({
      _id: PID, "variants._id": VID, supplier, hasVariants: true, sourcing: { $in: ["consignment", null] },
    });
  });

  it("stops a purchased retry on changed seller, sourcing, product mode or activity", async () => {
    for (const change of [{ supplier: VID }, { sourcing: "consignment" }, { hasVariants: true }, { isActive: false }]) {
      productFindOneAndUpdate.mockClear().mockReturnValue(leanOf(null));
      productFindById.mockReturnValueOnce(selection(purchased)).mockReturnValueOnce(selection({ ...purchased, ...change }));
      expect(await reserveStock(PID, 1)).toBeNull();
      expect(productFindOneAndUpdate).toHaveBeenCalledTimes(1);
    }
  });

  it("fails closed on insufficient layers and bounds contention at five attempts", async () => {
    productFindById.mockReturnValue(selection({ ...purchased, costLayers: [] }));
    expect(await reserveStock(PID, 1)).toBeNull();
    expect(productFindOneAndUpdate).not.toHaveBeenCalled();
    productFindById.mockReturnValue(selection(purchased));
    productFindOneAndUpdate.mockReturnValue(leanOf(null));
    expect(await reserveStock(PID, 1)).toBeNull();
    expect(productFindOneAndUpdate).toHaveBeenCalledTimes(5);
  });
});

describe("setVariantStock", () => {
  it("rejects invalid stock values without querying", async () => {
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(await setVariantStock(PID, VID, bad)).toBeNull();
    }
    expect(productFindOne).not.toHaveBeenCalled();
  });

  it("returns null when the variant is missing or inactive", async () => {
    productFindOne.mockReturnValue(leanOf(null));
    expect(await setVariantStock(PID, VID, 5)).toBeNull();

    productFindOne.mockReturnValue(
      leanOf({ _id: PID, variants: [{ _id: VID, stock: 1, stockVersion: 0, isActive: false }] })
    );
    expect(await setVariantStock(PID, VID, 5)).toBeNull();
  });

  it("sets the absolute stock and applies the delta to the summary", async () => {
    productFindOne.mockReturnValue(
      leanOf({ _id: PID, variants: [{ _id: VID, stock: 5, stockVersion: 1, isActive: true }] })
    );
    productFindOneAndUpdate.mockReturnValue(leanOf({ _id: PID }));

    const result = await setVariantStock(PID, VID, 8);
    expect(result).not.toBeNull();

    const [filter, update] = productFindOneAndUpdate.mock.calls[0] as [
      Record<string, unknown>,
      Record<string, unknown>
    ];
    const elemMatch = (filter.variants as { $elemMatch: Record<string, unknown> })
      .$elemMatch;
    expect(elemMatch.stockVersion).toBe(1);
    const set = update.$set as Record<string, unknown>;
    expect(set["variants.$.stock"]).toBe(8);
    const inc = update.$inc as Record<string, number>;
    expect(inc.stock).toBe(3); // 8 - 5
    expect(inc["variants.$.stockVersion"]).toBe(1);
  });
});

describe("restoreStock", () => {
  it("restores a simple product via $inc", async () => {
    await restoreStock(PID, 5);
    expect(productFindByIdAndUpdate).toHaveBeenCalledWith(PID, {
      $inc: { stock: 5, stockVersion: 1 },
    });
  });

  it("restores a variant via the positional operator + summary", async () => {
    await restoreStock(PID, 5, VID);
    expect(productFindOneAndUpdate).toHaveBeenCalledWith(
      { _id: PID, "variants._id": VID },
      {
        $inc: {
          "variants.$.stock": 5,
          "variants.$.stockVersion": 1,
          stock: 5,
        },
      }
    );
  });
});

describe("restoreOrderStock", () => {
  it("is a no-op when the claim fails (already restored)", async () => {
    orderFindOneAndUpdate.mockReturnValue({
      select: () => ({ lean: vi.fn().mockResolvedValue(null) }),
    });
    await restoreOrderStock("o".repeat(24));
    expect(productFindByIdAndUpdate).not.toHaveBeenCalled();
    expect(productFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it("restores every item, routing variants correctly", async () => {
    const orderId = "o".repeat(24);
    orderFindOneAndUpdate.mockReturnValue({
      select: () =>
        ({
          lean: vi.fn().mockResolvedValue({
            _id: orderId,
            items: [
              { product: "p".repeat(24), quantity: 2 },
              { product: "q".repeat(24), quantity: 1, variantId: VID },
            ],
          }),
        }) as never,
    });

    expect(await restoreOrderStock(orderId)).toBe(true);
    const claim = orderFindOneAndUpdate.mock.calls[0][1].$set["payment.retryToken"];
    expect(orderFindOneAndUpdate.mock.calls[1]).toEqual([
      { _id: orderId, stockRestored: false, settlement: { $exists: false }, checkoutAttempt: { $exists: false }, "payment.retryToken": claim },
      { $set: { stockRestored: true }, $unset: { "payment.retryToken": "" } },
    ]);

    expect(productFindByIdAndUpdate).toHaveBeenCalledWith("p".repeat(24), {
      $inc: { stock: 2, stockVersion: 1 },
    });
    expect(productFindOneAndUpdate).toHaveBeenCalledWith(
      { _id: "q".repeat(24), "variants._id": VID },
      {
        $inc: {
          "variants.$.stock": 1,
          "variants.$.stockVersion": 1,
          stock: 1,
        },
      }
    );
  });

  it("does not finalize a partial restore or issue another release on duplicate invocation", async () => {
    orderFindOneAndUpdate.mockReturnValueOnce(selection({ items: [
      { product: PID, quantity: 1 }, { product: PID, variantId: VID, quantity: 2 },
    ] })).mockReturnValueOnce(selection(null));
    productFindOneAndUpdate.mockResolvedValue(null);
    expect(await restoreOrderStock(PID)).toBe(false);
    expect(orderFindOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(orderFindOneAndUpdate.mock.calls[0][1].$set).not.toHaveProperty("stockRestored");
    expect(await restoreOrderStock(PID)).toBe(false);
    expect(productFindByIdAndUpdate).toHaveBeenCalledTimes(1);
    expect(productFindOneAndUpdate).toHaveBeenCalledTimes(1);
  });

  it("restores a committed zero-cost FIFO unit and never completes a lost token", async () => {
    orderFindOneAndUpdate.mockReturnValueOnce(selection({ items: [
      { product: PID, supplier, quantity: 1, fifoUnitCost: 0 },
    ] })).mockResolvedValueOnce(null);
    productFindById.mockReturnValue(selection({ ...simple, costLayers: [] }));
    productFindOneAndUpdate.mockReturnValue(leanOf(simple));
    expect(await restoreOrderStock(PID)).toBe(false);
    const [filter, update] = productFindOneAndUpdate.mock.calls[0];
    expect(filter).toMatchObject({ _id: PID, supplier, sourcing: "purchased", stockVersion: 3 });
    expect(update.$set.costLayers).toMatchObject([{ unitCost: 0, remaining: 1 }]);
    expect(orderFindOneAndUpdate.mock.calls[1][0]["payment.retryToken"])
      .toBe(orderFindOneAndUpdate.mock.calls[0][1].$set["payment.retryToken"]);
    expect(console.error).toHaveBeenCalled();
  });

  it("reports failure without throwing when the order read throws", async () => {
    orderFindOneAndUpdate.mockReturnValue({
      select: () => ({ lean: vi.fn().mockRejectedValue(new Error("db down")) }),
    });
    await expect(restoreOrderStock("o".repeat(24))).resolves.toBe(false);
    expect(console.error).toHaveBeenCalled();
  });
});
