/**
 * DB-only Storage Orphan Reporter (Phase C-7-E, owner-approved).
 *
 * STRICTLY READ-ONLY against MongoDB. Classifies every `File` record on
 * three INDEPENDENT dimensions:
 *
 *   registrationStatus — REGISTERED (a File record exists). The report can
 *     NEVER claim an unregistered Storage object exists: proving that would
 *     require a Storage inventory, which this mode deliberately does not
 *     perform (no ListObjects/HeadObject/GetObject/PutObject/DeleteObject).
 *
 *   referenceStatus — REFERENCED (≥1 verified reference via the Phase 2L
 *     scanner) / ORPHAN_CANDIDATE (all TWELVE reference locations across the
 *     SEVEN backing collection groups successfully and completely scanned, no
 *     reference — a CANDIDATE ONLY, never a deletion authorization) / UNKNOWN
 *     (any incomplete, failed or ambiguous scan — fail closed).
 *
 *   markStatus — MARKED (deleteMarkedAt set) / UNMARKED. Independent of the
 *     reference status; a mark is NOT a deletion.
 *
 * The report is an APPROXIMATE point-in-time view. MongoDB is accessed
 * without transactions or snapshot isolation; no consistency guarantee is
 * claimed and record age is never used as classification evidence.
 *
 * Zero writes: this module never mutates documents, marks, or Storage.
 */
import { isKnownStorageKey } from "@/lib/upload-purpose";
import {
  scanFileReferences,
  type ReferenceScanOptions,
} from "@/lib/file-reference-scan";

/** The twelve logical reference locations, grouped by backing model query. */
export const REFERENCE_LOCATIONS = [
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
] as const;

const COLLECTION_GROUP_LOCATIONS: Record<string, readonly string[]> = {
  products: [
    "Product.images",
    "Product.variants[].images",
    "Product.descriptionRich",
  ],
  homepageHeroSlides: [
    "HomepageHeroSlide.imageDesktop",
    "HomepageHeroSlide.imageMobile",
  ],
  homepageCampaignBanners: [
    "HomepageCampaignBanner.imageDesktop",
    "HomepageCampaignBanner.imageMobile",
  ],
  homepageGiftCollections: [
    "HomepageGiftCollection.imageDesktop",
    "HomepageGiftCollection.imageMobile",
  ],
  categories: ["Category.image"],
  suppliers: ["Supplier.logo"],
  brands: ["Brand.logo"],
};

export type ReferenceStatus =
  | "REFERENCED"
  | "ORPHAN_CANDIDATE"
  | "UNKNOWN";
export type MarkStatus = "MARKED" | "UNMARKED" | "UNKNOWN";

export interface FileRecordInput {
  _id: unknown;
  key: string;
  purpose?: unknown;
  visibility?: unknown;
  namespace?: unknown;
  deleteMarkedAt?: unknown;
  deleteMarkActor?: unknown;
  createdAt?: unknown;
}

/**
 * Mark invariant (Phase C-7-E1) — classification is never asserted from
 * inconsistent data:
 *   - no deleteMarkedAt AND no deleteMarkActor → UNMARKED;
 *   - valid Date + actor → MARKED;
 *   - actor without timestamp / timestamp that is not a valid date /
 *     valid timestamp without actor → UNKNOWN (with an explicit reason).
 */
