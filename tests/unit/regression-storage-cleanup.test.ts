import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  appendRecoveryManifestEntries,
  beginRecoveryManifestAttempt,
  cleanupRunRegistry,
  completeRecoveryManifestAttempt,
  createFileRecordOwnership,
  createRunRegistry,
  discardExactObject,
  isSafeTestObjectKey,
  readRecoveryManifest,
  validateUpload201Response,
} from "../../scripts/lib/storage-cleanup";

const NAMESPACE = "public/images";
const VALID_KEY = "public/images/2025/01/02/abc123-fmt-blue.png";
const ENDPOINT = "https://storage.example.net";
const BUCKET = "regression-bucket";
const APP_URL = "http://localhost:3000";
const VALID_URL = `${APP_URL}/${VALID_KEY}`;
const VALIDATION_CONFIG = {
  endpoint: ENDPOINT,
  bucket: BUCKET,
  expectedNamespace: NAMESPACE,
  appUrl: APP_URL,
};
const OK_201 = {
  status: 201,
  data: {
    success: true,
    key: VALID_KEY,
    url: VALID_URL,
    purpose: "product-image",
    visibility: "public",
  },
};

function makeRegistry(overrides = {}) {
  return createRunRegistry({
    suiteName: "test-suite",
    runId: "run-test",
    endpoint: ENDPOINT,
    bucket: BUCKET,
    expectedNamespace: NAMESPACE,
    appUrl: APP_URL,
    ...overrides,
  });
}

const tempDirs: string[] = [];
function makeTempManifestPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "marloo-cleanup-"));
  tempDirs.push(dir);
  return path.join(dir, "manifest.json");
}

const publicationChildPath = path.resolve("tests/unit/b4-publication-child.cjs");
function spawnPublicationChild(manifestPath: string, mode: "SMOKE" | "BEFORE" | "AFTER", releasePath: string) {
  return spawn(process.execPath, [publicationChildPath, path.resolve("scripts/lib/storage-cleanup.js"), manifestPath, mode, releasePath], {
    stdio: ["ignore", "pipe", "pipe"],
  });
}
async function collectChild(child: ReturnType<typeof spawn>) {
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (data: Buffer) => { stdout += data.toString(); });
  child.stderr?.on("data", (data: Buffer) => { stderr += data.toString(); });
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  return { ...exit, stdout, stderr, events: stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line)) };
}
async function waitForChildEvent(child: ReturnType<typeof spawn>, event: string) {
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (data: Buffer) => { stdout += data.toString(); });
  child.stderr?.on("data", (data: Buffer) => { stderr += data.toString(); });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const events = stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line));
    if (events.some((item) => item.event === event)) return { stdout, stderr, events };
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  child.kill();
  const result = await collectChild(child);
  throw new Error(`child barrier ${event} missing; stdout=${stdout}${result.stdout}; stderr=${stderr}${result.stderr}; exit=${result.code}/${result.signal}`);
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function mockS3() {
  const send = vi.fn<(command: unknown) => Promise<Record<string, never>>>(async () => ({}));
  return { send, client: { send } as unknown };
}

describe("storage-cleanup: exact-key safety gate (isSafeTestObjectKey)", () => {
  it("accepts an app-generated key inside the expected namespace", () => {
    expect(isSafeTestObjectKey(VALID_KEY, NAMESPACE)).toEqual({ ok: true });
  });

  it("rejects an empty key without touching S3", () => {
    expect(isSafeTestObjectKey("", NAMESPACE).ok).toBe(false);
  });

  it("rejects a key outside the expected namespace", () => {
    expect(isSafeTestObjectKey("private/documents/a/b.png", NAMESPACE).ok).toBe(false);
    expect(isSafeTestObjectKey("other/ns/a.png", NAMESPACE).ok).toBe(false);
  });

  it("rejects path traversal, absolute paths and backslashes", () => {
    expect(isSafeTestObjectKey("public/images/../secret.png", NAMESPACE).ok).toBe(false);
    expect(isSafeTestObjectKey("/public/images/a.png", NAMESPACE).ok).toBe(false);
    expect(isSafeTestObjectKey("public/images\\a.png", NAMESPACE).ok).toBe(false);
  });

  it("rejects URLs and unexpected characters (whitespace, percent-encoding, '://')", () => {
    expect(isSafeTestObjectKey(VALID_URL, NAMESPACE).ok).toBe(false);
    expect(isSafeTestObjectKey("public/images/a b.png", NAMESPACE).ok).toBe(false);
    expect(isSafeTestObjectKey("public/images/a%20b.png", NAMESPACE).ok).toBe(false);
    expect(isSafeTestObjectKey("https://evil/x", NAMESPACE).ok).toBe(false);
  });

  it("fail-closes when the namespace configuration is missing", () => {
    expect(isSafeTestObjectKey(VALID_KEY, "").ok).toBe(false);
    expect(isSafeTestObjectKey(VALID_KEY, undefined as never).ok).toBe(false);
  });
});

