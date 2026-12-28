/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict");
const bcrypt = require("bcryptjs");
const mongoose = require("mongoose");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { S3Client, ListObjectsV2Command } = require("@aws-sdk/client-s3");
const { createRunRegistry, createFileRecordOwnership, beginRecoveryManifestAttempt, cleanupRunRegistry, completeRecoveryManifestAttempt, readRecoveryManifest, appendRecoveryManifestEntries } = require("../lib/storage-cleanup.js");

const base = "http://127.0.0.1:3000";
const run = process.env.B6A_RUN_ID;
assert.match(run || "", /^[0-9]+-[0-9]+$/);
assert.equal(process.env.B6A_INVOCATION_PROVENANCE, "ci-b6a-local");
assert.equal(process.env.MONGODB_URI, "mongodb://127.0.0.1:27018/marlooai?directConnection=true");
assert.equal(process.env.LIARA_BUCKET_NAME, `b6-${run}`);
const phone = `09${String(process.pid).padStart(9, "0").slice(-9)}`;
const password = `b6-pass-${run}`;
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+X2ND1wAAAABJRU5ErkJggg==", "base64");
const pdf = Buffer.from("%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF\n");
const client = new S3Client({ endpoint: process.env.B6A_S3_ENDPOINT, region: process.env.B6A_REGION, forcePathStyle: true, credentials: { accessKeyId: process.env.B6A_ACCESS_KEY, secretAccessKey: process.env.B6A_SECRET_KEY } });
let db;
const keys = [];
const registries = new Map();
const manifestDir = fs.mkdtempSync(path.join(os.tmpdir(), `b6a-recovery-${run}-`));
const manifestPath = path.join(manifestDir, "manifest.json");
const bucket = process.env.B6A_BUCKET;
const suiteName = "b6a-app-flow";
let destructiveCalls = 0;
function registryFor(purpose) {
  const namespace = { "product-image": "public/images", "cms-image": "public/cms", "private-document": "private/documents" }[purpose];
  assert.ok(namespace);
  if (!registries.has(namespace)) registries.set(namespace, createRunRegistry({ suiteName, endpoint: process.env.B6A_S3_ENDPOINT, bucket, expectedNamespace: namespace, appUrl: base, runId: run }));
  return registries.get(namespace);
}
function pending(key, namespace) { return { suiteName, runId: run, bucket, key, namespace, failureClass: "cleanup-pending", failureReason: "cleanup-in-progress-or-interrupted", storageResult: "not-attempted", databaseResult: "not-attempted" }; }
function failureFrom(outcome) { return { ...pending(outcome.key, outcome.namespace), failureClass: outcome.classification, failureReason: outcome.reason, storageResult: outcome.storageResult, databaseResult: outcome.databaseResult }; }
async function exists(key) { const result = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: key })); return (result.Contents || []).some(item => item.Key === key); }
async function cleanup(registry, attemptId, options = {}) {
  const entries = registry.entries().map(item => pending(item.key, registry.expectedNamespace));
  const checkpoint = beginRecoveryManifestAttempt({ manifestPath: options.manifestPath || manifestPath, attemptId, entries });
  if (!checkpoint.ok) return { ok: false, checkpoint, summary: null, completed: null };
  const owner = createFileRecordOwnership(db);
  const exactS3 = { send: async command => {
    destructiveCalls += 1;
    if (options.failStorageKey === command.input.Key) throw new Error("SyntheticS3DeleteFailure");
    return client.send(command);
  } };
  const exactFileDelete = async (key, id) => {
    destructiveCalls += 1;
    if (options.failFileKey === key) throw new Error("SyntheticFileDeleteFailure");
    return owner.deleteFileRecord(key, id);
  };
  const summary = await cleanupRunRegistry({ registry, s3: exactS3, bucket, inspectFileRecord: owner.inspectFileRecord, deleteFileRecord: exactFileDelete, log: { warn() {} } });
  const failureEntries = summary.outcomes.filter(item => item.classification !== "cleaned").map(failureFrom);
  const completed = completeRecoveryManifestAttempt({ manifestPath, attemptId, failureEntries });
  return { ok: completed.ok && failureEntries.length === 0, checkpoint, summary, completed };
}
function check(ok, label) { if (!ok) throw new Error(`B6A ${label}`); console.log(JSON.stringify({ event: "B6A_PASS", label })); }
async function request(path, options = {}) { return fetch(new URL(path, base), { redirect: "manual", signal: AbortSignal.timeout(15000), ...options }); }
async function login() {
  const cookies = [];
  const csrf = await request("/api/auth/csrf");
  for (const header of csrf.headers.getSetCookie()) cookies.push(header.split(";", 1)[0]);
  const token = (await csrf.json()).csrfToken;
  const body = new URLSearchParams({ csrfToken: token, phone, password, json: "true" });
  const response = await request("/api/auth/callback/credentials", { method: "POST", headers: { cookie: cookies.join("; "), "content-type": "application/x-www-form-urlencoded", "X-Requested-With": "XMLHttpRequest" }, body });
  check(response.status === 200, "admin credentials login");
  for (const header of response.headers.getSetCookie()) cookies.push(header.split(";", 1)[0]);
  const cookie = cookies.join("; ");
  const session = await request("/api/auth/session", { headers: { cookie } });
  check(Boolean((await session.json()).user), "authenticated session");
  return cookie;
}
async function upload(cookie, purpose, bytes, type) {
  const form = new FormData();
  form.append("purpose", purpose);
  form.append("file", new Blob([bytes], { type }), purpose === "private-document" ? "receipt.pdf" : "image.png");
  const response = await request("/api/upload", { method: "POST", headers: { cookie }, body: form });
  const payload = await response.json();
  check(response.status === 201, `${purpose} upload ${response.status} ${payload.code || ""}`);
  const registration = registryFor(purpose).registerUploadResponse({ response: { status: response.status, data: payload } });
  check(registration.ok && registration.key === payload.key, `${purpose} authoritative key registered`);
  keys.push(payload.key);
  return payload;
}
async function main() {
  await mongoose.connect(process.env.MONGODB_URI, { dbName: "marlooai", serverSelectionTimeoutMS: 5000 });
  db = mongoose.connection.db;
  const collections = await db.listCollections().toArray();
  check(collections.length === 0, "fresh MongoDB application database");
  await db.collection("b6runmarkers").insertOne({ run, createdAt: new Date() });
  const marker = await db.collection("b6runmarkers").findOne({ run });
  check(Boolean(marker), "run marker read-back");
  const adminId = new mongoose.Types.ObjectId();
  await db.collection("users").insertOne({ _id: adminId, name: `B6A ${run}`, phone, passwordHash: await bcrypt.hash(password, 10), role: "admin", isActive: true, createdAt: new Date(), updatedAt: new Date() });
  for (let i = 0; i < 60; i++) {
    try { if ((await request("/api/health")).status === 200) break; } catch { /* app starting */ }
    if (i === 59) throw new Error("app readiness timeout");
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  const cookie = await login();
  const product = await upload(cookie, "product-image", png, "image/png");
  const cms = await upload(cookie, "cms-image", png, "image/png");
  const privateFile = await upload(cookie, "private-document", pdf, "application/pdf");
  for (const item of [product, cms]) {
    check(item.url.startsWith(`${base}/public/`), `${item.purpose} app URL`);
    const get = await request(item.url);
    check(get.status === 200 && Buffer.from(await get.arrayBuffer()).equals(png), `${item.purpose} anonymous GET bytes`);
    check((await request(item.url, { method: "HEAD" })).status === 200, `${item.purpose} anonymous HEAD`);
    check(Boolean(await db.collection("files").findOne({ key: item.key, uploadedBy: adminId })), `${item.purpose} File ownership`);
  }
  check(privateFile.url.startsWith("/api/files/private/documents/"), "private app URL");
  check((await request(privateFile.url)).status !== 200, "private anonymous rejection");
  const owned = await request(privateFile.url, { headers: { cookie } });
  check(owned.status === 200 && Buffer.from(await owned.arrayBuffer()).equals(pdf), "private owner GET bytes");
  check((await request(privateFile.url, { method: "HEAD", headers: { cookie } })).status === 200, "private owner HEAD");
  check((await request(`/public/images/${privateFile.key.slice("private/documents/".length)}`)).status !== 200, "private to public crossover rejected");
  check((await request(`/api/files/${product.key}`, { headers: { cookie } })).status !== 200, "public to private crossover rejected");
  const invalid = new FormData(); invalid.append("purpose", "product-image"); invalid.append("file", new Blob([pdf], { type: "image/png" }), "bad.png");
  check((await request("/api/upload", { method: "POST", headers: { cookie }, body: invalid })).status !== 201, "invalid image rejected");
  for (const key of keys) check(Boolean(await db.collection("files").findOne({ key, uploadedBy: adminId })), `persisted exact File ${key}`);
  // A deliberately invalid checkpoint path must stop before any destructive callback.
  const productRegistry = registryFor("product-image");
  const blockedPath = path.join(manifestDir, "blocked-parent", "manifest.json");
  fs.writeFileSync(path.dirname(blockedPath), "not-a-directory");
  const callsBefore = destructiveCalls;
  const blocked = await cleanup(productRegistry, `blocked-${run}`, { manifestPath: blockedPath });
  check(!blocked.ok && !blocked.checkpoint.ok && destructiveCalls === callsBefore, "checkpoint failure invokes zero delete callbacks");
  check(await exists(product.key) && Boolean(await db.collection("files").findOne({ key: product.key })), "checkpoint failure retains object and File");
  check(Boolean(await db.collection("b6runmarkers").findOne({ run })), "checkpoint failure retains owned fixture");

  // The earlier unrelated entry must survive every begin/complete transaction.
  const unrelated = { ...pending("public/images/2099/01/01/unrelated.png", "public/images"), state: "unresolved", failureClass: "prior-unresolved", failureReason: "prior-unresolved" };
  check(appendRecoveryManifestEntries({ manifestPath, entries: [unrelated] }).ok, "prior unresolved manifest entry seeded");
  const s3Fault = await cleanup(productRegistry, `s3-fault-${run}`, { failStorageKey: product.key });
  check(!s3Fault.ok && s3Fault.summary.failed === 1 && s3Fault.completed.ok, "injected exact S3 delete failure recorded");
  check(await exists(product.key) && Boolean(await db.collection("files").findOne({ key: product.key })), "S3 fault retains object and File");
  const s3Manifest = readRecoveryManifest(manifestPath);
  check(s3Manifest.ok && s3Manifest.entries.some(entry => entry.key === product.key && entry.storageResult === "failed"), "S3 fault retained recovery entry");

  const cmsRegistry = registryFor("cms-image");
  const dbFault = await cleanup(cmsRegistry, `db-fault-${run}`, { failFileKey: cms.key });
  check(!dbFault.ok && dbFault.summary.dbFailed === 1 && dbFault.completed.ok, "injected exact File deletion failure recorded");
  check(!(await exists(cms.key)) && Boolean(await db.collection("files").findOne({ key: cms.key })), "DB fault leaves exact File after real object delete");
  const dbManifest = readRecoveryManifest(manifestPath);
  check(dbManifest.ok && dbManifest.entries.some(entry => entry.key === cms.key && entry.databaseResult === "failed"), "DB fault retained recovery entry");

  const recoveredProduct = await cleanup(productRegistry, `recover-product-${run}`);
  check(recoveredProduct.ok && !(await exists(product.key)) && !(await db.collection("files").findOne({ key: product.key })), "exact product recovery");
  // Object is already gone; S3 DeleteObject remains idempotent and ownership still proves the File.
  const recoveredCms = await cleanup(cmsRegistry, `recover-cms-${run}`);
  check(recoveredCms.ok && !(await db.collection("files").findOne({ key: cms.key })), "exact CMS File recovery");
  const recoveredPrivate = await cleanup(registryFor("private-document"), `recover-private-${run}`);
  check(recoveredPrivate.ok && !(await exists(privateFile.key)) && !(await db.collection("files").findOne({ key: privateFile.key })), "exact private recovery");
  const manifest = readRecoveryManifest(manifestPath);
  check(manifest.ok && manifest.entries.some(entry => entry.key === unrelated.key), "prior unrelated manifest entry preserved");
  check(manifest.entries.some(entry => entry.key === product.key && entry.attemptId === `s3-fault-${run}`) && manifest.entries.some(entry => entry.key === cms.key && entry.attemptId === `db-fault-${run}`), "prior failed attempt evidence preserved");
  check(!manifest.entries.some(entry => entry.state === "cleanup-pending" && entry.attemptId.startsWith("recover-")), "recovery attempts completed");
  const fixtureCheckpoint = beginRecoveryManifestAttempt({ manifestPath, attemptId: `fixture-${run}`, entries: [{ ...pending(null, "fixture/b6runmarkers"), failureClass: "fixture-pending", failureReason: "fixture-cleanup-pending" }] });
  check(fixtureCheckpoint.ok, "fixture cleanup checkpoint");
  const fixture = await db.collection("b6runmarkers").deleteOne({ _id: marker._id, run });
  check(fixture.deletedCount === 1, "exact owned fixture cleanup");
  check(completeRecoveryManifestAttempt({ manifestPath, attemptId: `fixture-${run}`, failureEntries: [] }).ok, "fixture checkpoint completed");
  const inventory = await client.send(new ListObjectsV2Command({ Bucket: bucket }));
  check((inventory.Contents || []).length === 0, "final bucket inventory empty");
}
main().catch(error => { console.error(error.stack || error.message); process.exitCode = 1; }).finally(async () => {
  // On failure the manifest and resources remain available within this run's
  // isolated container until CI teardown; never hide a failed cleanup.
  await mongoose.disconnect();
});
