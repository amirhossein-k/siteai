"use strict";

/**
 * Phase S3 â€” regression-only storage cleanup helper (owner-approved Option B).
 *
 * WHY THIS EXISTS
 * ---------------
 * Since Phase 2L, `DELETE /api/upload` is Mark-only: it can never remove an
 * object from Storage. The real-Storage regression suites therefore leak test
 * objects into the bucket on every run (S1 finding F-1). This helper lets the
 * TEST scripts clean up directly with S3 `DeleteObject` under a strict
 * exact-key ownership contract. It is deliberately script-side ONLY:
 *
 *   - NO application code uses this module (S1/D4/Mark-only are untouched;
 *     `src/app/api/upload/route.ts`, `src/lib/upload.ts`,
 *     `src/lib/file-reference-scan.ts`, `src/models/File.js` must never
 *     import it).
 *   - Precedent: `discardObject` (fresh same-request object) and the direct
 *     exact-key `DeleteObject` in `scripts/verify-image-public-access.js`.
 *
 * EXACT-KEY OWNERSHIP CONTRACT
 * ----------------------------
 * A key is only ever deleted when ALL of the following are provable:
 *   1. the same test run issued the multipart upload request;
 *   2. that request received a 201 response;
 *   3. the response body is structurally valid (success + url + key);
 *   4. the key belongs to the expected regression namespace and the URL
 *      belongs to the configured regression endpoint/bucket;
 *   5. the key passed the structural safety gate (no traversal, no URL,
 *      no absolute path, no unexpected characters â€” see SAFE_TEST_KEY_CHARS);
 *   6. the key was registered in THIS run's registry.
 *
 * Anything else â†’ the key is never registered, never deleted, and the
 * situation is surfaced as an explicit orphan risk (fail-closed).
 *
 * ORDERING (S3-A): record ownership is proven BEFORE any physical deletion;
 * when ownership is ambiguous or the DB lookup fails, NOTHING is deleted.
 *
 * HYGIENE
 * -------
 * Log lines contain suite name, counts and error names only â€” never full
 * keys, URLs, credentials or raw S3 errors.
 */

/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS script helper; the repo's verify scripts are CommonJS by convention. */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { DeleteObjectCommand, S3Client } = require("@aws-sdk/client-s3");

/**
 * Fail-closed charset for cleanup-eligible keys. Mirrors the 2L-E D-1 gate
 * (`PROVABLY_RAW_KEY_CHARS` in src/lib/file-reference-scan.ts): the app's
 * `buildStorageKey` can only emit [A-Za-z0-9._/-] (namespace / date segments /
 * SAFE_RANDOM / safeBaseName / SAFE_EXT). Anything outside this set is never
 * deleted â€” it is skipped and reported as an orphan risk instead.
 */
const SAFE_TEST_KEY_CHARS = /^[A-Za-z0-9._/-]+$/;
const MAX_KEY_LENGTH = 512;
const RECOVERY_MANIFEST_VERSION = 1;
const DEFAULT_RECOVERY_MANIFEST_PATH = path.resolve(
  process.cwd(),
  "tests/e2e/.cleanup-recovery/manifest.json"
);
const STORAGE_RESULTS = new Set([
  "deleted",
  "failed",
  "skipped",
  "not-attempted",
  "unknown",
]);
const DATABASE_RESULTS = new Set([
  "deleted",
  "none",
  "failed",
  "not-attempted",
  "unknown",
]);

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Safe, single-line token for logs/manifest â€” never a URL or raw payload. */
function safeFailureToken(value, fallback = "unknown") {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (trimmed.length === 0) return fallback;
  // Defensive: never persist URLs, query strings, auth headers or credential
  // markers even if a caller passes a raw message into a manifest field.
  if (
    /:\/\/|[?=@%]|\bBearer\b|authorization|x-amz|token|secret|password|credential|signed/i.test(
      trimmed
    )
  ) {
    return fallback;
  }
  const cleaned = trimmed
    .replace(/[^A-Za-z0-9._:-]/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 160);
  return cleaned.length > 0 ? cleaned : fallback;
}

function safeNamespaceLabel(value) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 160 ||
    value.includes("..") ||
    value.includes("://") ||
    !SAFE_TEST_KEY_CHARS.test(value)
  ) {
    return "unknown-namespace";
  }
  return value;
}