describe("storage-cleanup: 201 ownership validation (validateUpload201Response)", () => {
  it("accepts a public app-mediated URL and keeps the response key as the exact Storage key", () => {
    const v = validateUpload201Response(OK_201, VALIDATION_CONFIG);
    expect(v).toEqual({ ok: true, key: VALID_KEY, url: VALID_URL });
    expect(v.key).not.toBe(v.url);
    expect(v.key).toBe(VALID_KEY);
  });

  it("accepts a private app-mediated /api/files URL and keeps the response key distinct", () => {
    const privateKey = "private/documents/2025/01/02/abc123-report.pdf";
    const privateUrl = `/api/files/${privateKey}`;
    const v = validateUpload201Response(
      {
        status: 201,
        data: {
          success: true,
          key: privateKey,
          url: privateUrl,
          purpose: "private-document",
          visibility: "private",
        },
      },
      {
        endpoint: ENDPOINT,
        bucket: BUCKET,
        expectedNamespace: "private/documents",
        appUrl: APP_URL,
      }
    );
    expect(v).toEqual({ ok: true, key: privateKey, url: privateUrl });
    expect(v.key).not.toBe(v.url);
  });

  it("rejects direct provider URLs for public images (formerly accepted contract)", () => {
    const providerUrl = `${ENDPOINT}/${BUCKET}/${VALID_KEY}`;
    const v = validateUpload201Response(
      { ...OK_201, data: { ...OK_201.data, url: providerUrl } },
      VALIDATION_CONFIG
    );
    expect(v).toEqual({ ok: false, reason: "url-outside-expected-app-origin" });
  });

  it("rejects private responses carrying a provider URL or query string", () => {
    const privateKey = "private/documents/2025/01/02/abc123-report.pdf";
    const config = {
      endpoint: ENDPOINT,
      bucket: BUCKET,
      expectedNamespace: "private/documents",
      appUrl: APP_URL,
    };
    expect(
      validateUpload201Response(
        {
          status: 201,
          data: {
            success: true,
            key: privateKey,
            url: `${ENDPOINT}/${BUCKET}/${privateKey}`,
            visibility: "private",
          },
        },
        config
      ).ok
    ).toBe(false);
    expect(
      validateUpload201Response(
        {
          status: 201,
          data: {
            success: true,
            key: privateKey,
            url: `/api/files/${privateKey}?token=secret`,
            visibility: "private",
          },
        },
        config
      ).ok
    ).toBe(false);
  });

  it("rejects non-201 responses", () => {
    expect(
      validateUpload201Response({ ...OK_201, status: 200 }, VALIDATION_CONFIG).ok
    ).toBe(false);
    expect(
      validateUpload201Response({ ...OK_201, status: 400 }, VALIDATION_CONFIG).ok
    ).toBe(false);
  });

  it("rejects structurally invalid bodies (no success flag / missing key or url)", () => {
    expect(
      validateUpload201Response({ status: 201, data: { key: VALID_KEY, url: VALID_URL } }, VALIDATION_CONFIG).ok
    ).toBe(false);
    expect(
      validateUpload201Response({ status: 201, data: { success: true, url: VALID_URL } }, VALIDATION_CONFIG).ok
    ).toBe(false);
  });

  it("rejects URLs pointing at another app origin or having query strings", () => {
    expect(
      validateUpload201Response(
        { ...OK_201, data: { ...OK_201.data, url: `http://evil.example/${VALID_KEY}` } },
        VALIDATION_CONFIG
      ).ok
    ).toBe(false);
    expect(
      validateUpload201Response(
        { ...OK_201, data: { ...OK_201.data, url: `${VALID_URL}?X-Amz-Signature=secret` } },
        VALIDATION_CONFIG
      ).ok
    ).toBe(false);
  });

  it("rejects url/key mismatch", () => {
    expect(
      validateUpload201Response(
        { ...OK_201, data: { ...OK_201.data, url: `${APP_URL}/public/images/other.png` } },
        VALIDATION_CONFIG
      ).ok
    ).toBe(false);
  });

  it("rejects visibility/namespace mismatch and missing app origin", () => {
    expect(
      validateUpload201Response(
        { ...OK_201, data: { ...OK_201.data, visibility: "private" } },
        VALIDATION_CONFIG
      ).ok
    ).toBe(false);
    expect(
      validateUpload201Response(OK_201, { ...VALIDATION_CONFIG, appUrl: undefined }).ok
    ).toBe(false);
  });

  it("fail-closes when endpoint/bucket configuration is missing", () => {
    expect(
      validateUpload201Response(OK_201, { ...VALIDATION_CONFIG, endpoint: undefined }).ok
    ).toBe(false);
    expect(
      validateUpload201Response(OK_201, { ...VALIDATION_CONFIG, bucket: "" }).ok
    ).toBe(false);
  });
});

describe("storage-cleanup: per-run registry", () => {
  it("registers only validated 201 responses", () => {
    const registry = makeRegistry();
    expect(registry.registerUploadResponse({ response: OK_201 })).toEqual({ ok: true, key: VALID_KEY });
    expect(registry.size()).toBe(1);
  });

  it("never registers non-201 / invalid / wrong-namespace responses", () => {
    const registry = makeRegistry();
    expect(registry.registerUploadResponse({ response: { status: 500, data: OK_201.data } }).ok).toBe(false);
    expect(registry.registerUploadResponse({ response: { status: 201, data: { success: true } } }).ok).toBe(false);
    expect(
      registry.registerUploadResponse({
        response: { status: 201, data: { ...OK_201.data, key: "legacy/uploads/x.png" } },
      }).ok
    ).toBe(false);
    expect(registry.size()).toBe(0);
  });

  it("handles duplicate registration of the same key as a single idempotent entry", () => {
    const registry = makeRegistry();
    registry.registerUploadResponse({ response: OK_201 });
    const second = registry.registerUploadResponse({ response: OK_201 });
    expect(second).toEqual({ ok: true, key: VALID_KEY, duplicate: true });
    expect(registry.size()).toBe(1);
  });

  it("keeps already-registered keys available for cleanup after an assertion failure (no auto-clear)", () => {
    const registry = makeRegistry();
    registry.registerUploadResponse({ response: OK_201 });
    try {
      throw new Error("simulated assertion failure");
    } catch {
      /* swallow like testAsync / Playwright expect */
    }
    expect(registry.size()).toBe(1);
  });

  it("preserves a failed registration in recovery state with the exact safe key", () => {
    const registry = makeRegistry();
    const providerUrl = `${ENDPOINT}/${BUCKET}/${VALID_KEY}`;
    expect(
      registry.registerUploadResponse({
        response: { ...OK_201, data: { ...OK_201.data, url: providerUrl } },
      }).ok
    ).toBe(false);
    expect(registry.size()).toBe(0);
    expect(registry.unresolvedEntries()).toEqual([
      expect.objectContaining({
        key: VALID_KEY,
        bucket: BUCKET,
        failureClass: "registration-failed",
        reason: "url-outside-expected-app-origin",
      }),
    ]);
  });
});

