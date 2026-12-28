/**
 * B2 — focused tests for exact, ownership-verified, fail-closed cleanup in
 * scripts/verify-upload-repro.js.
 *
 * The script is loaded inside an isolated `vm` sandbox with mocked fs,
 * mongoose and fetch, and with an explicit REGRESSION_REAL_STORAGE=1 only for
 * the module-helper tests (run() is never invoked). Storage calls use a fake
 * S3 client; manifests use isolated temp directories. No real DB, Storage,
 * network or .env file can be reached.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import {
  appendRecoveryManifestEntries,
  createRunRegistry,
  readRecoveryManifest,
} from "../../scripts/lib/storage-cleanup";
import * as storageCleanupModule from "../../scripts/lib/storage-cleanup";
import * as gatingModule from "../../scripts/lib/regression-gating";

const SCRIPT_PATH = path.resolve(__dirname, "../../scripts/verify-upload-repro.js");
const SCRIPTS_DIR = path.dirname(SCRIPT_PATH);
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
type ScriptModule = {
  deleteOwnedDocument: (args: {
    model: unknown;
    id: unknown;
    ownership: unknown;
  }) => Promise<DeleteResult>;
  trackOwnedFixture: (
    list: unknown[],
    args: Record<string, unknown>
  ) => { ok: boolean; reason?: string; id?: unknown };
  cleanupTestResources: (args: Record<string, unknown>) => Promise<CleanupResult>;
  createRunIdentity: (now?: number) => Record<string, string>;
};

const tempDirs: string[] = [];
function makeTempManifestPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "marloo-b2-"));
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

function makeRegistry() {
  const registry = createRunRegistry({
    suiteName: "verify-upload-repro",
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
): { exports: ScriptModule; requires: string[] } {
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
    exports: moduleObject.exports as unknown as ScriptModule,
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

describe("B2 exact MongoDB cleanup", () => {
  it("deletes the exact owned document and leaves unrelated documents untouched", async () => {
    const { exports } = loadScriptModule();
    const owned = { _id: "owned-1", phone: "09120000001", role: "customer" };
    const unrelated = { _id: "other-1", phone: "09120000099", role: "customer" };
    const sharedPhone = { _id: "other-2", phone: "09120000001", role: "customer" };
    const sharedPrefix = { _id: "other-3", phone: "09129999999", role: "customer" };
    const fake = makeFakeModel([owned, unrelated, sharedPhone, sharedPrefix]);

    const result = await exports.deleteOwnedDocument({
      model: fake.model,
      id: owned._id,
      ownership: [
        { field: "phone", value: owned.phone },
        { field: "role", value: owned.role },
      ],
    });

    expect(result).toEqual({ ok: true, status: "deleted" });
    expect(fake.docs.map((doc) => doc._id)).toEqual([
      "other-1",
      "other-2",
      "other-3",
    ]);
    expect(fake.deleteOne).toHaveBeenCalledTimes(1);
    expect(fake.deleteOne).toHaveBeenCalledWith({
      _id: owned._id,
      phone: owned.phone,
      role: owned.role,
    });
    expect(fake.deleteMany).not.toHaveBeenCalled();
  });

  it("shared phone number does not authorize deletion", async () => {
    const { exports } = loadScriptModule();
    const fake = makeFakeModel([
      { _id: "owned-phone", phone: "09120000001", role: "customer" },
      { _id: "shared-phone", phone: "09120000001", role: "customer" },
    ]);

    // A phone-only selector (no exact _id) fails closed.
    const byPhone = await exports.deleteOwnedDocument({
      model: fake.model,
      id: null,
      ownership: [{ field: "phone", value: "09120000001" }],
    });
    expect(byPhone.ok).toBe(false);
    expect(fake.deleteOne).not.toHaveBeenCalled();
    expect(fake.docs).toHaveLength(2);

    // Exact _id + phone deletes only the owned doc.
    const exact = await exports.deleteOwnedDocument({
      model: fake.model,
      id: "owned-phone",
      ownership: [{ field: "phone", value: "09120000001" }],
    });
    expect(exact.ok).toBe(true);
    expect(fake.docs.map((doc) => doc._id)).toEqual(["shared-phone"]);
  });

  it("shared prefix or regex ownership never authorizes deletion", async () => {
    const { exports } = loadScriptModule();
    const fake = makeFakeModel([
      { _id: "owned-prefix", slug: "uploadtest_abc_1" },
      { _id: "other-prefix", slug: "uploadtest_abc_2" },
    ]);

    const regexOwnership = await exports.deleteOwnedDocument({
      model: fake.model,
      id: "owned-prefix",
      ownership: [{ field: "slug", value: /^uploadtest_abc_/ }],
    });
    expect(regexOwnership.ok).toBe(false);
    expect(regexOwnership.reason).toBe("ownership-ambiguous");
    expect(fake.deleteOne).not.toHaveBeenCalled();
    expect(fake.docs).toHaveLength(2);

    const arrayId = await exports.deleteOwnedDocument({
      model: fake.model,
      id: ["owned-prefix", "other-prefix"],
      ownership: [{ field: "slug", value: "uploadtest_abc_1" }],
    });
    expect(arrayId.ok).toBe(false);
    expect(fake.deleteOne).not.toHaveBeenCalled();
    expect(fake.docs).toHaveLength(2);
  });

  it("missing exact document ID fails closed without any delete", async () => {
    const { exports } = loadScriptModule();
    const fake = makeFakeModel([{ _id: "doc-1", slug: "x" }]);
    for (const badId of [undefined, null, "", "   ", [], /doc-1/]) {
      const result = await exports.deleteOwnedDocument({
        model: fake.model,
        id: badId,
        ownership: [{ field: "slug", value: "x" }],
      });
      expect(result.ok).toBe(false);
    }
    expect(fake.deleteOne).not.toHaveBeenCalled();
    expect(fake.docs).toHaveLength(1);
  });

  it("ambiguous ownership fails closed without any delete", async () => {
    const { exports } = loadScriptModule();
    const fake = makeFakeModel([{ _id: "doc-1", slug: "x", phone: "09120000001" }]);

    for (const ownership of [
      [],
      [{ field: "slug", value: { $in: ["x", "y"] } }],
      [{ field: "$where", value: "true" }],
      [{ field: "slug", value: "x" }, { field: "slug", value: "x" }],
    ]) {
      const result = await exports.deleteOwnedDocument({
        model: fake.model,
        id: "doc-1",
        ownership,
      });
      expect(result.ok).toBe(false);
    }
    expect(fake.deleteOne).not.toHaveBeenCalled();
    expect(fake.docs).toHaveLength(1);
  });

  it("tracks a fixture only from a captured exact _id", async () => {
    const { exports } = loadScriptModule();
    const fixtures: unknown[] = [];
    const missing = exports.trackOwnedFixture(fixtures, {
      model: {},
      collection: "products",
      doc: {},
      ownership: [{ field: "slug", value: "x" }],
    });
    expect(missing.ok).toBe(false);
    expect(fixtures).toHaveLength(0);

    const ok = exports.trackOwnedFixture(fixtures, {
      model: {},
      collection: "products",
      doc: { _id: "owned-1" },
      ownership: [{ field: "slug", value: "x" }],
      label: "product",
    });
    expect(ok).toEqual({ ok: true, id: "owned-1" });
    expect(fixtures).toHaveLength(1);
  });
});

describe("B2 exact Storage cleanup and reporting", () => {
  it("uses the exact bucket/key captured from the upload response and deletes one record", async () => {
    const { exports } = loadScriptModule();
    const registry = makeRegistry();
    const sent: unknown[] = [];
    const send = vi.fn(async (command: unknown) => {
      sent.push(command);
      return {};
    });
    const inspectFileRecord = vi.fn(async () => ({ status: "unique", id: "file-1" }));
    const deleteFileRecord = vi.fn(async () => ({ deletedCount: 1 }));
    const manifestPath = makeTempManifestPath();

    const result = await exports.cleanupTestResources({
      registry,
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord,
      deleteFileRecord,
      fixtures: [],
      manifestPath,
      runId: "run-test",
      log: makeLog(),
    });

    expect(result.ok).toBe(true);
    expect(result.classification).toBe("cleaned");
    expect(send).toHaveBeenCalledTimes(1);
    const command = sent[0] as {
      constructor: { name: string };
      input: unknown;
    };
    expect(command.constructor.name).toBe("DeleteObjectCommand");
    expect(command.input).toEqual({ Bucket: BUCKET, Key: KEY });
    expect(inspectFileRecord).toHaveBeenCalledWith(KEY);
    expect(deleteFileRecord).toHaveBeenCalledWith(KEY, "file-1");
    expect(result.storage?.deleted).toBe(1);
    expect(result.storage?.dbDeleted).toBe(1);
  });

  it("reports Storage cleanup failure and preserves the exact key in the manifest", async () => {
    const { exports } = loadScriptModule();
    const registry = makeRegistry();
    const send = vi.fn(async () => {
      const err = new Error("network");
      (err as { name?: string }).name = "NetworkingError";
      throw err;
    });
    const manifestPath = makeTempManifestPath();
    const result = await exports.cleanupTestResources({
      registry,
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord: async () => ({ status: "unique", id: "file-1" }),
      deleteFileRecord: async () => ({ deletedCount: 1 }),
      fixtures: [],
      manifestPath,
      runId: "run-test",
      log: makeLog(),
    });

    expect(result.ok).toBe(false);
    expect(result.classification).toBe("recovery-required");
    expect(result.storage?.failed).toBe(1);
    expect(result.storage?.retained).toBe(1);
    expect(result.failures.join(" ")).toContain("failed:NetworkingError");

    const manifest = readRecoveryManifest(manifestPath);
    expect(manifest.ok).toBe(true);
    if (!manifest.ok) return;
    expect(manifest.entries).toHaveLength(1);
    expect(manifest.entries[0]).toMatchObject({
      suiteName: "verify-upload-repro",
      runId: "run-test",
      bucket: BUCKET,
      key: KEY,
      namespace: NAMESPACE,
      failureClass: "failed:NetworkingError",
      storageResult: "failed",
      databaseResult: "not-attempted",
      state: "unresolved",
    });
  });

  it("reports database deletion failure for File records and fixtures", async () => {
    const { exports } = loadScriptModule();

    // File-record delete failure after an exact object delete.
    const registry = makeRegistry();
    const send = vi.fn(async () => ({}));
    const manifestPath = makeTempManifestPath();
    const fileFailure = await exports.cleanupTestResources({
      registry,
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
    expect(fileFailure.ok).toBe(false);
    expect(fileFailure.storage?.dbFailed).toBe(1);
    expect(fileFailure.storage?.retained).toBe(1);
    const manifest = readRecoveryManifest(manifestPath);
    expect(manifest.ok).toBe(true);
    if (manifest.ok) {
      expect(manifest.entries[0]).toMatchObject({
        key: KEY,
        failureClass: "db-cleanup-failed:MongoServerError",
        storageResult: "deleted",
        databaseResult: "failed",
      });
    }

    // Fixture delete failure is reported and retained with its exact _id.
    const fixtureModel = {
      deleteOne: vi.fn(async () => {
        const err = new Error("db down");
        (err as { name?: string }).name = "MongoNetworkError";
        throw err;
      }),
      deleteMany: vi.fn(async () => {
        throw new Error("deleteMany must never be called");
      }),
    };
    const fixtureManifestPath = makeTempManifestPath();
    const fixtureFailure = await exports.cleanupTestResources({
      registry: undefined,
      s3: null,
      bucket: null,
      fixtures: [
        {
          model: fixtureModel,
          collection: "products",
          id: "665f000000000000000000aa",
          ownership: [{ field: "slug", value: "uploadtest_x_product" }],
          label: "product",
        },
      ],
      manifestPath: fixtureManifestPath,
      runId: "run-test",
      log: makeLog(),
    });
    expect(fixtureFailure.ok).toBe(false);
    expect(fixtureFailure.fixtures.failed).toBe(1);
    expect(fixtureModel.deleteMany).not.toHaveBeenCalled();
    const fixtureManifest = readRecoveryManifest(fixtureManifestPath);
    expect(fixtureManifest.ok).toBe(true);
    if (fixtureManifest.ok) {
      expect(fixtureManifest.entries[0]).toMatchObject({
        namespace: "fixtures/mongo",
        key: "fixtures/mongo/products/665f000000000000000000aa",
        failureClass: "mongo-cleanup-failed",
        databaseResult: "failed",
        state: "unresolved",
      });
    }
  });

  it("missing configuration does not trigger any deletion", async () => {
    const { exports } = loadScriptModule();
    const registry = makeRegistry();
    const manifestPath = makeTempManifestPath();
    const fake = makeFakeModel([{ _id: "owned-1", slug: "x" }]);
    const result = await exports.cleanupTestResources({
      registry,
      s3: null,
      bucket: null,
      inspectFileRecord: undefined,
      deleteFileRecord: undefined,
      fixtures: [
        {
          model: fake.model,
          collection: "products",
          id: "owned-1",
          ownership: [{ field: "slug", value: "x" }],
          label: "product",
        },
      ],
      manifestPath,
      runId: "run-test",
      log: makeLog(),
    });

    expect(result.ok).toBe(false);
    expect(result.storage?.skipped).toBe(1);
    expect(result.storage?.retained).toBe(1);
    // Fixture cleanup still only uses its exact _id (deleteOne), never broad paths.
    expect(fake.deleteMany).not.toHaveBeenCalled();
    const missingModel = await exports.deleteOwnedDocument({
      model: null,
      id: "owned-1",
      ownership: [{ field: "slug", value: "x" }],
    });
    expect(missingModel.ok).toBe(false);
  });

  it("no broad deletion path or deleteMany/updateMany exists in the script cleanup path", async () => {
    const source = fs.readFileSync(SCRIPT_PATH, "utf8");
    expect(source).not.toMatch(/\.deleteMany\s*\(/);
    expect(source).not.toMatch(/\.updateMany\s*\(/);
    expect(source).not.toMatch(/\$regex/);
    expect(source).not.toMatch(/\/\^0912/);

    const { exports } = loadScriptModule();
    const fake = makeFakeModel([{ _id: "owned-1", slug: "x" }]);
    const manifestPath = makeTempManifestPath();
    const result = await exports.cleanupTestResources({
      registry: undefined,
      fixtures: [
        {
          model: fake.model,
          collection: "products",
          id: "owned-1",
          ownership: [{ field: "slug", value: "x" }],
          label: "product",
        },
      ],
      manifestPath,
      runId: "run-test",
      log: makeLog(),
    });
    expect(result.ok).toBe(true);
    expect(fake.deleteMany).not.toHaveBeenCalled();
    expect(fake.deleteOne).toHaveBeenCalledTimes(1);
    expect(fake.deleteOne).toHaveBeenCalledWith({ _id: "owned-1", slug: "x" });
  });
});

describe("B2 fail-closed recovery and gate compatibility", () => {
  it("keeps prior manifest entries and adds recoverable failure information", async () => {
    const { exports } = loadScriptModule();
    const manifestPath = makeTempManifestPath();
    const prior = appendRecoveryManifestEntries({
      manifestPath,
      entries: [
        {
          suiteName: "prior-run",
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

    const registry = makeRegistry();
    const result = await exports.cleanupTestResources({
      registry,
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

  it("a manifest write failure prevents every deletion", async () => {
    const { exports } = loadScriptModule();
    const registry = makeRegistry();
    const send = vi.fn(async () => ({}));
    const fake = makeFakeModel([{ _id: "owned-1", slug: "x" }]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "marloo-b2-blocked-"));
    tempDirs.push(dir);
    // A directory path cannot be atomically renamed to a manifest file.
    const blockedManifestPath = path.join(dir, "blocked");
    fs.mkdirSync(blockedManifestPath);

    const result = await exports.cleanupTestResources({
      registry,
      s3: { send },
      bucket: BUCKET,
      inspectFileRecord: async () => ({ status: "unique", id: "file-1" }),
      deleteFileRecord: async () => ({ deletedCount: 1 }),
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
    expect(fake.deleteOne).not.toHaveBeenCalled();
    expect(fake.docs).toHaveLength(1);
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
