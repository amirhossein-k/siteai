"use strict";

/**
 * Phase S3 — regression-only storage cleanup helper (owner-approved Option B).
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
 *      no absolute path, no unexpected characters — see SAFE_TEST_KEY_CHARS);
 *   6. the key was registered in THIS run's registry.
 *
 * Anything else → the key is never registered, never deleted, and the
 * situation is surfaced as an explicit orphan risk (fail-closed).
 *
 * ORDERING (S3-A): record ownership is proven BEFORE any physical deletion;
 * when ownership is ambiguous or the DB lookup fails, NOTHING is deleted.
 *
 * HYGIENE
 * -------
 * Log lines contain suite name, counts and error names only — never full
 * keys, URLs, credentials or raw S3 errors.
 */

/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS script helper; the repo's verify scripts are CommonJS by convention. */

const { DeleteObjectCommand, S3Client } = require("@aws-sdk/client-s3");

/**
 * Fail-closed charset for cleanup-eligible keys. Mirrors the 2L-E D-1 gate
 * (`PROVABLY_RAW_KEY_CHARS` in src/lib/file-reference-scan.ts): the app's
 * `buildStorageKey` can only emit [A-Za-z0-9._/-] (namespace / date segments /
 * SAFE_RANDOM / safeBaseName / SAFE_EXT). Anything outside this set is never
 * deleted — it is skipped and reported as an orphan risk instead.
 */
const SAFE_TEST_KEY_CHARS = /^[A-Za-z0-9._/-]+$/;
const MAX_KEY_LENGTH = 512;

/**
 * Structural safety gate for a cleanup-eligible key.
 * Returns { ok: true } or { ok: false, reason } — never throws.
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
 * `response` is { status, data } — the parsed body of the upload call THIS
 * run made. Never extracts keys from DBs, products, DOM or URLs alone.
 */
