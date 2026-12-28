/**
 * Targeted format-verification for the upload fix (complements verify-upload-repro.js).
 *
 * Covers the gaps NOT exercised by verify-upload-repro.js:
 *   - PNG upload  -> 201 + real S3 URL
 *   - WEBP upload -> 201 + real S3 URL
 *   - Multi-image product create (JPG + PNG + WEBP in one product)
 *   - MongoDB persistence: product.images[] actually stored with the returned URLs
 *   - Product edit: add a 4th image, then remove one
 *   - Cleanup of created test data
 *
 * Requires: dev server on http://localhost:3000, real DB, S3/Liara env.
 * Usage:    node scripts/verify-upload-formats.js
 */
/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS script entry; repository convention for node scripts. */
// Phase S3 — fail-closed direct-entrypoint gate. Must run BEFORE any other
// require, file read, DB/Storage connection or HTTP request. Uses the single
// source of truth in scripts/lib/regression-gating.js.
let gateOpen = false;
try {
  const gating = require("./lib/regression-gating");
  if (typeof gating.isRealStorageEnabled !== "function") {
    throw new Error("isRealStorageEnabled is not a function");
  }
  gateOpen = gating.isRealStorageEnabled(process.env) === true;
} catch (err) {
  console.error(
    "SKIP (gated) — real-Storage gate failed (fail-closed): " +
      ((err && err.message) || "unknown error")
  );
  process.exit(1);
}
if (!gateOpen) {
  console.log("SKIP (gated) — direct execution requires REGRESSION_REAL_STORAGE=1");
  process.exit(0);
}

const fs = require("fs");
const path = require("path");

const envPath = path.resolve(__dirname, "..", ".env.local");
if (fs.existsSync(envPath)) {
  const envContent = fs.readFileSync(envPath, "utf-8");
  for (const line of envContent.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const value = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, "");
    // The real-Storage gate is decided ONLY from the invocation environment.
    // A local env file must never enable or alter it.
    if (key.toUpperCase() === "REGRESSION_REAL_STORAGE") continue;
    if (!process.env[key]) process.env[key] = value;
  }
}

const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const {
  createRunRegistry,
  cleanupRunRegistry,
  createFileRecordOwnership,
  buildS3Client,
  beginRecoveryManifestAttempt,
  completeRecoveryManifestAttempt,
  resolveRecoveryManifestPath,
} = require("./lib/storage-cleanup");

const BASE = "http://localhost:3000";
const DB_NAME = "marlooai";
const CLEANUP_SUITE = "verify-upload-formats";
const PUBLIC_UPLOAD_NAMESPACE = "public/images";
const FIXTURE_MANIFEST_NAMESPACE = "fixtures/mongo";
const RUN = createRunIdentity();
const ADMIN_PHONE = "09120000000";
const ADMIN_PASS = "admin123456";
const SUPP_PASS = "fmt-ver-123";

// --- Minimal schemas (mirror repro script) for test-fixture creation ---
const UserSchema = new mongoose.Schema(
  { name: String, phone: String, passwordHash: String, role: String, supplier: { type: mongoose.Schema.Types.ObjectId, default: null }, isActive: Boolean },
  { timestamps: true, collection: "users" }
);
const SupplierSchema = new mongoose.Schema(
  { user: { type: mongoose.Schema.Types.ObjectId, ref: "User" }, businessName: String, contactPhone: String, isActive: Boolean },
  { timestamps: true, collection: "suppliers" }
);

let passed = 0, failed = 0, total = 0;

async function testAsync(name, fn) {
  total++;
  process.stdout.write("\n  [TEST " + total + "] " + name + " ... ");
  try { await fn(); console.log("PASS"); passed++; }
  catch (err) { console.log("FAIL: " + err.message); failed++; }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || "Assertion failed"); }

