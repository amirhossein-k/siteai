import { afterEach, describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";
import Product from "@/models/Product";
import Coupon from "@/models/Coupon";
import CouponUsage from "@/models/CouponUsage";

afterEach(() => vi.restoreAllMocks());

describe("legacy checkout guards", () => {
  const id = new Types.ObjectId();
  const protectedFilter = { checkoutScope: { $exists: false }, checkoutReceipt: { $exists: false } };
  it.each([Product, Coupon, CouponUsage])("keeps marked records out of the actual $modelName writes", async model => {
    const update = vi.spyOn(model.collection, "findOneAndUpdate").mockResolvedValue(null);
    const remove = vi.spyOn(model.collection, "findOneAndDelete").mockResolvedValue(null);
    const bulkRemove = vi.spyOn(model.collection, "deleteMany").mockResolvedValue({ acknowledged: true, deletedCount: 0 });
    await model.findByIdAndUpdate(id, { $inc: { [model === Product ? "stock" : model === Coupon ? "usedCount" : "count"]: 1 } });
    await model.findByIdAndDelete(id);
    await model.deleteMany({ _id: id });
    for (const call of [update, remove, bulkRemove]) {
      expect(call.mock.calls[0][0]).toMatchObject({ _id: id, ...protectedFilter });
    }
  });
})
