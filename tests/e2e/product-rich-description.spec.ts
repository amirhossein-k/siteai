import { test, expect, type APIRequestContext, type Page, type Response } from "@playwright/test";
import mongoose from "mongoose";
import { connectDb, disconnectDb } from "./helpers/db";
import {
  getState,
  createCategory,
  createProduct,
  type E2EState,
} from "./helpers/fixtures";
import { formatPrice } from "./helpers/money";
// Phase S3 (Option B) — exact-key direct-S3 cleanup for objects created by
// the real Liara upload integration tests. Keys are registered ONLY from the
// 201 responses of the upload requests each test itself triggers; cleanup
// deletes the object first and the matching File record only after S3 success.
import {
  createRunRegistry,
  cleanupRunRegistry,
  buildS3Client,
  createFileRecordOwnership,
  resolveRecoveryManifestPath,
  beginRecoveryManifestAttempt,
  completeRecoveryManifestAttempt,
} from "../../scripts/lib/storage-cleanup";
import { isRealStorageEnabled } from "../../scripts/lib/regression-gating";

// B1 — Playwright asserts the APP-MEDIATED delivery URL, never the direct
// provider URL. Public uploads return `<NEXT_PUBLIC_APP_URL>/<key>`; the
// cleanup target is the exact Storage key from the response body `key`.
const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const APP_ORIGIN = (() => {
  const raw =
    process.env.NEXT_PUBLIC_APP_URL ||
    process.env.E2E_BASE_URL ||
    "http://localhost:3000";
  try {
    const url = new URL(raw);
    return url.origin;
  } catch {
    return "http://localhost:3000";
  }
})();
// Phase S3 — the suites upload with purpose "product-image" → namespace.
const UPLOAD_NAMESPACE = "public/images";
const UPLOAD_URL_PREFIX_RE = new RegExp(
  `^${escapeRegExp(APP_ORIGIN)}/${escapeRegExp(UPLOAD_NAMESPACE)}/`
);
const UPLOAD_SRC_ATTRIBUTE_PREFIX = `img[src^="${APP_ORIGIN}/${UPLOAD_NAMESPACE}/"]`;
// Phase S3 — the real-Storage gate is invocation-only. playwright.config.ts
// captures and normalizes the invocation environment before any .env.local
// loading, and local env helpers ignore the gate key; .env.local can never
// create or override this opt-in.
const REAL_STORAGE_ENABLED = isRealStorageEnabled(process.env);

// The real-editor journey drives the ADMIN product form — run all three
// tests with the admin session (storefront views work for any role).
test.use({ storageState: getState().adminStatePath });

type UploadRegistry = ReturnType<typeof createRunRegistry>;

interface LiaraCleanupDeps {
  buildS3Client?: typeof buildS3Client;
  connectDb?: typeof connectDb;
  disconnectDb?: typeof disconnectDb;
  getFilesCollection?: () => typeof mongoose.connection.db;
  createFileRecordOwnership?: typeof createFileRecordOwnership;
  cleanupRunRegistry?: typeof cleanupRunRegistry;
  log?: Console;
  trackingFailures?: string[];
  manifestPath?: string;
  attemptId?: string;
}

type UploadPage = Pick<Page, "on" | "off">;

const isObjectRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Phase S3 — pending-work and failure tracker for one upload test's registry.
 * The page listener starts async response-body work; every operation is
 * tracked here so afterAll can seal the listener, wait for all pending work
 * (including work added while earlier operations settle), and then decide
 * cleanup from a complete result. Registration failures are never
 * warning-only.
 */
export function createUploadTracker(
  registry: UploadRegistry,
  label = registry.suiteName
) {
  const pending = new Set<Promise<void>>();
  const failures: string[] = [];
  const detachers: Array<() => void> = [];
  let sealed = false;
  let closed = false;

  const errorName = (error: unknown): string => {
    if (
      ((typeof error === "object" && error !== null) ||
        typeof error === "function") &&
      "name" in error &&
      typeof error.name === "string" &&
      error.name.length > 0
    ) {
      return error.name;
    }
    return "error";
  };

  const recordFailure = (
    reason: string,
    recovery?: {
      failureClass?: string;
      reason?: string;
      key?: string | null;
      storageResult?: string;
      databaseResult?: string;
    }
  ) => {
    failures.push(`${label}:${reason}`);
    if (recovery) {
      registry.recordRecoveryFailure({
        failureClass: recovery.failureClass || "tracking-failure",
        reason: recovery.reason || reason,
        key: recovery.key,
        storageResult: recovery.storageResult,
        databaseResult: recovery.databaseResult,
      });
    }
  };

  const track = (promise: Promise<unknown>) => {
    if (closed) {
      recordFailure("late-registration-after-seal", {
        failureClass: "late-registration-after-seal",
        reason: "late-registration-after-seal",
      });
      try {
        Promise.resolve(promise).catch((error) => {
          recordFailure(`tracking-exception-after-seal:${errorName(error)}`, {
            failureClass: "late-registration-after-seal",
            reason: `tracking-exception-after-seal:${errorName(error)}`,
          });
        });
      } catch {
        /* failure already recorded; nothing else is registered */
      }
      return;
    }
    const tracked: Promise<void> = Promise.resolve(promise)
      .then(
        () => undefined,
        (error) => {
          recordFailure(`tracking-exception:${errorName(error)}`, {
            failureClass: "pending-registration-failed",
            reason: `tracking-exception:${errorName(error)}`,
          });
        }
      )
      .finally(() => {
        pending.delete(tracked);
      });
    pending.add(tracked);
  };

  const attach = (page: UploadPage) => {
    if (sealed) {
      recordFailure("attach-after-seal", {
        failureClass: "late-registration-after-seal",
        reason: "attach-after-seal",
      });
      return;
    }
    const listener = (res: Response) => {
      if (sealed) {
        recordFailure("late-response-after-seal", {
          failureClass: "late-registration-after-seal",
          reason: "late-response-after-seal",
        });
        return;
      }
      const req = res.request();
      if (req.method() !== "POST") return;
      let pathname = "";
      try {
        pathname = new URL(res.url()).pathname;
      } catch {
        return;
      }
      if (pathname !== "/api/upload") return;
      if (res.status() !== 201) return;
      const work = (async () => {
        let body: unknown;
        try {
          body = await res.json();
        } catch (error) {
          recordFailure(`upload-201-body-unreadable:${errorName(error)}`, {
            failureClass: "registration-failed",
            reason: `upload-201-body-unreadable:${errorName(error)}`,
          });
          return;
        }
        let reg: { ok: boolean; reason?: string };
        try {
          reg = registry.registerUploadResponse({
            response: {
              status: res.status(),
              data: isObjectRecord(body) ? body : {},
            },
          });
        } catch (error) {
          recordFailure(`upload-201-registration-threw:${errorName(error)}`, {
            failureClass: "registration-failed",
            reason: `upload-201-registration-threw:${errorName(error)}`,
            key:
              isObjectRecord(body) && typeof body.key === "string"
                ? body.key
                : null,
          });
          return;
        }
        if (!reg || !reg.ok) {
          // registerUploadResponse already preserved the unresolved failure
          // (with the exact candidate key when safe) in recovery state.
          recordFailure(
            `upload-201-not-registrable:${
              reg && reg.reason ? reg.reason : "unknown"
            }`
          );
        }
      })();
      track(work);
    };
    page.on("response", listener);
    detachers.push(() => {
      if (typeof page.off === "function") page.off("response", listener);
    });
  };

  const sealAndDrain = async (): Promise<string[]> => {
    if (!sealed) {
      sealed = true;
      for (const detach of detachers.splice(0)) {
        try {
          detach();
        } catch (error) {
          recordFailure(`listener-detach-failed:${errorName(error)}`, {
            failureClass: "sealing-failed",
            reason: `listener-detach-failed:${errorName(error)}`,
          });
        }
      }
    }
    while (pending.size > 0) {
      const current = Array.from(pending);
      await Promise.allSettled(current);
    }
    // No await occurred between the empty-pending check and this assignment,
    // so no new tracked registration can slip in after the drain decision.
    closed = true;
    return [...failures];
  };

  return {
    registry,
    label,
    recordFailure,
    getFailures: () => [...failures],
    track,
    attach,
    sealAndDrain,
  };
}

