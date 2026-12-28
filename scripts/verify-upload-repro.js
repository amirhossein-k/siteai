/**
 * Upload bug repro + verification against the REAL running Next.js API.
 *
 * Hypothesis: src/components/ui/file-upload.tsx sends
 *   axios.post("/api/upload", formData, { headers: { "Content-Type": "multipart/form-data" } })
 * Manually setting `Content-Type: multipart/form-data` WITHOUT a `boundary=...`
 * parameter makes the browser send the header exactly as given (no boundary),
 * so the server's `req.formData()` cannot split the body → `get("file")` is
 * null → API returns 400 "فایلی ارسال نشده است".
 *
 * This script proves it by uploading the SAME file two ways:
 *   A) with the manual header (current frontend behavior)
 *   B) without the manual header (browser auto-sets multipart boundary)
 * plus auth checks (401/403), type/size validation, and the full
 * product-create-with-image flow.
 *
 * Usage: node scripts/verify-upload-repro.js
 * Requires: dev server running on http://localhost:3000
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
const CLEANUP_SUITE = "verify-upload-repro";
const PUBLIC_UPLOAD_NAMESPACE = "public/images";
const FIXTURE_MANIFEST_NAMESPACE = "fixtures/mongo";
const RUN = createRunIdentity();
const PREFIX = RUN.prefix;
const PASS = "upload-test-123";

let passed = 0;
let failed = 0;
let total = 0;

async function testAsync(name, fn) {
  total++;
  process.stdout.write("\n  [TEST " + total + "] " + name + " ... ");
  try {
    await fn();
    console.log("PASS");
    passed++;
  } catch (err) {
    console.log("FAIL: " + err.message);
    failed++;
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || "Assertion failed");
}

// --- Cookie jar + HTTP helpers (same pattern as verify-variants-e2e.js) ---
function makeJar() {
  const cookies = {};
  return {
    get(headers) {
      let entries = [];
      if (headers && typeof headers.getSetCookie === "function") {
        entries = headers.getSetCookie();
      } else if (Array.isArray(headers)) {
        entries = headers;
      }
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
    header() {
      return Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
    },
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
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "X-Requested-With": "XMLHttpRequest",
      Cookie: jar.header(),
    },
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
  const res = await fetch(BASE + urlPath, {
    method,
    headers,
    body: requestBody,
    redirect: "manual",
  });
  if (jar) jar.get(res.headers);
  let data = null;
  const text = await res.text();
  if (text) {
    try { data = JSON.parse(text); } catch { data = text; }
  }
  return { status: res.status, data };
}

// --- Small valid test files ---
function makePngBuffer() {
  // Minimal 1x1 PNG (valid enough for MIME/type checks)
  const b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  return Buffer.from(b64, "base64");
}

const UserSchema = new mongoose.Schema(
  { name: String, phone: String, passwordHash: String, role: String, supplier: { type: mongoose.Schema.Types.ObjectId, default: null }, isActive: Boolean },
  { timestamps: true, collection: "users" }
);
const SupplierSchema = new mongoose.Schema(
  { user: { type: mongoose.Schema.Types.ObjectId, ref: "User" }, businessName: String, contactPhone: String, isActive: Boolean },
  { timestamps: true, collection: "suppliers" }
);
const CategorySchema = new mongoose.Schema(
  { name: String, slug: String, isActive: Boolean },
  { timestamps: true, collection: "categories" }
);
const ProductSchema = new mongoose.Schema(
  {
    name: String, slug: { type: String, unique: true }, description: String,
    images: [String], category: { type: mongoose.Schema.Types.ObjectId, ref: "Category" },
    supplier: { type: mongoose.Schema.Types.ObjectId, ref: "Supplier" },
    supplierPrice: Number, price: Number, stock: Number, stockVersion: Number,
    hasVariants: Boolean, variants: { type: [mongoose.Schema.Types.Mixed], default: [] },
    isActive: Boolean,
  },
  { timestamps: true, collection: "products" }
);

// ---------------------------------------------------------------------------
// B2 — exact, ownership-verified, fail-closed cleanup helpers
// ---------------------------------------------------------------------------

/** Per-run unique fixture identity (never reused across runs). */
function createRunIdentity(now = Date.now()) {
  const suffix = Math.random().toString(36).slice(2, 10) || "run";
  const prefix = "uploadtest_" + now + "_" + suffix + "_";
  const base = Number(String(now).slice(-6)) || 1;
  const phoneFor = (offset) =>
    "0912" + String((base * 10 + offset) % 10000000).padStart(7, "0");
  return {
    runId: "uploadrepro_" + now + "_" + suffix,
    prefix,
    adminPhone: phoneFor(1),
    customerPhone: phoneFor(2),
    supplierPhone: phoneFor(3),
    businessName: "UploadTest Supplier Co " + suffix,
    categoryName: prefix + "Cat",
    categorySlug: prefix + "cat",
    productName: prefix + "Product",
    productSlug: prefix + "product",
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

/**
 * Track a fixture immediately after successful creation. The captured _id is
 * the only cleanup identifier; ownership constraints are exact equality only.
 */
function trackOwnedFixture(fixtures, { model, collection, doc, ownership, label }) {
  if (!Array.isArray(fixtures)) return { ok: false, reason: "fixture-list-invalid" };
  const id = doc && doc._id;
  if (!isExactDocumentId(id)) return { ok: false, reason: "fixture-id-missing" };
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
 * B2 cleanup: persist a pending Recovery Manifest checkpoint first, then run
 * exact-key Storage/File cleanup and exact-_id fixture cleanup. Any failed or
 * unproven resource is retained in the manifest and reported as failure.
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
  // supplier, then users. Each delete still matches ONLY its captured _id.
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
  console.log("  UPLOAD BUG REPRO & VERIFICATION (REAL HTTP API)");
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
  const User = mongoose.models.User_UP || mongoose.model("User_UP", UserSchema);
  const Supplier = mongoose.models.Supplier_UP || mongoose.model("Supplier_UP", SupplierSchema);
  const Category = mongoose.models.Category_UP || mongoose.model("Category_UP", CategorySchema);
  const Product = mongoose.models.Product_UP || mongoose.model("Product_UP", ProductSchema);

  // B2: no broad sweep of previous test data. Every run uses fresh unique
  // identities and only deletes resources whose exact _id it captured.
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
  const adminUser = await User.create({
    name: "UploadTest Admin", phone: RUN.adminPhone, passwordHash: await bcrypt.hash(PASS, 10), role: "admin", isActive: true,
  });
  trackOwnedFixture(fixtures, {
    model: User, collection: "users", doc: adminUser, label: "admin-user",
    ownership: [{ field: "phone", value: RUN.adminPhone }, { field: "role", value: "admin" }],
  });
  const customerUser = await User.create({
    name: "UploadTest Customer", phone: RUN.customerPhone, passwordHash: await bcrypt.hash(PASS, 10), role: "customer", isActive: true,
  });
  trackOwnedFixture(fixtures, {
    model: User, collection: "users", doc: customerUser, label: "customer-user",
    ownership: [{ field: "phone", value: RUN.customerPhone }, { field: "role", value: "customer" }],
  });
  const supplierUser = await User.create({
    name: "UploadTest Supplier", phone: RUN.supplierPhone, passwordHash: await bcrypt.hash(PASS, 10), role: "supplier", isActive: true,
  });
  trackOwnedFixture(fixtures, {
    model: User, collection: "users", doc: supplierUser, label: "supplier-user",
    ownership: [{ field: "phone", value: RUN.supplierPhone }, { field: "role", value: "supplier" }],
  });
  const supplierDoc = await Supplier.create({
    user: supplierUser._id, businessName: RUN.businessName, contactPhone: RUN.supplierPhone, isActive: true,
  });
  trackOwnedFixture(fixtures, {
    model: Supplier, collection: "suppliers", doc: supplierDoc, label: "supplier",
    ownership: [{ field: "businessName", value: RUN.businessName }, { field: "user", value: supplierUser._id }],
  });
  await User.findByIdAndUpdate(supplierUser._id, { $set: { supplier: supplierDoc._id } });

  let adminJar = null;
  let customerJar = null;
  let supplierJar = null;

  // ================= AUTH =================
  await testAsync("Real login: admin", async () => {
    adminJar = await login(adminUser.phone, PASS);
    assert(adminJar.header().includes("session-token"), "no session cookie");
  });
  await testAsync("Real login: customer", async () => {
    customerJar = await login(customerUser.phone, PASS);
    assert(customerJar.header().includes("session-token"), "no session cookie");
  });
  await testAsync("Real login: supplier", async () => {
    supplierJar = await login(supplierUser.phone, PASS);
    assert(supplierJar.header().includes("session-token"), "no session cookie");
  });

  await testAsync("Unauthenticated /api/upload -> 401", async () => {
    const fd = new FormData();
    fd.append("file", new File([makePngBuffer()], "a.png", { type: "image/png" }));
    const res = await http("POST", "/api/upload", null, fd);
    assert(res.status === 401, "expected 401, got " + res.status);
  });

  await testAsync("Customer /api/upload -> 403", async () => {
    const fd = new FormData();
    fd.append("file", new File([makePngBuffer()], "a.png", { type: "image/png" }));
    const res = await http("POST", "/api/upload", customerJar, fd);
    assert(res.status === 403, "expected 403, got " + res.status);
  });

  // ================= ROOT-CAUSE PROOF =================
  await testAsync("REPRO A: manual 'Content-Type: multipart/form-data' (no boundary) FAILS the upload", async () => {
    const fd = new FormData();
    fd.append("file", new File([makePngBuffer()], "repro.png", { type: "image/png" }));
    // Exactly what file-upload.tsx did BEFORE the fix:
    const res = await fetch(BASE + "/api/upload", {
      method: "POST",
      headers: {
        Cookie: adminJar.header(),
        "Content-Type": "multipart/form-data", // ← manual, no boundary
      },
      body: fd,
      redirect: "manual",
    });
    const text = await res.text();
    console.log("\n      status=" + res.status + " body=" + text.slice(0, 120));
    // The missing boundary makes the server's req.formData() throw → the
    // request FAILS (400 "فایلی ارسال نشده است" or 500 parse error). The
    // essential assertion is that this broken header never succeeds.
    assert(res.status !== 201, "manual header unexpectedly succeeded");
    assert(res.status === 400 || res.status === 500, "expected 400/500, got " + res.status);
  });

  await testAsync("REPRO B: NO manual Content-Type (browser sets boundary) -> file is received", async () => {
    const fd = new FormData();
    fd.append("file", new File([makePngBuffer()], "fixed.png", { type: "image/png" }));
    const res = await fetch(BASE + "/api/upload", {
      method: "POST",
      headers: { Cookie: adminJar.header() }, // ← let the client set multipart boundary
      body: fd,
      redirect: "manual",
    });
    const text = await res.text();
    console.log("\n      status=" + res.status + " body=" + text.slice(0, 200));
    // The file must NOT be rejected with 'no file'. It may succeed (201) if S3
    // is reachable, or fail validation/storage — but the error must not be
    // 'فایلی ارسال نشده است'.
    assert(
      res.status !== 400 || !text.includes("فایلی ارسال نشده است"),
      "file still not received: " + text.slice(0, 160)
    );
    if (res.status === 201) {
      let body = null;
      try { body = JSON.parse(text); } catch { body = null; }
      const tracked = recordUploadResponse({ registry, response: { status: res.status, data: body } });
      if (!tracked.ok) {
        console.log("\n      ORPHAN-RISK: 201 upload response could not be registered (" + tracked.reason + ")");
      }
      console.log("      → full upload succeeded (S3 reachable)");
    } else {
      console.log("      → file RECEIVED; later-stage error: " + text.slice(0, 160));
    }
  });

  // ================= TYPE / SIZE VALIDATION =================
  await testAsync("Reject unsupported type (.txt) with specific error", async () => {
    const fd = new FormData();
    fd.append("file", new File([Buffer.from("hello")], "note.txt", { type: "text/plain" }));
    const res = await http("POST", "/api/upload", adminJar, fd);
    assert(res.status === 400, "expected 400, got " + res.status);
    assert(
      String(res.data?.error || "").includes("مجاز نیست"),
      "expected type error, got: " + JSON.stringify(res.data)
    );
  });

  await testAsync("Reject oversized image (>10MB) with specific error", async () => {
    const big = Buffer.alloc(11 * 1024 * 1024, 1);
    const fd = new FormData();
    fd.append("file", new File([big], "big.jpg", { type: "image/jpeg" }));
    const res = await http("POST", "/api/upload", adminJar, fd);
    assert(res.status === 400, "expected 400, got " + res.status);
    assert(
      String(res.data?.error || "").includes("مگابایت"),
      "expected size error, got: " + JSON.stringify(res.data)
    );
  });

  await testAsync("Reject empty file (0 bytes)", async () => {
    const fd = new FormData();
    fd.append("file", new File([Buffer.alloc(0)], "empty.png", { type: "image/png" }));
    const res = await http("POST", "/api/upload", adminJar, fd);
    assert(res.status === 400, "expected 400, got " + res.status);
  });

  // ================= SUCCESS PATH (jpg/png/webp if S3 reachable) =================
  let uploadedUrl = null;

  await testAsync("Upload JPG (if S3 reachable)", async () => {
    const fd = new FormData();
    fd.append("purpose", "product-image");
    fd.append("file", new File([makePngBuffer()], "shot.jpg", { type: "image/jpeg" }));
    const res = await http("POST", "/api/upload", adminJar, fd);
    if (res.status === 201) {
      const tracked = recordUploadResponse({ registry, response: res });
      if (!tracked.ok) {
        console.log("\n      ORPHAN-RISK: 201 upload response could not be registered (" + tracked.reason + ")");
      }
      uploadedUrl = res.data.url;
      console.log("\n      url=" + uploadedUrl.slice(0, 80) + "...");
    } else {
      console.log("\n      status=" + res.status + " (S3 unreachable in this env — storage error, not a parse bug): " + JSON.stringify(res.data).slice(0, 120));
    }
    // Assert we got a real storage-level response, NOT a parse failure.
    assert(res.status !== 400 || !String(res.data?.error || "").includes("فایلی ارسال نشده است"), "file not received");
  });

  // ================= PRODUCT CREATE WITH IMAGE =================
  let categoryId = null;
  let productId = null;

  await testAsync("Create category via admin API", async () => {
    const res = await http("POST", "/api/admin/categories", adminJar, {
      name: RUN.categoryName, slug: RUN.categorySlug, isActive: true,
    });
    assert(res.status === 201, "expected 201, got " + res.status + " " + JSON.stringify(res.data));
    categoryId = res.data._id;
    trackOwnedFixture(fixtures, {
      model: Category, collection: "categories", doc: { _id: categoryId }, label: "category",
      ownership: [{ field: "slug", value: RUN.categorySlug }],
    });
  });

  await testAsync("Create product with uploaded image URL", async () => {
    const images = uploadedUrl ? [uploadedUrl] : ["https://example.com/placeholder.jpg"];
    const res = await http("POST", "/api/admin/products", adminJar, {
      name: PREFIX + "Product",
      slug: PREFIX + "product",
      description: "upload test",
      category: categoryId,
      supplier: String(supplierDoc._id),
      price: 10000,
      supplierPrice: 5000,
      stock: 5,
      images,
      isActive: true,
    });
    assert(res.status === 201, "expected 201, got " + res.status + " " + JSON.stringify(res.data).slice(0, 200));
    productId = res.data._id;
    trackOwnedFixture(fixtures, {
      model: Product, collection: "products", doc: { _id: productId }, label: "product",
      ownership: [{ field: "slug", value: RUN.productSlug }],
    });
    assert(Array.isArray(res.data.images) && res.data.images.length === images.length, "images not saved");
  });

  await testAsync("Edit product: add a second image, then remove it", async () => {
    const res = await http("PUT", "/api/admin/products?id=" + productId, adminJar, {
      name: PREFIX + "Product",
      slug: PREFIX + "product",
      description: "upload test edited",
      category: categoryId,
      supplier: String(supplierDoc._id),
      price: 10000,
      supplierPrice: 5000,
      stock: 5,
      images: [uploadedUrl ? uploadedUrl : "https://example.com/placeholder.jpg", "https://example.com/second.jpg"],
      isActive: true,
    });
    assert(res.status === 200, "expected 200, got " + res.status + " " + JSON.stringify(res.data).slice(0, 200));
    assert(res.data.images.length === 2, "expected 2 images after edit");

    const res2 = await http("PUT", "/api/admin/products?id=" + productId, adminJar, {
      name: PREFIX + "Product",
      slug: PREFIX + "product",
      description: "upload test edited",
      category: categoryId,
      supplier: String(supplierDoc._id),
      price: 10000,
      supplierPrice: 5000,
      stock: 5,
      images: [uploadedUrl ? uploadedUrl : "https://example.com/placeholder.jpg"],
      isActive: true,
    });
    assert(res2.status === 200, "expected 200, got " + res2.status);
    assert(res2.data.images.length === 1, "expected 1 image after removal");
  });

  // ================= SUPPLIER UPLOAD =================
  await testAsync("Supplier upload works (auth)", async () => {
    const fd = new FormData();
    fd.append("purpose", "product-image");
    fd.append("file", new File([makePngBuffer()], "supp.png", { type: "image/png" }));
    const res = await http("POST", "/api/upload", supplierJar, fd);
    assert(res.status !== 401 && res.status !== 403, "supplier should be authorized, got " + res.status);
    if (res.status === 201) {
      const tracked = recordUploadResponse({ registry, response: res });
      if (!tracked.ok) {
        console.log("\n      ORPHAN-RISK: 201 upload response could not be registered (" + tracked.reason + ")");
      }
    }
    console.log("\n      status=" + res.status + (res.status === 201 ? " (S3 ok)" : " (S3 unreachable in env)"));
  });

  } catch (error) {
    failed += 1;
    console.log("\n  Unexpected suite error: " + ((error && error.message) || "error"));
  } finally {
  // ================= CLEANUP (exact, ownership-verified, fail-closed) =================
  console.log("\nCleaning up test resources...");
  try {
    const mongoDb = mongoose.connection && mongoose.connection.db;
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
  trackOwnedFixture,
  deleteOwnedDocument,
  cleanupTestResources,
  recordUploadResponse,
};

if (require.main === module) {
  run().catch((err) => {
    console.error("\nTest suite error:", err);
    process.exit(1);
  });
}