function makeJar() {
  const cookies = {};
  return {
    get(headers) {
      let entries = [];
      if (headers && typeof headers.getSetCookie === "function") entries = headers.getSetCookie();
      else if (Array.isArray(headers)) entries = headers;
      for (const entry of entries) {
        const [pair] = entry.split(";");
        const eq = pair.indexOf("=");
        if (eq < 1) continue;
        const key = pair.slice(0, eq).trim();
        let value = pair.slice(eq + 1).trim();
        if (value.startsWith('"')) value = value.slice(1);
        if (value.endsWith('"')) value = value.slice(0, -1);
        cookies[key] = value;
      }
    },
    header() { return Object.entries(cookies).map(([k, v]) => k + "=" + v).join("; "); },
  };
}

async function login(phone, password) {
  const jar = makeJar();
  let res = await fetch(BASE + "/api/auth/csrf");
  jar.get(res.headers);
  const { csrfToken } = await res.json();
  const form = new URLSearchParams({ csrfToken, phone, password, json: "true" });
  res = await fetch(BASE + "/api/auth/callback/credentials", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Requested-With": "XMLHttpRequest", Cookie: jar.header() },
    body: form.toString(),
    redirect: "manual",
  });
  jar.get(res.headers);
  return jar;
}

async function http(method, urlPath, jar, body, extraHeaders) {
  const headers = { ...(extraHeaders || {}) };
  if (jar) headers.Cookie = jar.header();
  let requestBody = body;
  if (body !== undefined && !(body instanceof FormData)) {
    headers["Content-Type"] = "application/json";
    requestBody = JSON.stringify(body);
  }
  const res = await fetch(BASE + urlPath, { method, headers, body: requestBody, redirect: "manual" });
  if (jar) jar.get(res.headers);
  let data = null;
  const text = await res.text();
  if (text) { try { data = JSON.parse(text); } catch { data = text; } }
  return { status: res.status, data };
}

function makePngBuffer() {
  const b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  return Buffer.from(b64, "base64");
}
function makeWebpBuffer() {
  // Minimal valid RIFF/WEBP header
  return Buffer.from("UklGRiIAAABXRUJQVlA4ICQAAAAvAQAAAQ8AsAEhAIALAHwCAAAAAA==", "base64");
}
function makeJpegBuffer() {
  return Buffer.from("/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==", "base64");
}

// ---------------------------------------------------------------------------
// B3 — exact Storage/File/ownership cleanup helpers
// ---------------------------------------------------------------------------

/** Per-run unique fixture identity (never reused across runs). */
function createRunIdentity(now = Date.now()) {
  const suffix = Math.random().toString(36).slice(2, 10) || "run";
  const prefix = "fmtver_" + now + "_" + suffix + "_";
  const base = Number(String(now).slice(-6)) || 1;
  const phoneFor = (offset) =>
    "0913" + String((base * 10 + offset) % 10000000).padStart(7, "0");
  return {
    runId: "uploadformats_" + now + "_" + suffix,
    prefix,
    supplierPhone: phoneFor(1),
    businessName: "FmtVer Supplier Co " + suffix,
    categoryName: prefix + "Cat",
    categorySlug: prefix + "cat",
    productName: prefix + "Multi",
    productSlug: prefix + "multi",
  };
}

/** Exact scalar identity value (string, finite number, boolean, bigint, ObjectId). */
function isExactScalarValue(value) {
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "boolean") return true;
  if (typeof value === "bigint") return true;
  if (value && typeof value === "object") {
    if (value._bsontype === "ObjectId") return true;
    if (typeof value.toHexString === "function") return true;
  }
  return false;
}

function isExactDocumentId(value) {
  if (Array.isArray(value)) return false;
  if (Object.prototype.toString.call(value) === "[object RegExp]") return false;
  return isExactScalarValue(value);
}

/** Single-document model facade over a MongoDB collection (no broad methods). */
function createCollectionModel(collection) {
  if (!collection || typeof collection.deleteOne !== "function") return null;
  return { deleteOne: (filter) => collection.deleteOne(filter) };
}