export type UploadTracker = ReturnType<typeof createUploadTracker>;

export function trackUploadResponses(
  page: UploadPage,
  tracker: UploadTracker
): void {
  tracker.attach(page);
}

/**
 * B2 — exact-key per-run cleanup with visible failure.
 *
 * Any condition that prevents proving the test-owned resources were removed
 * (missing Liara env, DB init/access failure, incomplete/failed ownership
 * cleanup, or a cleanup exception) is collected and thrown at the end.
 * Throwing from `afterAll` is intentional: Playwright runs the hook through
 * `testInfo._runWithTimeout` → `_failWithError`, which APPENDS the hook error
 * to the current test's errors list. A primary test error already recorded
 * stays in place, and this cleanup failure is reported as a separate error.
 * No process-exit hook or unhandled rejection is used.
 *
 * Cleanup stays exact-key only: the registry entries and ownership callbacks
 * are passed unchanged to `cleanupRunRegistry` (no prefix/bucket/bulk delete).
 * Exported only so unit tests can exercise the failure paths with mocks.
 */
export async function runLiaraUploadCleanup(
  registries: UploadRegistry[],
  deps: LiaraCleanupDeps = {}
): Promise<void> {
  const {
    buildS3Client: buildClient = buildS3Client,
    connectDb: connect = connectDb,
    disconnectDb: disconnect = disconnectDb,
    getFilesCollection = () => mongoose.connection.db,
    createFileRecordOwnership: createOwnership = createFileRecordOwnership,
    cleanupRunRegistry: cleanup = cleanupRunRegistry,
    log = console,
    trackingFailures = [],
    manifestPath,
    attemptId,
  } = deps;

  const failures: string[] = [...trackingFailures];
  const total = registries.reduce((n, r) => n + r.size(), 0);
  const initialUnresolved = registries.flatMap((registry) =>
    registry.unresolvedEntries().map((entry) => ({ registry, entry }))
  );
  if (total === 0 && initialUnresolved.length === 0 && failures.length === 0) {
    log.log(
      "[liara-cleanup] no registered upload objects — nothing to clean"
    );
    return;
  }

  const stats = {
    storage: { deleted: 0, failed: 0, skipped: 0, notAttempted: 0, unknown: 0 },
    db: { deleted: 0, none: 0, failed: 0, notAttempted: 0, unknown: 0 },
  };
  const recordStats = (storageResult: string, databaseResult: string) => {
    if (storageResult === "deleted") stats.storage.deleted += 1;
    else if (storageResult === "failed") stats.storage.failed += 1;
    else if (storageResult === "skipped") stats.storage.skipped += 1;
    else if (storageResult === "not-attempted") stats.storage.notAttempted += 1;
    else stats.storage.unknown += 1;
    if (databaseResult === "deleted") stats.db.deleted += 1;
    else if (databaseResult === "none") stats.db.none += 1;
    else if (databaseResult === "failed") stats.db.failed += 1;
    else if (databaseResult === "not-attempted") stats.db.notAttempted += 1;
    else stats.db.unknown += 1;
  };

  const storageSummary = () =>
    `deleted=${stats.storage.deleted},failed=${stats.storage.failed},skipped=${stats.storage.skipped},not-attempted=${stats.storage.notAttempted},unknown=${stats.storage.unknown}`;
  const dbSummary = () =>
    `deleted=${stats.db.deleted},none=${stats.db.none},failed=${stats.db.failed},not-attempted=${stats.db.notAttempted},unknown=${stats.db.unknown}`;

  const manifestTarget = manifestPath || resolveRecoveryManifestPath(process.env);
  const safeAttemptId =
    attemptId ||
    `${Date.now().toString(36)}-${process.pid}-${Math.random()
      .toString(36)
      .slice(2, 10)}`;
  let manifestOutcome = "not-needed";
  const finalFailureEntries: Array<Record<string, unknown>> = [];
  const syntheticUnresolved = initialUnresolved.length === 0
    ? failures.map((failure, index) => ({
        suiteName: registries[0]?.suiteName || "e2e:liara-upload-integration",
        runId: registries[0]?.runId || "local-run",
        bucket: registries[0]?.bucket || null,
        key: null,
        namespace: registries[0]?.expectedNamespace || null,
        failureClass: "tracking-failure",
        reason: `tracking-failure-${index + 1}`,
        storageResult: "not-attempted",
        databaseResult: "not-attempted",
      }))
    : [];

  const pendingEntries: Array<Record<string, unknown>> = [];
  for (const registry of registries) {
    for (const entry of registry.entries()) {
      pendingEntries.push({
        suiteName: registry.suiteName,
        runId: registry.runId,
        bucket: registry.bucket,
        key: entry.key,
        namespace: registry.expectedNamespace,
        failureClass: "cleanup-pending",
        failureReason: "cleanup-in-progress-or-interrupted",
        storageResult: "not-attempted",
        databaseResult: "not-attempted",
      });
    }
  }
  for (const { registry, entry } of initialUnresolved) {
    pendingEntries.push({
      suiteName: registry.suiteName,
      runId: registry.runId,
      bucket: entry.bucket || registry.bucket,
      key: entry.key,
      namespace: entry.namespace || registry.expectedNamespace,
      failureClass: entry.failureClass,
      failureReason: entry.reason,
      storageResult: entry.storageResult,
      databaseResult: entry.databaseResult,
    });
  }
  for (const entry of syntheticUnresolved) {
    pendingEntries.push(entry);
  }

  const throwCleanupFailure = (): never => {
    const finalClassification = manifestOutcome.startsWith("failed")
      ? "cleanup-failed-manifest-unpersisted"
      : "cleanup-failed-recovery-required";
    throw new Error(
      `[liara-cleanup] storage cleanup FAILED — orphan risk: ${failures.join(
        " | "
      )} | storage=${storageSummary()} | db=${dbSummary()} | manifest=${manifestOutcome} | classification=${finalClassification} (process crash would also leave orphans — no guarantee claimed)`
    );
  };

  if (pendingEntries.length > 0) {
    const begin = beginRecoveryManifestAttempt({
      manifestPath: manifestTarget,
      attemptId: safeAttemptId,
      entries: pendingEntries,
    });
    if (!begin.ok) {
      manifestOutcome = `failed:${begin.reason || "unknown"}`;
      failures.push(`manifest-persist-failed:${begin.reason || "unknown"}`);
      log.warn(
        `[liara-cleanup] ORPHAN-RISK: Recovery Manifest could not be persisted (${begin.reason || "unknown"}) — no deletes attempted; registered entries retained.`
      );
      for (const registry of registries) {
        for (let index = 0; index < registry.size(); index += 1) {
          recordStats("not-attempted", "not-attempted");
        }
      }
      for (let index = 0; index < initialUnresolved.length; index += 1) {
        recordStats("not-attempted", "not-attempted");
      }
      for (let index = 0; index < syntheticUnresolved.length; index += 1) {
        recordStats("not-attempted", "not-attempted");
      }
      throwCleanupFailure();
    }
    manifestOutcome = "pending";
  }

  if (total === 0) {
    for (const { registry, entry } of initialUnresolved) {
      recordStats(entry.storageResult, entry.databaseResult);
      finalFailureEntries.push({
        suiteName: registry.suiteName,
        runId: registry.runId,
        bucket: entry.bucket || registry.bucket,
        key: entry.key,
        namespace: entry.namespace || registry.expectedNamespace,
        failureClass: entry.failureClass,
        failureReason: entry.reason,
        storageResult: entry.storageResult,
        databaseResult: entry.databaseResult,
      });
    }
    for (const entry of syntheticUnresolved) {
      recordStats(entry.storageResult, entry.databaseResult);
      finalFailureEntries.push(entry);
    }
    if (manifestOutcome === "pending") {
      const completed = completeRecoveryManifestAttempt({
        manifestPath: manifestTarget,
        attemptId: safeAttemptId,
        failureEntries: finalFailureEntries,
      });
      if (!completed.ok) {
        manifestOutcome = `failed:${completed.reason || "unknown"}`;
        failures.push(`manifest-persist-failed:${completed.reason || "unknown"}`);
        log.warn(
          `[liara-cleanup] ORPHAN-RISK: Recovery Manifest final write failed (${completed.reason || "unknown"}) — unresolved entries remain pending/retained.`
        );
      } else {
        manifestOutcome = "persisted";
      }
    }
    if (failures.length > 0) throwCleanupFailure();
    return;
  }

  const s3Info = buildClient();
  if (!s3Info) {
    const reason = `orphan-risk:liara-env-missing:${total}-registered-object(s)-not-cleaned`;
    failures.push(reason);
    log.warn(
      `[liara-cleanup] ORPHAN-RISK: LIARA env missing — ${total} registered test object(s) NOT cleaned.`
    );
    for (const registry of registries) {
      for (const entry of registry.entries()) {
        recordStats("not-attempted", "not-attempted");
        finalFailureEntries.push({
          suiteName: registry.suiteName,
          runId: registry.runId,
          bucket: registry.bucket,
          key: entry.key,
          namespace: registry.expectedNamespace,
          failureClass: "storage-config-missing",
          failureReason: reason,
          storageResult: "not-attempted",
          databaseResult: "not-attempted",
          classification: "storage-config-missing",
        });
      }
    }
  } else {
    let dbInitialized = false;
    let runLevelFailure: { failureClass: string; reason: string } | null = null;
    try {
      await connect();
      dbInitialized = true;
    } catch (error) {
      const name =
        (error && (error as { name?: string }).name) || "error";
      const reason = `orphan-risk:db-init-failed:${name}`;
      failures.push(reason);
      runLevelFailure = { failureClass: "db-init-failed", reason };
      log.warn(
        `[liara-cleanup] ORPHAN-RISK: DB connect failed — object deletes still pending; File records kept — ${name}`
      );
    }
    const filesCollection = dbInitialized ? getFilesCollection() : null;
    if (dbInitialized && !filesCollection) {
      const reason = "orphan-risk:db-unavailable";
      failures.push(reason);
      runLevelFailure = { failureClass: "db-unavailable", reason };
      log.warn(
        "[liara-cleanup] ORPHAN-RISK: DB unavailable — object cleanup aborted; registered objects NOT deleted"
      );
    }
    if (!filesCollection) {
      for (const registry of registries) {
        for (const entry of registry.entries()) {
          recordStats("not-attempted", "unknown");
          finalFailureEntries.push({
            suiteName: registry.suiteName,
            runId: registry.runId,
            bucket: registry.bucket,
            key: entry.key,
            namespace: registry.expectedNamespace,
            failureClass: runLevelFailure?.failureClass || "db-unavailable",
            failureReason: runLevelFailure?.reason || "orphan-risk:db-unavailable",
            storageResult: "not-attempted",
            databaseResult: "unknown",
            classification: runLevelFailure?.failureClass || "db-unavailable",
          });
        }
      }
    } else {
      // S3-A — ownership-proofed callbacks (inspect + single-record delete).
      const ownership = createOwnership(filesCollection);
      for (const registry of registries) {
        const expected = registry.size();
        if (expected === 0) continue;
        try {
          const summary = await cleanup({
            registry,
            s3: s3Info.client,
            bucket: s3Info.bucket,
            inspectFileRecord: ownership.inspectFileRecord,
            deleteFileRecord: ownership.deleteFileRecord,
            log,
          });
          log.log(
            `[liara-cleanup] ${registry.suiteName}: deleted=${summary.deleted} skipped=${summary.skipped} failed=${summary.failed} ambiguous=${summary.ownershipAmbiguous} dbLookupFailed=${summary.dbLookupFailed} dbDeleted=${summary.dbDeleted} dbNoRecord=${summary.dbNoRecord} dbFailed=${summary.dbFailed} retained=${summary.retained} classification=${summary.classification}`
          );
          for (const outcome of summary.outcomes || []) {
            recordStats(outcome.storageResult, outcome.databaseResult);
            if (outcome.classification !== "cleaned") {
              finalFailureEntries.push({
                suiteName: registry.suiteName,
                runId: registry.runId,
                bucket: outcome.bucket || registry.bucket || s3Info.bucket,
                key: outcome.key,
                namespace: outcome.namespace || registry.expectedNamespace,
                failureClass: outcome.classification,
                failureReason: outcome.reason || outcome.classification,
                storageResult: outcome.storageResult,
                databaseResult: outcome.databaseResult,
                classification: outcome.classification,
              });
            }
          }
          const incomplete =
            summary.total !== expected ||
            summary.deleted + summary.skipped + summary.failed !==
              summary.total;
          const retained =
            (summary.retained || 0) > 0 ||
            (summary.dbNoRecord || 0) > 0 ||
            (summary.dbFailed || 0) > 0;
          if (
            summary.failed ||
            summary.dbFailed ||
            summary.skipped ||
            summary.ownershipAmbiguous ||
            summary.dbLookupFailed ||
            incomplete ||
            retained
          ) {
            const reasons = summary.failureReasons.join(", ");
            if (incomplete) {
              failures.push(
                `cleanup-summary-incomplete:total=${summary.total},expected=${expected}${
                  reasons ? `,${reasons}` : ""
                }`
              );
            } else {
              failures.push(reasons || "cleanup-failed:unspecified");
            }
          }
        } catch (error) {
          const name =
            (error && (error as { name?: string }).name) || "error";
          failures.push(`cleanup-exception:${name}`);
          log.warn(
            `  [${registry.suiteName}] cleanup: threw (${name}) — orphan risk.`
          );
          for (const entry of registry.entries()) {
            recordStats("unknown", "unknown");
            finalFailureEntries.push({
              suiteName: registry.suiteName,
              runId: registry.runId,
              bucket: registry.bucket || s3Info.bucket,
              key: entry.key,
              namespace: registry.expectedNamespace,
              failureClass: "cleanup-exception",
              failureReason: `cleanup-exception:${name}`,
              storageResult: "unknown",
              databaseResult: "unknown",
              classification: "cleanup-exception",
            });
          }
        }
      }
    }
    try {
      await disconnect();
    } catch {
      /* already disconnected */
    }
  }

  for (const { registry, entry } of initialUnresolved) {
    recordStats(entry.storageResult, entry.databaseResult);
    finalFailureEntries.push({
      suiteName: registry.suiteName,
      runId: registry.runId,
      bucket: entry.bucket || registry.bucket,
      key: entry.key,
      namespace: entry.namespace || registry.expectedNamespace,
      failureClass: entry.failureClass,
      failureReason: entry.reason,
      storageResult: entry.storageResult,
      databaseResult: entry.databaseResult,
      classification: entry.failureClass,
    });
  }
  for (const entry of syntheticUnresolved) {
    recordStats(entry.storageResult, entry.databaseResult);
    finalFailureEntries.push(entry);
  }

  if (manifestOutcome === "pending") {
    const completed = completeRecoveryManifestAttempt({
      manifestPath: manifestTarget,
      attemptId: safeAttemptId,
      failureEntries: finalFailureEntries,
    });
    if (!completed.ok) {
      manifestOutcome = `failed:${completed.reason || "unknown"}`;
      failures.push(`manifest-persist-failed:${completed.reason || "unknown"}`);
      log.warn(
        `[liara-cleanup] ORPHAN-RISK: Recovery Manifest final write failed (${completed.reason || "unknown"}) — unresolved entries remain pending/retained.`
      );
    } else {
      manifestOutcome = "persisted";
    }
  }

  if (failures.length > 0) {
    throwCleanupFailure();
  }
}