export function classifyMarkStatus(record: {
  deleteMarkedAt?: unknown;
  deleteMarkActor?: unknown;
}): { markStatus: MarkStatus; markUncertaintyReasons: string[]; deleteMarkedAt: string | null } {
  const raw = record.deleteMarkedAt;
  const hasDate = raw !== undefined && raw !== null;
  const hasActor = record.deleteMarkActor !== undefined && record.deleteMarkActor !== null;

  if (!hasDate && !hasActor) {
    return { markStatus: "UNMARKED", markUncertaintyReasons: [], deleteMarkedAt: null };
  }

  let validIso: string | null = null;
  if (hasDate) {
    if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
      validIso = raw.toISOString();
    } else if (typeof raw === "string") {
      const parsed = new Date(raw);
      validIso = Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
    }
  }

  if (hasDate && validIso === null) {
    return {
      markStatus: "UNKNOWN",
      markUncertaintyReasons: ["invalid-deleteMarkedAt"],
      deleteMarkedAt: null,
    };
  }
  if (hasDate && !hasActor) {
    return {
      markStatus: "UNKNOWN",
      markUncertaintyReasons: ["marked-without-actor"],
      deleteMarkedAt: validIso,
    };
  }
  if (!hasDate && hasActor) {
    return {
      markStatus: "UNKNOWN",
      markUncertaintyReasons: ["mark-actor-without-timestamp"],
      deleteMarkedAt: null,
    };
  }
  return {
    markStatus: "MARKED",
    markUncertaintyReasons: [],
    deleteMarkedAt: validIso,
  };
}

export interface ScanResultLike {
  status: "clean" | "referenced" | "unknown";
  location?: string;
}

export type OrphanScanFn = (
  key: string,
  options?: ReferenceScanOptions
) => Promise<ScanResultLike>;

export interface OrphanReportItem {
  registrationStatus: "REGISTERED";
  referenceStatus: ReferenceStatus;
  markStatus: MarkStatus;
  markUncertaintyReasons: string[];
  fileRecordId: string;
  key: string;
  purpose: string | null;
  visibility: string | null;
  namespace: string | null;
  deleteMarkedAt: string | null;
  referenceLocations: string[];
  confidence: "high" | "medium" | "low";
  uncertaintyReasons: string[];
  createdAt: string | null;
  duplicateRecordIds: string[];
  collectionStatuses: Array<{
    collection: string;
    status: "scanned" | "failed" | "skipped-early-exit" | "not-scanned-gate";
  }>;
}

export interface OrphanReport {
  reportVersion: 2;
  generatedAt: string;
  mode: "db-only";
  consistencyDisclaimer: string;
  storageInventory: { performed: false; note: string };
  reScanAdvisory: string;
  scannedCollections: Array<{
    location: string;
    scanned: number;
    failed: number;
    skippedEarlyExit: number;
  }>;
  allCollectionsHealthy: boolean;
  summary: {
    totalFileRecords: number;
    uniqueKeys: number;
    registeredReferenced: number;
    registeredOrphanCandidate: number;
    unknown: number;
    marked: number;
    markedAndReferenced: number;
    duplicateKeys: number;
    markUnknown: number;
    unregisteredObjects: "not-assessable-without-storage-inventory";
  };
  items: OrphanReportItem[];
}

const CONSISTENCY_DISCLAIMER =
  "Approximate point-in-time view. Scans run per collection without transactions or snapshot isolation; concurrent uploads, reference edits or delayed persistence can change results. Re-run the report before acting on any item.";

function iso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : value;
  }
  return null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

interface KeyScanOutcome {
  referenceStatus: ReferenceStatus;
  referenceLocations: string[];
  uncertaintyReasons: string[];
  confidence: "high" | "medium" | "low";
  collectionStatuses: OrphanReportItem["collectionStatuses"];
}

/**
 * Classify ONE unique key with the Phase 2L scanner (fail-closed preserved).
 * All TWELVE reference locations across the SEVEN collection groups must be
 * accounted for: a "clean" scan is only trusted when every backing collection
 * query succeeded; a REFERENCED scan is valid with a single verified match
 * even if later collections were skipped by the scanner's early exit (the
 * early exit only happens AFTER a verified match).
 */