/**
 * Track a fixture immediately after successful creation. The captured _id is
 * the only cleanup identifier; ownership constraints are exact equality only.
 */
function trackOwnedFixture(fixtures, { model, collection, doc, ownership, label }) {
  if (!Array.isArray(fixtures)) return { ok: false, reason: "fixture-list-invalid" };
  const id = doc && doc._id;
  if (!isExactDocumentId(id)) return { ok: false, reason: "fixture-id-missing" };
  if (!model || typeof model.deleteOne !== "function") {
    return { ok: false, reason: "fixture-model-invalid" };
  }
  if (!Array.isArray(ownership) || ownership.length === 0) {
    return { ok: false, reason: "ownership-constraint-missing" };
  }
  fixtures.push({
    model,
    collection: collection || "unknown",
    id,
    ownership,
    label: label || collection || "fixture",
  });
  return { ok: true, id };
}

/**
 * Delete EXACTLY one owned document: `deleteOne({ _id, ...exactConstraints })`
 * and verify deletedCount === 1. Never broadens or uses deleteMany/prefix/regex.
 */
async function deleteOwnedDocument({ model, id, ownership } = {}) {
  if (!model || typeof model.deleteOne !== "function") {
    return { ok: false, status: "failed", reason: "delete-model-missing" };
  }
  if (!isExactDocumentId(id)) {
    return { ok: false, status: "failed", reason: "owned-id-missing-or-invalid" };
  }
  if (!Array.isArray(ownership) || ownership.length === 0) {
    return { ok: false, status: "failed", reason: "ownership-constraint-missing" };
  }
  const filter = { _id: id };
  for (const constraint of ownership) {
    if (!constraint || typeof constraint !== "object") {
      return { ok: false, status: "failed", reason: "ownership-ambiguous" };
    }
    const field = constraint.field;
    if (
      typeof field !== "string" ||
      field.length === 0 ||
      field.startsWith("$") ||
      field.includes(".") ||
      field === "_id" ||
      Object.prototype.hasOwnProperty.call(filter, field)
    ) {
      return { ok: false, status: "failed", reason: "ownership-ambiguous" };
    }
    if (!isExactScalarValue(constraint.value)) {
      return { ok: false, status: "failed", reason: "ownership-ambiguous" };
    }
    filter[field] = constraint.value;
  }
  try {
    const result = await model.deleteOne(filter);
    const deletedCount =
      result && typeof result.deletedCount === "number" ? result.deletedCount : 0;
    if (deletedCount === 1) return { ok: true, status: "deleted" };
    if (deletedCount === 0) {
      return { ok: false, status: "failed", reason: "owned-document-not-found" };
    }
    return { ok: false, status: "failed", reason: "deletion-count-ambiguous" };
  } catch (error) {
    const name = (error && error.name) || "error";
    const safeName = String(name).replace(/[^A-Za-z0-9._-]/g, "-");
    return { ok: false, status: "failed", reason: "db-delete-error:" + safeName };
  }
}

function fixtureManifestEntry(fixture, extra = {}) {
  const collection =
    typeof fixture.collection === "string" && /^[A-Za-z0-9_-]+$/.test(fixture.collection)
      ? fixture.collection
      : "collection";
  const idText = String(fixture.id);
  return {
    suiteName: extra.suiteName || CLEANUP_SUITE,
    runId: extra.runId || RUN.runId,
    bucket: null,
    key: FIXTURE_MANIFEST_NAMESPACE + "/" + collection + "/" + idText,
    namespace: FIXTURE_MANIFEST_NAMESPACE,
    failureClass: extra.failureClass || "cleanup-pending",
    failureReason: extra.failureReason || "cleanup-in-progress-or-interrupted",
    storageResult: extra.storageResult || "not-attempted",
    databaseResult: extra.databaseResult || "not-attempted",
  };
}