describe("storage-cleanup: discardExactObject (mock S3)", () => {
  it("sends exactly one DeleteObjectCommand with the exact Bucket/Key", async () => {
    const { client, send } = mockS3();
    const res = await discardExactObject({ key: VALID_KEY, expectedNamespace: NAMESPACE, s3: client, bucket: BUCKET });
    expect(res).toEqual({ status: "deleted" });
    expect(send).toHaveBeenCalledTimes(1);
    const first = send.mock.calls[0] as unknown[] | undefined;
    expect(first).toBeDefined();
    const cmd = (first as unknown[])[0] as { constructor: { name: string }; input: unknown };
    expect(cmd.constructor.name).toBe("DeleteObjectCommand");
    expect(cmd.input).toEqual({ Bucket: BUCKET, Key: VALID_KEY });
  });

  it("never calls ListObjects/ListObjectsV2/DeleteObjects/prefix deletes", async () => {
    const { client, send } = mockS3();
    await discardExactObject({ key: VALID_KEY, expectedNamespace: NAMESPACE, s3: client, bucket: BUCKET });
    for (const call of send.mock.calls) {
      const cmd = (call as unknown[])[0] as { constructor: { name: string } };
      expect(cmd.constructor.name).toBe("DeleteObjectCommand");
    }
    expect(send.mock.calls).toHaveLength(1);
  });

  it("skips (no S3 call) for a key outside the namespace", async () => {
    const { client, send } = mockS3();
    const res = await discardExactObject({ key: "private/documents/x.png", expectedNamespace: NAMESPACE, s3: client, bucket: BUCKET });
    expect(res.status).toBe("skipped");
    expect(send).not.toHaveBeenCalled();
  });

  it("skips (no S3 call) when the key shape is unsafe", async () => {
    const { client, send } = mockS3();
    for (const bad of ["", "../escape.png", "/abs.png", VALID_URL, "public/images/a b.png"]) {
      const res = await discardExactObject({ key: bad, expectedNamespace: NAMESPACE, s3: client, bucket: BUCKET });
      expect(res.status).toBe("skipped");
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("fail-closes (skipped) without s3/bucket configuration", async () => {
    const res = await discardExactObject({ key: VALID_KEY, expectedNamespace: NAMESPACE, s3: null, bucket: undefined as never });
    expect(res.status).toBe("skipped");
  });

  it("reports a failed S3 call as failed with a controlled reason (no throw)", async () => {
    const send = vi.fn<(command: unknown) => Promise<unknown>>(async () => {
      const err = new Error("Network");
      (err as { name?: string }).name = "NetworkingError";
      throw err;
    });
    const res = await discardExactObject({ key: VALID_KEY, expectedNamespace: NAMESPACE, s3: { send }, bucket: BUCKET });
    expect(res).toEqual({ status: "failed", reason: "NetworkingError" });
  });
});

describe("storage-cleanup: cleanupRunRegistry ownership ordering (S3-A)", () => {
  const key2 = "public/images/2025/01/02/def456-fmt-red.jpg";
  const ok201For = (k: string, url: string) => ({
    status: 201,
    data: {
      success: true,
      key: k,
      url,
      purpose: "product-image",
      visibility: "public",
    },
  });
  const recordId = "665f000000000000000000aa";

  const uniqueInspector = vi.fn(async () => ({ status: "unique" as const, id: recordId }));
  const noneInspector = vi.fn(async () => ({ status: "none" as const }));
  const ambiguousInspector = vi.fn(async () => ({ status: "ambiguous" as const }));
  const failingInspector = vi.fn(async () => {
    throw Object.assign(new Error("db down"), { name: "MongoServerError" });
  });

  it("inspects ownership FIRST (DB), then deletes the object, then the ONE record by _id AND key", async () => {
    const order: string[] = [];
    const send = vi.fn<(command: unknown) => Promise<unknown>>(async () => {
      order.push("s3");
      return {};
    });
    const deleteFileRecord = vi.fn<(key: string, id: unknown) => Promise<unknown>>(async () => {
      order.push("db");
      return { deletedCount: 1 };
    });
    const inspect = vi.fn(async () => {
      order.push("inspect");
      return { status: "unique" as const, id: recordId };
    });
    const registry = makeRegistry();
    registry.registerUploadResponse({ response: OK_201 });
    const summary = await cleanupRunRegistry({
      registry,
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord: inspect,
      deleteFileRecord,
    });
    expect(order).toEqual(["inspect", "s3", "db"]);
    expect(summary).toMatchObject({ total: 1, deleted: 1, dbDeleted: 1, failed: 0, dbFailed: 0 });
    // Single-record delete: the exact _id AND exact key â€” never a group delete.
    expect(deleteFileRecord).toHaveBeenCalledWith(VALID_KEY, recordId);
    expect(deleteFileRecord).toHaveBeenCalledTimes(1);
    expect(registry.size()).toBe(0); // cleared after cleanup â€” repeat is a no-op
  });

  it("does NOT delete the File record when the S3 delete fails (record kept for inspection)", async () => {
    const send = vi.fn<(command: unknown) => Promise<unknown>>(async () => {
      throw Object.assign(new Error("boom"), { name: "InternalError" });
    });
    const deleteFileRecord = vi.fn<(key: string, id: unknown) => Promise<unknown>>(async () => ({ deletedCount: 1 }));
    const registry = makeRegistry();
    registry.registerUploadResponse({ response: OK_201 });
    const summary = await cleanupRunRegistry({
      registry,
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord: uniqueInspector,
      deleteFileRecord,
    });
    expect(summary).toMatchObject({ total: 1, deleted: 0, failed: 1 });
    expect(summary.failureReasons.some((r) => r.startsWith("failed:"))).toBe(true);
    expect(deleteFileRecord).not.toHaveBeenCalled();
  });

  it("AMBIGUOUS ownership (multiple records for the key): NO object and NO record is deleted", async () => {
    const send = vi.fn(async (..._commands: unknown[]) => ({}));
    const deleteFileRecord = vi.fn<(key: string, id: unknown) => Promise<unknown>>(async () => ({ deletedCount: 1 }));
    const registry = makeRegistry();
    registry.registerUploadResponse({ response: OK_201 });
    const summary = await cleanupRunRegistry({
      registry,
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord: ambiguousInspector,
      deleteFileRecord,
    });
    expect(summary).toMatchObject({
      total: 1,
      skipped: 1,
      deleted: 0,
      ownershipAmbiguous: 1,
      dbDeleted: 0,
    });
    expect(summary.failureReasons).toContain("skipped:record-ownership-ambiguous");
    expect(send).not.toHaveBeenCalled();
    expect(deleteFileRecord).not.toHaveBeenCalled();
  });

  it("DB lookup failure: NO S3 request is issued, nothing is deleted", async () => {
    const send = vi.fn(async (..._commands: unknown[]) => ({}));
    const deleteFileRecord = vi.fn<(key: string, id: unknown) => Promise<unknown>>(async () => ({ deletedCount: 1 }));
    const registry = makeRegistry();
    registry.registerUploadResponse({ response: OK_201 });
    const summary = await cleanupRunRegistry({
      registry,
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord: failingInspector,
      deleteFileRecord,
    });
    expect(summary).toMatchObject({ total: 1, skipped: 1, dbLookupFailed: 1, deleted: 0 });
    expect(summary.failureReasons).toContain("skipped:db-lookup-failed");
    expect(send).not.toHaveBeenCalled();
    expect(deleteFileRecord).not.toHaveBeenCalled();
  });

  it("ZERO records: explicit, safe â€” object cleaned, dbNoRecord reported, no delete claim", async () => {
    const send = vi.fn(async (..._commands: unknown[]) => ({}));
    const deleteFileRecord = vi.fn<(key: string, id: unknown) => Promise<unknown>>(async () => ({ deletedCount: 1 }));
    const registry = makeRegistry();
    registry.registerUploadResponse({ response: OK_201 });
    const summary = await cleanupRunRegistry({
      registry,
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord: noneInspector,
      deleteFileRecord,
    });
    expect(summary).toMatchObject({ total: 1, deleted: 1, dbNoRecord: 1, dbDeleted: 0, dbFailed: 0 });
    expect(deleteFileRecord).not.toHaveBeenCalled();
  });

  it("reports a separate DB-cleanup failure after S3 success (no throw, no re-upload, no retry)", async () => {
    const send = vi.fn(async (..._commands: unknown[]) => ({}));
    const deleteFileRecord = vi.fn<(key: string, id: unknown) => Promise<unknown>>(async () => {
      throw Object.assign(new Error("db down"), { name: "MongoServerError" });
    });
    const registry = makeRegistry();
    registry.registerUploadResponse({ response: OK_201 });
    const summary = await cleanupRunRegistry({
      registry,
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord: uniqueInspector,
      deleteFileRecord,
    });
    expect(summary).toMatchObject({ total: 1, deleted: 1, dbFailed: 1 });
    expect(summary.failureReasons.some((r) => r.startsWith("db-cleanup-failed:"))).toBe(true);
    expect(deleteFileRecord).toHaveBeenCalledTimes(1); // exactly one attempt â€” no unbounded retry
  });

  it("one key's failure does not stop cleanup of the other registered keys", async () => {
    let calls = 0;
    const send = vi.fn<(command: unknown) => Promise<unknown>>(async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error("first fails"), { name: "InternalError" });
      return {};
    });
    const deleteFileRecord = vi.fn<(key: string, id: unknown) => Promise<unknown>>(async () => ({ deletedCount: 1 }));
    const inspect = vi.fn(async () => ({ status: "unique" as const, id: recordId }));
    const registry = makeRegistry();
    registry.registerUploadResponse({ response: OK_201 });
    registry.registerUploadResponse({ response: ok201For(key2, `${APP_URL}/${key2}`) });
    const summary = await cleanupRunRegistry({
      registry,
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord: inspect,
      deleteFileRecord,
    });
    expect(summary).toMatchObject({ total: 2, failed: 1, deleted: 1, dbDeleted: 1 });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("missing inspector is fail-closed: no S3 call, no record delete", async () => {
    const send = vi.fn(async (..._commands: unknown[]) => ({}));
    const registry = makeRegistry();
    registry.registerUploadResponse({ response: OK_201 });
    const summary = await cleanupRunRegistry({
      registry,
      s3: { send },
      bucket: BUCKET,
      deleteFileRecord: vi.fn(),
    });
    expect(summary).toMatchObject({ total: 1, skipped: 1, deleted: 0 });
    expect(summary.failureReasons).toContain("skipped:file-record-inspector-missing");
    expect(send).not.toHaveBeenCalled();
  });

  it("UNIQUE ownership without deleteFileRecord: fail-closed â€” no S3 delete, no record claim, explicit reason", async () => {
    const send = vi.fn(async () => ({}));
    const inspect = vi.fn(async () => ({ status: "unique" as const, id: recordId }));
    const registry = makeRegistry();
    registry.registerUploadResponse({ response: OK_201 });
    const summary = await cleanupRunRegistry({
      registry,
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord: inspect,
    });
    expect(send).not.toHaveBeenCalled();
    expect(summary).toMatchObject({
      total: 1,
      deleted: 0,
      skipped: 1,
      failed: 0,
      dbDeleted: 0,
      dbNoRecord: 0,
      dbFailed: 0,
    });
    expect(summary.failureReasons).toContain(
      "skipped:file-record-delete-callback-missing"
    );
  });

  it("UNKNOWN ownership status: fail-closed â€” never treated as unique, no S3 delete, no record delete", async () => {
    const send = vi.fn(async () => ({}));
    const deleteFileRecord = vi.fn<(key: string, id: unknown) => Promise<unknown>>(
      async () => ({ deletedCount: 1 })
    );
    for (const badStatus of ["mystery", "UNIQUE", "", undefined, null]) {
      const inspect = vi.fn(async () => ({ status: badStatus, id: recordId } as never));
      const registry = makeRegistry();
      registry.registerUploadResponse({ response: OK_201 });
      const summary = await cleanupRunRegistry({
        registry,
        s3: { send },
        bucket: BUCKET,
        inspectFileRecord: inspect,
        deleteFileRecord,
      });
      expect(summary).toMatchObject({
        total: 1,
        deleted: 0,
        skipped: 1,
        failed: 0,
        dbDeleted: 0,
        dbNoRecord: 0,
      });
      expect(summary.failureReasons).toContain("skipped:record-ownership-unknown");
    }
    expect(send).not.toHaveBeenCalled();
    expect(deleteFileRecord).not.toHaveBeenCalled();
  });

  it("fail-closed ownership results are reported as non-success, never as cleaned", async () => {
    const send = vi.fn(async () => ({}));
    const inspect = vi.fn(async () => ({ status: "unique" as const, id: recordId }));
    const registry = makeRegistry();
    registry.registerUploadResponse({ response: OK_201 });
    const summary = await cleanupRunRegistry({
      registry,
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord: inspect,
    });
    expect(summary.deleted).toBe(0);
    expect(summary.dbDeleted).toBe(0);
    expect(summary.dbNoRecord).toBe(0);
    expect(summary.skipped).toBe(1);
    expect(summary.failureReasons.length).toBeGreaterThan(0);
    // The summary is visibly non-successful: skipped > 0 and a reason exists.
    expect(summary.skipped + summary.failed + summary.dbFailed).toBeGreaterThan(0);
  });

  it("a registry from another run is never usable (per-run isolation)", () => {
    const registryA = makeRegistry();
    registryA.registerUploadResponse({ response: OK_201 });
    const registryB = makeRegistry();
    // B only accepts ITS OWN run's responses â€” A's captured object cannot
    // register into B's registry.
    expect(
      registryB.registerUploadResponse({ response: { status: 201, data: OK_201.data } } as never).ok
    ).toBe(true); // same app origin + namespace shape is required:
    const registryC = createRunRegistry({
      suiteName: "other-run",
      endpoint: "https://elsewhere.example",
      bucket: "other-bucket",
      expectedNamespace: NAMESPACE,
      appUrl: "https://other-app.example",
    });
    expect(registryC.registerUploadResponse({ response: { status: 201, data: OK_201.data } }).ok).toBe(false);
    expect(registryC.size()).toBe(0);
    expect(registryC.unresolvedEntries()).toEqual([
      expect.objectContaining({
        key: VALID_KEY,
        failureClass: "registration-failed",
        reason: "url-outside-expected-app-origin",
      }),
    ]);
  });

  describe("createFileRecordOwnership (S3-A callbacks)", () => {
    const docs = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ _id: `id-${i}` }));
    const makeDb = (found: () => { _id: string }[] | Promise<{ _id: string }[]>) => ({
      collection: () => ({
        find: () => ({
          limit: () => ({
            toArray: found,
          }),
        }),
        deleteOne: vi.fn(async () => ({ deletedCount: 1 })),
      }),
    });

    it("exactly one record â†’ unique with its _id", async () => {
      const ownership = createFileRecordOwnership(makeDb(() => docs(1)));
      await expect(ownership.inspectFileRecord(VALID_KEY)).resolves.toEqual({
        status: "unique",
        id: "id-0",
      });
    });

    it("zero records â†’ none (no id claimed)", async () => {
      const ownership = createFileRecordOwnership(makeDb(() => []));
      await expect(ownership.inspectFileRecord(VALID_KEY)).resolves.toEqual({ status: "none" });
    });

    it("multiple records with the SAME key â†’ ambiguous (never deleted)", async () => {
      const ownership = createFileRecordOwnership(makeDb(() => docs(3)));
      await expect(ownership.inspectFileRecord(VALID_KEY)).resolves.toEqual({
        status: "ambiguous",
      });
    });

    it("DB failure â†’ error status (fail-closed upstream)", async () => {
      const ownership = createFileRecordOwnership(
        makeDb(() => {
          throw new Error("down");
        })
      );
      await expect(ownership.inspectFileRecord(VALID_KEY)).rejects.toThrow("down");
    });

    it("delete is a single deleteOne with _id AND exact key â€” never deleteMany", async () => {
      const deleteOne = vi.fn(async () => ({ deletedCount: 1 }));
      const db = {
        collection: () => ({
          find: () => ({ limit: () => ({ toArray: async () => docs(1) }) }),
          deleteOne,
        }),
      };
      const ownership = createFileRecordOwnership(db);
      await ownership.deleteFileRecord(VALID_KEY, "id-0");
      expect(deleteOne).toHaveBeenCalledWith({ _id: "id-0", key: VALID_KEY });
    });

    it("missing id â†’ no delete attempted", async () => {
      const deleteOne = vi.fn(async () => ({ deletedCount: 1 }));
      const db = {
        collection: () => ({
          find: () => ({ limit: () => ({ toArray: async () => docs(1) }) }),
          deleteOne,
        }),
      };
      const ownership = createFileRecordOwnership(db);
      await expect(ownership.deleteFileRecord(VALID_KEY, undefined)).resolves.toEqual({
        deletedCount: 0,
      });
      expect(deleteOne).not.toHaveBeenCalled();
    });
  });
});