export async function classifyKey(
  key: string,
  scanFn: OrphanScanFn
): Promise<KeyScanOutcome> {
  // Unsupported namespace/host → UNKNOWN (never ORPHAN_CANDIDATE).
  if (!isKnownStorageKey(key)) {
    return {
      referenceStatus: "UNKNOWN",
      referenceLocations: [],
      uncertaintyReasons: ["unknown-namespace-or-host"],
      confidence: "low",
      collectionStatuses: Object.keys(COLLECTION_GROUP_LOCATIONS).map(
        (collection) => ({ collection, status: "not-scanned-gate" as const })
      ),
    };
  }

  const seen: Array<{
    collection: string;
    status: "scanned" | "failed";
  }> = [];
  let result: ScanResultLike;
  try {
    result = await scanFn(key, {
      onCollectionScan: (entry) => seen.push(entry),
    });
  } catch {
    return {
      referenceStatus: "UNKNOWN",
      referenceLocations: [],
      uncertaintyReasons: ["scanner-threw"],
      confidence: "low",
      collectionStatuses: Object.keys(COLLECTION_GROUP_LOCATIONS).map(
        (collection) => {
          const seenEntry = seen.find((e) => e.collection === collection);
          return {
            collection,
            status:
              seenEntry?.status === "failed"
                ? ("failed" as const)
                : seenEntry?.status === "scanned"
                  ? ("scanned" as const)
                  : ("not-scanned-gate" as const),
          };
        }
      ),
    };
  }

  const collectionStatuses: OrphanReportItem["collectionStatuses"] =
    Object.keys(COLLECTION_GROUP_LOCATIONS).map((collection) => {
      const entry = seen.find((e) => e.collection === collection);
      if (!entry) return { collection, status: "not-scanned-gate" as const };
      return {
        collection,
        status: entry.status === "scanned"
          ? ("scanned" as const)
          : ("failed" as const),
      };
    });

  const allScannedOk = Object.keys(COLLECTION_GROUP_LOCATIONS).every(
    (collection) =>
      collectionStatuses.find((c) => c.collection === collection)?.status ===
      "scanned"
  );

  if (result.status === "referenced") {
    return {
      referenceStatus: "REFERENCED",
      referenceLocations: [result.location ?? "unknown-location"],
      uncertaintyReasons: [],
      confidence: "high",
      collectionStatuses: collectionStatuses.map((c) =>
        c.status === "not-scanned-gate"
          ? { ...c, status: "skipped-early-exit" as const }
          : c
      ),
    };
  }

  if (result.status === "clean" && allScannedOk) {
    return {
      referenceStatus: "ORPHAN_CANDIDATE",
      referenceLocations: [],
      uncertaintyReasons: [],
      // Point-in-time only: concurrent activity is possible (see disclaimer).
      confidence: "medium",
      collectionStatuses,
    };
  }

  // Fail closed: anything else is UNKNOWN with explicit reasons.
  const reasons: string[] = [];
  if (result.location === "prefilter") {
    reasons.push("charset-or-normalization-gate");
  } else if (result.location === "query") {
    for (const c of collectionStatuses) {
      if (c.status === "failed") reasons.push(`collection-failed:${c.collection}`);
    }
    if (reasons.length === 0) reasons.push("db-query-failure");
  } else if (result.location) {
    reasons.push(`ambiguous:${result.location}`);
  }
  if (result.status === "clean" && !allScannedOk) {
    reasons.push("incomplete-scan");
  }
  return {
    referenceStatus: "UNKNOWN",
    referenceLocations: [],
    uncertaintyReasons: reasons,
    confidence: "low",
    collectionStatuses,
  };
}

export interface BuildReportInput {
  records: FileRecordInput[];
  scanFn: OrphanScanFn;
  generatedAt?: Date;
}