/** Record a 201 upload result in the B1/B4 per-run registry. */
function recordUploadResponse({ registry, response }) {
  if (!registry || typeof registry.registerUploadResponse !== "function") {
    return { ok: false, reason: "registry-missing" };
  }
  if (!response || response.status !== 201) {
    return { ok: true, tracked: false };
  }
  return registry.registerUploadResponse({ response });
}

/**
 * B3 cleanup: persist a pending Recovery Manifest checkpoint first, then run
 * exact-key Storage/File cleanup (B1/B4 helpers) and exact-_id fixture cleanup.
 * Any failed or unproven resource is retained in the manifest and reported as
 * failure.
 */
async function cleanupTestResources({
  registry,
  s3 = null,
  bucket = null,
  inspectFileRecord,
  deleteFileRecord,
  fixtures = [],
  manifestPath,
  attemptId,
  runId,
  suiteName = CLEANUP_SUITE,
  log = console,
} = {}) {
  const failures = [];
  const pendingEntries = [];
  const effectiveBucket = bucket || (registry && registry.bucket) || null;
  const effectiveRunId = runId || (registry && registry.runId) || "local-run";
  if (registry) {
    for (const entry of registry.entries()) {
      pendingEntries.push({
        suiteName: registry.suiteName || suiteName,
        runId: effectiveRunId,
        bucket: effectiveBucket,
        key: entry.key,
        namespace: registry.expectedNamespace,
        failureClass: "cleanup-pending",
        failureReason: "cleanup-in-progress-or-interrupted",
        storageResult: "not-attempted",
        databaseResult: "not-attempted",
      });
    }
    if (typeof registry.unresolvedEntries === "function") {
      for (const entry of registry.unresolvedEntries()) {
        pendingEntries.push({
          suiteName: entry.suiteName || suiteName,
          runId: effectiveRunId,
          bucket: entry.bucket || effectiveBucket,
          key: entry.key,
          namespace: entry.namespace || registry.expectedNamespace || "unknown-namespace",
          failureClass: entry.failureClass || "registration-failed",
          failureReason: entry.reason || "registration-failed",
          storageResult: entry.storageResult || "not-attempted",
          databaseResult: entry.databaseResult || "not-attempted",
        });
      }
    }
  }
  for (const fixture of fixtures) {
    pendingEntries.push(fixtureManifestEntry(fixture, { suiteName, runId: effectiveRunId }));
  }

  const safeAttemptId =
    attemptId || "attempt-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
  const checkpoint = beginRecoveryManifestAttempt({
    manifestPath,
    attemptId: safeAttemptId,
    entries: pendingEntries,
  });
  if (!checkpoint.ok) {
    const reason =
      "cleanup-failed-manifest-unpersisted:" + (checkpoint.reason || "unknown");
    failures.push(reason);
    return {
      ok: false,
      classification: "cleanup-failed-manifest-unpersisted",
      failures,
      storage: null,
      fixtures: { deleted: 0, failed: fixtures.length, outcomes: [] },
      manifest: { checkpoint, completed: null, state: "failed" },
      attemptId: safeAttemptId,
    };
  }

  const finalFailureEntries = [];
  let storageSummary = null;
  if (registry) {
    try {
      storageSummary = await cleanupRunRegistry({
        registry,
        s3,
        bucket: effectiveBucket,
        inspectFileRecord,
        deleteFileRecord,
        log,
      });
    } catch (error) {
      const name = (error && error.name) || "error";
      failures.push("cleanup-exception:" + name);
      for (const entry of registry.entries()) {
        finalFailureEntries.push({
          suiteName: registry.suiteName || suiteName,
          runId: effectiveRunId,
          bucket: effectiveBucket,
          key: entry.key,
          namespace: registry.expectedNamespace,
          failureClass: "cleanup-exception",
          failureReason: "cleanup-exception:" + name,
          storageResult: "unknown",
          databaseResult: "unknown",
        });
      }
    }
    if (storageSummary) {
      for (const outcome of storageSummary.outcomes || []) {
        if (outcome.classification !== "cleaned") {
          finalFailureEntries.push({
            suiteName: registry.suiteName || suiteName,
            runId: effectiveRunId,
            bucket: outcome.bucket || effectiveBucket,
            key: outcome.key,
            namespace: outcome.namespace || registry.expectedNamespace,
            failureClass: outcome.classification,
            failureReason: outcome.reason || outcome.classification,
            storageResult: outcome.storageResult,
            databaseResult: outcome.databaseResult,
          });
        }
      }
      const retained =
        (storageSummary.retained || 0) > 0 ||
        (storageSummary.dbNoRecord || 0) > 0 ||
        (storageSummary.dbFailed || 0) > 0;
      if (
        storageSummary.failed ||
        storageSummary.dbFailed ||
        storageSummary.skipped ||
        storageSummary.ownershipAmbiguous ||
        storageSummary.dbLookupFailed ||
        retained
      ) {
        failures.push(
          (storageSummary.failureReasons || []).join(", ") || "cleanup-failed:unspecified"
        );
      }
    }
    if (typeof registry.unresolvedEntries === "function") {
      for (const entry of registry.unresolvedEntries()) {
        failures.push(
          "registration-failed:" + (entry.failureClass || "unknown") + ":" + (entry.reason || "unknown")
        );
        finalFailureEntries.push({
          suiteName: entry.suiteName || suiteName,
          runId: entry.runId || effectiveRunId,
          bucket: entry.bucket || effectiveBucket,
          key: entry.key,
          namespace: entry.namespace || registry.expectedNamespace,
          failureClass: entry.failureClass || "registration-failed",
          failureReason: entry.reason || "registration-failed",
          storageResult: entry.storageResult || "not-attempted",
          databaseResult: entry.databaseResult || "not-attempted",
        });
      }
    }
  }

  const fixtureOutcomes = [];
  // Delete dependents first (reverse creation order): product, category,
  // supplier, then user. Each delete still matches ONLY its captured _id.
  for (const fixture of [...fixtures].reverse()) {
    const res = await deleteOwnedDocument({
      model: fixture.model,
      id: fixture.id,
      ownership: fixture.ownership,
    });
    fixtureOutcomes.push({
      label: fixture.label || "fixture",
      collection: fixture.collection,
      id: fixture.id,
      status: res.status,
      reason: res.reason || null,
    });
    if (!res.ok) {
      failures.push(
        "fixture-cleanup-failed:" + (fixture.label || fixture.collection) + ":" + res.reason
      );
      finalFailureEntries.push(
        fixtureManifestEntry(fixture, {
          suiteName,
          runId: effectiveRunId,
          failureClass: "mongo-cleanup-failed",
          failureReason: res.reason || "fixture-delete-failed",
          databaseResult: "failed",
        })
      );
    }
  }

  const completed = completeRecoveryManifestAttempt({
    manifestPath,
    attemptId: safeAttemptId,
    failureEntries: finalFailureEntries,
  });
  if (!completed.ok) {
    failures.push("manifest-persist-failed:" + (completed.reason || "unknown"));
  }
  const ok = failures.length === 0 && completed.ok;
  return {
    ok,
    classification: ok ? "cleaned" : "recovery-required",
    failures,
    storage: storageSummary,
    fixtures: {
      deleted: fixtureOutcomes.filter((o) => o.status === "deleted").length,
      failed: fixtureOutcomes.filter((o) => o.status !== "deleted").length,
      outcomes: fixtureOutcomes,
    },
    manifest: {
      checkpoint,
      completed,
      state: completed.ok ? "persisted" : "failed",
    },
    attemptId: safeAttemptId,
  };
}

