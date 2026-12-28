/**
 * B3 — focused tests for exact Storage/File/ownership cleanup in
 * scripts/verify-upload-formats.js.
 *
 * The script is loaded inside an isolated `vm` sandbox with mocked fs,
 * mongoose and fetch. Storage calls use a fake S3 client; manifests use
 * isolated temp directories. No real DB, Storage, network or .env file can be
 * reached, and run() is never invoked.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import {
  appendRecoveryManifestEntries,
  createFileRecordOwnership,
  createRunRegistry,
  readRecoveryManifest,
} from "../../scripts/lib/storage-cleanup";
import * as storageCleanupModule from "../../scripts/lib/storage-cleanup";
import * as gatingModule from "../../scripts/lib/regression-gating";

const SCRIPT_PATH = path.resolve(__dirname, "../../scripts/verify-upload-formats.js");
const SCRIPTS_DIR = path.dirname(SCRIPT_PATH);
const SUITE = "verify-upload-formats";
const ENDPOINT = "https://storage.example.net";
const BUCKET = "regression-bucket";
const NAMESPACE = "public/images";
const APP_URL = "http://localhost:3000";
const KEY = "public/images/2025/01/02/abc123-fmt-blue.png";
const OK_201 = {
  status: 201,
  data: {
    success: true,
    key: KEY,
    url: `${APP_URL}/${KEY}`,
    purpose: "product-image",
    visibility: "public",
  },
};

type DeleteResult = { ok: boolean; status: string; reason?: string };
type CleanupOutcome = {
  key: string;
  bucket: string | null;
  namespace: string | null;
  storageResult: string;
  databaseResult: string;
  classification: string;
  reason: string;
};
type CleanupSummary = {
  total: number;
  deleted: number;
  skipped: number;
  failed: number;
  dbFailed: number;
  dbDeleted: number;
  dbNoRecord: number;
  ownershipAmbiguous: number;
  retained: number;
  failureReasons: string[];
  outcomes: CleanupOutcome[];
};
type CleanupResult = {
  ok: boolean;
  classification: string;
  failures: string[];
  storage: CleanupSummary | null;
  fixtures: { deleted: number; failed: number; outcomes: unknown[] };
  manifest: { state: string };
};
type ScriptExports = {
  createRunIdentity: (now?: number) => Record<string, string>;
  trackOwnedFixture: (
    list: unknown[],
    args: Record<string, unknown>
  ) => { ok: boolean; reason?: string; id?: unknown };
  deleteOwnedDocument: (args: {
    model: unknown;
    id: unknown;
    ownership: unknown;
  }) => Promise<DeleteResult>;
  cleanupTestResources: (args: Record<string, unknown>) => Promise<CleanupResult>;
  recordUploadResponse: (args: {
    registry: unknown;
    response: { status: number; data: unknown };
  }) => { ok: boolean; reason?: string; tracked?: boolean };
};

const tempDirs: string[] = [];
function makeTempManifestPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "marloo-b3-"));
  tempDirs.push(dir);
  return path.join(dir, "manifest.json");
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeFakeModel(initialDocs: Array<Record<string, unknown>>) {
  const docs = initialDocs.map((doc) => ({ ...doc }));
  const deleteOne = vi.fn(async (filter: Record<string, unknown>) => {
    const index = docs.findIndex((doc) =>
      Object.entries(filter).every(
        ([field, value]) => String(doc[field]) === String(value)
      )
    );
    if (index === -1) return { deletedCount: 0 };
    docs.splice(index, 1);
    return { deletedCount: 1 };
  });
  const deleteMany = vi.fn(async () => {
    throw new Error("deleteMany must never be called");
  });
  return { model: { deleteOne, deleteMany }, docs, deleteOne, deleteMany };
}

function makeFilesDb(initial: Array<Record<string, unknown>>) {
  const docs = initial.map((doc) => ({ ...doc }));
  const deleteMany = vi.fn(async () => {
    throw new Error("deleteMany must never be called");
  });
  const db = {
    collection(name: string) {
      if (name !== "files") throw new Error(`unexpected collection ${name}`);
      return {
        find(filter: Record<string, unknown>) {
          const matched = docs.filter((doc) => doc.key === filter.key);
          return {
            limit(max: number) {
              return {
                async toArray() {
                  return matched.slice(0, max).map((doc) => ({ ...doc }));
                },
              };
            },
          };
        },
        deleteOne: vi.fn(async (filter: Record<string, unknown>) => {
          const index = docs.findIndex(
            (doc) =>
              String(doc._id) === String(filter._id) &&
              doc.key === filter.key
          );
          if (index === -1) return { deletedCount: 0 };
          docs.splice(index, 1);
          return { deletedCount: 1 };
        }),
        deleteMany,
      };
    },
  };
  return { db, docs, deleteMany };
}

function makeRegistry() {
  const registry = createRunRegistry({
    suiteName: SUITE,
    runId: "run-test",
    endpoint: ENDPOINT,
    bucket: BUCKET,
    expectedNamespace: NAMESPACE,
    appUrl: APP_URL,
  });
  const result = registry.registerUploadResponse({ response: OK_201 });
  expect(result.ok).toBe(true);
  return registry;
}

function makeLog() {
  return { log: vi.fn(), warn: vi.fn() } as unknown as Console;
}

function loadScriptModule(
  env: Record<string, string> = { REGRESSION_REAL_STORAGE: "1" }
): { exports: ScriptExports; requires: string[] } {
  const source = fs.readFileSync(SCRIPT_PATH, "utf8");
  const requires: string[] = [];
  const storageCleanup = storageCleanupModule;
  const gating = gatingModule;

  function FakeSchema() {}
  (FakeSchema as unknown as { Types: Record<string, unknown> }).Types = {
    ObjectId: "ObjectId",
    Mixed: "Mixed",
  };
  const mongooseStub = {
    Schema: FakeSchema,
    models: {},
    model: () => ({
      create: async () => ({ _id: "unused" }),
      deleteOne: async () => ({ deletedCount: 0 }),
    }),
    connection: { db: null },
    connect: async () => {},
    disconnect: async () => {},
    findByIdAndUpdate: async () => {},
  };
  const fsStub = {
    existsSync: () => false,
    readFileSync: () => {
      throw new Error("test sandbox must not read .env files");
    },
  };

  const requireStub = (id: string) => {
    requires.push(id);
    if (id === "./lib/regression-gating") return gating;
    if (id === "fs") return fsStub;
    if (id === "path") return path;
    if (id === "mongoose") return mongooseStub;
    if (id === "bcryptjs") return { hash: async () => "hash" };
    if (id === "./lib/storage-cleanup") return storageCleanup;
    throw new Error(`unexpected require in sandbox: ${id}`);
  };
  (requireStub as unknown as { main: unknown }).main = null;

  const moduleObject = { exports: {} as Record<string, unknown> };
  const sandbox = {
    __dirname: SCRIPTS_DIR,
    require: requireStub,
    process: {
      env: { ...env },
      exit: (code: number) => {
        throw Object.assign(new Error("__EXIT__"), { code });
      },
    },
    console: {
      log: () => {},
      warn: () => {},
      error: () => {},
    },
    module: moduleObject,
    exports: moduleObject.exports,
    Buffer,
    URL,
    FormData,
    File,
    fetch: () => {
      throw new Error("test sandbox must not call fetch");
    },
  };

  runInNewContext(source, sandbox, { filename: SCRIPT_PATH });
  return {
    exports: moduleObject.exports as unknown as ScriptExports,
    requires,
  };
}

function executeDisabledGate(env: Record<string, unknown>) {
  const source = fs.readFileSync(SCRIPT_PATH, "utf8");
  const requires: string[] = [];
  const logs: string[] = [];
  const errors: string[] = [];
  let exited: number | null = null;
  const gating = gatingModule;
  const sandbox = {
    __dirname: SCRIPTS_DIR,
    console: {
      log: (...args: unknown[]) => logs.push(args.map(String).join(" ")),
      error: (...args: unknown[]) => errors.push(args.map(String).join(" ")),
    },
    fetch: () => {
      throw new Error("fetch must not be called");
    },
    process: {
      env,
      exit: (code: number) => {
        exited = code;
        throw new Error("__EXIT__");
      },
    },
    require: (id: string) => {
      requires.push(id);
      if (id === "./lib/regression-gating") return gating;
      throw new Error(`post-gate require reached: ${id}`);
    },
  };
  try {
    runInNewContext(source, sandbox, { filename: SCRIPT_PATH });
  } catch (err) {
    if (!(err instanceof Error) || err.message !== "__EXIT__") throw err;
  }
  return { requires, logs, errors, exited };
}

describe("B3 exact Storage and File cleanup", () => {
  it("registers the exact uploaded object key from the 201 response", () => {
    const { exports } = loadScriptModule();
    const registry = createRunRegistry({
      suiteName: SUITE,
      runId: "run-test",
      endpoint: ENDPOINT,
      bucket: BUCKET,
      expectedNamespace: NAMESPACE,
      appUrl: APP_URL,
    });
    const tracked = exports.recordUploadResponse({
      registry,
      response: OK_201,
    });
    expect(tracked).toMatchObject({ ok: true, key: KEY });
    expect(registry.entries()).toEqual([
      expect.objectContaining({ key: KEY, url: OK_201.data.url }),
    ]);
    expect(registry.size()).toBe(1);

    // Non-201 responses never register anything.
    const ignored = exports.recordUploadResponse({
      registry,
      response: { status: 400, data: { success: false } },
    });
    expect(ignored).toEqual({ ok: true, tracked: false });
    expect(registry.size()).toBe(1);
  });

  it("passes the exact captured bucket and key to Storage cleanup", async () => {
    const { exports } = loadScriptModule();
    const registry = makeRegistry();
    const sent: Array<{ input?: Record<string, unknown> }> = [];
    const send = vi.fn(async (command: { input?: Record<string, unknown> }) => {
      sent.push(command);
      return {};
    });
    const deleteFileRecord = vi.fn(async () => ({ deletedCount: 1 }));
    const manifestPath = makeTempManifestPath();

    const result = await exports.cleanupTestResources({
      registry,
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord: async () => ({ status: "unique", id: "file-1" }),
      deleteFileRecord,
      fixtures: [],
      manifestPath,
      runId: "run-test",
      log: makeLog(),
    });

    expect(result.ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(sent[0].input).toEqual({ Bucket: BUCKET, Key: KEY });
    expect(deleteFileRecord).toHaveBeenCalledTimes(1);
    expect(deleteFileRecord).toHaveBeenCalledWith(KEY, "file-1");
    expect(result.storage?.deleted).toBe(1);
    expect(result.storage?.dbDeleted).toBe(1);
  });

  it("does not derive the key from an app-mediated URL and fails closed on mismatch", async () => {
    const { exports } = loadScriptModule();
    const source = fs.readFileSync(SCRIPT_PATH, "utf8");
    expect(source).not.toMatch(/getKeyFromUrl/);
    expect(source).not.toMatch(/http\("DELETE",\s*"\/api\/upload"/);

    const registry = createRunRegistry({
      suiteName: SUITE,
      runId: "run-test",
      endpoint: ENDPOINT,
      bucket: BUCKET,
      expectedNamespace: NAMESPACE,
      appUrl: APP_URL,
    });
    const mismatched = {
      status: 201,
      data: {
        success: true,
        key: KEY,
        url: `${APP_URL}/delivery/another-object.png`,
        purpose: "product-image",
        visibility: "public",
      },
    };
    const tracked = exports.recordUploadResponse({
      registry,
      response: mismatched,
    });
    expect(tracked.ok).toBe(false);
    expect(tracked.reason).toBe("url-key-mismatch");
    expect(registry.entries()).toHaveLength(0);

    const send = vi.fn(async () => ({}));
    const deleteFileRecord = vi.fn(async () => ({ deletedCount: 1 }));
    const manifestPath = makeTempManifestPath();
    const result = await exports.cleanupTestResources({
      registry,
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord: async () => ({ status: "unique", id: "file-1" }),
      deleteFileRecord,
      fixtures: [],
      manifestPath,
      runId: "run-test",
      log: makeLog(),
    });
    expect(send).not.toHaveBeenCalled();
    expect(deleteFileRecord).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
  });

  it("uses the exact File _id and key and leaves unrelated File records untouched", async () => {
    const { exports } = loadScriptModule();
    const files = makeFilesDb([
      { _id: "file-owned", key: KEY },
      { _id: "file-unrelated", key: "public/images/other/unrelated.png" },
    ]);
    const ownership = createFileRecordOwnership(files.db);
    const send = vi.fn(async () => ({}));
    const manifestPath = makeTempManifestPath();

    const result = await exports.cleanupTestResources({
      registry: makeRegistry(),
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord: ownership.inspectFileRecord,
      deleteFileRecord: ownership.deleteFileRecord,
      fixtures: [],
      manifestPath,
      runId: "run-test",
      log: makeLog(),
    });

    expect(result.ok).toBe(true);
    expect(result.storage?.dbDeleted).toBe(1);
    expect(files.docs).toEqual([
      { _id: "file-unrelated", key: "public/images/other/unrelated.png" },
    ]);
    expect(files.deleteMany).not.toHaveBeenCalled();
  });

  it("uses the exact fixture _id and exact ownership constraints", async () => {
    const { exports } = loadScriptModule();
    const owned = { _id: "product-1", name: "fmtver_x_Multi", slug: "fmtver_x_multi" };
    const unrelated = { _id: "product-2", name: "fmtver_x_Multi", slug: "fmtver_x_multi_other" };
    const fake = makeFakeModel([owned, unrelated]);
    const manifestPath = makeTempManifestPath();
    const fixture = {
      model: fake.model,
      collection: "products",
      id: owned._id,
      ownership: [
        { field: "name", value: owned.name },
        { field: "slug", value: owned.slug },
      ],
      label: "product",
    };
    const tracked = exports.trackOwnedFixture([], {
      ...fixture,
      doc: { _id: owned._id },
    });
    expect(tracked.ok).toBe(true);

    const result = await exports.cleanupTestResources({
      registry: undefined,
      s3: null,
      fixtures: [fixture],
      manifestPath,
      runId: "run-test",
      log: makeLog(),
    });

    expect(result.ok).toBe(true);
    expect(fake.deleteOne).toHaveBeenCalledTimes(1);
    expect(fake.deleteOne).toHaveBeenCalledWith({
      _id: owned._id,
      name: owned.name,
      slug: owned.slug,
    });
    expect(fake.docs).toEqual([unrelated]);
    expect(fake.deleteMany).not.toHaveBeenCalled();
  });

  it("handles a missing File record conservatively and retains recovery state", async () => {
    const { exports } = loadScriptModule();
    const send = vi.fn(async () => ({}));
    const deleteFileRecord = vi.fn(async () => ({ deletedCount: 1 }));
    const manifestPath = makeTempManifestPath();

    const result = await exports.cleanupTestResources({
      registry: makeRegistry(),
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord: async () => ({ status: "none" }),
      deleteFileRecord,
      fixtures: [],
      manifestPath,
      runId: "run-test",
      log: makeLog(),
    });

    expect(send).toHaveBeenCalledTimes(1);
    expect(deleteFileRecord).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(result.storage?.dbNoRecord).toBe(1);
    expect(result.storage?.retained).toBe(1);
    expect(result.failures.join(" ")).toContain("incomplete:record-missing");
    const manifest = readRecoveryManifest(manifestPath);
    expect(manifest.ok).toBe(true);
    if (manifest.ok) {
      expect(manifest.entries).toHaveLength(1);
      expect(manifest.entries[0]).toMatchObject({
        key: KEY,
        failureClass: "incomplete:record-missing",
        storageResult: "deleted",
        databaseResult: "none",
        state: "unresolved",
      });
    }
  });

  it("fails closed when multiple File records match the exact key", async () => {
    const { exports } = loadScriptModule();
    const files = makeFilesDb([
      { _id: "file-1", key: KEY },
      { _id: "file-2", key: KEY },
    ]);
    const ownership = createFileRecordOwnership(files.db);
    const send = vi.fn(async () => ({}));
    const manifestPath = makeTempManifestPath();

    const result = await exports.cleanupTestResources({
      registry: makeRegistry(),
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord: ownership.inspectFileRecord,
      deleteFileRecord: ownership.deleteFileRecord,
      fixtures: [],
      manifestPath,
      runId: "run-test",
      log: makeLog(),
    });

    expect(send).not.toHaveBeenCalled();
    expect(files.docs).toHaveLength(2);
    expect(files.deleteMany).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(result.storage?.ownershipAmbiguous).toBe(1);
    expect(result.storage?.retained).toBe(1);
    const manifest = readRecoveryManifest(manifestPath);
    expect(manifest.ok).toBe(true);
    if (manifest.ok) {
      expect(manifest.entries[0]).toMatchObject({
        key: KEY,
        failureClass: "skipped:record-ownership-ambiguous",
        storageResult: "not-attempted",
        databaseResult: "unknown",
        state: "unresolved",
      });
    }
  });

  it("retains recovery information when Storage deletion fails", async () => {
    const { exports } = loadScriptModule();
    const send = vi.fn(async () => {
      const err = new Error("network");
      (err as { name?: string }).name = "NetworkingError";
      throw err;
    });
    const deleteFileRecord = vi.fn(async () => ({ deletedCount: 1 }));
    const manifestPath = makeTempManifestPath();

    const result = await exports.cleanupTestResources({
      registry: makeRegistry(),
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord: async () => ({ status: "unique", id: "file-1" }),
      deleteFileRecord,
      fixtures: [],
      manifestPath,
      runId: "run-test",
      log: makeLog(),
    });

    expect(deleteFileRecord).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(result.storage?.failed).toBe(1);
    expect(result.storage?.retained).toBe(1);
    const manifest = readRecoveryManifest(manifestPath);
    expect(manifest.ok).toBe(true);
    if (manifest.ok) {
      expect(manifest.entries[0]).toMatchObject({
        suiteName: SUITE,
        runId: "run-test",
        bucket: BUCKET,
        key: KEY,
        namespace: NAMESPACE,
        failureClass: "failed:NetworkingError",
        storageResult: "failed",
        databaseResult: "not-attempted",
        state: "unresolved",
      });
    }
  });

  it("retains fixture recovery information when DB cleanup fails", async () => {
    const { exports } = loadScriptModule();
    const model = {
      deleteOne: vi.fn(async () => {
        const err = new Error("db down");
        (err as { name?: string }).name = "MongoNetworkError";
        throw err;
      }),
      deleteMany: vi.fn(async () => {
        throw new Error("deleteMany must never be called");
      }),
    };
    const manifestPath = makeTempManifestPath();

    const result = await exports.cleanupTestResources({
      registry: undefined,
      s3: null,
      fixtures: [
        {
          model,
          collection: "products",
          id: "665f000000000000000000aa",
          ownership: [{ field: "slug", value: "fmtver_test_multi" }],
          label: "product",
        },
      ],
      manifestPath,
      runId: "run-test",
      log: makeLog(),
    });

    expect(result.ok).toBe(false);
    expect(result.fixtures.failed).toBe(1);
    expect(model.deleteMany).not.toHaveBeenCalled();
    const manifest = readRecoveryManifest(manifestPath);
    expect(manifest.ok).toBe(true);
    if (manifest.ok) {
      expect(manifest.entries[0]).toMatchObject({
        namespace: "fixtures/mongo",
        key: "fixtures/mongo/products/665f000000000000000000aa",
        failureClass: "mongo-cleanup-failed",
        databaseResult: "failed",
        state: "unresolved",
      });
    }
  });

  it("keeps recovery information when Storage succeeds and File record deletion fails", async () => {
    const { exports } = loadScriptModule();
    const send = vi.fn(async () => ({}));
    const manifestPath = makeTempManifestPath();
    const result = await exports.cleanupTestResources({
      registry: makeRegistry(),
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord: async () => ({ status: "unique", id: "file-1" }),
      deleteFileRecord: async () => {
        const err = new Error("db down");
        (err as { name?: string }).name = "MongoServerError";
        throw err;
      },
      fixtures: [],
      manifestPath,
      runId: "run-test",
      log: makeLog(),
    });

    expect(send).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(false);
    expect(result.storage?.dbFailed).toBe(1);
    expect(result.storage?.retained).toBe(1);
    const manifest = readRecoveryManifest(manifestPath);
    expect(manifest.ok).toBe(true);
    if (manifest.ok) {
      expect(manifest.entries[0]).toMatchObject({
        key: KEY,
        failureClass: "db-cleanup-failed:MongoServerError",
        storageResult: "deleted",
        databaseResult: "failed",
        state: "unresolved",
      });
    }
  });

  it("preserves the object key when upload succeeded but File creation failed", async () => {
    const { exports } = loadScriptModule();
    const registry = makeRegistry();
    const send = vi.fn(async () => ({}));
    const manifestPath = makeTempManifestPath();
    const result = await exports.cleanupTestResources({
      registry,
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord: async () => ({ status: "none" }),
      deleteFileRecord: async () => ({ deletedCount: 1 }),
      fixtures: [],
      manifestPath,
      runId: "run-test",
      log: makeLog(),
    });

    expect(result.ok).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    const manifest = readRecoveryManifest(manifestPath);
    expect(manifest.ok).toBe(true);
    if (manifest.ok) {
      expect(manifest.entries[0]).toMatchObject({
        key: KEY,
        namespace: NAMESPACE,
        bucket: BUCKET,
        failureClass: "incomplete:record-missing",
        storageResult: "deleted",
        databaseResult: "none",
        state: "unresolved",
      });
    }
  });

  it("performs no deletion when Storage configuration is missing", async () => {
    const { exports } = loadScriptModule();
    const deleteFileRecord = vi.fn(async () => ({ deletedCount: 1 }));
    const manifestPath = makeTempManifestPath();
    const result = await exports.cleanupTestResources({
      registry: makeRegistry(),
      s3: null,
      bucket: null,
      inspectFileRecord: async () => ({ status: "unique", id: "file-1" }),
      deleteFileRecord,
      fixtures: [],
      manifestPath,
      runId: "run-test",
      log: makeLog(),
    });

    expect(deleteFileRecord).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(result.storage?.skipped).toBe(1);
    expect(result.storage?.retained).toBe(1);
    expect(result.storage?.deleted).toBe(0);
    expect(result.storage?.dbDeleted).toBe(0);
    const manifest = readRecoveryManifest(manifestPath);
    expect(manifest.ok).toBe(true);
    if (manifest.ok) {
      expect(manifest.entries[0]).toMatchObject({
        key: KEY,
        failureClass: "skipped:storage-config-missing",
        storageResult: "skipped",
        databaseResult: "not-attempted",
        state: "unresolved",
      });
    }
  });

  it("prevents all destructive cleanup when the manifest checkpoint fails", async () => {
    const { exports } = loadScriptModule();
    const send = vi.fn(async () => ({}));
    const deleteFileRecord = vi.fn(async () => ({ deletedCount: 1 }));
    const fake = makeFakeModel([{ _id: "owned-1", slug: "x" }]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "marloo-b3-blocked-"));
    tempDirs.push(dir);
    const blockedManifestPath = path.join(dir, "blocked");
    fs.mkdirSync(blockedManifestPath);

    const result = await exports.cleanupTestResources({
      registry: makeRegistry(),
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord: async () => ({ status: "unique", id: "file-1" }),
      deleteFileRecord,
      fixtures: [
        {
          model: fake.model,
          collection: "products",
          id: "owned-1",
          ownership: [{ field: "slug", value: "x" }],
          label: "product",
        },
      ],
      manifestPath: blockedManifestPath,
      runId: "run-test",
      log: makeLog(),
    });

    expect(result.ok).toBe(false);
    expect(result.classification).toBe("cleanup-failed-manifest-unpersisted");
    expect(send).not.toHaveBeenCalled();
    expect(deleteFileRecord).not.toHaveBeenCalled();
    expect(fake.deleteOne).not.toHaveBeenCalled();
    expect(fake.docs).toHaveLength(1);
  });

  it("reports final manifest write failure as cleanup failure", async () => {
    const { exports } = loadScriptModule();
    const send = vi.fn(async () => ({}));
    const manifestPath = makeTempManifestPath();

    const result = await exports.cleanupTestResources({
      registry: makeRegistry(),
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord: async () => {
        // Checkpoint succeeded; make the final manifest update fail.
        fs.rmSync(manifestPath, { force: true });
        fs.mkdirSync(manifestPath);
        return { status: "unique", id: "file-1" };
      },
      deleteFileRecord: async () => ({ deletedCount: 1 }),
      fixtures: [],
      manifestPath,
      runId: "run-test",
      log: makeLog(),
    });

    expect(result.ok).toBe(false);
    expect(result.manifest.state).toBe("failed");
    expect(result.failures.join(" ")).toContain("manifest-persist-failed");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("preserves previous Recovery Manifest entries when a new failure is recorded", async () => {
    const { exports } = loadScriptModule();
    const manifestPath = makeTempManifestPath();
    const prior = appendRecoveryManifestEntries({
      manifestPath,
      entries: [
        {
          suiteName: "prior-suite",
          runId: "prior-run-id",
          bucket: BUCKET,
          key: KEY,
          namespace: NAMESPACE,
          failureClass: "prior-failure",
          failureReason: "prior-reason",
          storageResult: "failed",
          databaseResult: "not-attempted",
        },
      ],
    });
    expect(prior.ok).toBe(true);

    const result = await exports.cleanupTestResources({
      registry: makeRegistry(),
      s3: {
        send: async () => {
          const err = new Error("denied");
          (err as { name?: string }).name = "AccessDenied";
          throw err;
        },
      },
      bucket: BUCKET,
      inspectFileRecord: async () => ({ status: "unique", id: "file-1" }),
      deleteFileRecord: async () => ({ deletedCount: 1 }),
      fixtures: [],
      manifestPath,
      runId: "run-test",
      log: makeLog(),
    });
    expect(result.ok).toBe(false);

    const manifest = readRecoveryManifest(manifestPath);
    expect(manifest.ok).toBe(true);
    if (!manifest.ok) return;
    expect(manifest.entries).toHaveLength(2);
    expect(manifest.entries.map((e) => e.runId)).toContain("prior-run-id");
    expect(manifest.entries.map((e) => e.runId)).toContain("run-test");
  });

  it("removes only the successful attempt entry and keeps previous entries", async () => {
    const { exports } = loadScriptModule();
    const manifestPath = makeTempManifestPath();
    const prior = appendRecoveryManifestEntries({
      manifestPath,
      entries: [
        {
          suiteName: "prior-suite",
          runId: "prior-run-id",
          bucket: BUCKET,
          key: "public/images/prior/other.png",
          namespace: NAMESPACE,
          failureClass: "prior-failure",
          failureReason: "prior-reason",
          storageResult: "failed",
          databaseResult: "not-attempted",
        },
      ],
    });
    expect(prior.ok).toBe(true);

    const send = vi.fn(async () => ({}));
    const deleteFileRecord = vi.fn(async () => ({ deletedCount: 1 }));
    const result = await exports.cleanupTestResources({
      registry: makeRegistry(),
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord: async () => ({ status: "unique", id: "file-1" }),
      deleteFileRecord,
      fixtures: [],
      manifestPath,
      runId: "run-test",
      log: makeLog(),
    });

    expect(result.ok).toBe(true);
    expect(result.classification).toBe("cleaned");
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ input: { Bucket: BUCKET, Key: KEY } })
    );
    expect(deleteFileRecord).toHaveBeenCalledWith(KEY, "file-1");

    const manifest = readRecoveryManifest(manifestPath);
    expect(manifest.ok).toBe(true);
    if (!manifest.ok) return;
    expect(manifest.entries).toHaveLength(1);
    expect(manifest.entries[0]).toMatchObject({
      runId: "prior-run-id",
      key: "public/images/prior/other.png",
    });
  });

  it("contains no prefix, bulk, or unrelated deletion path", () => {
    const source = fs.readFileSync(SCRIPT_PATH, "utf8");
    expect(source).not.toMatch(/\.deleteMany\s*\(/);
    expect(source).not.toMatch(/\.updateMany\s*\(/);
    expect(source).not.toMatch(/\$regex/);
    expect(source).not.toMatch(/getKeyFromUrl/);
    expect(source).not.toMatch(/collection\("files"\)\s*\.delete/);
    expect(source).not.toMatch(/slug:\s*\{\s*\$in/);
    expect(source).not.toMatch(/phone:\s*SUPP_PHONE/);
    expect(source).not.toMatch(/SUPP_PHONE/);
  });

  it("keeps per-run fixture identities unique", () => {
    const { exports } = loadScriptModule();
    const first = exports.createRunIdentity(1700000000000);
    const second = exports.createRunIdentity(1700000000000);
    expect(first.prefix).not.toBe(second.prefix);
    expect(first.categorySlug).not.toBe(second.categorySlug);
    expect(first.productSlug).not.toBe(second.productSlug);
    expect(first.businessName).not.toBe(second.businessName);
    expect(first.supplierPhone).toMatch(/^0913\d{7}$/);
  });

  it("existing real-storage opt-in gate remains fail-closed before every side effect", () => {
    for (const env of [
      {},
      { REGRESSION_REAL_STORAGE: "" },
      { REGRESSION_REAL_STORAGE: "true" },
      { REGRESSION_REAL_STORAGE: "1 " },
    ]) {
      const res = executeDisabledGate(env);
      expect(res.exited).toBe(0);
      expect(res.requires).toEqual(["./lib/regression-gating"]);
      expect(res.logs.join("\n")).toContain("SKIP (gated)");
      expect(res.errors).toHaveLength(0);
    }
  });
});