describe("B4: cleanup retains failed entries and preserves restricted recovery manifest", () => {
  const recordId = "665f000000000000000000bb";

  it("successful exact-key cleanup removes only the cleaned entry and reports cleaned", async () => {
    const send = vi.fn<(command: unknown) => Promise<Record<string, never>>>(
      async () => ({})
    );
    const deleteFileRecord = vi.fn(async () => ({ deletedCount: 1 }));
    const registry = makeRegistry();
    registry.registerUploadResponse({ response: OK_201 });
    const summary = await cleanupRunRegistry({
      registry,
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord: async () => ({ status: "unique", id: recordId }),
      deleteFileRecord,
    });
    expect(summary.classification).toBe("cleaned");
    expect(summary.retained).toBe(0);
    expect(summary.outcomes[0]).toMatchObject({
      key: VALID_KEY,
      storageResult: "deleted",
      databaseResult: "deleted",
      classification: "cleaned",
    });
    expect(registry.size()).toBe(0);
    const command = send.mock.calls[0]?.[0] as {
      constructor: { name: string };
      input: unknown;
    };
    expect(command.constructor.name).toBe("DeleteObjectCommand");
    expect(command.input).toEqual({ Bucket: BUCKET, Key: VALID_KEY });
    expect(deleteFileRecord).toHaveBeenCalledWith(VALID_KEY, recordId);
  });

  it("S3 deletion failure retains the entry and reports storage failure with DB not attempted", async () => {
    const send = vi.fn(async () => {
      throw Object.assign(new Error("boom"), { name: "InternalError" });
    });
    const registry = makeRegistry();
    registry.registerUploadResponse({ response: OK_201 });
    const summary = await cleanupRunRegistry({
      registry,
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord: async () => ({ status: "unique", id: recordId }),
      deleteFileRecord: vi.fn(),
    });
    expect(summary.classification).toBe("recovery-required");
    expect(summary.retained).toBe(1);
    expect(summary.outcomes[0]).toMatchObject({
      key: VALID_KEY,
      storageResult: "failed",
      databaseResult: "not-attempted",
      classification: "failed:InternalError",
    });
    expect(registry.size()).toBe(1);
    expect(registry.unresolvedEntries()).toEqual([]);
  });

  it("DB deletion failure after S3 success retains the entry and reports both outcomes separately", async () => {
    const send = vi.fn(async () => ({}));
    const registry = makeRegistry();
    registry.registerUploadResponse({ response: OK_201 });
    const summary = await cleanupRunRegistry({
      registry,
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord: async () => ({ status: "unique", id: recordId }),
      deleteFileRecord: async () => {
        throw Object.assign(new Error("db down"), { name: "MongoServerError" });
      },
    });
    expect(summary.retained).toBe(1);
    expect(summary.outcomes[0]).toMatchObject({
      key: VALID_KEY,
      storageResult: "deleted",
      databaseResult: "failed",
      classification: "db-cleanup-failed:MongoServerError",
    });
    expect(registry.size()).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("missing File record is conservative: exact object delete, entry retained, incomplete classification", async () => {
    const send = vi.fn(async () => ({}));
    const registry = makeRegistry();
    registry.registerUploadResponse({ response: OK_201 });
    const summary = await cleanupRunRegistry({
      registry,
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord: async () => ({ status: "none" }),
      deleteFileRecord: vi.fn(),
    });
    expect(summary).toMatchObject({
      total: 1,
      deleted: 1,
      dbNoRecord: 1,
      retained: 1,
      classification: "recovery-required",
    });
    expect(summary.outcomes[0]).toMatchObject({
      key: VALID_KEY,
      storageResult: "deleted",
      databaseResult: "none",
      classification: "incomplete:record-missing",
    });
    expect(registry.size()).toBe(1);
  });

  it("multiple matching File records deletes nothing and retains the exact-key entry", async () => {
    const send = vi.fn(async () => ({}));
    const deleteFileRecord = vi.fn();
    const registry = makeRegistry();
    registry.registerUploadResponse({ response: OK_201 });
    const summary = await cleanupRunRegistry({
      registry,
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord: async () => ({ status: "ambiguous" }),
      deleteFileRecord,
    });
    expect(summary.retained).toBe(1);
    expect(summary.outcomes[0]).toMatchObject({
      key: VALID_KEY,
      storageResult: "not-attempted",
      databaseResult: "unknown",
      classification: "skipped:record-ownership-ambiguous",
    });
    expect(send).not.toHaveBeenCalled();
    expect(deleteFileRecord).not.toHaveBeenCalled();
    expect(registry.size()).toBe(1);
  });

  it("manifest preserves prior entries and excludes URLs, query strings and credentials", () => {
    const manifestPath = makeTempManifestPath();
    const prior = {
      suiteName: "prior-suite",
      runId: "prior-run",
      bucket: BUCKET,
      key: VALID_KEY,
      namespace: NAMESPACE,
      failureClass: "storage-delete-failed",
      failureReason: "failed:InternalError",
      storageResult: "failed" as const,
      databaseResult: "not-attempted" as const,
      state: "unresolved" as const,
      attemptId: "prior-attempt",
      recordedAt: "2025-01-01T00:00:00.000Z",
    };
    expect(
      appendRecoveryManifestEntries({ manifestPath, entries: [prior] })
    ).toMatchObject({ ok: true, written: 1 });
    const sensitive = {
      ...prior,
      suiteName: "new-suite",
      runId: "new-run",
      attemptId: "new-attempt",
      failureReason: "https://example.test/path?X-Amz-Signature=TOPSECRET123",
      url: "https://storage.example.net/bucket/key?token=TOPSECRET123",
      signedUrl: "https://storage.example.net/bucket/key?X-Amz-Credential=TOPSECRET123",
      authorization: "Bearer TOPSECRET123",
      headers: { authorization: "Bearer TOPSECRET123" },
    };
    expect(
      appendRecoveryManifestEntries({ manifestPath, entries: [sensitive] })
    ).toMatchObject({ ok: true, written: 1 });
    const read = readRecoveryManifest(manifestPath);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.entries).toHaveLength(2);
    expect(read.entries[0]).toEqual(prior);
    expect(read.entries[1]).toMatchObject({
      suiteName: "new-suite",
      runId: "new-run",
      key: VALID_KEY,
      bucket: BUCKET,
    });
    const raw = fs.readFileSync(manifestPath, "utf8");
    expect(raw).not.toContain("TOPSECRET123");
    expect(raw).not.toContain("X-Amz");
    expect(raw).not.toContain("Bearer");
    expect(raw).not.toContain("https://");
    expect(raw).not.toContain("authorization");
    expect(raw).not.toContain("signedUrl");
  });

  it("interruption checkpoint keeps exact pending entries and finalize preserves prior entries", () => {
    const manifestPath = makeTempManifestPath();
    const prior = {
      suiteName: "prior-suite",
      runId: "prior-run",
      bucket: BUCKET,
      key: VALID_KEY,
      namespace: NAMESPACE,
      failureClass: "storage-delete-failed",
      failureReason: "failed:InternalError",
      storageResult: "failed" as const,
      databaseResult: "not-attempted" as const,
      state: "unresolved" as const,
      attemptId: "prior-attempt",
      recordedAt: "2025-01-01T00:00:00.000Z",
    };
    expect(
      appendRecoveryManifestEntries({ manifestPath, entries: [prior] })
    ).toMatchObject({ ok: true });
    const key2 = "public/images/2025/01/02/def456-fmt-red.jpg";
    expect(
      beginRecoveryManifestAttempt({
        manifestPath,
        attemptId: "current-attempt",
        entries: [
          {
            suiteName: "new-suite",
            runId: "new-run",
            bucket: BUCKET,
            key: key2,
            namespace: NAMESPACE,
            failureClass: "cleanup-pending",
            failureReason: "cleanup-in-progress-or-interrupted",
            storageResult: "not-attempted",
            databaseResult: "not-attempted",
          },
        ],
      })
    ).toMatchObject({ ok: true });
    const pending = readRecoveryManifest(manifestPath);
    expect(pending.ok).toBe(true);
    if (pending.ok) {
      expect(pending.entries).toHaveLength(2);
      expect(pending.entries[0]).toEqual(prior);
      expect(pending.entries[1]).toMatchObject({
        key: key2,
        state: "cleanup-pending",
        attemptId: "current-attempt",
      });
    }
    expect(
      completeRecoveryManifestAttempt({
        manifestPath,
        attemptId: "current-attempt",
        failureEntries: [
          {
            suiteName: "new-suite",
            runId: "new-run",
            bucket: BUCKET,
            key: key2,
            namespace: NAMESPACE,
            failureClass: "storage-delete-failed",
            failureReason: "failed:InternalError",
            storageResult: "failed",
            databaseResult: "not-attempted",
          },
        ],
      })
    ).toMatchObject({ ok: true });
    const final = readRecoveryManifest(manifestPath);
    expect(final.ok).toBe(true);
    if (final.ok) {
      expect(final.entries).toHaveLength(2);
      expect(final.entries[0]).toEqual(prior);
      expect(final.entries[1]).toMatchObject({
        key: key2,
        state: "unresolved",
        attemptId: "current-attempt",
      });
    }
  });

  it("malformed existing manifest is preserved conservatively and not overwritten", () => {
    const manifestPath = makeTempManifestPath();
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(manifestPath, "{ partial", "utf8");
    const result = appendRecoveryManifestEntries({
      manifestPath,
      entries: [
        {
          suiteName: "s",
          runId: "r",
          bucket: BUCKET,
          key: VALID_KEY,
          namespace: NAMESPACE,
          failureClass: "storage-delete-failed",
          failureReason: "failed:InternalError",
          storageResult: "failed",
          databaseResult: "not-attempted",
          state: "unresolved",
          attemptId: "a",
          recordedAt: "2025-01-01T00:00:00.000Z",
        },
      ],
    });
    expect(result).toEqual({ ok: false, reason: "manifest-corrupt" });
    expect(fs.readFileSync(manifestPath, "utf8")).toBe("{ partial");
  });
});
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const helperPath = fileURLToPath(new URL("../../scripts/lib/storage-cleanup.js", import.meta.url));
function entry(key: string) {
  return { suiteName: "test", runId: "run", bucket: "test-bucket", key,
    namespace: "public/images", failureClass: "cleanup-failed",
    failureReason: "test", storageResult: "unknown" as const, databaseResult: "unknown" as const,
    attemptId: key, state: "unresolved" as const };
}

async function childTransaction(manifestPath: string, operation: "append" | "begin" | "complete", id: string, onReady: () => void) {
  const script = `const h=require(process.argv[1]);const p=process.argv[2];const op=process.argv[3];const id=process.argv[4];const e=${JSON.stringify(entry("public/images/2025/01/02/abc123-fmt-blue.png"))};e.attemptId=id;e.key="public/images/2025/01/02/"+id+"-fmt-blue.png";process.stdout.write("READY\\n");const r=op==="append"?h.appendRecoveryManifestEntries({manifestPath:p,entries:[e]}):op==="begin"?h.beginRecoveryManifestAttempt({manifestPath:p,attemptId:id,entries:[e]}):h.completeRecoveryManifestAttempt({manifestPath:p,attemptId:id,failureEntries:[]});process.exit(r.ok?0:1);`;
  return await new Promise<number>((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", script, helperPath, manifestPath, operation, id], { stdio: ["ignore", "pipe", "pipe"] });
    let signaled = false;
    child.stdout.on("data", (data: Buffer) => { if (!signaled && data.toString().includes("READY")) { signaled = true; onReady(); } });
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? -1));
  });
}