async function run() {
  console.log("==================================================================");
  console.log("  UPLOAD FORMAT VERIFICATION (PNG / WEBP / MULTI-IMAGE / PERSISTENCE)");
  console.log("==================================================================");

  try {
    const ping = await fetch(BASE + "/api/auth/csrf");
    assert(ping.status === 200, "dev server not reachable");
    console.log("\n  Dev server reachable\n");
  } catch {
    console.error("\nERROR: dev server not reachable. Start it with: npm run dev");
    process.exit(1);
  }

  await mongoose.connect(process.env.MONGODB_URI, { dbName: DB_NAME });
  const mongoDb = mongoose.connection.db;
  const User = mongoose.models.User_FMT || mongoose.model("User_FMT", UserSchema);
  const Supplier = mongoose.models.Supplier_FMT || mongoose.model("Supplier_FMT", SupplierSchema);
  const categoryModel = createCollectionModel(mongoDb.collection("categories"));
  const productModel = createCollectionModel(mongoDb.collection("products"));

  // B3: no broad sweep of previous test data. Every run uses fresh unique
  // identities and only deletes resources whose exact _id or exact 201 key it
  // captured in this run.
  const registry = createRunRegistry({
    suiteName: CLEANUP_SUITE,
    runId: RUN.runId,
    endpoint: process.env.LIARA_ENDPOINT,
    bucket: process.env.LIARA_BUCKET_NAME,
    expectedNamespace: PUBLIC_UPLOAD_NAMESPACE,
    appUrl: process.env.NEXT_PUBLIC_APP_URL || BASE,
  });
  const fixtures = [];
  let cleanupFailed = false;
  let cleanupResult = null;

  try {
    const suppUser = await User.create({
      name: "FmtVer Supplier", phone: RUN.supplierPhone, passwordHash: await bcrypt.hash(SUPP_PASS, 10), role: "supplier", isActive: true,
    });
    const suppTracked = trackOwnedFixture(fixtures, {
      model: User, collection: "users", doc: suppUser, label: "supplier-user",
      ownership: [{ field: "phone", value: RUN.supplierPhone }, { field: "role", value: "supplier" }],
    });
    assert(suppTracked.ok, "supplier user tracking failed: " + suppTracked.reason);
    const suppDoc = await Supplier.create({
      user: suppUser._id, businessName: RUN.businessName, contactPhone: RUN.supplierPhone, isActive: true,
    });
    const supplierTracked = trackOwnedFixture(fixtures, {
      model: Supplier, collection: "suppliers", doc: suppDoc, label: "supplier",
      ownership: [{ field: "businessName", value: RUN.businessName }, { field: "user", value: suppUser._id }],
    });
    assert(supplierTracked.ok, "supplier tracking failed: " + supplierTracked.reason);
    await User.findByIdAndUpdate(suppUser._id, { $set: { supplier: suppDoc._id } });

    let adminJar = null;
    await testAsync("Seed admin login (09120000000)", async () => {
      adminJar = await login(ADMIN_PHONE, ADMIN_PASS);
      assert(adminJar.header().includes("session-token"), "no session cookie");
    });

    let categoryId = null;
    await testAsync("Create category via admin API", async () => {
      const res = await http("POST", "/api/admin/categories", adminJar, {
        name: RUN.categoryName, slug: RUN.categorySlug, isActive: true,
      });
      assert(res.status === 201, "expected 201, got " + res.status + " " + JSON.stringify(res.data).slice(0, 150));
      categoryId = res.data && res.data._id;
      assert(categoryId, "no category _id returned");
      const tracked = trackOwnedFixture(fixtures, {
        model: categoryModel, collection: "categories", doc: { _id: categoryId }, label: "category",
        ownership: [{ field: "name", value: RUN.categoryName }, { field: "slug", value: RUN.categorySlug }],
      });
      assert(tracked.ok, "category tracking failed: " + tracked.reason);
    });

    const uploaded = {};
    await testAsync("PNG upload -> 201 + S3 URL", async () => {
      const fd = new FormData();
      fd.append("purpose", "product-image");
      fd.append("file", new File([makePngBuffer()], "fmt-blue.png", { type: "image/png" }));
      const res = await http("POST", "/api/upload", adminJar, fd);
      assert(res.status === 201, "expected 201, got " + res.status + " " + JSON.stringify(res.data).slice(0, 150));
      assert(typeof res.data.url === "string" && res.data.url.startsWith("http"), "no URL returned");
      assert(typeof res.data.key === "string" && res.data.key.startsWith("public/images/"), "unexpected key namespace: " + String(res.data.key).slice(0, 40));
      const tracked = recordUploadResponse({ registry, response: res });
      if (!tracked.ok) {
        console.log("\n      ORPHAN-RISK: 201 upload response could not be registered (" + tracked.reason + ")");
      }
      uploaded.png = res.data.url;
      console.log("\n      url=" + res.data.url.slice(0, 90) + "...");
    });

    await testAsync("WEBP upload -> 201 + S3 URL", async () => {
      const fd = new FormData();
      fd.append("purpose", "product-image");
      fd.append("file", new File([makeWebpBuffer()], "fmt-green.webp", { type: "image/webp" }));
      const res = await http("POST", "/api/upload", adminJar, fd);
      assert(res.status === 201, "expected 201, got " + res.status + " " + JSON.stringify(res.data).slice(0, 150));
      assert(res.data.mimeType === "image/webp", "wrong mime: " + res.data.mimeType);
      const tracked = recordUploadResponse({ registry, response: res });
      if (!tracked.ok) {
        console.log("\n      ORPHAN-RISK: 201 upload response could not be registered (" + tracked.reason + ")");
      }
      uploaded.webp = res.data.url;
    });

    await testAsync("JPG upload -> 201 + S3 URL", async () => {
      const fd = new FormData();
      fd.append("purpose", "product-image");
      fd.append("file", new File([makeJpegBuffer()], "fmt-red.jpg", { type: "image/jpeg" }));
      const res = await http("POST", "/api/upload", adminJar, fd);
      assert(res.status === 201, "expected 201, got " + res.status + " " + JSON.stringify(res.data).slice(0, 150));
      assert(res.data.mimeType === "image/jpeg", "wrong mime: " + res.data.mimeType);
      const tracked = recordUploadResponse({ registry, response: res });
      if (!tracked.ok) {
        console.log("\n      ORPHAN-RISK: 201 upload response could not be registered (" + tracked.reason + ")");
      }
      uploaded.jpg = res.data.url;
    });

    let productId = null;
    await testAsync("Create product with 3 images (JPG+PNG+WEBP)", async () => {
      const res = await http("POST", "/api/admin/products", adminJar, {
        name: RUN.productName, slug: RUN.productSlug, description: "format test",
        category: categoryId, supplier: String(suppDoc._id),
        price: 10000, supplierPrice: 5000, stock: 5, isActive: true,
        images: [uploaded.jpg, uploaded.png, uploaded.webp],
      });
      assert(res.status === 201, "expected 201, got " + res.status + " " + JSON.stringify(res.data).slice(0, 200));
      productId = res.data && res.data._id;
      assert(productId, "no product _id returned");
      const tracked = trackOwnedFixture(fixtures, {
        model: productModel, collection: "products", doc: { _id: productId }, label: "product",
        ownership: [{ field: "name", value: RUN.productName }, { field: "slug", value: RUN.productSlug }],
      });
      assert(tracked.ok, "product tracking failed: " + tracked.reason);
      assert(Array.isArray(res.data.images) && res.data.images.length === 3, "expected 3 images, got " + JSON.stringify(res.data.images));
    });

    await testAsync("MongoDB persistence: product.images[] = all 3 URLs", async () => {
      const doc = await mongoose.connection.db.collection("products").findOne({ _id: new mongoose.Types.ObjectId(productId) });
      assert(doc, "product not found in MongoDB");
      assert(Array.isArray(doc.images) && doc.images.length === 3, "MongoDB images wrong: " + JSON.stringify(doc.images));
      assert(doc.images.includes(uploaded.jpg) && doc.images.includes(uploaded.png) && doc.images.includes(uploaded.webp), "URLs don't match uploaded [" + uploaded.jpg + ", " + uploaded.png + ", " + uploaded.webp + "]");
    });

    await testAsync("Edit product: add 4th image", async () => {
      const res = await http("PUT", "/api/admin/products?id=" + productId, adminJar, {
        name: RUN.productName, slug: RUN.productSlug, description: "format test",
        category: categoryId, supplier: String(suppDoc._id),
        price: 10000, supplierPrice: 5000, stock: 5, isActive: true,
        images: [uploaded.jpg, uploaded.png, uploaded.webp, uploaded.png],
      });
      assert(res.status === 200, "expected 200, got " + res.status + " " + JSON.stringify(res.data).slice(0, 200));
      assert(res.data.images.length === 4, "expected 4 images after add");
    });

    await testAsync("Edit product: remove one image", async () => {
      const res = await http("PUT", "/api/admin/products?id=" + productId, adminJar, {
        name: RUN.productName, slug: RUN.productSlug, description: "format test",
        category: categoryId, supplier: String(suppDoc._id),
        price: 10000, supplierPrice: 5000, stock: 5, isActive: true,
        images: [uploaded.jpg, uploaded.webp],
      });
      assert(res.status === 200, "expected 200, got " + res.status);
      assert(res.data.images.length === 2, "expected 2 images after removal");
    });
  } catch (error) {
    failed += 1;
    console.log("\n  Unexpected suite error: " + ((error && error.message) || "error"));
  } finally {
    // ================= CLEANUP (exact, ownership-verified, fail-closed) =================
    console.log("\nCleaning up test resources...");
    try {
      const ownership = mongoDb ? createFileRecordOwnership(mongoDb) : null;
      const s3Info = buildS3Client(process.env);
      cleanupResult = await cleanupTestResources({
        registry,
        s3: s3Info ? s3Info.client : null,
        bucket: s3Info ? s3Info.bucket : (registry.bucket || null),
        inspectFileRecord: ownership ? ownership.inspectFileRecord : undefined,
        deleteFileRecord: ownership ? ownership.deleteFileRecord : undefined,
        fixtures,
        manifestPath: resolveRecoveryManifestPath(process.env),
        runId: RUN.runId,
      });
    } catch (error) {
      cleanupFailed = true;
      console.log("  Cleanup: FAILED (unexpected error: " + ((error && error.name) || "error") + ")");
    }
    if (cleanupResult && cleanupResult.ok) {
      console.log("  Cleanup: OK");
    } else if (cleanupResult) {
      cleanupFailed = true;
      console.log(
        "  Cleanup: FAILED (classification=" + cleanupResult.classification +
          ", manifest=" + cleanupResult.manifest.state + ")"
      );
      for (const failure of cleanupResult.failures || []) {
        console.log("    - " + failure);
      }
    }
  }

  console.log("\n==================================================================");
  console.log("  RESULTS");
  console.log("==================================================================");
  console.log("  Total:   " + total);
  console.log("  Passed:  " + passed);
  console.log("  Failed:  " + failed);
  console.log("  Cleanup: " + (cleanupFailed ? "FAILED" : "OK"));
  console.log(
    "  Status:  " +
      (failed === 0 && !cleanupFailed
        ? "ALL PASSED"
        : failed + " TEST(S) FAILED" + (cleanupFailed ? ", CLEANUP FAILED" : ""))
  );
  console.log("==================================================================");

  await mongoose.disconnect();
  if (failed > 0 || cleanupFailed) process.exit(1);
}

module.exports = {
  createRunIdentity,
  isExactScalarValue,
  isExactDocumentId,
  createCollectionModel,
  trackOwnedFixture,
  deleteOwnedDocument,
  cleanupTestResources,
  recordUploadResponse,
};

if (require.main === module) {
  run().catch((err) => { console.error("\nTest suite error:", err); process.exit(1); });
}
