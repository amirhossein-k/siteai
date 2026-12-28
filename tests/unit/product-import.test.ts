/**
 * Phase 1B — CSV product import enforces the WRITE validator on images.
 *
 * executeProductImport persists `row.images` verbatim from the parsed CSV
 * (audit gap C-5). Every imported image reference must pass the WRITE
 * validator: the legacy read-compat pair, mixed pairs, unknown hosts and
 * private/legacy namespaces fail the ROW explicitly with a Persian per-row
 * reason (consistent with the executor's reporting contract — never silently
 * discarded). Valid active/relative references create the product.
 *
 * No database and no storage is contacted: all models are mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  productFind: vi.fn(),
  productCreate: vi.fn(),
  categoryFind: vi.fn(),
  brandFind: vi.fn(),
  tagFind: vi.fn(),
  supplierFind: vi.fn(),
}));

vi.mock("@/models/Product", () => ({
  default: { find: mocks.productFind, create: mocks.productCreate },
}));
vi.mock("@/models/Category", () => ({ default: { find: mocks.categoryFind } }));
vi.mock("@/models/Brand", () => ({ default: { find: mocks.brandFind } }));
vi.mock("@/models/Tag", () => ({ default: { find: mocks.tagFind } }));
vi.mock("@/models/Supplier", () => ({ default: { find: mocks.supplierFind } }));

import { executeProductImport } from "@/lib/product-import";

const ACTIVE_HOST = "c986913.parspack.net";
const ACTIVE_BUCKET = "c986913";
const LEGACY_HOST = "c589564.parspack.net";
const LEGACY_BUCKET = "c589564";

function row(name: string, images: string): string {
  return [
    name,
    name.toLowerCase().replace(/\s+/g, "-"),
    "توضیحات",
    "1000",
    "800",
    "5",
    "دسته",
    "",
    "",
    `"${images}"`,
    "1",
    "",
  ].join(",");
}

const HEADER =
  "name,slug,description,price,supplierPrice,stock,category,brand,tags,images,isActive,supplier";

const SUPPLIER_ID = "s" + "1".repeat(23); // non-ObjectId is fine — not validated here

beforeEach(() => {
  vi.stubEnv("LIARA_ENDPOINT", `https://${ACTIVE_HOST}`);
  vi.stubEnv("LIARA_BUCKET_NAME", ACTIVE_BUCKET);
  vi.stubEnv("NEXT_PUBLIC_LIARA_BUCKET_NAME", ACTIVE_BUCKET);
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "");

  mocks.categoryFind.mockReturnValue({
    select: () => ({
      lean: async () => [{ _id: "cat1", name: "دسته" }],
    }),
  });
  mocks.brandFind.mockReturnValue({
    select: () => ({ lean: async () => [] }),
  });
  mocks.tagFind.mockReturnValue({
    select: () => ({ lean: async () => [] }),
  });
  mocks.productFind.mockReturnValue({
    distinct: async () => [],
  });
  mocks.productCreate.mockReset();
  mocks.productCreate.mockResolvedValue({});
});

describe("Phase 1B — CSV import image persistence (write validator)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("creates a row whose images are active exact-pair / relative references", async () => {
    const result = await executeProductImport(
      [
        HEADER,
        row(
          "Valid Product",
          `https://${ACTIVE_HOST}/${ACTIVE_BUCKET}/public/images/2026/01/a.png, /public/images/b.png`
        ),
      ].join("\n"),
      SUPPLIER_ID
    );

    expect(result.error).toBeUndefined();
    expect(result.report?.created).toBe(1);
    expect(result.report?.failed).toBe(0);
    expect(mocks.productCreate).toHaveBeenCalledTimes(1);
    expect(mocks.productCreate.mock.calls[0][0].images).toEqual([
      `https://${ACTIVE_HOST}/${ACTIVE_BUCKET}/public/images/2026/01/a.png`,
      "/public/images/b.png",
    ]);
  });

  it("rejects a row with a legacy read-compat pair URL explicitly", async () => {
    const result = await executeProductImport(
      [
        HEADER,
        row(
          "Legacy Product",
          `https://${LEGACY_HOST}/${LEGACY_BUCKET}/public/images/2024/01/old.jpg`
        ),
      ].join("\n"),
      SUPPLIER_ID
    );

    expect(result.report?.created).toBe(0);
    expect(result.report?.failed).toBe(1);
    const rowResult = result.report?.results[0];
    expect(rowResult?.status).toBe("failed");
    expect(rowResult?.reason).toContain("آدرس تصویر");
    expect(rowResult?.reason).toContain("فضای عمومی");
    // Nothing was persisted.
    expect(mocks.productCreate).not.toHaveBeenCalled();
  });

  it("rejects mixed pairs, unknown hosts and private namespaces explicitly", async () => {
    const csv = [
      HEADER,
      row("Mixed Host", `https://${LEGACY_HOST}/${ACTIVE_BUCKET}/public/images/a.png`),
      row("Mixed Bucket", `https://${ACTIVE_HOST}/${LEGACY_BUCKET}/public/images/a.png`),
      row("Unknown Host", "https://c000000.parspack.net/c986913/public/images/a.png"),
      row(
        "Private Path",
        `https://${ACTIVE_HOST}/${ACTIVE_BUCKET}/private/documents/r.pdf`
      ),
      row("Uploads Path", `https://${ACTIVE_HOST}/${ACTIVE_BUCKET}/uploads/old.png`),
    ].join("\n");

    const result = await executeProductImport(csv, SUPPLIER_ID);

    expect(result.report?.created).toBe(0);
    expect(result.report?.failed).toBe(5);
    for (const rowResult of result.report?.results ?? []) {
      expect(rowResult.reason).toContain("آدرس تصویر");
    }
    expect(mocks.productCreate).not.toHaveBeenCalled();
  });

  it("keeps unrelated per-row behavior intact (duplicate slug still skipped)", async () => {
    mocks.productFind.mockReturnValue({
      distinct: async () => ["dup-product"],
    });

    const result = await executeProductImport(
      [HEADER, row("Dup Product", `https://${ACTIVE_HOST}/${ACTIVE_BUCKET}/public/images/a.png`)].join(
        "\n"
      ),
      SUPPLIER_ID
    );

    expect(result.report?.skipped).toBe(1);
    expect(result.report?.results[0]?.reason).toContain("اسلاگ");
    expect(mocks.productCreate).not.toHaveBeenCalled();
  });
});
