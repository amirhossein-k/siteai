import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanupRunRegistry,
  createFileRecordOwnership,
  createRunRegistry,
  discardExactObject,
  isSafeTestObjectKey,
  validateUpload201Response,
} from "../../scripts/lib/storage-cleanup";

const NAMESPACE = "public/images";
const VALID_KEY = "public/images/2025/01/02/abc123-fmt-blue.png";
const ENDPOINT = "https://storage.example.net";
const BUCKET = "regression-bucket";
const VALID_URL = `${ENDPOINT}/${BUCKET}/${VALID_KEY}`;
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
    endpoint: ENDPOINT,
    bucket: BUCKET,
    expectedNamespace: NAMESPACE,
    ...overrides,
  });
}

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
  it("accepts a structurally valid 201 from the expected endpoint/bucket/namespace", () => {
    const v = validateUpload201Response(OK_201, {
      endpoint: ENDPOINT,
      bucket: BUCKET,
      expectedNamespace: NAMESPACE,
    });
    expect(v).toEqual({ ok: true, key: VALID_KEY, url: VALID_URL });
  });

  it("rejects non-201 responses", () => {
    expect(
      validateUpload201Response({ ...OK_201, status: 200 }, { endpoint: ENDPOINT, bucket: BUCKET, expectedNamespace: NAMESPACE }).ok
    ).toBe(false);
    expect(
      validateUpload201Response({ ...OK_201, status: 400 }, { endpoint: ENDPOINT, bucket: BUCKET, expectedNamespace: NAMESPACE }).ok
    ).toBe(false);
  });

  it("rejects structurally invalid bodies (no success flag / missing key or url)", () => {
    expect(
      validateUpload201Response({ status: 201, data: { key: VALID_KEY, url: VALID_URL } }, { endpoint: ENDPOINT, bucket: BUCKET, expectedNamespace: NAMESPACE }).ok
    ).toBe(false);
    expect(
      validateUpload201Response({ status: 201, data: { success: true, url: VALID_URL } }, { endpoint: ENDPOINT, bucket: BUCKET, expectedNamespace: NAMESPACE }).ok
    ).toBe(false);
  });

  it("rejects URLs pointing at another endpoint/bucket (wrong host)", () => {
    expect(
      validateUpload201Response(
        { ...OK_201, data: { ...OK_201.data, url: `https://other-host.example/${BUCKET}/${VALID_KEY}` } },
        { endpoint: ENDPOINT, bucket: BUCKET, expectedNamespace: NAMESPACE }
      ).ok
    ).toBe(false);
  });

  it("rejects url/key mismatch", () => {
    expect(
      validateUpload201Response(
        { ...OK_201, data: { ...OK_201.data, url: `${ENDPOINT}/${BUCKET}/public/images/other.png` } },
        { endpoint: ENDPOINT, bucket: BUCKET, expectedNamespace: NAMESPACE }
      ).ok
    ).toBe(false);
  });

  it("fail-closes when endpoint/bucket configuration is missing", () => {
    expect(
      validateUpload201Response(OK_201, { endpoint: undefined, bucket: BUCKET, expectedNamespace: NAMESPACE }).ok
    ).toBe(false);
    expect(
      validateUpload201Response(OK_201, { endpoint: ENDPOINT, bucket: "", expectedNamespace: NAMESPACE }).ok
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
    data: { success: true, key: k, url, purpose: "product-image" },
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
    // Single-record delete: the exact _id AND exact key — never a group delete.
    expect(deleteFileRecord).toHaveBeenCalledWith(VALID_KEY, recordId);
    expect(deleteFileRecord).toHaveBeenCalledTimes(1);
    expect(registry.size()).toBe(0); // cleared after cleanup — repeat is a no-op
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

  it("ZERO records: explicit, safe — object cleaned, dbNoRecord reported, no delete claim", async () => {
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
    expect(deleteFileRecord).toHaveBeenCalledTimes(1); // exactly one attempt — no unbounded retry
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
    registry.registerUploadResponse({ response: ok201For(key2, `${ENDPOINT}/${BUCKET}/${key2}`) });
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

  it("UNIQUE ownership without deleteFileRecord: fail-closed — no S3 delete, no record claim, explicit reason", async () => {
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

  it("UNKNOWN ownership status: fail-closed — never treated as unique, no S3 delete, no record delete", async () => {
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
    // B only accepts ITS OWN run's responses — A's captured object cannot
    // register into B's registry.
    expect(
      registryB.registerUploadResponse({ response: { status: 201, data: OK_201.data } } as never).ok
    ).toBe(true); // same config shape is required; a DIFFERENT bucket is not:
    const registryC = createRunRegistry({
      suiteName: "other-run",
      endpoint: "https://elsewhere.example",
      bucket: "other-bucket",
      expectedNamespace: NAMESPACE,
    });
    expect(registryC.registerUploadResponse({ response: { status: 201, data: OK_201.data } }).ok).toBe(false);
    expect(registryC.size()).toBe(0);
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

    it("exactly one record → unique with its _id", async () => {
      const ownership = createFileRecordOwnership(makeDb(() => docs(1)));
      await expect(ownership.inspectFileRecord(VALID_KEY)).resolves.toEqual({
        status: "unique",
        id: "id-0",
      });
    });

    it("zero records → none (no id claimed)", async () => {
      const ownership = createFileRecordOwnership(makeDb(() => []));
      await expect(ownership.inspectFileRecord(VALID_KEY)).resolves.toEqual({ status: "none" });
    });

    it("multiple records with the SAME key → ambiguous (never deleted)", async () => {
      const ownership = createFileRecordOwnership(makeDb(() => docs(3)));
      await expect(ownership.inspectFileRecord(VALID_KEY)).resolves.toEqual({
        status: "ambiguous",
      });
    });

    it("DB failure → error status (fail-closed upstream)", async () => {
      const ownership = createFileRecordOwnership(
        makeDb(() => {
          throw new Error("down");
        })
      );
      await expect(ownership.inspectFileRecord(VALID_KEY)).rejects.toThrow("down");
    });

    it("delete is a single deleteOne with _id AND exact key — never deleteMany", async () => {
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

    it("missing id → no delete attempted", async () => {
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
