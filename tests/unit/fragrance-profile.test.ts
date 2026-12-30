import { describe, expect, it, vi } from "vitest";
import { createFormControl } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { productSchema } from "@/lib/validations/product";
import { omitUntouchedFragrance, pickFragranceFields } from "@/lib/validations/fragrance";
import { getPublicProductById, getPublicProductBySlug } from "@/lib/public-products";

const query = vi.hoisted(() => ({
  select: vi.fn().mockReturnThis(),
  populate: vi.fn().mockReturnThis(),
  lean: vi.fn(),
}));
vi.mock("@/lib/dbConnect", () => ({ dbConnect: vi.fn() }));
vi.mock("@/models/Product", () => ({ default: { findOne: () => query } }));
vi.mock("@/models/Review", () => ({ default: { aggregate: async () => [] } }));

const generic = {
  name: "محصول", slug: "item", category: "category", supplier: "supplier",
  price: 100, supplierPrice: 40, stock: 3, isActive: true,
};

describe("admin fragrance form", () => {
  it("hydrates a saved profile and sends only edited fields, including explicit clears", async () => {
    const saved = { ...generic, topNotes: ["ترنج"], perfumeType: "edp" as const,
      longevity: "long" as const, barcode: "0012", season: null };
    const defaults = pickFragranceFields(saved);
    expect(defaults).toEqual({ topNotes: ["ترنج"], perfumeType: "edp",
      longevity: "long", barcode: "0012", season: null });
    const form = createFormControl({
      defaultValues: { ...generic, ...defaults },
      resolver: zodResolver(productSchema),
    });
    let payload: unknown;
    const unsubscribe = form.subscribe({
      formState: { dirtyFields: true },
      callback: state => {
        payload = omitUntouchedFragrance(productSchema.parse(state.values), state.dirtyFields ?? {});
      },
    });
    form.setValue("topNotes", [], { shouldDirty: true });
    form.setValue("longevity", null, { shouldDirty: true });
    await form.handleSubmit(() => {})();
    expect(payload).toEqual({ ...generic, topNotes: [], longevity: null });
    unsubscribe();
    expect(omitUntouchedFragrance(productSchema.parse(saved), {})).toEqual(generic);
  });

  it("leaves legacy fields absent and rejects malformed form input", () => {
    expect(pickFragranceFields({})).toEqual({});
    expect(productSchema.parse(generic)).toEqual(generic);
    expect(productSchema.safeParse({ ...generic, occasion: ["unknown"] }).success).toBe(false);
    expect(productSchema.safeParse({ ...generic, releaseYear: "2020" }).success).toBe(false);
  });
});

describe("public detail projection", () => {
  it.each([getPublicProductBySlug, getPublicProductById])("retains fragrance and public pricing through %s", async (load) => {
    const publicFields = {
      _id: "6aaab0a2351255a9fdea5501", name: "عطر", price: 100, stock: 3,
      topNotes: ["ترنج"], fragranceFamily: "fresh", season: ["spring"],
      variants: [{ price: 120, stock: 1, images: [] }],
    };
    query.lean.mockResolvedValueOnce({ ...publicFields, priceVersion: 4, priceLastUpdatedAt: null });
    const result = await load(publicFields._id);
    const projection = query.select.mock.lastCall?.[0].split(" ");
    expect(projection).toEqual(expect.arrayContaining([
      "name", "price", "variants.price", "variants.stock", "fragranceFamily", "priceLastUpdatedAt",
    ]));
    expect(projection.join(" ")).not.toMatch(/soldCount|supplierPrice|costLayers|stockVersion|sourcing|barcode|priceVersion/);
    expect(result).toMatchObject({ ...publicFields, effectivePrice: 100,
      variants: [{ price: 120, stock: 1, effectivePrice: 120 }] });
    expect(result).not.toHaveProperty("priceVersion");
    expect(result).not.toHaveProperty("priceLastUpdatedAt");
  });
});