function safeBucketLabel(bucket) {
  if (typeof bucket !== "string") return null;
  const trimmed = bucket.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 255 ||
    trimmed.includes("://") ||
    /[\s\\"'`?&=]/.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function expectedVisibilityForNamespace(namespace) {
  if (namespace === "private/documents") return "private";
  if (
    namespace === "public/images" ||
    namespace === "public/cms" ||
    (typeof namespace === "string" && namespace.startsWith("public/"))
  ) {
    return "public";
  }
  return null;
}

function parseAppOrigin(appUrl) {
  if (typeof appUrl !== "string" || appUrl.length === 0) return null;
  try {
    const url = new URL(appUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Structural safety gate for a cleanup-eligible key.
 * Returns { ok: true } or { ok: false, reason } â€” never throws.
 */
function isSafeTestObjectKey(key, expectedNamespace) {
  if (
    typeof expectedNamespace !== "string" ||
    expectedNamespace.length === 0
  ) {
    return { ok: false, reason: "namespace-config-missing" };
  }
  if (typeof key !== "string" || key.length === 0 || key.length > MAX_KEY_LENGTH) {
    return { ok: false, reason: "key-shape-invalid" };
  }
  if (!key.startsWith(`${expectedNamespace}/`)) {
    return { ok: false, reason: "key-outside-expected-namespace" };
  }
  if (
    key.startsWith("/") ||
    key.includes("\\") ||
    key.includes("//") ||
    key.includes("..") ||
    key.includes("://") ||
    key.includes("%")
  ) {
    return { ok: false, reason: "unsafe-key-shape" };
  }
  if (!SAFE_TEST_KEY_CHARS.test(key)) {
    return { ok: false, reason: "unsafe-key-charset" };
  }
  const segments = key.split("/");
  if (segments.some((s) => s === "" || s === ".")) {
    return { ok: false, reason: "unsafe-key-shape" };
  }
  return { ok: true };
}

/**
 * Validate a 201 upload response against the expected regression storage
 * configuration. Returns { ok, key, url } or { ok: false, reason }.
 * `response` is { status, data } â€” the parsed body of the upload call THIS
 * run made. Never extracts keys from DBs, products, DOM or URLs alone.
 */
function validateUpload201Response(response, config) {
  const { endpoint, bucket, expectedNamespace, appUrl } = config || {};
  if (!response || typeof response !== "object") {
    return { ok: false, reason: "response-missing" };
  }
  if (response.status !== 201) {
    return { ok: false, reason: "not-a-201-response" };
  }
  const data = response.data;
  if (
    !isPlainObject(data) ||
    data.success !== true ||
    typeof data.key !== "string" ||
    typeof data.url !== "string" ||
    data.key.length === 0 ||
    data.url.length === 0
  ) {
    return { ok: false, reason: "response-structure-invalid" };
  }
  const keyCheck = isSafeTestObjectKey(data.key, expectedNamespace);
  if (!keyCheck.ok) {
    return { ok: false, reason: keyCheck.reason };
  }
  if (
    typeof endpoint !== "string" ||
    endpoint.length === 0 ||
    typeof bucket !== "string" ||
    bucket.length === 0
  ) {
    return { ok: false, reason: "storage-config-missing" };
  }
  const expectedVisibility = expectedVisibilityForNamespace(expectedNamespace);
  if (!expectedVisibility) {
    return { ok: false, reason: "namespace-visibility-unmapped" };
  }
  if (data.visibility !== expectedVisibility) {
    return { ok: false, reason: "visibility-mismatch" };
  }
  const encodedKey = data.key
    .split("/")
    .map(encodeURIComponent)
    .join("/");
  if (expectedVisibility === "public") {
    const appOrigin = parseAppOrigin(appUrl);
    if (!appOrigin) {
      return { ok: false, reason: "app-origin-config-missing" };
    }
    let delivery;
    try {
      delivery = new URL(data.url);
    } catch {
      return { ok: false, reason: "url-not-app-mediated" };
    }
    if (delivery.username || delivery.password || delivery.search || delivery.hash) {
      return { ok: false, reason: "url-has-extra-components" };
    }
    if (delivery.origin !== appOrigin) {
      return { ok: false, reason: "url-outside-expected-app-origin" };
    }
    if (delivery.pathname !== `/${encodedKey}`) {
      return { ok: false, reason: "url-key-mismatch" };
    }
  } else {
    const expectedPrivateUrl = `/api/files/${encodedKey}`;
    if (data.url !== expectedPrivateUrl) {
      return { ok: false, reason: "private-url-key-mismatch" };
    }
  }
  return { ok: true, key: data.key, url: data.url };
}

/**
 * Per-run registry. One instance per suite/run â€” never shared across runs.
 * Only keys accepted by `registerUploadResponse` (full ownership contract
 * above) are held; `cleanupRunRegistry` consumes and clears it.
 */
function createRunRegistry(config) {
  const { suiteName, endpoint, bucket, expectedNamespace, appUrl, runId } =
    config || {};
  const entriesByKey = new Map();
  const unresolvedFailures = [];

  return {
    suiteName: suiteName || "unknown-suite",
    runId: safeFailureToken(runId, "local-run"),
    endpoint: endpoint || null,
    bucket: bucket || null,
    expectedNamespace: expectedNamespace || null,
    appUrl: appUrl || null,

    /**
     * Register a key from a successful 201 upload response of THIS run.
     * The key is the actual Storage object key from the response body; the
     * delivery URL is validated separately and never parsed for the key.
     * Returns { ok: true, key, duplicate? } or { ok: false, reason }.
     * A `false` result MUST be surfaced by the caller as an orphan risk.
     */
    registerUploadResponse({ response } = {}) {
      const verdict = validateUpload201Response(response, {
        endpoint: this.endpoint,
        bucket: this.bucket,
        expectedNamespace: this.expectedNamespace,
        appUrl: this.appUrl,
      });
      if (!verdict.ok) {
        const data = isPlainObject(response) && isPlainObject(response.data)
          ? response.data
          : null;
        this.recordRecoveryFailure({
          failureClass: "registration-failed",
          reason: verdict.reason,
          key: data && typeof data.key === "string" ? data.key : null,
        });
        return verdict;
      }
      if (entriesByKey.has(verdict.key)) {
        // Duplicate registration of the same key is idempotent â€” the registry
        // keeps exactly one entry; cleanup stays a single delete per key.
        return { ok: true, key: verdict.key, duplicate: true };
      }
      entriesByKey.set(verdict.key, {
        key: verdict.key,
        url: verdict.url,
        registeredAt: new Date().toISOString(),
      });
      return { ok: true, key: verdict.key };
    },

    /**
     * Record an unresolved registration/tracking/sealing failure for the
     * restricted Recovery Manifest. Only a safe expected-namespace key is
     * ever retained as the key; unsafe candidates become key: null.
     */
    recordRecoveryFailure(failure = {}) {
      const keyCheck =
        typeof failure.key === "string"
          ? isSafeTestObjectKey(failure.key, this.expectedNamespace)
          : { ok: false };
      const entry = {
        suiteName: this.suiteName,
        runId: this.runId,
        bucket: this.bucket,
        key: keyCheck.ok ? failure.key : null,
        namespace: this.expectedNamespace,
        failureClass: safeFailureToken(failure.failureClass, "cleanup-failed"),
        reason: safeFailureToken(failure.reason, "unknown"),
        storageResult: STORAGE_RESULTS.has(failure.storageResult)
          ? failure.storageResult
          : "not-attempted",
        databaseResult: DATABASE_RESULTS.has(failure.databaseResult)
          ? failure.databaseResult
          : "not-attempted",
        recordedAt: new Date().toISOString(),
      };
      unresolvedFailures.push(entry);
      return { ...entry };
    },

    entries() {
      return Array.from(entriesByKey.values());
    },
    unresolvedEntries() {
      return unresolvedFailures.map((entry) => ({ ...entry }));
    },
    size() {
      return entriesByKey.size;
    },
    removeEntry(key) {
      return entriesByKey.delete(key);
    },
    /** Explicit disposal only â€” cleanup failures are retained, not cleared. */
    clear() {
      entriesByKey.clear();
      unresolvedFailures.length = 0;
    },
  };
}

/**
 * Build the S3 client from the regression environment (same env names the
 * workflow already provides). Returns null (fail-closed) when configuration
 * is missing â€” callers must treat null as "cannot clean â†’ orphan risk".
 */
function buildS3Client(env = process.env) {
  const endpoint = env.LIARA_ENDPOINT;
  const bucket = env.LIARA_BUCKET_NAME;
  const accessKeyId = env.LIARA_ACCESS_KEY;
  const secretAccessKey = env.LIARA_SECRET_KEY;
  const region = env.LIARA_REGION;
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
  return {
    endpoint,
    bucket,
    region: region || "us-east-1",
    client: new S3Client({
      region: region || "us-east-1",
      endpoint,
      credentials: { accessKeyId, secretAccessKey },
      forcePathStyle: true,
    }),
  };
}

/**
 * Restricted durable Recovery Manifest helpers.
 *
 * Default location: tests/e2e/.cleanup-recovery/manifest.json (gitignored,
 * outside public/ and outside Playwright test-results/playwright-report).
 * The manifest never stores URLs, query strings, credentials or raw errors.
 */
function resolveRecoveryManifestPath(env = process.env) {
  const override =
    env && typeof env.STORAGE_CLEANUP_RECOVERY_MANIFEST === "string"
      ? env.STORAGE_CLEANUP_RECOVERY_MANIFEST.trim()
      : "";
  return override ? path.resolve(override) : DEFAULT_RECOVERY_MANIFEST_PATH;
}

function sanitizeManifestEntry(entry) {
  if (!isPlainObject(entry)) return null;
  const namespace = safeNamespaceLabel(entry.namespace);
  const keyCheck =
    typeof entry.key === "string"
      ? isSafeTestObjectKey(entry.key, entry.namespace)
      : { ok: false };
  const recordedAt =
    typeof entry.recordedAt === "string" && !Number.isNaN(Date.parse(entry.recordedAt))
      ? entry.recordedAt
      : new Date().toISOString();
  return {
    suiteName: safeFailureToken(entry.suiteName, "unknown-suite"),
    runId: safeFailureToken(entry.runId, "local-run"),
    bucket: safeBucketLabel(entry.bucket),
    key: keyCheck.ok ? entry.key : null,
    namespace,
    failureClass: safeFailureToken(entry.failureClass, "cleanup-failed"),
    failureReason: safeFailureToken(entry.failureReason, "unknown"),
    storageResult: STORAGE_RESULTS.has(entry.storageResult)
      ? entry.storageResult
      : "unknown",
    databaseResult: DATABASE_RESULTS.has(entry.databaseResult)
      ? entry.databaseResult
      : "unknown",
    state: entry.state === "cleanup-pending" ? "cleanup-pending" : "unresolved",
    attemptId: safeFailureToken(entry.attemptId, "unknown-attempt"),
    recordedAt,
  };
}

function isValidManifestEntry(entry) {
  return (
    isPlainObject(entry) &&
    typeof entry.suiteName === "string" &&
    typeof entry.runId === "string" &&
    (entry.bucket === null || typeof entry.bucket === "string") &&
    (entry.key === null || typeof entry.key === "string") &&
    typeof entry.namespace === "string" &&
    typeof entry.failureClass === "string" &&
    entry.failureClass.length > 0 &&
    typeof entry.failureReason === "string" &&
    typeof entry.storageResult === "string" &&
    typeof entry.databaseResult === "string" &&
    typeof entry.state === "string" &&
    typeof entry.attemptId === "string" &&
    typeof entry.recordedAt === "string"
  );
}

function readRecoveryManifest(manifestPath) {
  const target = manifestPath || resolveRecoveryManifestPath(process.env);
  let raw;
  try {
    raw = fs.readFileSync(target, "utf8");
  } catch (error) {
    if (error && (error.code === "ENOENT")) {
      return { ok: true, entries: [] };
    }
    return { ok: false, reason: "manifest-read-failed" };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "manifest-corrupt" };
  }
  if (
    !isPlainObject(parsed) ||
    parsed.version !== RECOVERY_MANIFEST_VERSION ||
    !Array.isArray(parsed.entries) ||
    !parsed.entries.every(isValidManifestEntry)
  ) {
    return { ok: false, reason: "manifest-corrupt" };
  }
  return { ok: true, entries: parsed.entries };
}

const MANIFEST_LOCK_RETRIES = 40;
const MANIFEST_LOCK_WAIT_MS = 25;
const lockWait = new Int32Array(new SharedArrayBuffer(4));

// A persistent exclusive lock is deliberately not reaped by age: an owner
// may be paused rather than dead. An orphaned lock requires operator review.
function withRecoveryManifestLock(manifestPath, transaction) {
  const target = manifestPath || resolveRecoveryManifestPath(process.env);
  const dir = path.dirname(target);
  const lockPath = `${target}.lock`;
  let fd;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt <= MANIFEST_LOCK_RETRIES; attempt += 1) {
      try {
        fd = fs.openSync(lockPath, "wx", 0o600);
        break;
      } catch (error) {
        if (!error || error.code !== "EEXIST") {
          return { ok: false, reason: "manifest-lock-failed" };
        }
        if (attempt === MANIFEST_LOCK_RETRIES) {
          return { ok: false, reason: "manifest-lock-contended" };
        }
        Atomics.wait(lockWait, 0, 0, MANIFEST_LOCK_WAIT_MS);
      }
    }
    try {
      return transaction(target);
    } catch {
      return { ok: false, reason: "manifest-transaction-failed" };
    } finally {
      let released = true;
      try { fs.closeSync(fd); } catch { released = false; }
      try { fs.unlinkSync(lockPath); } catch { released = false; }
      if (!released) {
        // A caller must treat ownership/recovery as uncertain. The manifest
        // remains available, but further writes fail while the lock remains.
        return { ok: false, reason: "manifest-lock-release-failed" };
      }
    }
  } catch {
    return { ok: false, reason: "manifest-lock-failed" };
  }
}

function writeRecoveryManifestAtomic(manifestPath, entries) {
  const target = manifestPath || resolveRecoveryManifestPath(process.env);
  const dir = path.dirname(target);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      /* platform without POSIX modes */
    }
    const payload = `${JSON.stringify(
      {
        version: RECOVERY_MANIFEST_VERSION,
        updatedAt: new Date().toISOString(),
        entries,
      },
      null,
      2
    )}\n`;
    const tempPath = path.join(
      dir,
      `.${path.basename(target)}.${process.pid}.${Date.now()}.${crypto
        .randomBytes(6)
        .toString("hex")}.tmp`
    );
    let fd;
    try {
      fd = fs.openSync(tempPath, "wx", 0o600);
      fs.writeFileSync(fd, payload, { encoding: "utf8" });
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      try {
        fs.chmodSync(tempPath, 0o600);
      } catch {
        /* platform without POSIX modes */
      }
      fs.renameSync(tempPath, target);
    } catch {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
      try {
        fs.unlinkSync(tempPath);
      } catch {
        /* ignore */
      }
      return { ok: false, reason: "manifest-write-failed" };
    }
    try {
      fs.chmodSync(target, 0o600);
    } catch {
      /* platform without POSIX modes */
    }
    // POSIX requires syncing the containing directory after rename. Windows
    // does not expose a portable directory fsync through Node; report that
    // platform limit rather than claiming machine-power-loss durability.
    if (process.platform !== "win32") {
      let dirFd;
      try {
        dirFd = fs.openSync(dir, "r");
        fs.fsyncSync(dirFd);
      } catch {
        return { ok: false, reason: "manifest-directory-sync-failed" };
      } finally {
        if (dirFd !== undefined) fs.closeSync(dirFd);
      }
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: "manifest-write-failed" };
  }
}