/**
 * B2 — full afterAll cleanup lifecycle. Seals every registry's page listener
 * and awaits all pending upload-registration work before deciding cleanup,
 * then cleans all safely registered keys (even when another registration
 * failed) and throws once with both tracking and cleanup failures.
 */
export async function runLiaraE2ECleanup(
  trackers: UploadTracker[],
  deps: LiaraCleanupDeps = {}
): Promise<void> {
  const registries: UploadRegistry[] = [];
  for (const tracker of trackers) {
    try {
      await tracker.sealAndDrain();
    } catch (error) {
      const name =
        (error && (error as { name?: string }).name) || "error";
      tracker.recordFailure(`sealing-or-draining-failed:${name}`, {
        failureClass: "sealing-or-draining-failed",
        reason: `sealing-or-draining-failed:${name}`,
      });
    }
    registries.push(tracker.registry);
  }
  // Read failures only after every tracker is sealed and drained, with no
  // await between this synchronous read and passing the result to cleanup.
  const trackingFailures = trackers.flatMap((tracker) => tracker.getFailures());
  await runLiaraUploadCleanup(registries, {
    ...deps,
    trackingFailures: [...(deps.trackingFailures ?? []), ...trackingFailures],
  });
}

/**
 * Journey 18 — Rich product description (Session 69).
 *
 * - Seeds a legacy plain-text product (no descriptionRich) and asserts the
 *   storefront legacy fallback still renders the plain text.
 * - Drives the REAL admin editor (Plate) through /admin/products/new:
 *   heading, bold, bulleted list, link → saves via the real admin API →
 *   storefront renders the structured rich description (no raw HTML).
 * - Also seeds a rich product directly through the admin API to verify the
 *   public products endpoint + storefront renderer for heading/list/bold/link.
 */