/** Pure aggregation — no DB, no Storage, no writes. */
export async function buildStorageOrphanReport(
  input: BuildReportInput
): Promise<OrphanReport> {
  const { records, scanFn } = input;
  const generatedAt = (input.generatedAt ?? new Date()).toISOString();

  // Group records by key; duplicates share one scan (efficiency) but every
  // record stays in the report with explicit duplicate links.
  const byKey = new Map<string, FileRecordInput[]>();
  for (const record of records) {
    const key = typeof record.key === "string" ? record.key : "";
    const bucket = byKey.get(key) ?? [];
    bucket.push(record);
    byKey.set(key, bucket);
  }

  const items: OrphanReportItem[] = [];
  const locationAggregates = new Map<
    string,
    { scanned: number; failed: number; skippedEarlyExit: number }
  >(
    REFERENCE_LOCATIONS.map((location) => [
      location,
      { scanned: 0, failed: 0, skippedEarlyExit: 0 },
    ])
  );

  for (const [key, group] of byKey) {
    const outcome = await classifyKey(key, scanFn);
    // Aggregate per-location coverage from the group statuses.
    for (const { collection, status } of outcome.collectionStatuses) {
      for (const location of COLLECTION_GROUP_LOCATIONS[collection] ?? []) {
        const agg = locationAggregates.get(location);
        if (!agg) continue;
        if (status === "scanned") agg.scanned += 1;
        else if (status === "failed") agg.failed += 1;
        else agg.skippedEarlyExit += 1;
      }
    }

    for (const record of group) {
      const mark = classifyMarkStatus(record);
      const duplicateIds = group
        .filter((r) => r !== record && r._id != null)
        .map((r) => String(r._id));
      items.push({
        registrationStatus: "REGISTERED",
        referenceStatus: outcome.referenceStatus,
        markStatus: mark.markStatus,
        markUncertaintyReasons: mark.markUncertaintyReasons,
        fileRecordId: String(record._id ?? ""),
        key,
        purpose: asString(record.purpose),
        visibility: asString(record.visibility),
        namespace: asString(record.namespace),
        deleteMarkedAt: mark.deleteMarkedAt,
        referenceLocations: outcome.referenceLocations,
        confidence: outcome.confidence,
        uncertaintyReasons: outcome.uncertaintyReasons,
        createdAt: iso(record.createdAt),
        duplicateRecordIds: duplicateIds,
        collectionStatuses: outcome.collectionStatuses,
      });
    }
  }

  // Health requires positive evidence of a COMPLETE scan for every unique key
  // across all 12 locations / 7 collection groups. A report is not healthy
  // merely because no failure was recorded: empty reports, UNKNOWN outcomes,
  // scanner/gate/prefilter failures, incomplete scans, early exits and any
  // missing location must all fail closed. `scanned` must equal the number of
  // unique scanned keys for each location, with zero failed/skipped outcomes.
  const hasUnknownReferences = items.some(
    (item) => item.referenceStatus === "UNKNOWN"
  );
  const allCollectionsHealthy =
    byKey.size > 0 &&
    !hasUnknownReferences &&
    REFERENCE_LOCATIONS.every((location) => {
      const aggregate = locationAggregates.get(location);
      return (
        aggregate !== undefined &&
        aggregate.scanned === byKey.size &&
        aggregate.failed === 0 &&
        aggregate.skippedEarlyExit === 0
      );
    });

  const summary = {
    totalFileRecords: records.length,
    uniqueKeys: byKey.size,
    registeredReferenced: items.filter(
      (i) => i.referenceStatus === "REFERENCED"
    ).length,
    registeredOrphanCandidate: items.filter(
      (i) => i.referenceStatus === "ORPHAN_CANDIDATE"
    ).length,
    unknown: items.filter((i) => i.referenceStatus === "UNKNOWN").length,
    marked: items.filter((i) => i.markStatus === "MARKED").length,
    markUnknown: items.filter((i) => i.markStatus === "UNKNOWN").length,
    markedAndReferenced: items.filter(
      (i) => i.markStatus === "MARKED" && i.referenceStatus === "REFERENCED"
    ).length,
    duplicateKeys: [...byKey.values()].filter((g) => g.length > 1).length,
    unregisteredObjects:
      "not-assessable-without-storage-inventory" as const,
  };

  return {
    reportVersion: 2,
    generatedAt,
    mode: "db-only",
    consistencyDisclaimer: CONSISTENCY_DISCLAIMER,
    storageInventory: {
      performed: false,
      note: "Storage inventory was NOT performed. MongoDB alone cannot prove that an unregistered Storage object exists; UNREGISTERED objects are not assessable in this mode.",
    },
    reScanAdvisory:
      "Re-run the report before acting on any item; concurrent uploads or reference edits may have changed results since scanning.",
    scannedCollections: REFERENCE_LOCATIONS.map((location) => ({
      location,
      ...(locationAggregates.get(location) ?? {
        scanned: 0,
        failed: 0,
        skippedEarlyExit: 0,
      }),
    })),
    allCollectionsHealthy,
    summary,
    items,
  };
}