/** Append sanitized entries while preserving all existing manifest entries. */
function appendRecoveryManifestEntries({ manifestPath, entries } = {}) {
  return withRecoveryManifestLock(manifestPath, (target) => {
  const existing = readRecoveryManifest(target);
  if (!existing.ok) return existing;
  const sanitized = [];
  for (const entry of entries || []) {
    const safe = sanitizeManifestEntry(entry);
    if (!safe) return { ok: false, reason: "manifest-entry-invalid" };
    sanitized.push(safe);
  }
  if (sanitized.length === 0) return { ok: true, written: 0 };
  const written = writeRecoveryManifestAtomic(target, [
    ...existing.entries,
    ...sanitized,
  ]);
  return written.ok ? { ok: true, written: sanitized.length } : written;
  });
}

/**
 * Durably create a cleanup-pending checkpoint BEFORE any delete starts. If
 * the process is interrupted, these exact bucket/key entries remain.
 */
function beginRecoveryManifestAttempt({ manifestPath, attemptId, entries } = {}) {
  const safeAttemptId = safeFailureToken(attemptId, "unknown-attempt");
  const prepared = [];
  for (const entry of entries || []) {
    if (!isPlainObject(entry)) {
      return { ok: false, reason: "manifest-entry-invalid" };
    }
    const safe = sanitizeManifestEntry({
      ...entry,
      attemptId: safeAttemptId,
      state: "cleanup-pending",
      failureClass: entry.failureClass || "cleanup-pending",
      failureReason:
        entry.failureReason || "cleanup-in-progress-or-interrupted",
    });
    if (!safe) return { ok: false, reason: "manifest-entry-invalid" };
    prepared.push(safe);
  }
  return withRecoveryManifestLock(manifestPath, (target) => {
  const existing = readRecoveryManifest(target);
  if (!existing.ok) return existing;
  const written = writeRecoveryManifestAtomic(target, [
    ...existing.entries,
    ...prepared,
  ]);
  return written.ok
    ? { ok: true, attemptId: safeAttemptId }
    : written;
  });
}