test.describe("Rich product description", () => {
  let state: E2EState;
  let adminCtx: APIRequestContext;
  // Slug-safe (dashed) run prefix: the admin UI form validates slugs against
  // /^[a-z0-9]+(?:-[a-z0-9]+)*$/ (underscores rejected), even though the API
  // path tolerates them. All products created through the API below use the
  // dashed variant so the real edit form accepts them unchanged.
  const uiPrefix = () => state.prefix.replace(/_/g, "-");
  const legacySlug = "rich-legacy";
  const apiRichSlug = "rich-api-rich";
  const editorRichSlug = "rich-editor";
  const price = 1_500_000;

  test.beforeAll(async ({ playwright }) => {
    state = getState();
    adminCtx = await playwright.request.newContext({
      storageState: state.adminStatePath,
    });

    // Idempotency guard — Playwright restarts the worker after a FAILED test
    // (failure isolation), re-running this beforeAll with the same per-run
    // prefix. The seeded slugs below would then 409 (unique index) unless the
    // leftover rows are removed first. The delete is scoped to THIS spec's
    // exact slugs only — never the broad run prefix (other spec files share
    // the prefix in a full suite run and must not be touched).
    await connectDb();
    const db = mongoose.connection.db;
    if (!db) throw new Error("Not connected to MongoDB");
    await db.collection("categories").deleteOne({ slug: `${state.prefix}cat-10` });
    // Also pre-delete the UI-created slugs (editor + paste tests): on a CI
    // retry (retries=2) the worker restarts and beforeAll re-runs — a leftover
    // product from the failed attempt would 409 the retried form submit.
    await db.collection("products").deleteMany({
      slug: {
        $in: [
          `${uiPrefix()}${legacySlug}`,
          `${state.prefix}${apiRichSlug}`,
          `${uiPrefix()}rich-conflict`,
          `${uiPrefix()}${editorRichSlug}`,
          `${uiPrefix()}rich-paste`,
          `${uiPrefix()}rich-img`,
          `${uiPrefix()}rich-ext-img`,
          `${uiPrefix()}rich-preview`,
          `${uiPrefix()}rich-mainimg`,
        ],
      },
    });
    await disconnectDb();

    // Index 10 is free (1=product-search, 2=product-detail, 3=cart desktop,
    // 4=checkout, 5=coupon, 6=payment, 7=order-tracking, 8=admin-order-workflow,
    // 9=supplier-workflow, 33=cart mobile, 99=accessibility). 3 collides with
    // cart.spec (runs earlier alphabetically) in a full run → 409.
    const categoryId = await createCategory(adminCtx, state.prefix, 10);

    // Legacy plain-text product (dashed slug — the edit form must accept it).
    await createProduct(adminCtx, {
      slug: `${uiPrefix()}${legacySlug}`,
      name: `محصول متنی ${state.prefix}قدیمی`,
      categoryId,
      supplierId: state.supplierId,
      price,
      supplierPrice: 900_000,
      stock: 5,
    });

    // Rich product seeded directly through the API (heading + bold + list + link).
    const richBody = {
      name: `محصول غنی ${state.prefix}API`,
      slug: `${state.prefix}${apiRichSlug}`,
      description: "متن قدیمی (جایگزین میشود)",
      descriptionRich: [
        { type: "h2", children: [{ text: "ویژگیهای محصول" }] },
        {
          type: "p",
          children: [
            { text: "متن " },
            { text: "پررنگ", bold: true },
            { text: " و عادی" },
          ],
        },
        {
          type: "ul",
          children: [
            { type: "li", children: [{ text: "آیتم اول" }] },
            { type: "li", children: [{ text: "آیتم دوم" }] },
          ],
        },
        {
          type: "a",
          url: "https://example.com/fa",
          children: [{ text: "لینک نمونه" }],
        },
      ],
      images: [],
      category: categoryId,
      supplier: state.supplierId,
      supplierPrice: 900_000,
      price,
      stock: 5,
      hasVariants: false,
      variants: [],
      isActive: true,
    };
    const res = await adminCtx.post("/api/admin/products", { data: richBody });
    expect(res.ok()).toBeTruthy();

    // Product carrying an image URL whose host is NOT in the image allowlist
    // (the schema stores arbitrary strings; rendering must flag it). The edit
    // form must show the explicit "دامنه تصویر مجاز نیست" diagnostic instead
    // of a silent broken thumbnail.
    const unallowedImgBody = {
      name: `محصول تصویر خارجی ${state.prefix}`,
      slug: `${uiPrefix()}rich-ext-img`,
      description: "تصویر دامنه خارجی",
      images: ["https://img.test/foreign.jpg"],
      category: categoryId,
      supplier: state.supplierId,
      supplierPrice: 900_000,
      price,
      stock: 5,
      hasVariants: false,
      variants: [],
      isActive: true,
    };
    const uRes = await adminCtx.post("/api/admin/products", {
      data: unallowedImgBody,
    });
    expect(uRes.ok()).toBeTruthy();

    // Conflict-slug product for the "editor stays editable after a
    // server-side error" test — a duplicate MANUAL slug triggers the
    // deterministic 409 (autoSlug=false keeps the slug authoritative).
    await createProduct(adminCtx, {
      slug: `${uiPrefix()}rich-conflict`,
      name: `محصول تضاد ${state.prefix}اسلاگ`,
      categoryId,
      supplierId: state.supplierId,
      price,
      supplierPrice: 900_000,
      stock: 5,
    });
  });

  test("legacy plain-text product still renders with the fallback", async ({
    page,
  }) => {
    await page.goto(`/products/${uiPrefix()}${legacySlug}`);
    await expect(
      page.getByRole("heading", { name: `محصول متنی ${state.prefix}قدیمی` })
    ).toBeVisible();
    await expect(page.getByText("محصول E2E — حذف میشود")).toBeVisible();
    await expect(page.getByText(formatPrice(price)).first()).toBeVisible();
  });

  test("API-seeded rich product renders structured content on the storefront", async ({
    page,
  }) => {
    await page.goto(`/products/${state.prefix}${apiRichSlug}`);

    // Heading (h2) inside the rich description block.
    await expect(
      page.getByRole("heading", { name: "ویژگیهای محصول", level: 2 })
    ).toBeVisible();

    // Bold leaf renders as <strong>.
    const bold = page.locator("strong", { hasText: "پررنگ" });
    await expect(bold).toBeVisible();

    // Bulleted list items.
    await expect(page.locator("ul li", { hasText: "آیتم اول" })).toBeVisible();
    await expect(page.locator("ul li", { hasText: "آیتم دوم" })).toBeVisible();

    // Link renders with the safe target/rel and an http/https href.
    const link = page.getByRole("link", { name: "لینک نمونه" });
    await expect(link).toHaveAttribute("href", "https://example.com/fa");
    await expect(link).toHaveAttribute("rel", /noopener/);

    // The legacy plain-text projection must NOT be shown for rich products.
    await expect(page.getByText("متن قدیمی (جایگزین میشود)")).not.toBeVisible();
  });

  test("real editor: create a product with rich description through the admin UI", async ({
    page,
  }) => {
    // Admin UI (storageState already applied).
    await page.goto("/admin/products/new");
    await expect(
      page.getByRole("heading", { name: "افزودن محصول جدید" })
    ).toBeVisible();

    // The admin FORM validates the slug against /^[a-z0-9]+(?:-[a-z0-9]+)*$/
    // (the API path tolerates underscores; the UI form does not). Derive a
    // slug-safe dashed variant of the run prefix so cleanup-by-prefix still
    // finds this product (see helpers/db.ts cleanupByPrefix).
    const uiSlug = `${state.prefix.replace(/_/g, "-")}${editorRichSlug}`;

    // --- Basic fields ---
    await page.getByLabel("نام محصول").fill(`محصول ادیتور ${state.prefix}ادیت`);
    // Slug auto-generates from the name (Latin slug via slugify of the Latin
    // part is unreliable for Persian) — set it explicitly instead.
    await page.getByLabel("اسلاگ (لینک)").fill(uiSlug);

    // Category + supplier selects (form labels).
    await page.getByLabel("دسته‌بندی").selectOption({ index: 1 });
    await page.getByLabel("فروشنده (تأمین‌کننده)").selectOption({ index: 1 });

    // --- Rich editor interactions (Plate) ---
    const editor = page.getByLabel("توضیحات محصول");
    await expect(editor).toBeVisible();

    // Paragraph text first.
    await editor.click();
    await page.keyboard.type("مقدمه محصول");

    // New paragraph → H2 heading.
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "عنوان ۲" }).click();
    await page.keyboard.type("مشخصات اصلی");

    // New paragraph → bold text.
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "پررنگ" }).click();
    await page.keyboard.type("قیمت ویژه");
    await page.getByRole("button", { name: "پررنگ" }).click(); // un-bold
    await page.keyboard.type(" — با گارانتی");

    // New paragraph → bulleted list.
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: /لیست بولت/ }).click();
    await page.keyboard.type("ارسال سریع");
    await page.keyboard.press("Enter");
    await page.keyboard.type("پرداخت امن");

    // New paragraph → link (popover flow).
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "افزودن لینک" }).click();
    const linkInput = page.getByLabel("آدرس لینک");
    await linkInput.fill("https://example.com/shop");
    await page.getByRole("button", { name: "ثبت", exact: true }).click();

    // --- Price & stock ---
    await page.getByLabel("قیمت فروش (تومان)").fill(String(price));
    await page.getByLabel("قیمت تأمین (تومان)").fill("900000");
    await page.getByLabel("موجودی").fill("7");

    // --- Submit ---
    await page.getByRole("button", { name: "ایجاد محصول" }).click();
    await expect(page.getByText("محصول با موفقیت ایجاد شد")).toBeVisible();
    // Redirected to the admin products list.
    await expect(page).toHaveURL(/\/admin\/products$/);

    // --- Storefront rendering of the editor-created rich description ---
    await page.goto(`/products/${uiSlug}`);
    await expect(
      page.getByRole("heading", { name: `محصول ادیتور ${state.prefix}ادیت` })
    ).toBeVisible();

    // Structured renderer output (no raw HTML, no crash).
    await expect(
      page.getByRole("heading", { name: "مشخصات اصلی", level: 2 })
    ).toBeVisible();
    const bold = page.locator("strong", { hasText: "قیمت ویژه" });
    await expect(bold).toBeVisible();
    await expect(page.getByText("— با گارانتی")).toBeVisible();
    await expect(page.locator("ul li", { hasText: "ارسال سریع" })).toBeVisible();
    await expect(page.locator("ul li", { hasText: "پرداخت امن" })).toBeVisible();
    await expect(
      page.getByRole("link", { name: "https://example.com/shop" })
    ).toHaveAttribute("href", "https://example.com/shop");

    // --- Edit round-trip: reopen in the admin UI, rich structure restored ---
    // Session 69 QA catch — defaultValues used to DROP descriptionRich, so the
    // editor mounted empty and any save wiped the rich structure. The edit page
    // must restore the full tree (H2, list items, link) and survive an edit.
    const listRes = await adminCtx.get(
      `/api/admin/products?search=${encodeURIComponent(uiSlug)}`
    );
    expect(listRes.ok()).toBeTruthy();
    const pid = ((await listRes.json()) as { data: { _id: string }[] }).data[0]
      ._id;

    await page.goto(`/admin/products/${pid}/edit`);
    await expect(
      page.getByRole("heading", { name: "ویرایش محصول" })
    ).toBeVisible();
    const restoredEditor = page.getByLabel("توضیحات محصول");
    await expect(restoredEditor).toBeVisible();
    // The complete rich structure must be back inside the editor.
    await expect(restoredEditor).toContainText("مقدمه محصول");
    await expect(restoredEditor).toContainText("مشخصات اصلی");
    await expect(restoredEditor).toContainText("ارسال سریع");
    await expect(restoredEditor).toContainText("پرداخت امن");

    // Append a paragraph and save.
    await restoredEditor.click();
    await page.keyboard.press("Control+End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("توضیح ویرایش‌شده");
    await page.getByRole("button", { name: "ذخیره تغییرات" }).click();
    await expect(page.getByText("محصول با موفقیت ویرایش شد")).toBeVisible();
    await expect(page).toHaveURL(/\/admin\/products$/);

    // The edit persisted on the storefront (structured renderer).
    await page.goto(`/products/${uiSlug}`);
    await expect(page.getByText("توضیح ویرایش‌شده")).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "مشخصات اصلی", level: 2 })
    ).toBeVisible();
  });

  test("pasted HTML link survives the full flow (deserializer target)", async ({
    page,
  }) => {
    // Session regression — pasting an <a> from another site produced a Slate
    // node with `target: "_blank"` (the @platejs/link deserializer emits it
    // on EVERY pasted link). The server allowlist used to reject the unknown
    // key, so the save 400'd. The pasted node must now be accepted and the
    // storefront must render it as a safe anchor.
    const uiSlug = `${uiPrefix()}rich-paste`;
    await page.goto("/admin/products/new");
    await expect(
      page.getByRole("heading", { name: "افزودن محصول جدید" })
    ).toBeVisible();

    await page
      .getByLabel("نام محصول")
      .fill(`محصول چسبانی ${state.prefix}لینک`);
    await page.getByLabel("اسلاگ (لینک)").fill(uiSlug);
    await page.getByLabel("دسته‌بندی").selectOption({ index: 1 });
    await page.getByLabel("فروشنده (تأمین‌کننده)").selectOption({ index: 1 });

    const editor = page.getByLabel("توضیحات محصول");
    await expect(editor).toBeVisible();
    await editor.click();
    await page.keyboard.type("مقدمه ");

    // Paste real HTML containing an <a> — Plate's LinkPlugin deserializer
    // turns it into a Slate node carrying `target: "_blank"`. Use the REAL
    // browser clipboard (HTML + plain) + Ctrl+V — a faithful reproduction of
    // a user pasting from another site (synthetic ClipboardEvents do not
    // reach Plate's deserializer).
    await page.context().grantPermissions(
      ["clipboard-read", "clipboard-write"],
      { origin: "http://localhost:3000" }
    );
    await page.evaluate(async () => {
      const html =
        '<a href="https://example.com/pasted">لینک چسبانده‌شده</a>';
      const plain = "لینک چسبانده‌شده";
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/html": new Blob([html], { type: "text/html" }),
          "text/plain": new Blob([plain], { type: "text/plain" }),
        }),
      ]);
    });
    await page.keyboard.press("Control+V");
    await expect(editor).toContainText("لینک چسبانده‌شده");

    await page.getByLabel("قیمت فروش (تومان)").fill(String(price));
    await page.getByLabel("قیمت تأمین (تومان)").fill("900000");
    await page.getByLabel("موجودی").fill("7");

    await page.getByRole("button", { name: "ایجاد محصول" }).click();
    await expect(page.getByText("محصول با موفقیت ایجاد شد")).toBeVisible();

    // The stored tree must contain the deserializer shape (url + target).
    const listRes = await adminCtx.get(
      `/api/admin/products?search=${encodeURIComponent(uiSlug)}`
    );
    expect(listRes.ok()).toBeTruthy();
    const product = (
      (await listRes.json()) as {
        data: {
          _id: string;
          descriptionRich?: { type?: string; url?: string; target?: string }[];
        }[];
      }
    ).data[0];
    // Inline links nest inside their paragraph — search the tree recursively.
    const findNode = (
      nodes: { type?: string; url?: string; target?: string; children?: unknown[] }[] | undefined,
      t: string
    ): { type?: string; url?: string; target?: string } | undefined => {
      for (const n of nodes || []) {
        if (n.type === t) return n;
        const found = findNode((n.children || []) as { type?: string }[], t);
        if (found) return found;
      }
      return undefined;
    };
    const aNode = findNode(product.descriptionRich, "a");
    expect(aNode).toBeTruthy();
    expect(aNode?.url).toBe("https://example.com/pasted");
    expect(aNode?.target).toBe("_blank");

    // Storefront renders it as a safe external anchor.
    await page.goto(`/products/${uiSlug}`);
    const link = page.getByRole("link", { name: "لینک چسبانده‌شده" });
    await expect(link).toHaveAttribute("href", "https://example.com/pasted");
    await expect(link).toHaveAttribute("rel", /noopener/);
  });
  test.describe("Liara upload integration", () => {
    // Phase S3 — direct Playwright runs must not execute real-Storage tests
    // without the exact runtime opt-in (evaluated by the test itself).
    test.skip(
      !REAL_STORAGE_ENABLED,
      "SKIP (gated) — real-Storage E2E requires REGRESSION_REAL_STORAGE=1"
    );

    // Phase S3 — per-run registries/trackers. workers:1/fullyParallel:false
    // keeps tests sequential in one worker; each test owns its own registry,
    // tracker and page-scoped response listener. The describe-level array
    // collects trackers for afterAll.
    const uploadTrackers: UploadTracker[] = [];

    const newRegistry = (): UploadTracker => {
      const registry = createRunRegistry({
        suiteName: "e2e:liara-upload-integration",
        runId: state.prefix,
        endpoint: process.env.LIARA_ENDPOINT,
        bucket: process.env.LIARA_BUCKET_NAME,
        expectedNamespace: UPLOAD_NAMESPACE,
        appUrl: APP_ORIGIN,
      });
      const tracker = createUploadTracker(registry);
      uploadTrackers.push(tracker);
      return tracker;
    };

    test.afterAll(async () => {
      // B2 — throwing from afterAll makes cleanup failure visible without
      // replacing an earlier primary test error (Playwright appends hook
      // errors to the current test's errors list; see helper comment).
      await runLiaraE2ECleanup(uploadTrackers);
    });

    test("editor: upload an image via the toolbar and store the img node", async ({
      page,
    }) => {
      // Phase S3 — correlation: this listener sees only requests made during
      // THIS test; only its own 201 /api/upload responses are registered.
      const uploadTracker = newRegistry();
      trackUploadResponses(page, uploadTracker);
      const uiSlug = `${uiPrefix()}rich-img`;
      await page.goto("/admin/products/new");
      await expect(
        page.getByRole("heading", { name: "افزودن محصول جدید" })
      ).toBeVisible();

      await page
        .getByLabel("نام محصول")
        .fill(`محصول تصویری ${state.prefix}ادیتور`);
      await page.getByLabel("اسلاگ (لینک)").fill(uiSlug);
      await page.getByLabel("دسته‌بندی").selectOption({ index: 1 });
      await page.getByLabel("فروشنده (تأمین‌کننده)").selectOption({ index: 1 });

      const editor = page.getByLabel("توضیحات محصول");
      await expect(editor).toBeVisible();
      await editor.click();
      await page.keyboard.type("مقدمه ");

      // Real upload through the editor's hidden file input (what the toolbar
      // button opens). The success TOAST is not the proof — the visible
      // in-editor thumbnail and the stored node are. Scope via the toolbar
      // button's parent (the toolbar div) — `div:has(...)` also matches every
      // ancestor div of the button (strict-mode violation).
      const fileInput = page
        .locator('button[aria-label="افزودن تصویر"]')
        .locator("..")
        .locator('input[type="file"]');
      await fileInput.setInputFiles({
        name: "editor-1x1.png",
        mimeType: "image/png",
        buffer: Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
          "base64"
        ),
      });
      await expect(page.getByText("تصویر به توضیحات اضافه شد")).toBeVisible();
      await expect(editor.locator("img")).toBeVisible();

      await page.getByLabel("قیمت فروش (تومان)").fill(String(price));
      await page.getByLabel("قیمت تأمین (تومان)").fill("900000");
      await page.getByLabel("موجودی").fill("7");
      await page.getByRole("button", { name: "ایجاد محصول" }).click();
      await expect(page.getByText("محصول با موفقیت ایجاد شد")).toBeVisible();

      // The stored tree must actually contain the img node (allowlisted host).
      const listRes = await adminCtx.get(
        `/api/admin/products?search=${encodeURIComponent(uiSlug)}`
      );
      expect(listRes.ok()).toBeTruthy();
      const product = (
        (await listRes.json()) as {
          data: {
            descriptionRich?: { type?: string; url?: string; children?: unknown[] }[];
          }[];
        }
      ).data[0];
      const findNode = (
        nodes?: { type?: string; url?: string; children?: unknown[] }[]
      ): { type?: string; url?: string } | undefined => {
        for (const n of nodes || []) {
          if (n.type === "img") return n;
          const found = findNode((n.children || []) as never);
          if (found) return found;
        }
        return undefined;
      };
      const imgNode = findNode(product.descriptionRich);
      expect(imgNode).toBeTruthy();
      expect(imgNode?.url).toMatch(UPLOAD_URL_PREFIX_RE);

      // Storefront renders the description image.
      await page.goto(`/products/${uiSlug}`);
      await expect(
        page.locator(UPLOAD_SRC_ATTRIBUTE_PREFIX)
      ).toBeVisible();
    });

    test("main image upload: thumbnail + badge, persists after save, flags unallowed hosts", async ({
      page,
    }) => {
      // Phase S3 — correlation: same per-test listener/registry contract.
      const uploadTracker = newRegistry();
      trackUploadResponses(page, uploadTracker);
      // Issue 3 (main product image) — a success toast is NOT proof: the
      // rendered thumbnail + «آپلود شد» badge, the persisted images array, and
      // the reopened edit form's thumbnail prove the chain. The seeded
      // foreign-host product must show the explicit «دامنه تصویر مجاز نیست»
      // diagnostic in the edit form.
      const uiSlug = `${uiPrefix()}rich-mainimg`;
      await page.goto("/admin/products/new");
      await expect(
        page.getByRole("heading", { name: "افزودن محصول جدید" })
      ).toBeVisible();

      await page
        .getByLabel("نام محصول")
        .fill(`محصول تصویر اصلی ${state.prefix}`);
      await page.getByLabel("اسلاگ (لینک)").fill(uiSlug);
      await page.getByLabel("دسته‌بندی").selectOption({ index: 1 });
      await page.getByLabel("فروشنده (تأمین‌کننده)").selectOption({ index: 1 });
      await page.getByLabel("قیمت فروش (تومان)").fill(String(price));
      await page.getByLabel("قیمت تأمین (تومان)").fill("900000");
      await page.getByLabel("موجودی").fill("7");

      // The FileUpload hidden input — scoped via the drop-zone container (the
      // editor's own hidden file input lives in a different card, so a bare
      // input[type=file] selector would be ambiguous).
      const fileInput = page
        .locator('div.space-y-3')
        .filter({ hasText: "فایل را اینجا رها کنید یا کلیک کنید" })
        .locator('input[type="file"]');
      await fileInput.setInputFiles({
        name: "main-1x1.png",
        mimeType: "image/png",
        buffer: Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
          "base64"
        ),
      });

      // Uploaded + rendered: real thumbnail with the allowlisted host AND the
      // «آپلود شد» badge — not just a toast.
      const thumbnail = page.locator(UPLOAD_SRC_ATTRIBUTE_PREFIX);
      await expect(thumbnail).toBeVisible();
      await expect(page.getByText("آپلود شد").first()).toBeVisible();

      await page.getByRole("button", { name: "ایجاد محصول" }).click();
      await expect(page.getByText("محصول با موفقیت ایجاد شد")).toBeVisible();

      // Persisted images array contains the uploaded URL.
      const listRes = await adminCtx.get(
        `/api/admin/products?search=${encodeURIComponent(uiSlug)}`
      );
      expect(listRes.ok()).toBeTruthy();
      const product = (
        (await listRes.json()) as {
          data: { _id: string; images: string[] }[];
        }
      ).data[0];
      expect(product.images.length).toBe(1);
      expect(product.images[0]).toMatch(UPLOAD_URL_PREFIX_RE);

      // Reopened edit form still renders the thumbnail.
      await page.goto(`/admin/products/${product._id}/edit`);
      await expect(
        page.getByRole("heading", { name: "ویرایش محصول" })
      ).toBeVisible();
      await expect(thumbnail).toBeVisible();

      // Unallowed-host product → explicit diagnostic in the edit form.
      const extRes = await adminCtx.get(
        `/api/admin/products?search=${encodeURIComponent(
          `${uiPrefix()}rich-ext-img`
        )}`
      );
      expect(extRes.ok()).toBeTruthy();
      const extProduct = (
        (await extRes.json()) as { data: { _id: string }[] }
      ).data[0];
      await page.goto(`/admin/products/${extProduct._id}/edit`);
      await expect(
        page.getByTestId("upload-image-domain-rejected")
      ).toBeVisible();
      await expect(
        page.getByText("دامنه تصویر مجاز نیست").first()
      ).toBeVisible();
    });
  });

  test("preview toggle renders the storefront-equivalent description", async ({
    page,
  }) => {
    // Issue 3 (description preview) — the پیشنمایش tab must render the SAME
    // closed-set structured output as the storefront (ProductDescription)
    // from the CURRENT unsaved state, and toggling back to ویرایش must not
    // lose any typed content (editor remounts with the live value).
    await page.goto("/admin/products/new");
    await expect(
      page.getByRole("heading", { name: "افزودن محصول جدید" })
    ).toBeVisible();

    await page
      .getByLabel("نام محصول")
      .fill(`محصول پیشنمایش ${state.prefix}`);
    await page.getByLabel("اسلاگ (لینک)").fill(`${uiPrefix()}rich-preview`);
    await page.getByLabel("دسته‌بندی").selectOption({ index: 1 });
    await page.getByLabel("فروشنده (تأمین‌کننده)").selectOption({ index: 1 });

    const editor = page.getByLabel("توضیحات محصول");
    await expect(editor).toBeVisible();
    await editor.click();
    await page.keyboard.type("مقدمه پیشنمایش");
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "عنوان ۲" }).click();
    await page.keyboard.type("مشخصات پیشنمایش");
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "پررنگ" }).click();
    await page.keyboard.type("متن پررنگ پیشنمایش");
    await page.getByRole("button", { name: "پررنگ" }).click();

    // Switch to preview — structured output, no raw HTML.
    await page.getByRole("button", { name: "پیشنمایش" }).click();
    const preview = page.getByTestId("description-preview");
    await expect(preview).toBeVisible();
    await expect(
      preview.getByRole("heading", { name: "مشخصات پیشنمایش", level: 2 })
    ).toBeVisible();
    await expect(preview.locator("strong", { hasText: "متن پررنگ پیشنمایش" })).toBeVisible();
    await expect(preview.getByText("مقدمه پیشنمایش")).toBeVisible();
    // Editor must NOT be present in preview mode.
    await expect(editor).not.toBeVisible();

    // Toggle back — nothing typed is lost (live state remount).
    await page.getByRole("button", { name: "ویرایش" }).click();
    await expect(editor).toBeVisible();
    await expect(editor).toContainText("مقدمه پیشنمایش");
    await expect(editor).toContainText("مشخصات پیشنمایش");
  });



  test("editor stays editable (Backspace) after a server-side submit error", async ({
    page,
  }) => {
    // Issue-2 regression — after a SERVER-side error (slug 409) the form's
    // isSubmitting toggles, which used to flip the Plate editor's readOnly
    // and drop its internal selection — dead-locking Backspace/Delete. The
    // editor must remain fully editable after the error.
    const conflictSlug = `${uiPrefix()}rich-conflict`;
    await page.goto("/admin/products/new");
    await expect(
      page.getByRole("heading", { name: "افزودن محصول جدید" })
    ).toBeVisible();

    await page
      .getByLabel("نام محصول")
      .fill(`محصول ادیتور ${state.prefix}خطا`);
    // Manual slug → dirty → autoSlug=false → the server keeps it authoritative
    // and the duplicate returns the deterministic 409.
    await page.getByLabel("اسلاگ (لینک)").fill(conflictSlug);

    const editor = page.getByLabel("توضیحات محصول");
    await expect(editor).toBeVisible();
    await editor.click();
    await page.keyboard.type("متن قابل حذف");

    await page.getByLabel("دسته‌بندی").selectOption({ index: 1 });
    await page.getByLabel("فروشنده (تأمین‌کننده)").selectOption({ index: 1 });
    await page.getByLabel("قیمت فروش (تومان)").fill(String(price));
    await page.getByLabel("قیمت تأمین (تومان)").fill("900000");
    await page.getByLabel("موجودی").fill("7");

    await page.getByRole("button", { name: "ایجاد محصول" }).click();
    // Server-side 409 → error toast; the form must stay on the page.
    await expect(
      page.getByText("محصولی با این اسلاگ قبلاً وجود دارد")
    ).toBeVisible();
    await expect(page).toHaveURL(/\/admin\/products\/new$/);

    // Editor still holds its content and remains fully editable: put the
    // caret at the end and delete — the text must shorten.
    await expect(editor).toContainText("متن قابل حذف");
    await editor.click();
    await page.keyboard.press("End");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Backspace");
    await expect(editor).not.toContainText("حذف");
    await expect(editor).toContainText("متن قابل");
  });

  test("legacy edit: saving without touching the editor preserves plain text", async ({
    page,
  }) => {    // Session 69 QA — a legacy product (description only) opened in the edit
    // form must survive a save untouched: no descriptionRich is introduced and
    // the plain-text description is preserved byte-for-byte.
    const res = await adminCtx.get(
      `/api/admin/products?search=${encodeURIComponent(
        `${uiPrefix()}${legacySlug}`
      )}`
    );
    expect(res.ok()).toBeTruthy();
    const pid = ((await res.json()) as { data: { _id: string }[] }).data[0]
      ._id;

    await page.goto(`/admin/products/${pid}/edit`);
    await expect(
      page.getByRole("heading", { name: "ویرایش محصول" })
    ).toBeVisible();
    const editor = page.getByLabel("توضیحات محصول");
    await expect(editor).toBeVisible();
    // Legacy product → editor must be empty (no rich tree to restore).
    await expect(editor).not.toContainText("محصول E2E");

    await page.getByRole("button", { name: "ذخیره تغییرات" }).click();
    await expect(page.getByText("محصول با موفقیت ویرایش شد")).toBeVisible();

    const after = await adminCtx.get(`/api/admin/products?id=${pid}`);
    expect(after.ok()).toBeTruthy();
    const product = (await after.json()) as {
      description: string;
      descriptionRich?: unknown;
    };
    // Byte-preserved plain text (fixture seed is "محصول E2E — حذف میشود"
    // with a ZWNJ — assert on the stable fragments, not exact bytes).
    expect(product.description).toContain("محصول E2E");
    expect(product.description).toContain("حذف");
    expect(product.descriptionRich).toBeUndefined();
  });
});
