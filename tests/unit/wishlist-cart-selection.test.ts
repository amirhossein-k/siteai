import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/wishlist/add-to-cart/route";

const { products, rows } = vi.hoisted(() => ({ products: vi.fn(), rows: vi.fn() }));
vi.mock("@/lib/dbConnect", () => ({ dbConnect: vi.fn() }));
vi.mock("@/lib/rate-limiter", () => ({ rateLimit: async () => ({ limited: false }) }));
vi.mock("@/lib/auth-utils", () => ({
  requireRoleOrError: async () => ({ token: { id: "customer" } }),
  serverError: () => new Response(null, { status: 500 }),
}));
vi.mock("@/models/Product", () => ({ default: { find: products } }));
vi.mock("@/models/Wishlist", () => ({ default: { find: rows } }));

const product = "a".repeat(24);
const selected = "b".repeat(24);
const other = "c".repeat(24);
const simple = { _id: product, name: "عطر", stock: 3, price: 100, isActive: true,
  discount: { type: "percent", value: 10, isActive: true } };
const variant = { _id: selected, price: 200, isActive: true, stock: 1, sku: "50ML" };
const multiple = { ...simple, hasVariants: true, variants: [{ ...variant, _id: other }, variant] };
const query = (data: unknown[]) => ({ select: () => ({ lean: async () => data }) });
async function resolveCart() {
  const response = await POST(new NextRequest("http://localhost/api/wishlist/add-to-cart", {
    method: "POST", body: "{}",
  }));
  expect(response.status).toBe(200);
  return response.json();
}

beforeEach(() => {
  rows.mockReturnValue(query([{ product, variantId: selected }]));
  products.mockReturnValue(query([multiple]));
});

it("returns only the selected variant at the current effective price", async () => {
  expect((await resolveCart()).added).toMatchObject([{ id: product, variantId: selected, price: 180, maxQuantity: 1 }]);
});

it("skips missing, foreign, inactive and sold-out variants instead of substituting an offer", async () => {
  for (const change of [{ _id: product }, { isActive: false }, { stock: 0 }]) {
    products.mockReturnValue(query([{ ...multiple, variants: [multiple.variants[0], { ...variant, ...change }] }]));
    expect((await resolveCart()).added).toEqual([]);
  }
  products.mockReturnValue(query([multiple]));
  rows.mockReturnValue(query([{ product }]));
  expect((await resolveCart()).added).toEqual([]);
});

it("does not convert a stale variant row to a simple product", async () => {
  products.mockReturnValue(query([simple]));
  expect((await resolveCart()).added).toEqual([]);
  rows.mockReturnValue(query([{ product }]));
  expect((await resolveCart()).added).toMatchObject([{ id: product, price: 90, maxQuantity: 3 }]);
});