/**
 * Replace only this attempt's pending checkpoint entries with final failure
 * entries; all prior unresolved manifest entries remain untouched.
 */
function completeRecoveryManifestAttempt({
  manifestPath,
  attemptId,
  failureEntries,
} = {}) {
  const safeAttemptId = safeFailureToken(attemptId, "unknown-attempt");
  return withRecoveryManifestLock(manifestPath, (target) => {
  const existing = readRecoveryManifest(target);
  if (!existing.ok) return existing;
  const prior = existing.entries.filter(
    (entry) => entry.attemptId !== safeAttemptId
  );
  const prepared = [];
  for (const entry of failureEntries || []) {
    if (!isPlainObject(entry)) {
      return { ok: false, reason: "manifest-entry-invalid" };
    }
    const safe = sanitizeManifestEntry({
      ...entry,
      attemptId: safeAttemptId,
      state: "unresolved",
    });
    if (!safe) return { ok: false, reason: "manifest-entry-invalid" };
    prepared.push(safe);
  }
  const written = writeRecoveryManifestAtomic(target, [
    ...prior,
    ...prepared,
  ]);
  return written.ok
    ? { ok: true, written: prepared.length }
    : written;
  });
}

/**
 * Delete EXACTLY one object by exact key. Single `DeleteObjectCommand` â€”
 * no ListObjects/ListObjectsV2/DeleteObjects, no prefix deletes, ever.
 * Returns { status: "deleted" | "skipped" | "failed", reason? }.
 * SDK errors are caught and reported (name only â€” never key/URL/secrets).
 */