// ─── Read-only wiring (dbConnect + File.find) ─────────────
// NOTE: imported lazily-style at module level for test seams; tests mock
// these modules. The connection is the application's normal connection —
// the project provides no read-only DB user; the script's read-only
// discipline is by convention (see scripts/report-storage-orphans.js).
import { dbConnect } from "@/lib/dbConnect";
import File from "@/models/File";
import { existsSync, writeFileSync } from "node:fs";

const FILE_RECORD_PROJECTION = {
  key: 1,
  purpose: 1,
  visibility: 1,
  namespace: 1,
  deleteMarkedAt: 1,
  deleteMarkActor: 1,
  createdAt: 1,
} as const;

interface FileRecordLite {
  _id: unknown;
  key: string;
  purpose: unknown;
  visibility: unknown;
  namespace: unknown;
  deleteMarkedAt: unknown;
  deleteMarkActor: unknown;
  createdAt: unknown;
}

/**
 * Cursor-based, minimal-projection File stream (Phase C-7-E1).
 *
 * MEMORY CONTRACT (stated precisely, no unproven bounds):
 *   - Raw Mongoose documents are NEVER held as a batch: records are streamed
 *     one-by-one through a cursor and reduced to minimal plain objects.
 *   - Peak memory remains O(number of File records × small per-record meta),
 *     because the final JSON report itself contains one item per record —
 *     a single-JSON-document output cannot be bounded below that. True
 *     bounded memory would require a streaming output format (e.g. NDJSON),
 *     which is deliberately out of scope here.
 *   - Reference scans run once per UNIQUE key (duplicates share one scan).
 *   - A cursor failure aborts the run loudly (no partial report is emitted).
 */
async function readFileRecords(): Promise<FileRecordLite[]> {
  await dbConnect();
  const lite: FileRecordLite[] = [];
  const cursor = File.find({}, FILE_RECORD_PROJECTION).cursor();
  try {
    for await (const doc of cursor) {
      lite.push({
        _id: doc._id,
        key: typeof doc.key === "string" ? doc.key : "",
        purpose: doc.purpose,
        visibility: doc.visibility,
        namespace: doc.namespace,
        deleteMarkedAt: doc.deleteMarkedAt,
        deleteMarkActor: doc.deleteMarkActor,
        createdAt: doc.createdAt,
      });
    }
  } catch {
    console.error(
      JSON.stringify({
        event: "orphan_report_file_stream_failed",
        phase: "db_read_failed",
      })
    );
    throw new Error("File record stream failed — no report was produced");
  }
  return lite;
}

export interface RunReportResult {
  report: OrphanReport;
  writtenTo: string | null;
}

/**
 * Executes the report against the configured MongoDB (READ-ONLY: one
 * `find` on File, N read queries per unique key via the scanner; no
 * writes, no Storage access). If `outPath` is provided, the JSON report is
 * written there — an existing file is NEVER overwritten (fails instead).
 */
export async function runStorageOrphanReport(
  options: { outPath?: string; now?: Date } = {}
): Promise<RunReportResult> {
  const records = await readFileRecords();
  const report = await buildStorageOrphanReport({
    records,
    scanFn: scanFileReferences,
    generatedAt: options?.now,
  });

  let writtenTo: string | null = null;
  if (options?.outPath) {
    if (existsSync(options.outPath)) {
      throw new Error(
        `Refusing to overwrite existing report file: ${options.outPath}`
      );
    }
    writeFileSync(options.outPath, JSON.stringify(report, null, 2), "utf8");
    writtenTo = options.outPath;
  }
  return { report, writtenTo };
}
