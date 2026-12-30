import { beforeEach, describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";
import { NextRequest } from "next/server";
import Product from "@/models/Product";
import { GET as products } from "@/app/api/products/route";
import { GET as related } from "@/app/api/products/[id]/related/route";
import { GET as wishlist } from "@/app/api/wishlist/route";
import { getCategoryPage } from "@/lib/category-pages";
import { PUBLIC_PRODUCT_FIELDS, toPublicProduct } from "@/lib/public-product-dto";

const mocks = vi.hoisted(() => ({
  find: vi.fn(), findOne: vi.fn(), aggregate: vi.fn(), category: vi.fn(),
  wishlist: vi.fn(), count: vi.fn(), auth: vi.fn(),
}));
vi.mock("@/lib/dbConnect", () => ({ dbConnect: vi.fn() }));
vi.mock("@/lib/auth-utils", () => ({ requireRoleOrError: mocks.auth, serverError: () => new Response(null, { status: 500 }) }));
vi.mock("@/lib/rate-limiter", () => ({ rateLimit: vi.fn() }));
vi.mock("@/models/Wishlist", () => ({ default: { find: mocks.wishlist, countDocuments: mocks.count } }));
vi.mock("@/models/Product", async importOriginal => {
  const { default: model } = await importOriginal<typeof import("@/models/Product")>();
  return { default: {
    find: mocks.find, findOne: mocks.findOne, countDocuments: mocks.count, aggregate: mocks.aggregate,
    schema: model.schema, realQuery: model.findOne.bind(model),
  } };
});
vi.mock("@/models/Review", () => ({ default: {
  collection: { name: "reviews" }, aggregate: async () => [{ average: 4.5, count: 2 }],
} }));
vi.mock("@/models/Category", () => ({ default: { findOne: mocks.category, find: () => ({ distinct: async () => [] }) } }));
vi.mock("@/models/Brand", () => ({ default: { find: () => ({ distinct: async () => [] }) } }));
vi.mock("@/models/Tag", () => ({ default: { find: () => ({ distinct: async () => [] }) } }));
vi.mock("@/lib/breadcrumbs", () => ({ getCategoryAncestors: async () => [] }));
vi.mock("@/lib/rating-summary", () => ({
  parseMinRating: () => null, getRatedProductOrder: async () => [],
  computeRatingSummaries: async (ids: string[]) => new Map(ids.map(id => [id, { average: 4.5, count: 2 }])),
}));

const id = new Types.ObjectId("abcdefabcdefabcdefabcdef");
const privateFields = {
  supplierPrice: 44123, costLayers: [{ unitCost: 44123 }], stockVersion: 99,
  sourcing: "purchased", barcode: "PRIVATE", priceVersion: 11, __v: 2,
  soldCount: 52, credentials: "PRIVATE", futurePrivateField: "PRIVATE",
};
const row = {
  ...privateFields, _id: id, slug: "rose", name: "عطر", stock: 3, isActive: true,
  description: "گل", images: ["/public/images/rose.png"], price: 1000, hasVariants: true,
  descriptionRich: [{ type: "p", children: [{ text: "گل", bold: true, ...privateFields }] }],
  createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-02"),
  priceLastUpdatedAt: new Date("2026-01-02"),
  fragranceFamily: "floral", topNotes: ["رز"], season: ["spring"], occasion: ["daily"],
  discount: { type: "percent", value: 20, isActive: true, ...privateFields },
  category: { _id: id, name: "عطر", slug: "perfume", ...privateFields },
  brand: { _id: id, name: "برند", slug: "brand", logo: "/brand.png", ...privateFields },
  supplier: { _id: id, businessName: "فروشنده", phone: "PRIVATE", ...privateFields },
  tags: [{ _id: id, name: "تازه", slug: "new", ...privateFields }],
  variants: [{
    _id: id, sku: "ROSE-50", stock: 2, price: 1200, isActive: true, images: [],
    attributes: [{ attributeId: id, name: "حجم", value: "۵۰", ...privateFields }], ...privateFields,
  }],
};

function query(value: unknown) {
  return {
    select: vi.fn().mockReturnThis(), populate: vi.fn().mockReturnThis(),
    sort: vi.fn().mockReturnThis(), skip: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(),
    lean: async () => value,
  };
}
const request = (path: string) => new NextRequest("http://localhost" + path);

function checkPublic(value: unknown, detail = false) {
  const json = JSON.stringify(value);
  for (const key of [...Object.keys(privateFields), "priceLastUpdatedAt", "createdAt", "updatedAt", "phone"]) {
    expect(json).not.toContain('"' + key + '"');
  }
  expect(json).not.toContain("PRIVATE");
  expect(json).not.toContain("44123");
  expect(value).toMatchObject({
    _id: String(id), name: "عطر", slug: "rose", price: 1000, effectivePrice: 800, stock: 3,
    discount: { percent: 20, amount: 200 }, ratingSummary: { average: 4.5, count: 2 },
    fragranceFamily: "floral", topNotes: ["رز"], season: ["spring"], occasion: ["daily"],
    descriptionRich: [{ type: "p", children: [{ text: "گل", bold: true }] }],
    category: { _id: String(id), name: "عطر", slug: "perfume" },
    supplier: { _id: String(id), businessName: "فروشنده" },
    brand: { _id: String(id), name: "برند", slug: "brand" },
    tags: [{ _id: String(id), name: "تازه", slug: "new" }],
    variants: [{ _id: String(id), sku: "ROSE-50", price: 1200, effectivePrice: 960, stock: 2,
      attributes: [{ attributeId: String(id), name: "حجم", value: "۵۰" }] }],
  });
  if (detail) expect(value).toHaveProperty("priceLastUpdatedLabel", expect.any(String));
  else expect(value).not.toHaveProperty("priceLastUpdatedLabel");
}

describe("public product response boundary", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.find.mockReturnValue(query([row]));
    mocks.findOne.mockReturnValue(query(row));
    mocks.count.mockResolvedValue(1);
    mocks.aggregate.mockResolvedValue([{ _id: id }]);
    mocks.category.mockReturnValue(query(row.category));
    mocks.auth.mockResolvedValue({ token: { id: String(id) } });
  });

  it("uses the actual Mongoose Product schema and an inclusive projection without a database", () => {
    const model = Product as unknown as {
      realQuery: () => { select: (fields: string) => void; _applyPaths: () => void; projection: () => Record<string, number> };
    };
    const actual = model.realQuery();
    actual.select(PUBLIC_PRODUCT_FIELDS + " priceLastUpdatedAt");
    actual._applyPaths();
    const projection = actual.projection();
    expect(projection).toMatchObject({ priceLastUpdatedAt: 1, "variants.price": 1, "variants.attributes.value": 1 });
    for (const key of Object.keys(privateFields)) {
      expect(projection[key]).not.toBe(1);
      expect(projection["variants." + key]).not.toBe(1);
    }
  });

  it.each(["", "?sort=rating_desc", "?search=rose", "?search=rose&sort=rating_desc"])(
    "serializes listing %s without private data", async suffix => {
      const response = await products(request("/api/products" + suffix));
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.total).toBe(1);
      checkPublic(body.data[0]);
    }
  );

  it.each(["?slug=rose", "?id=" + id])("serializes detail %s with a public stamp", async suffix => {
    const response = await products(request("/api/products" + suffix));
    expect(response.status).toBe(200);
    checkPublic(await response.json(), true);
  });

  it("projects related products and category page props", async () => {
    const response = await related(request("/api/products/" + id + "/related"), {
      params: Promise.resolve({ id: String(id) }),
    });
    checkPublic((await response.json()).products[0]);
    const category = await getCategoryPage("perfume");
    checkPublic(JSON.parse(JSON.stringify(category?.products[0])));
  });

  it("keeps unavailable wishlist rows but only exposes safe fields and snapshot values", async () => {
    mocks.wishlist.mockReturnValue(query([{ _id: id, product: id, variantId: id,
      variantSnapshot: { sku: "ROSE-50", label: "۵۰", ...privateFields } }]));
    mocks.find.mockReturnValue(query([{ ...row, isActive: false }]));
    const response = await wishlist(request("/api/wishlist"));
    expect(response.status).toBe(200);
    const data = (await response.json()).data[0];
    expect(data.product.isActive).toBe(false);
    expect(data.variantSnapshot).toEqual({ sku: "ROSE-50", label: "۵۰" });
    checkPublic(data.product);
  });

  it("does not forward nested data in malformed wishlist snapshot fields", async () => {
    mocks.wishlist.mockReturnValue(query([{ _id: id, product: id, variantId: id,
      variantSnapshot: { sku: privateFields, label: [privateFields] } }]));
    const response = await wishlist(request("/api/wishlist"));
    expect(response.status).toBe(200);
    const data = (await response.json()).data[0];
    expect(data.variantSnapshot).toEqual({ sku: "", label: "" });
    expect(JSON.stringify(data)).not.toContain("PRIVATE");
  });

  it("does not expose disabled discounts or malformed nested values", () => {
    const result = toPublicProduct({ ...row, discount: { ...row.discount, isActive: false },
      images: [privateFields], topNotes: [privateFields], descriptionRich: [{ text: privateFields }] });
    expect(result.discount).toBeNull();
    expect(result.effectivePrice).toBe(1000);
    expect(result.images).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
  });
});