async function discardExactObject({ key, expectedNamespace, s3, bucket }) {
  const gate = isSafeTestObjectKey(key, expectedNamespace);
  if (!gate.ok) {
    return { status: "skipped", reason: gate.reason };
  }
  if (!s3 || !bucket) {
    return { status: "skipped", reason: "storage-config-missing" };
  }
  try {
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    return { status: "deleted" };
  } catch (error) {
    return {
      status: "failed",
      reason: (error && (error.name || error.Code)) || "s3-error",
    };
  }
}

/**
 * Cleanup an entire per-run registry (S3-A ownership-hardened):
 *   for every registered key â€” BEFORE any S3 call, `inspectFileRecord(key)`
 *   proves record ownership:
 *     - "ambiguous" (more than one record with the exact key) or
 *       "error" (DB lookup failed) or a missing inspector
 *       â†’ NO object delete, NO record delete (fail-closed);
 *     - "unique" (exactly one record; its _id returned) â†’ S3 delete first,
 *       and only after success `deleteFileRecord(key, id)` (single record,
 *       matched by _id AND exact key â€” never deleteMany). If the required
 *       `deleteFileRecord` callback is missing, NOTHING is deleted
 *       (fail-closed; skipped with an explicit reason);
 *     - "none" (zero records) â†’ object delete proceeds, the state is
 *       reported explicitly as dbNoRecord (no record claim is made);
 *     - any other / unrecognized ownership status â†’ NOTHING is deleted
 *       (fail-closed; never treated as "unique"; skipped with an explicit
 *       reason).
 *   One entry's failure never stops the others. The registry is cleared
 *   afterwards (subsequent cleanup calls are no-ops).
 *
 * `deleteFileRecord(key, id)` must delete EXACTLY one record
 * (e.g. `files.deleteOne({ _id: id, key })`) â€” never deleteMany, never
 * prefix/namespace matching.
 * Returns a summary; `failed`, `dbFailed`, `ownershipAmbiguous`,
 * `dbLookupFailed` or `skipped > 0` means the caller must report cleanup as
 * FAILED (never as PASS) and count the orphan risk.
 */