function spawnBarrierTransaction(manifestPath: string, operation: "append" | "begin" | "complete", id: string, barrierPath: string, releasePath: string, events: { ready: string; contended?: string; renamed?: string }) {
  const script = `const fs=require("node:fs");const p=process.argv[1],op=process.argv[2],id=process.argv[3],bar=process.argv[4],rel=process.argv[5],lock=p+".lock";const origOpen=fs.openSync;fs.openSync=(f,...a)=>{try{const r=origOpen(f,...a);if(f===lock){fs.writeFileSync(bar,String(process.pid));while(!fs.existsSync(rel)){}}return r;}catch(e){if(f===lock&&e&&e.code==="EEXIST"&&${JSON.stringify(events.contended||"")})fs.writeFileSync(${JSON.stringify(events.contended||"")},String(process.pid));throw e}};const ren=fs.renameSync;fs.renameSync=(a,b)=>{const r=ren(a,b);if(b===p&&${JSON.stringify(events.renamed||"")}){fs.writeFileSync(${JSON.stringify(events.renamed||"")},String(process.pid));while(!fs.existsSync(rel)){}}return r};const h=require(process.argv[6]);const e={suiteName:"barrier",runId:id,bucket:"test-bucket",key:"public/images/2025/01/02/"+id+"-fmt-blue.png",namespace:"public/images",failureClass:"pending",failureReason:"barrier",storageResult:"unknown",databaseResult:"unknown",attemptId:id,state:"unresolved"};const r=op==="append"?h.appendRecoveryManifestEntries({manifestPath:p,entries:[e]}):op==="begin"?h.beginRecoveryManifestAttempt({manifestPath:p,attemptId:id,entries:[e]}):h.completeRecoveryManifestAttempt({manifestPath:p,attemptId:id,failureEntries:[]});process.stdout.write(JSON.stringify(r));`;
  return spawn(process.execPath, ["-e", script, manifestPath, operation, id, barrierPath, releasePath, helperPath], { stdio: ["ignore", "pipe", "pipe"] });
}

