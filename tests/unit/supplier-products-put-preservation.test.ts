import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const PRODUCT_ID = "507f1f77bcf86cd799439011";
const SUPPLIER_ID = "507f191e810c19729de860ea";
const OWNER_USER_ID = "507f1f77bcf86cd799439012";

const { mockFindOneAndUpdate, mockProductFindOne } = vi.hoisted(() => ({
  mockFindOneAndUpdate: vi.fn(),
  mockProductFindOne: vi.fn(),
}));

vi.mock("@/lib/auth-utils", () => ({
  requireRoleOrError: vi.fn(),
  serverError: vi.fn(() =>
    NextResponse.json({ error: "server error" }, { status: 500 })
  ),
}));
vi.mock("@/lib/dbConnect", () => ({ dbConnect: vi.fn() }));
vi.mock("@/lib/product-variants", () => ({
  prepareVariantsForSave: vi.fn(),
}));
vi.mock("@/lib/product-description", () => ({
  prepareRichDescription: vi.fn(),
}));
vi.mock("@/lib/sanitize", () => ({
  sanitizePlainText: vi.fn((v) => (v ? String(v) : "")),
}));
vi.mock("@/models/Supplier", () => ({
  default: { findOne: vi.fn() },
}));
vi.mock("@/models/Product", () => ({
  default: {
    findOne: mockProductFindOne,
    findOneAndUpdate: mockFindOneAndUpdate,
    exists: vi.fn().mockResolvedValue(true),
  },
}));

// Keep the real CAS `$set` builder so the assertions inspect the actual payload;
// only the DB-backed reader and the retry driver are stubbed.
vi.mock("@/lib/product-price-cas", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/product-price-cas")>();
  return {
    ...actual,
    createProductPriceSnapshotReader: vi.fn(() => async () => ({
      token: 0,
      revision: { price: 100000, hasVariants: false, variants: [], discount: null },
    })),
    updateProductWithPriceStamp: vi.fn(
      async (options: {
        write: (attempt: {
          candidate: string;
          token: number | null;
          stamp: Date | null;
        }) => Promise<unknown>;
      }) => {
        const value = await options.write({
          candidate: "test-perfume",
          token: 0,
          stamp: null,
        });
        return { status: "ok" as const, value };
      }
    ),
  };
});

import { PUT } from "@/app/api/supplier/products/route";
import { requireRoleOrError } from "@/lib/auth-utils";
import { prepareVariantsForSave } from "@/lib/product-variants";
import { prepareRichDescription } from "@/lib/product-description";
import Supplier from "@/models/Supplier";
import { updateProductWithPriceStamp } from "@/lib/product-price-cas";
import { STALE_IMAGE_SNAPSHOT_ERROR } from "@/lib/product-image-preservation";

const mockRequireRoleOrError = vi.mocked(requireRoleOrError);
const mockPrepareVariantsForSave = vi.mocked(prepareVariantsForSave);
const mockPrepareRichDescription = vi.mocked(prepareRichDescription);
const mockSupplierFindOne = vi.mocked(Supplier.findOne);

const LEGACY_IMAGE =
  "https://c589564.parspack.net/c589564/uploads/legacy-product.jpg";
// A valid relative public reference (accepted by the write validator).
const ACTIVE_IMAGE = "/public/images/active.jpg";

const baseBody = {
  name: "Test Perfume",
  slug: "test-perfume",
  category: "507f1f77bcf86cd799439013",
  price: 100000,
  supplierPrice: 80000,
  stock: 10,
  isActive: true,
  hasVariants: false,
  variants: [],
};