async function cleanupRunRegistry({
  registry,
  s3,
  bucket,
  inspectFileRecord,
  deleteFileRecord,
  log = console,
} = {}) {
  const summary = {
    total: 0,
    deleted: 0,
    skipped: 0,
    failed: 0,
    ownershipAmbiguous: 0,
    dbLookupFailed: 0,
    dbDeleted: 0,
    dbNoRecord: 0,
    dbFailed: 0,
    retained: 0,
    classification: "no-entries",
    failureReasons: [],
    outcomes: [],
  };
  if (!registry) return summary;

  const effectiveBucket = bucket || registry.bucket || null;
  const recordOutcome = (
    entry,
    { storageResult, databaseResult, classification, reason, retain }
  ) => {
    summary.outcomes.push({
      key: entry.key,
      bucket: effectiveBucket,
      namespace: registry.expectedNamespace,
      storageResult,
      databaseResult,
      classification,
      reason: reason || classification,
    });
    if (retain) {
      summary.retained += 1;
    } else if (typeof registry.removeEntry === "function") {
      registry.removeEntry(entry.key);
    }
  };

  for (const entry of registry.entries()) {
    summary.total += 1;
    const effectiveKey = entry.key;

    // â”€â”€â”€ S3-A: ownership proof BEFORE any physical deletion â”€â”€â”€
    // Without a working inspector the whole entry is fail-closed: no S3
    // delete, no record delete.
    if (typeof inspectFileRecord !== "function") {
      summary.skipped += 1;
      summary.failureReasons.push("skipped:file-record-inspector-missing");
      recordOutcome(entry, {
        storageResult: "not-attempted",
        databaseResult: "not-attempted",
        classification: "skipped:file-record-inspector-missing",
        retain: true,
      });
      if (log.warn) {
        log.warn(
          `  [${registry.suiteName}] cleanup: no File-record inspector â€” entry skipped fail-closed (no object deleted).`
        );
      }
      continue;
    }
    let ownership;
    try {
      ownership = (await inspectFileRecord(effectiveKey)) || {};
    } catch (error) {
      ownership = { status: "error" };
      if (log.warn) {
        log.warn(
          `  [${registry.suiteName}] cleanup: File-record lookup failed (${(error && (error.name || "error")) || "error"}) â€” no object deleted.`
        );
      }
    }
    if (ownership.status === "ambiguous") {
      // More than one record matches the exact key â€” record ownership is
      // unprovable, so NOTHING is deleted (neither object nor records).
      summary.skipped += 1;
      summary.ownershipAmbiguous += 1;
      summary.failureReasons.push("skipped:record-ownership-ambiguous");
      recordOutcome(entry, {
        storageResult: "not-attempted",
        databaseResult: "unknown",
        classification: "skipped:record-ownership-ambiguous",
        retain: true,
      });
      if (log.warn) {
        log.warn(
          `  [${registry.suiteName}] cleanup: multiple File records match this key â€” fail-closed, nothing deleted (needs manual inspection).`
        );
      }
      continue;
    }
    if (ownership.status === "error") {
      summary.skipped += 1;
      summary.dbLookupFailed += 1;
      summary.failureReasons.push("skipped:db-lookup-failed");
      recordOutcome(entry, {
        storageResult: "not-attempted",
        databaseResult: "unknown",
        classification: "skipped:db-lookup-failed",
        retain: true,
      });
      continue;
    }
    // B3 fail-closed: only the explicitly recognized "unique" and "none"
    // statuses may proceed to object deletion. Any other status is never
    // treated as "unique" and deletes nothing.
    if (ownership.status !== "unique" && ownership.status !== "none") {
      summary.skipped += 1;
      summary.failureReasons.push("skipped:record-ownership-unknown");
      recordOutcome(entry, {
        storageResult: "not-attempted",
        databaseResult: "unknown",
        classification: "skipped:record-ownership-unknown",
        retain: true,
      });
      if (log.warn) {
        log.warn(
          `  [${registry.suiteName}] cleanup: unrecognized File-record ownership status â€” fail-closed, nothing deleted.`
        );
      }
      continue;
    }
    // B3 fail-closed: a "unique" record without the required record-delete
    // callback would delete the object and leave the File record behind, so
    // nothing is deleted until the callback is provided.
    if (ownership.status === "unique" && typeof deleteFileRecord !== "function") {
      summary.skipped += 1;
      summary.failureReasons.push("skipped:file-record-delete-callback-missing");
      recordOutcome(entry, {
        storageResult: "not-attempted",
        databaseResult: "not-attempted",
        classification: "skipped:file-record-delete-callback-missing",
        retain: true,
      });
      if (log.warn) {
        log.warn(
          `  [${registry.suiteName}] cleanup: unique File record but no record-delete callback â€” fail-closed, nothing deleted.`
        );
      }
      continue;
    }

    const res = await discardExactObject({
      key: effectiveKey,
      expectedNamespace: registry.expectedNamespace,
      s3,
      bucket: effectiveBucket,
    });
    if (res.status === "deleted") {
      summary.deleted += 1;
      if (ownership.status === "none") {
        // Exact-key object cleanup succeeded, but the matching File record is
        // missing: retain recovery state and never claim complete success.
        summary.dbNoRecord += 1;
        summary.failureReasons.push("incomplete:record-missing");
        recordOutcome(entry, {
          storageResult: "deleted",
          databaseResult: "none",
          classification: "incomplete:record-missing",
          reason: "db-no-record:record-missing",
          retain: true,
        });
      } else if (typeof deleteFileRecord === "function") {
        try {
          const removed = await deleteFileRecord(effectiveKey, ownership.id);
          const count =
            removed && typeof removed.deletedCount === "number"
              ? removed.deletedCount
              : 0;
          if (count > 0) {
            summary.dbDeleted += count;
            recordOutcome(entry, {
              storageResult: "deleted",
              databaseResult: "deleted",
              classification: "cleaned",
              retain: false,
            });
          } else {
            summary.dbNoRecord += 1; // record vanished between inspect and delete
            summary.failureReasons.push("incomplete:record-missing");
            recordOutcome(entry, {
              storageResult: "deleted",
              databaseResult: "none",
              classification: "incomplete:record-missing",
              reason: "db-no-record:record-missing",
              retain: true,
            });
          }
        } catch (error) {
          summary.dbFailed += 1;
          const name = (error && (error.name || "error")) || "error";
          summary.failureReasons.push(`db-cleanup-failed:${name}`);
          recordOutcome(entry, {
            storageResult: "deleted",
            databaseResult: "failed",
            classification: `db-cleanup-failed:${name}`,
            reason: `db-cleanup-failed:${name}`,
            retain: true,
          });
          if (log.warn) {
            log.warn(
              `  [${registry.suiteName}] cleanup: File record could not be removed after successful object delete (kept for inspection).`
            );
          }
        }
      }
    } else {
      summary[res.status] += 1;
      const reason = `${res.status}:${res.reason || "unknown"}`;
      summary.failureReasons.push(reason);
      recordOutcome(entry, {
        storageResult: res.status,
        databaseResult: "not-attempted",
        classification: reason,
        reason,
        retain: true,
      });
      if (log.warn) {
        log.warn(
          `  [${registry.suiteName}] cleanup: object cleanup ${res.status} (${res.reason || "unknown"}).`
        );
      }
    }
  }
  summary.classification =
    summary.total === 0
      ? "no-entries"
      : summary.retained === 0
      ? "cleaned"
      : "recovery-required";
  return summary;
}

