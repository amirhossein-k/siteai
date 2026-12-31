import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { createCategory, createVariantProduct, getState } from "./helpers/fixtures";

test("checkout rejects invalid carts and only one buyer reserves the last variant unit", async ({ playwright, baseURL }) => {
  test.skip(process.env.GITHUB_ACTIONS !== "true" || process.env.REGRESSION_SERVER === "1",
    "Requires the disposable CI app and MongoDB service");
  const state = getState();
  expect(baseURL).toBe(state.baseURL);
  expect(baseURL).toMatch(/^http:\/\/(localhost|127\.0\.0\.1):3000$/);
  expect(process.env.MONGODB_URI).toBe("mongodb://localhost:27017");
  const admin = await playwright.request.newContext({ baseURL, storageState: state.adminStatePath });
  const customer = await playwright.request.newContext({ baseURL, storageState: state.customerStatePath });
  const owned: string[] = [];
  let orderId: string | undefined;
  try {
    // Committed orders are scoped to the CI customer and removed by the
    // existing run teardown. Cancel this order and remove exact catalog ids.
    const run = state.prefix + randomUUID().replaceAll("-", "");
    const categoryId = await createCategory(admin, run);
    owned.push("/api/admin/categories?id=" + categoryId);
    const { productId, attributeId, variantIds } = await createVariantProduct(admin, {
      slug: run, name: "عطر " + run, categoryId, supplierId: state.supplierId,
      price: 100000, supplierPrice: 50000, stock: 1, values: ["کوچک", "بزرگ"],
    });
    owned.push("/api/admin/attributes?id=" + attributeId, "/api/admin/products?id=" + productId);
    const line = { id: productId, variantId: variantIds[0], price: 100000, quantity: 1 };
    const checkout = (items: unknown[]) => customer.post("/api/checkout", { data: {
      items, paymentMethod: "manual",
      shippingAddress: { fullName: "مشتری آزمایشی", address: "تهران", phone: state.customerPhone },
    } });
    const stock = async () => {
      const result = await customer.get("/api/products?id=" + productId);
      expect(result.status()).toBe(200);
      const product = await result.json();
      expect(product._id).toBe(productId);
      expect(product.slug).toBe(run);
      expect(product.variants.map((variant: { _id: string }) => variant._id)).toEqual(variantIds);
      return [product.stock, ...product.variants.map((variant: { stock: number }) => variant.stock)];
    };
    for (const items of [
      [line, { ...line, quantity: -1 }], [line, line], [{ ...line, variantId: undefined }],
      [line, { ...line, variantId: categoryId }],
    ]) expect((await checkout(items)).status()).toBe(400);
    expect((await checkout([{ ...line, price: 99999 }])).status()).toBe(409);
    expect(await stock()).toEqual([2, 1, 1]);

    const responses = await Promise.all([checkout([line]), checkout([line])]);
    const success = responses.find(res => res.status() === 201);
    if (success) {
      const result = await success.json();
      expect(result.orderId).toMatch(/^[a-f0-9]{24}$/);
      orderId = result.orderId;
    }
    expect(responses.map(res => res.status()).sort()).toEqual([201, 409]);
    expect(await stock()).toEqual([1, 0, 1]);
    const cancel = await customer.post("/api/orders/" + orderId + "/cancel");
    expect(cancel.status()).toBe(200);
    orderId = undefined;
    expect(await stock()).toEqual([2, 1, 1]);
  } finally {
    const failures: unknown[] = [];
    if (orderId) {
      try {
        expect((await customer.post("/api/orders/" + orderId + "/cancel")).status()).toBe(200);
      } catch (error) {
        failures.push(error);
      }
    }
    for (const path of owned.reverse()) {
      try {
        expect((await admin.delete(path)).status()).toBe(200);
      } catch (error) {
        failures.push(error);
      }
    }
    await Promise.all([admin.dispose(), customer.dispose()]);
    if (failures.length) throw new AggregateError(failures, "Checkout fixture cleanup failed");
  }
});