function validateUpload201Response(response, config) {
  const { endpoint, bucket, expectedNamespace } = config || {};
  if (!response || typeof response !== "object") {
    return { ok: false, reason: "response-missing" };
  }
  if (response.status !== 201) {
    return { ok: false, reason: "not-a-201-response" };
  }
  const data = response.data;
  if (
    !data ||
    typeof data !== "object" ||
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
  const base = `${endpoint.replace(/\/+$/, "")}/${bucket}/`;
  if (!data.url.startsWith(base)) {
    return { ok: false, reason: "url-outside-expected-endpoint" };
  }
  if (!data.url.endsWith(`/${data.key}`)) {
    return { ok: false, reason: "url-key-mismatch" };
  }
  return { ok: true, key: data.key, url: data.url };
}

/**
 * Per-run registry. One instance per suite/run — never shared across runs.
 * Only keys accepted by `registerUploadResponse` (full ownership contract
 * above) are held; `cleanupRunRegistry` consumes and clears it.
 */
function createRunRegistry(config) {
  const { suiteName, endpoint, bucket, expectedNamespace } = config || {};
  const entriesByKey = new Map();

  return {
    suiteName: suiteName || "unknown-suite",
    endpoint: endpoint || null,
    bucket: bucket || null,
    expectedNamespace: expectedNamespace || null,

    /**
     * Register a key from a successful 201 upload response of THIS run.
     * Returns { ok: true, key, duplicate? } or { ok: false, reason }.
     * A `false` result MUST be surfaced by the caller as an orphan risk.
     */
    registerUploadResponse({ response } = {}) {
      const verdict = validateUpload201Response(response, {
        endpoint: this.endpoint,
        bucket: this.bucket,
        expectedNamespace: this.expectedNamespace,
      });
      if (!verdict.ok) return verdict;
      if (entriesByKey.has(verdict.key)) {
        // Duplicate registration of the same key is idempotent — the registry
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

    entries() {
      return Array.from(entriesByKey.values());
    },
    size() {
      return entriesByKey.size;
    },
    /** Consumed/cleared after cleanup — a cleared registry cleans nothing. */
    clear() {
      entriesByKey.clear();
    },
  };
}

/**
 * Build the S3 client from the regression environment (same env names the
 * workflow already provides). Returns null (fail-closed) when configuration
 * is missing — callers must treat null as "cannot clean → orphan risk".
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
 * Delete EXACTLY one object by exact key. Single `DeleteObjectCommand` —
 * no ListObjects/ListObjectsV2/DeleteObjects, no prefix deletes, ever.
 * Returns { status: "deleted" | "skipped" | "failed", reason? }.
 * SDK errors are caught and reported (name only — never key/URL/secrets).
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
 *   for every registered key — BEFORE any S3 call, `inspectFileRecord(key)`
 *   proves record ownership:
 *     - "ambiguous" (more than one record with the exact key) or
 *       "error" (DB lookup failed) or a missing inspector
 *       → NO object delete, NO record delete (fail-closed);
 *     - "unique" (exactly one record; its _id returned) → S3 delete first,
 *       and only after success `deleteFileRecord(key, id)` (single record,
 *       matched by _id AND exact key — never deleteMany). If the required
 *       `deleteFileRecord` callback is missing, NOTHING is deleted
 *       (fail-closed; skipped with an explicit reason);
 *     - "none" (zero records) → object delete proceeds, the state is
 *       reported explicitly as dbNoRecord (no record claim is made);
 *     - any other / unrecognized ownership status → NOTHING is deleted
 *       (fail-closed; never treated as "unique"; skipped with an explicit
 *       reason).
 *   One entry's failure never stops the others. The registry is cleared
 *   afterwards (subsequent cleanup calls are no-ops).
 *
 * `deleteFileRecord(key, id)` must delete EXACTLY one record
 * (e.g. `files.deleteOne({ _id: id, key })`) — never deleteMany, never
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
    failureReasons: [],
  };
  if (!registry) return summary;
  for (const entry of registry.entries()) {
    summary.total += 1;

    // ─── S3-A: ownership proof BEFORE any physical deletion ───
    // Without a working inspector the whole entry is fail-closed: no S3
    // delete, no record delete.
    if (typeof inspectFileRecord !== "function") {
      summary.skipped += 1;
      summary.failureReasons.push("skipped:file-record-inspector-missing");
      if (log.warn) {
        log.warn(
          `  [${registry.suiteName}] cleanup: no File-record inspector — entry skipped fail-closed (no object deleted).`
        );
      }
      continue;
    }
    let ownership;
    try {
      ownership = (await inspectFileRecord(entry.key)) || {};
    } catch (error) {
      ownership = { status: "error" };
      if (log.warn) {
        log.warn(
          `  [${registry.suiteName}] cleanup: File-record lookup failed (${(error && (error.name || "error")) || "error"}) — no object deleted.`
        );
      }
    }
    if (ownership.status === "ambiguous") {
      // More than one record matches the exact key — record ownership is
      // unprovable, so NOTHING is deleted (neither object nor records).
      summary.skipped += 1;
      summary.ownershipAmbiguous += 1;
      summary.failureReasons.push("skipped:record-ownership-ambiguous");
      if (log.warn) {
        log.warn(
          `  [${registry.suiteName}] cleanup: multiple File records match this key — fail-closed, nothing deleted (needs manual inspection).`
        );
      }
      continue;
    }
    if (ownership.status === "error") {
      summary.skipped += 1;
      summary.dbLookupFailed += 1;
      summary.failureReasons.push("skipped:db-lookup-failed");
      continue;
    }
    // B3 fail-closed: only the explicitly recognized "unique" and "none"
    // statuses may proceed to object deletion. Any other status is never
    // treated as "unique" and deletes nothing.
    if (ownership.status !== "unique" && ownership.status !== "none") {
      summary.skipped += 1;
      summary.failureReasons.push("skipped:record-ownership-unknown");
      if (log.warn) {
        log.warn(
          `  [${registry.suiteName}] cleanup: unrecognized File-record ownership status — fail-closed, nothing deleted.`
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
      if (log.warn) {
        log.warn(
          `  [${registry.suiteName}] cleanup: unique File record but no record-delete callback — fail-closed, nothing deleted.`
        );
      }
      continue;
    }

    const res = await discardExactObject({
      key: entry.key,
      expectedNamespace: registry.expectedNamespace,
      s3,
      bucket: bucket || registry.bucket,
    });
    if (res.status === "deleted") {
      summary.deleted += 1;
      if (ownership.status === "none") {
        // No File record matched at inspect time — explicit, acceptable state;
        // NO record claim is made.
        summary.dbNoRecord += 1;
      } else if (typeof deleteFileRecord === "function") {
        try {
          const removed = await deleteFileRecord(entry.key, ownership.id);
          const count =
            removed && typeof removed.deletedCount === "number"
              ? removed.deletedCount
              : 0;
          if (count > 0) summary.dbDeleted += count;
          else summary.dbNoRecord += 1; // record vanished between inspect and delete
        } catch (error) {
          summary.dbFailed += 1;
          summary.failureReasons.push(
            `db-cleanup-failed:${(error && (error.name || "error")) || "error"}`
          );
          if (log.warn) {
            log.warn(
              `  [${registry.suiteName}] cleanup: File record could not be removed after successful object delete (kept for inspection).`
            );
          }
        }
      }
    } else {
      summary[res.status] += 1;
      summary.failureReasons.push(`${res.status}:${res.reason || "unknown"}`);
      if (log.warn) {
        log.warn(
          `  [${registry.suiteName}] cleanup: object cleanup ${res.status} (${res.reason || "unknown"}).`
        );
      }
    }
  }
  registry.clear();
  return summary;
}

/**
 * S3-A — File-record ownership callbacks backed by a MongoDB handle.
 * `inspectFileRecord(key)` proves ownership: returns
 *   { status: "unique", id }  → exactly one record with the exact key;
 *   { status: "none" }        → zero records (object cleanup may proceed);
 *   { status: "ambiguous" }   → more than one record (fail-closed: nothing
 *                                is deleted — File.key's index is NOT unique);
 * any DB error surfaces as { status: "error" } upstream (fail-closed).
 * `deleteFileRecord(key, id)` removes EXACTLY one record matched by _id AND
 * the exact key — never deleteMany, never prefix matching.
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
  isSafeTestObjectKey,
  validateUpload201Response,
  createRunRegistry,
  buildS3Client,
  discardExactObject,
  cleanupRunRegistry,
  createFileRecordOwnership,
};