/**
 * S3-A â€” File-record ownership callbacks backed by a MongoDB handle.
 * `inspectFileRecord(key)` proves ownership: returns
 *   { status: "unique", id }  â†’ exactly one record with the exact key;
 *   { status: "none" }        â†’ zero records (object cleanup may proceed);
 *   { status: "ambiguous" }   â†’ more than one record (fail-closed: nothing
 *                                is deleted â€” File.key's index is NOT unique);
 * any DB error surfaces as { status: "error" } upstream (fail-closed).
 * `deleteFileRecord(key, id)` removes EXACTLY one record matched by _id AND
 * the exact key â€” never deleteMany, never prefix matching.
 */
function createFileRecordOwnership(db) {
  return {
    inspectFileRecord: async (key) => {
      if (!db) return { status: "error" };
      const docs = await db
        .collection("files")
        .find({ key }, { projection: { _id: 1 } })
        .limit(2)
        .toArray();
      if (docs.length === 0) return { status: "none" };
      if (docs.length > 1) return { status: "ambiguous" };
      return { status: "unique", id: docs[0]._id };
    },
    deleteFileRecord: async (key, id) => {
      if (id === undefined || id === null) return { deletedCount: 0 };
      return db.collection("files").deleteOne({ _id: id, key });
    },
  };
}

module.exports = {
  SAFE_TEST_KEY_CHARS,
  MAX_KEY_LENGTH,
  RECOVERY_MANIFEST_VERSION,
  DEFAULT_RECOVERY_MANIFEST_PATH,
  isSafeTestObjectKey,
  validateUpload201Response,
  createRunRegistry,
  buildS3Client,
  resolveRecoveryManifestPath,
  readRecoveryManifest,
  appendRecoveryManifestEntries,
  beginRecoveryManifestAttempt,
  completeRecoveryManifestAttempt,
  discardExactObject,
  cleanupRunRegistry,
  createFileRecordOwnership,
};
