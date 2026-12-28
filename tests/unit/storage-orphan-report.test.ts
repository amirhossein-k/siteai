/**
 * Phase C-7-E — DB-only Storage Orphan Reporter (mock-only).
 *
 * No real MongoDB, Storage, or network is contacted. The scanner itself is
 * exercised by tests/unit/file-reference-scan.test.ts; these tests verify
 * the REPORTER's classification contract, fail-closed behavior, duplicate
 * handling, output hygiene and zero-write/zero-Storage guarantees.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const mocks = vi.hoisted(() => ({
  dbConnect: vi.fn(),
  fileFind: vi.fn(),
  scanFileReferences: vi.fn(),
}));

vi.mock("@/lib/dbConnect", () => ({ dbConnect: mocks.dbConnect }));

vi.mock("@/models/File", () => ({
  default: { find: mocks.fileFind },
}));

// The reporter MUST reuse the Phase 2L scanner (no independent
// normalization). The scanner is mocked here to control per-key outcomes;
// its own behavior is covered by file-reference-scan.test.ts.
vi.mock("@/lib/file-reference-scan", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/file-reference-scan")>();
  return { ...actual, scanFileReferences: mocks.scanFileReferences };
});

import {
  buildStorageOrphanReport,
  runStorageOrphanReport,
  REFERENCE_LOCATIONS,
  type FileRecordInput,
  type OrphanScanFn,
} from "@/lib/storage-orphan-report";

const KEY = "public/images/2024/01/01/abc12-photo.png";

const ALL_SCANNED_OK: Array<{ collection: string; status: "scanned" }> = [
  { collection: "products", status: "scanned" },
  { collection: "homepageHeroSlides", status: "scanned" },
  { collection: "homepageCampaignBanners", status: "scanned" },
  { collection: "homepageGiftCollections", status: "scanned" },
  { collection: "categories", status: "scanned" },
  { collection: "suppliers", status: "scanned" },
  { collection: "brands", status: "scanned" },
];

const record = (overrides: Partial<FileRecordInput> = {}): FileRecordInput => ({
  _id: "rec-1",
  key: KEY,
  purpose: "product-image",
  visibility: "public",
  namespace: "public/images",
  deleteMarkedAt: null,
  deleteMarkActor: null,
  createdAt: new Date("2025-01-01T00:00:00Z"),
  ...overrides,
});

// Marked records must carry an actor (Phase C-7-E1 invariant) — a MARKED
// classification without an actor is now reported as UNKNOWN, not MARKED.
const markedRecord = (overrides: Partial<FileRecordInput> = {}): FileRecordInput =>
  record({
    deleteMarkedAt: new Date("2025-02-01T00:00:00Z"),
    deleteMarkActor: { id: "actor-1", role: "admin" },
    ...overrides,
  });

beforeEach(() => {
  mocks.dbConnect.mockReset();
  mocks.dbConnect.mockResolvedValue(undefined);
  mocks.fileFind.mockReset();
  mocks.scanFileReferences.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("classification contract", () => {
  it("1. REFERENCED — verified reference, high confidence", async () => {
    mocks.scanFileReferences.mockImplementation(async (_key, options) => {
      options?.onCollectionScan?.({ collection: "products", status: "scanned" });
      return { status: "referenced", location: "Product.images" };
    });

    const report = await buildStorageOrphanReport({
      records: [record()],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
      generatedAt: new Date("2025-06-01T00:00:00Z"),
    });

    const item = report.items[0];
    expect(item.referenceStatus).toBe("REFERENCED");
    expect(item.confidence).toBe("high");
    expect(item.referenceLocations).toEqual(["Product.images"]);
    expect(item.uncertaintyReasons).toEqual([]);
    expect(item.registrationStatus).toBe("REGISTERED");
    expect(item.markStatus).toBe("UNMARKED");
    // A REFERENCED early-exit scan is not evidence that all groups were
    // fully scanned, so the aggregate health flag must remain false.
    expect(report.allCollectionsHealthy).toBe(false);
  });

  it("2. ORPHAN_CANDIDATE — all seven collection groups / twelve locations scanned ok, no reference", async () => {
    mocks.scanFileReferences.mockImplementation(async (_key, options) => {
      for (const g of ALL_SCANNED_OK) options?.onCollectionScan?.(g);
      return { status: "clean" };
    });

    const report = await buildStorageOrphanReport({
      records: [record()],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
    });

    const item = report.items[0];
    expect(item.referenceStatus).toBe("ORPHAN_CANDIDATE");
    expect(item.confidence).toBe("medium"); // candidate only — point-in-time
    expect(item.referenceLocations).toEqual([]);
    expect(report.allCollectionsHealthy).toBe(true);
    // All twelve locations accounted for in the report.
    expect(report.scannedCollections.map((c) => c.location)).toEqual(
      REFERENCE_LOCATIONS
    );
    expect(report.scannedCollections.every((c) => c.scanned === 1)).toBe(true);
  });

  it("3. MARKED + REFERENCED — mark never changes reference classification", async () => {
    mocks.scanFileReferences.mockImplementation(async (_key, options) => {
      options?.onCollectionScan?.({ collection: "products", status: "scanned" });
      return { status: "referenced", location: "Product.images" };
    });

    const report = await buildStorageOrphanReport({
      records: [markedRecord()],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
    });

    const item = report.items[0];
    expect(item.markStatus).toBe("MARKED");
    expect(item.markUncertaintyReasons).toEqual([]);
    expect(item.referenceStatus).toBe("REFERENCED");
    expect(item.deleteMarkedAt).toBe("2025-02-01T00:00:00.000Z");
    expect(report.summary.marked).toBe(1);
    expect(report.summary.markedAndReferenced).toBe(1);
  });

  it("4. MARKED + ORPHAN_CANDIDATE", async () => {
    mocks.scanFileReferences.mockImplementation(async (_key, options) => {
      for (const g of ALL_SCANNED_OK) options?.onCollectionScan?.(g);
      return { status: "clean" };
    });

    const report = await buildStorageOrphanReport({
      records: [markedRecord()],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
    });

    expect(report.items[0].markStatus).toBe("MARKED");
    expect(report.items[0].referenceStatus).toBe("ORPHAN_CANDIDATE");
  });

  it("5. legacy-host reference is a normal REFERENCED outcome (scanner parity)", async () => {
    mocks.scanFileReferences.mockImplementation(async (_key, options) => {
      options?.onCollectionScan?.({ collection: "products", status: "scanned" });
      return { status: "referenced", location: "Product.variants[].images" };
    });

    const report = await buildStorageOrphanReport({
      records: [record()],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
    });

    expect(report.items[0].referenceStatus).toBe("REFERENCED");
    expect(report.items[0].referenceLocations).toEqual([
      "Product.variants[].images",
    ]);
  });

  it("6. unknown namespace/host key → UNKNOWN (never ORPHAN_CANDIDATE)", async () => {
    const report = await buildStorageOrphanReport({
      records: [record({ key: "smuggled/x.png", namespace: "unknown" })],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
    });

    const item = report.items[0];
    expect(item.referenceStatus).toBe("UNKNOWN");
    expect(item.uncertaintyReasons).toContain("unknown-namespace-or-host");
    expect(mocks.scanFileReferences).not.toHaveBeenCalled(); // pre-gate
    expect(
      item.collectionStatuses.every((c) => c.status === "not-scanned-gate")
    ).toBe(true);
    expect(report.allCollectionsHealthy).toBe(false);
  });

  it("7. malformed/charset-gated key → UNKNOWN via scanner prefilter", async () => {
    mocks.scanFileReferences.mockResolvedValue({
      status: "unknown",
      location: "prefilter",
    });

    const report = await buildStorageOrphanReport({
      records: [record({ key: "public/images/2024/01/01/ab-a~b.png" })],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
    });

    const item = report.items[0];
    expect(item.referenceStatus).toBe("UNKNOWN");
    expect(item.uncertaintyReasons).toContain("charset-or-normalization-gate");
    expect(report.allCollectionsHealthy).toBe(false);
  });

  it("8. duplicate File keys — both records reported with duplicate links", async () => {
    mocks.scanFileReferences.mockImplementation(async (_key, options) => {
      for (const g of ALL_SCANNED_OK) options?.onCollectionScan?.(g);
      return { status: "clean" };
    });

    const report = await buildStorageOrphanReport({
      records: [
        record({ _id: "rec-1" }),
        record({ _id: "rec-2", purpose: "cms-image" }),
      ],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
    });

    expect(report.items).toHaveLength(2);
    expect(report.items[0].duplicateRecordIds).toEqual(["rec-2"]);
    expect(report.items[1].duplicateRecordIds).toEqual(["rec-1"]);
    expect(report.summary.duplicateKeys).toBe(1);
    expect(report.summary.totalFileRecords).toBe(2);
    expect(report.summary.uniqueKeys).toBe(1);
  });

  it("9. scanner traversal-limit breach → UNKNOWN with ambiguous reason", async () => {
    mocks.scanFileReferences.mockResolvedValue({
      status: "unknown",
      location: "Product.descriptionRich",
    });

    const report = await buildStorageOrphanReport({
      records: [record()],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
    });

    expect(report.items[0].referenceStatus).toBe("UNKNOWN");
    expect(report.items[0].uncertaintyReasons).toContain(
      "ambiguous:Product.descriptionRich"
    );
  });

  it("10. failed collection read → UNKNOWN, never ORPHAN_CANDIDATE", async () => {
    mocks.scanFileReferences.mockImplementation(async (_key, options) => {
      options?.onCollectionScan?.({ collection: "products", status: "scanned" });
      options?.onCollectionScan?.({
        collection: "homepageHeroSlides",
        status: "failed",
      });
      return { status: "unknown", location: "query" };
    });

    const report = await buildStorageOrphanReport({
      records: [record()],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
    });

    const item = report.items[0];
    expect(item.referenceStatus).toBe("UNKNOWN");
    expect(item.uncertaintyReasons).toContain(
      "collection-failed:homepageHeroSlides"
    );
    expect(report.allCollectionsHealthy).toBe(false);
    const hero = report.scannedCollections.find(
      (c) => c.location === "HomepageHeroSlide.imageDesktop"
    );
    expect(hero?.failed).toBe(1);
  });

  it("10b. failed category/supplier/brand scan → UNKNOWN and unhealthy aggregate", async () => {
    const cases = [
      {
        collection: "categories",
        location: "Category.image",
        reason: "collection-failed:categories",
      },
      {
        collection: "suppliers",
        location: "Supplier.logo",
        reason: "collection-failed:suppliers",
      },
      {
        collection: "brands",
        location: "Brand.logo",
        reason: "collection-failed:brands",
      },
    ] as const;

    for (const testCase of cases) {
      mocks.scanFileReferences.mockImplementation(async (_key, options) => {
        options?.onCollectionScan?.({ collection: "products", status: "scanned" });
        options?.onCollectionScan?.({
          collection: testCase.collection,
          status: "failed",
        });
        return { status: "unknown", location: "query" };
      });

      const report = await buildStorageOrphanReport({
        records: [record()],
        scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
      });

      const item = report.items[0];
      expect(item.referenceStatus, testCase.collection).toBe("UNKNOWN");
      expect(item.uncertaintyReasons, testCase.collection).toContain(
        testCase.reason
      );
      expect(report.allCollectionsHealthy, testCase.collection).toBe(false);
      const location = report.scannedCollections.find(
        (c) => c.location === testCase.location
      );
      expect(location?.failed, testCase.collection).toBe(1);
    }
  });

  it("11. partial scan (clean but incomplete coverage) → UNKNOWN 'incomplete-scan'", async () => {
    mocks.scanFileReferences.mockImplementation(async (_key, options) => {
      // Defensive path: clean WITHOUT all groups reported (must never be
      // interpreted as a complete empty scan).
      options?.onCollectionScan?.({ collection: "products", status: "scanned" });
      return { status: "clean" };
    });

    const report = await buildStorageOrphanReport({
      records: [record()],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
    });

    expect(report.items[0].referenceStatus).toBe("UNKNOWN");
    expect(report.items[0].uncertaintyReasons).toContain("incomplete-scan");
    expect(report.allCollectionsHealthy).toBe(false);
  });

  it("11b. one collection group without scan result → UNKNOWN and unhealthy", async () => {
    mocks.scanFileReferences.mockImplementation(async (_key, options) => {
      for (const g of ALL_SCANNED_OK) {
        if (g.collection !== "brands") options?.onCollectionScan?.(g);
      }
      return { status: "clean" };
    });

    const report = await buildStorageOrphanReport({
      records: [record()],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
    });

    expect(report.items[0].referenceStatus).toBe("UNKNOWN");
    expect(report.items[0].uncertaintyReasons).toContain("incomplete-scan");
    expect(report.allCollectionsHealthy).toBe(false);
    const brands = report.scannedCollections.find(
      (c) => c.location === "Brand.logo"
    );
    expect(brands?.scanned).toBe(0);
    expect(brands?.skippedEarlyExit).toBe(1);
  });

  it("11c. UNKNOWN outcome is unhealthy even if every group reported scanned", async () => {
    mocks.scanFileReferences.mockImplementation(async (_key, options) => {
      for (const g of ALL_SCANNED_OK) options?.onCollectionScan?.(g);
      return { status: "unknown", location: "Product.descriptionRich" };
    });

    const report = await buildStorageOrphanReport({
      records: [record()],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
    });

    expect(report.items[0].referenceStatus).toBe("UNKNOWN");
    expect(report.items[0].uncertaintyReasons).toContain(
      "ambiguous:Product.descriptionRich"
    );
    expect(report.allCollectionsHealthy).toBe(false);
  });

  it("10c. failure in each of the seven collection groups independently makes aggregate unhealthy", async () => {
    const groupCases = [
      { collection: "products", location: "Product.images" },
      { collection: "homepageHeroSlides", location: "HomepageHeroSlide.imageDesktop" },
      { collection: "homepageCampaignBanners", location: "HomepageCampaignBanner.imageDesktop" },
      { collection: "homepageGiftCollections", location: "HomepageGiftCollection.imageDesktop" },
      { collection: "categories", location: "Category.image" },
      { collection: "suppliers", location: "Supplier.logo" },
      { collection: "brands", location: "Brand.logo" },
    ] as const;

    for (const testCase of groupCases) {
      mocks.scanFileReferences.mockImplementation(async (_key, options) => {
        for (const g of ALL_SCANNED_OK) {
          options?.onCollectionScan?.({
            collection: g.collection,
            status: g.collection === testCase.collection ? "failed" : "scanned",
          });
        }
        return { status: "unknown", location: "query" };
      });

      const report = await buildStorageOrphanReport({
        records: [record()],
        scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
      });

      expect(
        report.items[0].collectionStatuses.find(
          (c) => c.collection === testCase.collection
        )?.status,
        testCase.collection
      ).toBe("failed");
      expect(report.items[0].uncertaintyReasons, testCase.collection).toContain(
        `collection-failed:${testCase.collection}`
      );
      expect(
        report.scannedCollections.find(
          (c) => c.location === testCase.location
        )?.failed,
        testCase.collection
      ).toBe(1);
      expect(report.allCollectionsHealthy, testCase.collection).toBe(false);
    }
  });

  it("scanner-thrown error → UNKNOWN, not a crash", async () => {
    mocks.scanFileReferences.mockRejectedValue(new Error("driver gone"));

    const report = await buildStorageOrphanReport({
      records: [record()],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
    });

    expect(report.items[0].referenceStatus).toBe("UNKNOWN");
    expect(report.items[0].uncertaintyReasons).toContain("scanner-threw");
    expect(report.allCollectionsHealthy).toBe(false);
  });
});

describe("report structure and safety", () => {
  beforeEach(() => {
    mocks.scanFileReferences.mockImplementation(async (_key, options) => {
      for (const g of ALL_SCANNED_OK) options?.onCollectionScan?.(g);
      return { status: "clean" };
    });
  });

  it("empty report is not vacuously healthy", async () => {
    const report = await buildStorageOrphanReport({
      records: [],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
    });
    expect(report.items).toHaveLength(0);
    expect(report.summary.totalFileRecords).toBe(0);
    expect(report.allCollectionsHealthy).toBe(false);
    expect(report.scannedCollections).toHaveLength(12);
    expect(
      report.scannedCollections.every(
        (c) => c.scanned === 0 && c.failed === 0 && c.skippedEarlyExit === 0
      )
    ).toBe(true);
  });

  it("health aggregation is deterministic for identical inputs", async () => {
    const generatedAt = new Date("2025-06-01T00:00:00Z");
    const first = await buildStorageOrphanReport({
      records: [record()],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
      generatedAt,
    });
    const second = await buildStorageOrphanReport({
      records: [record()],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
      generatedAt,
    });
    expect(first.allCollectionsHealthy).toBe(true);
    expect(second.allCollectionsHealthy).toBe(true);
    expect(second.scannedCollections).toEqual(first.scannedCollections);
  });

  it("12. consistency disclaimer + re-scan advisory present", async () => {
    const report = await buildStorageOrphanReport({
      records: [record()],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
    });
    expect(report.consistencyDisclaimer).toContain("Approximate point-in-time");
    expect(report.consistencyDisclaimer).not.toContain("snapshot isolation is guaranteed");
    expect(report.reScanAdvisory).toContain("Re-run the report");
  });

  it("13. missing Storage inventory → no UNREGISTERED_OBJECT claim", async () => {
    const report = await buildStorageOrphanReport({
      records: [record()],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
    });
    expect(report.mode).toBe("db-only");
    expect(report.storageInventory.performed).toBe(false);
    expect(report.storageInventory.note).toContain("Storage inventory was NOT performed");
    expect(report.summary.unregisteredObjects).toBe(
      "not-assessable-without-storage-inventory"
    );
  });

  it("14. output hygiene — no URLs, no credentials, no PII fields", async () => {
    const report = await buildStorageOrphanReport({
      records: [record({ _id: "rec-x" })],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
    });
    const raw = JSON.stringify(report, null, 2);
    expect(raw).not.toContain("https://");
    expect(raw).not.toContain("mongodb://");
    expect(raw).not.toContain("parspack");
    // key is present (audit identifier) but full storage URL never is
    expect(raw).toContain(KEY);
  });

  it("all seven collection groups / twelve locations are accounted for in a completed report", async () => {
    const report = await buildStorageOrphanReport({
      records: [record()],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
    });
    expect(report.scannedCollections).toHaveLength(12);
    expect(report.scannedCollections.map((c) => c.location)).toEqual([
      "Product.images",
      "Product.variants[].images",
      "Product.descriptionRich",
      "HomepageHeroSlide.imageDesktop",
      "HomepageHeroSlide.imageMobile",
      "HomepageCampaignBanner.imageDesktop",
      "HomepageCampaignBanner.imageMobile",
      "HomepageGiftCollection.imageDesktop",
      "HomepageGiftCollection.imageMobile",
      "Category.image",
      "Supplier.logo",
      "Brand.logo",
    ]);
  });
});

describe("runStorageOrphanReport — read-only wiring", () => {
  it("zero DB writes: only find(); report printed; --out refuses overwrite", async () => {
    // Cursor-based stream (Phase C-7-E1): the runner consumes an async
    // iterator, never a batch of documents.
    mocks.fileFind.mockReturnValue({
      cursor: () =>
        (async function* () {
          yield record() as never;
        })(),
    });
    mocks.scanFileReferences.mockImplementation(async (_key, options) => {
      for (const g of ALL_SCANNED_OK) options?.onCollectionScan?.(g);
      return { status: "clean" };
    });

    const { report, writtenTo } = await runStorageOrphanReport({
      now: new Date("2025-06-01T00:00:00Z"),
    });
    expect(writtenTo).toBeNull();
    expect(mocks.fileFind).toHaveBeenCalledTimes(1);
    expect(mocks.dbConnect).toHaveBeenCalledTimes(1);
    expect(report.mode).toBe("db-only");
    // The model mock exposes ONLY find — any write call would throw.
    expect(mocks.fileFind.mock.calls[0][1]).toMatchObject({ key: 1 });

    // --out writes once, then refuses to overwrite the same file.
    const dir = mkdtempSync(path.join(tmpdir(), "orphan-report-"));
    const outPath = path.join(dir, "report.json");
    try {
      const second = await runStorageOrphanReport({ outPath });
      expect(second.writtenTo).toBe(outPath);
      expect(existsSync(outPath)).toBe(true);
      await expect(
        runStorageOrphanReport({ outPath })
      ).rejects.toThrow(/Refusing to overwrite/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("mark consistency invariant (Phase C-7-E1)", () => {
  beforeEach(() => {
    mocks.scanFileReferences.mockImplementation(async (_key, options) => {
      for (const g of ALL_SCANNED_OK) options?.onCollectionScan?.(g);
      return { status: "clean" };
    });
  });

  it("MARKED + valid Date + actor → MARKED", async () => {
    const report = await buildStorageOrphanReport({
      records: [markedRecord()],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
    });
    expect(report.items[0].markStatus).toBe("MARKED");
    expect(report.items[0].deleteMarkedAt).toBe("2025-02-01T00:00:00.000Z");
    expect(report.summary.marked).toBe(1);
    expect(report.summary.markUnknown).toBe(0);
  });

  it("UNMARKED + null (both fields absent) → UNMARKED", async () => {
    const report = await buildStorageOrphanReport({
      records: [record()],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
    });
    expect(report.items[0].markStatus).toBe("UNMARKED");
    expect(report.items[0].deleteMarkedAt).toBeNull();
  });

  it("actor present but deleteMarkedAt null → UNKNOWN 'mark-actor-without-timestamp'", async () => {
    const report = await buildStorageOrphanReport({
      records: [record({ deleteMarkActor: { id: "a", role: "admin" } })],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
    });
    expect(report.items[0].markStatus).toBe("UNKNOWN");
    expect(report.items[0].markUncertaintyReasons).toContain(
      "mark-actor-without-timestamp"
    );
    expect(report.summary.markUnknown).toBe(1);
    expect(report.summary.marked).toBe(0);
  });

  it("timestamp without actor → UNKNOWN 'marked-without-actor'", async () => {
    const report = await buildStorageOrphanReport({
      records: [record({ deleteMarkedAt: new Date("2025-02-01T00:00:00Z") })],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
    });
    expect(report.items[0].markStatus).toBe("UNKNOWN");
    expect(report.items[0].markUncertaintyReasons).toContain(
      "marked-without-actor"
    );
  });

  it("malformed timestamp (unparseable string) → UNKNOWN 'invalid-deleteMarkedAt'", async () => {
    const report = await buildStorageOrphanReport({
      records: [
        record({ deleteMarkedAt: "not-a-date", deleteMarkActor: { id: "a", role: "admin" } }),
      ],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
    });
    expect(report.items[0].markStatus).toBe("UNKNOWN");
    expect(report.items[0].markUncertaintyReasons).toContain(
      "invalid-deleteMarkedAt"
    );
    expect(report.items[0].deleteMarkedAt).toBeNull();
  });

  it("invalid non-date value → UNKNOWN; classification never asserted from corrupt data", async () => {
    const report = await buildStorageOrphanReport({
      records: [
        record({ deleteMarkedAt: 12345, deleteMarkActor: { id: "a", role: "admin" } }),
      ],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
    });
    expect(report.items[0].markStatus).toBe("UNKNOWN");
  });

  it("referenceStatus stays independent of mark UNKNOWN", async () => {
    mocks.scanFileReferences.mockImplementation(async (_key, options) => {
      options?.onCollectionScan?.({ collection: "products", status: "scanned" });
      return { status: "referenced", location: "Product.images" };
    });
    const report = await buildStorageOrphanReport({
      records: [record({ deleteMarkedAt: "garbage", deleteMarkActor: { id: "a", role: "admin" } })],
      scanFn: mocks.scanFileReferences as unknown as OrphanScanFn,
    });
    expect(report.items[0].referenceStatus).toBe("REFERENCED");
    expect(report.items[0].markStatus).toBe("UNKNOWN");
  });

  it("cursor failure mid-stream → loud abort, NO partial report", async () => {
    mocks.fileFind.mockReturnValue({
      cursor: () =>
        (async function* () {
          yield record() as never;
          throw new Error("cursor died");
        })(),
    });
    await expect(runStorageOrphanReport()).rejects.toThrow(
      /File record stream failed/
    );
    expect(mocks.dbConnect).toHaveBeenCalledTimes(1);
  });
});

describe("source hygiene (meta-test, read-only)", () => {
  const FILES = [
    "scripts/report-storage-orphans.js",
    "scripts/orphan-report/main.mjs",
    "scripts/orphan-report/register.mjs",
    "scripts/orphan-report/resolve-hook.mjs",
    "src/lib/storage-orphan-report.ts",
  ];

  const stripComments = (src: string): string =>
    src
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");

  it("15/16. zero Storage SDK usage and zero DB-write calls in code", () => {
    for (const file of FILES) {
      const code = stripComments(readFileSync(file, "utf8"));
      expect(code, file).not.toMatch(
        /ListObjects|HeadObject|GetObject|PutObject|DeleteObject|S3Client|@aws-sdk/
      );
      expect(code, file).not.toMatch(
        /\.deleteMany\(|\.deleteOne\(|\.updateOne\(|\.updateMany\(|\.findOneAndUpdate\(|\.findOneAndDelete\(|\.insertMany\(|File\.create|\.save\(/
      );
    }
    // Scanner reuse is explicit (no drift by construction).
    const lib = readFileSync("src/lib/storage-orphan-report.ts", "utf8");
    expect(lib).toContain('from "@/lib/file-reference-scan"');
  });
});