function createPutRequest(body: unknown, id: string = PRODUCT_ID) {
  return new NextRequest(`http://localhost/api/supplier/products?id=${id}`, {
    method: "PUT",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
}

function lastSet(): Record<string, unknown> {
  const call = mockFindOneAndUpdate.mock.calls.at(-1);
  if (!call) throw new Error("Product.findOneAndUpdate was not called");
  return (call[1] as { $set: Record<string, unknown> }).$set;
}

/** Minimal Mongoose-document stand-in: only the fields the route reads. */
function storedProduct(images: string[], extra?: Record<string, unknown>) {
  return {
    _id: PRODUCT_ID,
    supplier: SUPPLIER_ID,
    images,
    variants: [],
    descriptionRich: null,
    ...extra,
  };
}

beforeEach(() => {
  mockRequireRoleOrError.mockResolvedValue({
    token: { id: OWNER_USER_ID, role: "supplier" } as never,
    error: null,
  });
  mockSupplierFindOne.mockResolvedValue({ _id: SUPPLIER_ID } as never);
  mockProductFindOne.mockResolvedValue(storedProduct([LEGACY_IMAGE]) as never);
  mockPrepareVariantsForSave.mockReset();
  mockPrepareVariantsForSave.mockResolvedValue({
    ok: true,
    hasVariants: false,
    variants: [],
    price: 0,
    stock: 0,
  });
  mockPrepareRichDescription.mockReset();
  mockPrepareRichDescription.mockImplementation(() => ({
    ok: true,
    description: "desc",
    descriptionRich: undefined,
  }));
  mockFindOneAndUpdate.mockReset();
  mockFindOneAndUpdate.mockImplementation(() => {
    const chain: Record<string, unknown> = {};
    chain.populate = () => chain;
    chain.lean = async () => ({ _id: PRODUCT_ID, name: "Test Perfume" });
    return chain;
  });
});

describe("PUT /api/supplier/products — H4 image preservation", () => {
  it("preserves an unchanged legacy image echoed back by the edit form", async () => {
    const res = await PUT(
      createPutRequest({ ...baseBody, images: [LEGACY_IMAGE, ACTIVE_IMAGE] })
    );

    expect(res.status).toBe(200);
    expect(lastSet().images).toEqual([LEGACY_IMAGE, ACTIVE_IMAGE]);
  });

  it("does not accept a legacy-looking URL the supplier does not already store", async () => {
    const res = await PUT(
      createPutRequest({
        ...baseBody,
        images: [LEGACY_IMAGE, "uploads/not-previously-stored.jpg"],
      })
    );

    expect(res.status).toBe(200);
    expect(lastSet().images).toEqual([LEGACY_IMAGE]);
  });

  it("removes an image the supplier explicitly removed", async () => {
    mockProductFindOne.mockResolvedValue(
      storedProduct([LEGACY_IMAGE, ACTIVE_IMAGE]) as never
    );

    const res = await PUT(
      createPutRequest({ ...baseBody, images: [ACTIVE_IMAGE] })
    );

    expect(res.status).toBe(200);
    expect(lastSet().images).toEqual([ACTIVE_IMAGE]);
  });

  it("passes the stored references into the variant/rich validators", async () => {
    const variantImage = "uploads/variant-legacy.jpg";
    const richImage = "https://c589564.parspack.net/c589564/uploads/rich.jpg";
    mockProductFindOne.mockResolvedValue(
      storedProduct([LEGACY_IMAGE], {
        variants: [{ images: [variantImage] }],
        descriptionRich: [
          { type: "img", url: richImage, children: [{ text: "" }] },
        ],
      }) as never
    );

    const res = await PUT(
      createPutRequest({ ...baseBody, images: [LEGACY_IMAGE] })
    );

    expect(res.status).toBe(200);
    const variantSet = mockPrepareVariantsForSave.mock.calls.at(-1)?.[2] as Set<string>;
    expect(variantSet.has(variantImage)).toBe(true);
    expect(variantSet.has(richImage)).toBe(true);

    const richSet = mockPrepareRichDescription.mock.calls.at(-1)?.[1] as Set<string>;
    expect(richSet.has(richImage)).toBe(true);
  });

  it("still refuses products owned by another supplier (scoped query, no write)", async () => {
    mockProductFindOne.mockResolvedValue(null as never);

    const res = await PUT(
      createPutRequest({ ...baseBody, images: [LEGACY_IMAGE] })
    );

    expect(res.status).toBe(404);
    expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mockProductFindOne).toHaveBeenCalledWith({
      _id: PRODUCT_ID,
      supplier: SUPPLIER_ID,
    });
    expect(mockRequireRoleOrError).toHaveBeenCalledWith(expect.anything(), [
      "supplier",
    ]);
  });
});


// ─── H4 — same guard as admin: stale images are never written back ──────
describe("PUT /api/supplier/products — H4 concurrency guard", () => {
  const CONCURRENT_IMAGE = "/public/images/added-concurrently.jpg";
  const V1 = new Date("2026-01-01T00:00:00.000Z");
  const V2 = new Date("2026-01-01T00:00:05.000Z");

  /**
   * The route both awaits `Product.findOne(...)` (the pre-check document) and
   * calls `.select().lean()` on it (the CAS-miss probe), so the mock is both
   * thenable and chainable.
   */
  function storedQuery(doc: unknown) {
    const chain: Record<string, unknown> = {};
    chain.select = () => chain;
    chain.lean = async () => doc;
    chain.then = (
      resolve: (value: unknown) => unknown,
      reject: (error: unknown) => unknown
    ) => Promise.resolve(doc).then(resolve, reject);
    return chain;
  }

  function mockConditionalWrite(storedVersion: Date) {
    mockFindOneAndUpdate.mockReset();
    mockFindOneAndUpdate.mockImplementation((filter: { updatedAt?: Date }) => {
      const matches =
        filter.updatedAt === undefined ||
        filter.updatedAt.getTime() === storedVersion.getTime();
      const chain: Record<string, unknown> = {};
      chain.populate = () => chain;
      chain.lean = async () =>
        matches ? { _id: PRODUCT_ID, name: "Test Perfume" } : null;
      return chain;
    });
  }

  /** Conditional write that misses (returns null) regardless of its filter. */
  function mockWriteMiss() {
    mockFindOneAndUpdate.mockReset();
    mockFindOneAndUpdate.mockImplementation(() => {
      const chain: Record<string, unknown> = {};
      chain.populate = () => chain;
      chain.lean = async () => null;
      return chain;
    });
  }

  function lastFilter(): Record<string, unknown> {
    const call = mockFindOneAndUpdate.mock.calls.at(-1);
    if (!call) throw new Error("Product.findOneAndUpdate was not called");
    return call[0] as Record<string, unknown>;
  }

  it("answers 409 instead of overwriting an image added by a concurrent update", async () => {
    // This request read the product BEFORE the concurrent edit...
    const read = storedProduct([LEGACY_IMAGE], { updatedAt: V1 });
    // ...which added CONCURRENT_IMAGE and bumped the version. The probe then
    // re-reads the newer document (same scoped query).
    const current = storedProduct([LEGACY_IMAGE, CONCURRENT_IMAGE], {
      updatedAt: V2,
    });
    let reads = 0;
    mockProductFindOne.mockImplementation(() =>
      storedQuery(reads++ === 0 ? read : current)
    );
    mockConditionalWrite(V2);

    const res = await PUT(
      createPutRequest({ ...baseBody, images: [LEGACY_IMAGE] })
    );

    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("بازخوانی");
    // The stale write was conditional on the version this request read...
    expect(lastFilter().updatedAt).toEqual(V1);
    // ...and it stayed inside the supplier ownership scope.
    expect(lastFilter()).toMatchObject({
      _id: PRODUCT_ID,
      supplier: SUPPLIER_ID,
    });
    // The probe re-read the SAME scoped product (never another supplier's).
    expect(mockProductFindOne).toHaveBeenLastCalledWith({
      _id: PRODUCT_ID,
      supplier: SUPPLIER_ID,
    });
  });

  it("answers 409 when updatedAt is equal but the probe's image references changed", async () => {
    // Same-millisecond race: the version is exactly equal to the pinned one,
    // so only the unconditional reference comparison can flag the stale array.
    const SAME_INSTANT = new Date("2026-01-01T00:00:00.000Z");
    const read = storedProduct([LEGACY_IMAGE], { updatedAt: SAME_INSTANT });
    const current = storedProduct([LEGACY_IMAGE, CONCURRENT_IMAGE], {
      updatedAt: SAME_INSTANT,
    });
    let reads = 0;
    mockProductFindOne.mockImplementation(() =>
      storedQuery(reads++ === 0 ? read : current)
    );
    // Force the conditional write to miss (here the price token lost the race);
    // the pinned updatedAt matches, so only the probe comparison can reject.
    mockFindOneAndUpdate.mockReset();
    mockFindOneAndUpdate.mockImplementation(() => {
      const chain: Record<string, unknown> = {};
      chain.populate = () => chain;
      chain.lean = async () => null;
      return chain;
    });

    const res = await PUT(
      createPutRequest({ ...baseBody, images: [LEGACY_IMAGE] })
    );

    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe(STALE_IMAGE_SNAPSHOT_ERROR);
    expect(lastFilter()).toMatchObject({
      _id: PRODUCT_ID,
      supplier: SUPPLIER_ID,
    });
    expect(lastFilter().updatedAt).toEqual(SAME_INSTANT);
    expect(lastSet().images).toEqual([LEGACY_IMAGE]);
    // Exactly one write attempt: the stale array is never retried.
    expect(mockFindOneAndUpdate).toHaveBeenCalledTimes(1);
    // The probe re-read the same supplier-owned product, never another scope.
    expect(mockProductFindOne).toHaveBeenLastCalledWith({
      _id: PRODUCT_ID,
      supplier: SUPPLIER_ID,
    });
  });

  it("probes and answers 409 when an undefined pinned version has changed references", async () => {
    mockProductFindOne.mockClear();
    const read = storedProduct([LEGACY_IMAGE]);
    const current = storedProduct([LEGACY_IMAGE, CONCURRENT_IMAGE]);
    let reads = 0;
    mockProductFindOne.mockImplementation(() =>
      storedQuery(reads++ === 0 ? read : current)
    );
    mockWriteMiss();

    const res = await PUT(
      createPutRequest({ ...baseBody, images: [LEGACY_IMAGE] })
    );

    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe(STALE_IMAGE_SNAPSHOT_ERROR);
    expect(mockProductFindOne).toHaveBeenCalledTimes(2);
    expect(mockProductFindOne).toHaveBeenLastCalledWith({
      _id: PRODUCT_ID,
      supplier: SUPPLIER_ID,
    });
    expect(lastFilter()).not.toHaveProperty("updatedAt");
    expect(lastFilter()).toMatchObject({
      _id: PRODUCT_ID,
      supplier: SUPPLIER_ID,
    });
    expect(lastSet().images).toEqual([LEGACY_IMAGE]);
    expect(mockFindOneAndUpdate).toHaveBeenCalledTimes(1);
  });

  it("fails closed (409) when an undefined pinned version's probe finds no product", async () => {
    mockProductFindOne.mockClear();
    const read = storedProduct([LEGACY_IMAGE]);
    let reads = 0;
    mockProductFindOne.mockImplementation(() =>
      storedQuery(reads++ === 0 ? read : null)
    );
    mockWriteMiss();

    const res = await PUT(
      createPutRequest({ ...baseBody, images: [LEGACY_IMAGE] })
    );

    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe(STALE_IMAGE_SNAPSHOT_ERROR);
    expect(mockProductFindOne).toHaveBeenCalledTimes(2);
    expect(mockProductFindOne).toHaveBeenLastCalledWith({
      _id: PRODUCT_ID,
      supplier: SUPPLIER_ID,
    });
    expect(lastFilter()).not.toHaveProperty("updatedAt");
    expect(lastFilter()).toMatchObject({
      _id: PRODUCT_ID,
      supplier: SUPPLIER_ID,
    });
    expect(lastSet().images).toEqual([LEGACY_IMAGE]);
    expect(mockFindOneAndUpdate).toHaveBeenCalledTimes(1);
  });

  it("fails closed (409) when an undefined pinned version has matching references", async () => {
    mockProductFindOne.mockClear();
    const read = storedProduct([LEGACY_IMAGE]);
    const current = storedProduct([LEGACY_IMAGE], { updatedAt: V1 });
    let reads = 0;
    mockProductFindOne.mockImplementation(() =>
      storedQuery(reads++ === 0 ? read : current)
    );
    mockWriteMiss();

    const res = await PUT(
      createPutRequest({ ...baseBody, images: [LEGACY_IMAGE] })
    );

    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe(STALE_IMAGE_SNAPSHOT_ERROR);
    expect(mockProductFindOne).toHaveBeenCalledTimes(2);
    expect(mockProductFindOne).toHaveBeenLastCalledWith({
      _id: PRODUCT_ID,
      supplier: SUPPLIER_ID,
    });
    expect(lastFilter()).not.toHaveProperty("updatedAt");
    expect(lastFilter()).toMatchObject({
      _id: PRODUCT_ID,
      supplier: SUPPLIER_ID,
    });
    expect(lastSet().images).toEqual([LEGACY_IMAGE]);
    expect(mockFindOneAndUpdate).toHaveBeenCalledTimes(1);
  });

  it("still removes an image the supplier explicitly removed (current version)", async () => {
    mockProductFindOne.mockImplementation(() =>
      storedQuery(storedProduct([LEGACY_IMAGE, ACTIVE_IMAGE], { updatedAt: V1 }))
    );
    mockConditionalWrite(V1);

    const res = await PUT(
      createPutRequest({ ...baseBody, images: [ACTIVE_IMAGE] })
    );

    expect(res.status).toBe(200);
    expect(lastSet().images).toEqual([ACTIVE_IMAGE]);
    expect(lastFilter().updatedAt).toEqual(V1);
  });

  it("retries the price CAS normally while the image snapshot is still valid", async () => {
    // A concurrent edit moved the version but left the images untouched.
    const read = storedProduct([LEGACY_IMAGE], { updatedAt: V1 });
    const current = storedProduct([LEGACY_IMAGE], { updatedAt: V2 });
    let reads = 0;
    mockProductFindOne.mockImplementation(() =>
      storedQuery(reads++ === 0 ? read : current)
    );
    mockConditionalWrite(V2);

    (updateProductWithPriceStamp as unknown as ReturnType<typeof vi.fn>)
      .mockImplementationOnce(
        async (options: {
          write: (attempt: {
            candidate: string;
            token: number | null;
            stamp: Date | null;
          }) => Promise<unknown>;
        }) => {
          const first = await options.write({
            candidate: "test-perfume",
            token: 0,
            stamp: null,
          });
          if (first !== null) return { status: "ok", value: first };
          const second = await options.write({
            candidate: "test-perfume",
            token: 1,
            stamp: null,
          });
          if (second !== null) return { status: "ok", value: second };
          return { status: "price_conflict" };
        }
      );

    const res = await PUT(
      createPutRequest({ ...baseBody, images: [LEGACY_IMAGE] })
    );

    expect(res.status).toBe(200);
    expect(mockFindOneAndUpdate).toHaveBeenCalledTimes(2);
    // The retry is pinned to the refreshed version, with the same images.
    expect(lastFilter().updatedAt).toEqual(V2);
    expect(lastSet().images).toEqual([LEGACY_IMAGE]);
  });
});