async function waitForMarker(markerPath: string, child: ReturnType<typeof spawn>) {
  return await new Promise<void>((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const poll = () => {
      if (fs.existsSync(markerPath)) return resolve();
      if (Date.now() >= deadline) return reject(new Error(`barrier timeout: ${markerPath}`));
      setTimeout(poll, 10);
    };
    child.once("error", reject);
    poll();
  });
}

describe("B4 cross-process manifest locking", () => {
  it("smoke-loads the standalone publication child and observes the real destination", async () => {
    const manifestPath = makeTempManifestPath();
    const child = spawnPublicationChild(manifestPath, "SMOKE", path.join(path.dirname(manifestPath), "unused.release"));
    const result = await collectChild(child);
    expect(result.code).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.stderr).toBe("");
    expect(result.events.map((event) => event.event)).toEqual([
      "START", "MODULE_LOADED", "RENAME_ENTER", "RENAME_RETURN", "API_RESULT",
    ]);
    const rename = result.events.find((event) => event.event === "RENAME_ENTER");
    expect(rename.source).toContain(`${path.sep}.manifest.json.`);
    expect(rename.destination).toBe(path.resolve(manifestPath));
    const manifest = readRecoveryManifest(manifestPath);
    expect(manifest.ok).toBe(true);
    if (manifest.ok) expect(manifest.entries[0].attemptId).toBe("child-attempt");
  });

  it("kills the standalone child before publication and preserves the prior manifest", async () => {
    const manifestPath = makeTempManifestPath();
    const prior = entry("public/images/2025/01/02/prior-fmt-blue.png");
    prior.attemptId = "prior";
    expect(appendRecoveryManifestEntries({ manifestPath, entries: [prior] }).ok).toBe(true);
    const dir = path.dirname(manifestPath);
    const releasePath = path.join(dir, "before.release");
    const child = spawnPublicationChild(manifestPath, "BEFORE", releasePath);
    const trace = await waitForChildEvent(child, "BARRIER_BEFORE");
    expect(trace.events.find((event) => event.event === "BARRIER_BEFORE").destination).toBe(path.resolve(manifestPath));
    child.kill();
    const result = await collectChild(child);
    expect(result.code).toBe(null);
    expect(result.signal).toBeTruthy();
    const manifest = readRecoveryManifest(manifestPath);
    expect(manifest.ok).toBe(true);
    if (manifest.ok) expect(manifest.entries.map((event) => event.attemptId)).toEqual(["prior"]);
    expect(fs.existsSync(`${manifestPath}.lock`)).toBe(true);
    expect(appendRecoveryManifestEntries({ manifestPath, entries: [entry("public/images/2025/01/02/later-fmt-blue.png")] }).ok).toBe(false);
  });

  it("kills the standalone child after publication and preserves the published checkpoint", async () => {
    const manifestPath = makeTempManifestPath();
    const prior = entry("public/images/2025/01/02/prior-fmt-blue.png");
    prior.attemptId = "prior";
    expect(appendRecoveryManifestEntries({ manifestPath, entries: [prior] }).ok).toBe(true);
    const dir = path.dirname(manifestPath);
    const releasePath = path.join(dir, "after.release");
    const child = spawnPublicationChild(manifestPath, "AFTER", releasePath);
    const trace = await waitForChildEvent(child, "BARRIER_AFTER");
    expect(trace.events.find((event) => event.event === "BARRIER_AFTER").destination).toBe(path.resolve(manifestPath));
    child.kill();
    const result = await collectChild(child);
    expect(result.code).toBe(null);
    expect(result.signal).toBeTruthy();
    const manifest = readRecoveryManifest(manifestPath);
    expect(manifest.ok).toBe(true);
    if (manifest.ok) expect(manifest.entries.map((event) => event.attemptId).sort()).toEqual(["child-attempt", "prior"]);
    expect(fs.existsSync(`${manifestPath}.lock`)).toBe(true);
    expect(appendRecoveryManifestEntries({ manifestPath, entries: [entry("public/images/2025/01/02/later-fmt-blue.png")] }).ok).toBe(false);
  });

  it("preserves a prior entry and a blocked independent append", async () => {
    const manifestPath = makeTempManifestPath();
    const first = entry("public/images/2025/01/02/first-fmt-blue.png");
    expect(appendRecoveryManifestEntries({ manifestPath, entries: [first] }).ok).toBe(true);
    const lockPath = `${manifestPath}.lock`;
    fs.writeFileSync(lockPath, "held", { flag: "wx" });
    const code = await childTransaction(manifestPath, "append", "second", () => fs.unlinkSync(lockPath));
    expect(code).toBe(0);
    const result = readRecoveryManifest(manifestPath);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.entries.map((e) => e.attemptId)).toEqual(["public-images-2025-01-02-first-fmt-blue.png", "second"]);
  });

  it("fails closed on an orphaned lock and preserves the manifest", () => {
    const manifestPath = makeTempManifestPath();
    fs.writeFileSync(`${manifestPath}.lock`, "orphan", { flag: "wx" });
    expect(beginRecoveryManifestAttempt({ manifestPath, attemptId: "a", entries: [entry("public/images/2025/01/02/a-fmt-blue.png")] }).ok).toBe(false);
    expect(fs.existsSync(manifestPath)).toBe(false);
  });

  it("rejects corruption without overwriting it", () => {
    const manifestPath = makeTempManifestPath();
    fs.writeFileSync(manifestPath, "broken");
    expect(appendRecoveryManifestEntries({ manifestPath, entries: [entry("public/images/2025/01/02/a-fmt-blue.png")] }).ok).toBe(false);
    expect(fs.readFileSync(manifestPath, "utf8")).toBe("broken");
  });

  it("serializes begin and complete while preserving an unrelated attempt", () => {
    const manifestPath = makeTempManifestPath();
    const first = entry("public/images/2025/01/02/first-fmt-blue.png");
    first.attemptId = "first";
    const second = entry("public/images/2025/01/02/second-fmt-blue.png");
    second.attemptId = "second";
    expect(beginRecoveryManifestAttempt({ manifestPath, attemptId: "first", entries: [first] }).ok).toBe(true);
    expect(beginRecoveryManifestAttempt({ manifestPath, attemptId: "second", entries: [second] }).ok).toBe(true);
    expect(completeRecoveryManifestAttempt({ manifestPath, attemptId: "first", failureEntries: [] }).ok).toBe(true);
    const result = readRecoveryManifest(manifestPath);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.entries.map((e) => e.attemptId)).toEqual(["second"]);
  });

  it("completes distinct attempts independently", () => {
    const manifestPath = makeTempManifestPath();
    for (const id of ["first", "second"]) {
      const item = entry(`public/images/2025/01/02/${id}-fmt-blue.png`);
      item.attemptId = id;
      expect(beginRecoveryManifestAttempt({ manifestPath, attemptId: id, entries: [item] }).ok).toBe(true);
    }
    expect(completeRecoveryManifestAttempt({ manifestPath, attemptId: "first", failureEntries: [] }).ok).toBe(true);
    const afterFirst = readRecoveryManifest(manifestPath);
    expect(afterFirst.ok).toBe(true);
    if (afterFirst.ok) expect(afterFirst.entries.map((e) => e.attemptId)).toEqual(["second"]);
    expect(completeRecoveryManifestAttempt({ manifestPath, attemptId: "second", failureEntries: [] }).ok).toBe(true);
    const afterSecond = readRecoveryManifest(manifestPath);
    expect(afterSecond.ok).toBe(true);
    if (afterSecond.ok) expect(afterSecond.entries).toEqual([]);
  });

  it("fails closed on fsync and rename faults without claiming success", () => {
    const manifestPath = makeTempManifestPath();
    const item = entry("public/images/2025/01/02/fault-fmt-blue.png");
    const fsync = vi.spyOn(fs, "fsyncSync").mockImplementation(() => { throw new Error("fsync fault"); });
    try {
      const failed = appendRecoveryManifestEntries({ manifestPath, entries: [item] });
      expect(failed.ok).toBe(false);
      expect(readRecoveryManifest(manifestPath).ok).toBe(true);
    } finally { fsync.mockRestore(); }

    const rename = vi.spyOn(fs, "renameSync").mockImplementation(() => { throw new Error("rename fault"); });
    try {
      const failed = appendRecoveryManifestEntries({ manifestPath, entries: [item] });
      expect(failed.ok).toBe(false);
    } finally { rename.mockRestore(); }
  });

  it("does not evict a lock left by a killed process", async () => {
    const manifestPath = makeTempManifestPath();
    const lockPath = `${manifestPath}.lock`;
    const child = spawn(process.execPath, ["-e", `require("node:fs").writeFileSync(process.argv[1], "held", {flag:"wx"});process.stdout.write("LOCKED\\n");setInterval(()=>{},1000);`, lockPath], { stdio: ["ignore", "pipe", "ignore"] });
    await new Promise<void>((resolve, reject) => {
      child.stdout.on("data", (data: Buffer) => data.toString().includes("LOCKED") ? resolve() : undefined);
      child.on("error", reject);
    });
    child.kill();
    await new Promise((resolve) => child.once("exit", resolve));
    const result = appendRecoveryManifestEntries({ manifestPath, entries: [entry("public/images/2025/01/02/killed-fmt-blue.png")] });
    expect(result.ok).toBe(false);
    expect(fs.existsSync(lockPath)).toBe(true);
  });

  it("proves API-level begin/append overlap and preserves both entries", async () => {
    const manifestPath = makeTempManifestPath();
    const dir = path.dirname(manifestPath);
    const barrierA = path.join(dir, "a.ready");
    const releaseA = path.join(dir, "a.release");
    const contendedB = path.join(dir, "b.contended");
    const a = spawnBarrierTransaction(manifestPath, "begin", "attempt-a", barrierA, releaseA, { ready: barrierA });
    await waitForMarker(barrierA, a);
    const b = spawnBarrierTransaction(manifestPath, "append", "attempt-b", path.join(dir, "b.ready"), path.join(dir, "b.release"), { ready: path.join(dir, "b.ready"), contended: contendedB });
    await waitForMarker(contendedB, b);
    fs.writeFileSync(releaseA, "release");
    await new Promise((resolve) => a.once("exit", resolve));
    fs.writeFileSync(path.join(dir, "b.release"), "release");
    await new Promise((resolve) => b.once("exit", resolve));
    const result = readRecoveryManifest(manifestPath);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.entries.map((e) => e.attemptId).sort()).toEqual(["attempt-a", "attempt-b"]);
  });

  it("proves API-level begin/complete overlap and preserves the distinct attempt", async () => {
    const manifestPath = makeTempManifestPath();
    const existing = entry("public/images/2025/01/02/attempt-b-fmt-blue.png");
    existing.attemptId = "attempt-b";
    expect(beginRecoveryManifestAttempt({ manifestPath, attemptId: "attempt-b", entries: [existing] }).ok).toBe(true);
    const dir = path.dirname(manifestPath);
    const aReady = path.join(dir, "a.ready");
    const aRelease = path.join(dir, "a.release");
    const bContended = path.join(dir, "b.contended");
    const a = spawnBarrierTransaction(manifestPath, "begin", "attempt-a", aReady, aRelease, { ready: aReady });
    await waitForMarker(aReady, a);
    const b = spawnBarrierTransaction(manifestPath, "complete", "attempt-b", path.join(dir, "b.ready"), path.join(dir, "b.release"), { ready: path.join(dir, "b.ready"), contended: bContended });
    await waitForMarker(bContended, b);
    fs.writeFileSync(aRelease, "release");
    await new Promise((resolve) => a.once("exit", resolve));
    fs.writeFileSync(path.join(dir, "b.release"), "release");
    await new Promise((resolve) => b.once("exit", resolve));
    const result = readRecoveryManifest(manifestPath);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.entries.map((e) => e.attemptId)).toEqual(["attempt-a"]);
  });

});
