import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * B2 — mocked unit tests for the E2E Liara cleanup helper.
 *
 * The E2E spec is imported with ALL external infrastructure mocked:
 *  - `@playwright/test` (no test collection or runner execution),
 *  - `mongoose` (no DB connection),
 *  - E2E fixtures (no auth-state file read).
 * The cleanup helper itself runs with injected connect/disconnect/S3/mongoose
 * handles, so no real Storage, MongoDB, Liara or network access can happen.
 */

vi.mock("@playwright/test", () => {
  const test = Object.assign(vi.fn(), {
    use: vi.fn(),
    describe: vi.fn((_title: string, fn: () => void) => fn()),
    skip: vi.fn(),
    beforeAll: vi.fn(),
    afterAll: vi.fn(),
    beforeEach: vi.fn(),
    afterEach: vi.fn(),
  });
  return { test, expect: vi.fn() };
});

vi.mock("mongoose", () => ({
  default: { connection: { db: undefined } },
}));

vi.mock("../e2e/helpers/fixtures", () => ({
  getState: () => ({
    prefix: "e2e_test_",
    baseURL: "http://localhost:3000",
    supplierId: "supplier-id",
    supplierUserId: "supplier-user-id",
    customerId: "customer-id",
    supplierPhone: "09120000001",
    customerPhone: "09120000002",
    adminStatePath: "tests/e2e/.auth/admin.json",
    supplierStatePath: "tests/e2e/.auth/supplier.json",
    customerStatePath: "tests/e2e/.auth/customer.json",
  }),
  createCategory: vi.fn(),
  createProduct: vi.fn(),
}));

import { createRunRegistry } from "../../scripts/lib/storage-cleanup";

type SpecModule = typeof import("../e2e/product-rich-description.spec");
let runLiaraUploadCleanup: SpecModule["runLiaraUploadCleanup"];
let createUploadTracker: SpecModule["createUploadTracker"];
let trackUploadResponses: SpecModule["trackUploadResponses"];
let runLiaraE2ECleanup: SpecModule["runLiaraE2ECleanup"];

const ENDPOINT = "https://storage.example.net";
const BUCKET = "regression-bucket";
const NAMESPACE = "public/images";
const KEY = "public/images/2025/01/02/abc123-fmt-blue.png";
const KEY_URL = `${ENDPOINT}/${BUCKET}/${KEY}`;
const OK_201 = {
  status: 201,
  data: { success: true, key: KEY, url: KEY_URL },
};

const ENV_KEYS = [
  "LIARA_ENDPOINT",
  "LIARA_BUCKET_NAME",
  "LIARA_ACCESS_KEY",
  "LIARA_SECRET_KEY",
  "LIARA_REGION",
];
let originalEnv: Record<string, string | undefined> = {};

function makeRegistry() {
  const registry = createRunRegistry({
    suiteName: "e2e:liara-upload-integration",
    endpoint: ENDPOINT,
    bucket: BUCKET,
    expectedNamespace: NAMESPACE,
  });
  const registered = registry.registerUploadResponse({ response: OK_201 });
  expect(registered.ok).toBe(true);
  return registry;
}

function makeLog() {
  return {
    log: vi.fn(),
    warn: vi.fn(),
  } as unknown as Console;
}

function makeFakeS3() {
  const send = vi.fn<(command: unknown) => Promise<Record<string, never>>>(
    async () => ({})
  );
  return {
    send,
    info: {
      endpoint: ENDPOINT,
      bucket: BUCKET,
      region: "us-east-1",
      client: { send },
    },
  };
}

function makeOwnedDb(recordId: string) {
  const deleteOne = vi.fn(async () => ({ deletedCount: 1 }));
  const db = {
    collection: vi.fn(() => ({
      find: vi.fn(() => ({
        limit: vi.fn(() => ({
          toArray: vi.fn(async () => [{ _id: recordId }]),
        })),
      })),
      deleteOne,
    })),
  };
  return { db, deleteOne };
}

function makeLookupFailingDb() {
  const db = {
    collection: () => ({
      find: () => ({
        limit: () => ({
          toArray: async () => {
            const error = new Error("db down");
            (error as { name?: string }).name = "MongoServerError";
            throw error;
          },
        }),
      }),
    }),
  };
  return db;
}

function makeEmptyRegistry() {
  return createRunRegistry({
    suiteName: "e2e:liara-upload-integration",
    endpoint: ENDPOINT,
    bucket: BUCKET,
    expectedNamespace: NAMESPACE,
  });
}

function makeMockPage() {
  const listeners = new Map<string, Set<(res: unknown) => void>>();
  const on = vi.fn((event: string, listener: (res: unknown) => void) => {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event)!.add(listener);
  });
  const off = vi.fn((event: string, listener: (res: unknown) => void) => {
    listeners.get(event)?.delete(listener);
  });
  const emit = (event: string, payload: unknown) => {
    for (const listener of [...(listeners.get(event) ?? [])]) {
      listener(payload);
    }
  };
  return { page: { on, off }, emit, on, off };
}

function makeUploadResponse({
  method = "POST",
  status = 201,
  path = "/api/upload",
  json = async () => OK_201.data,
}: {
  method?: string;
  status?: number;
  path?: string;
  json?: () => Promise<unknown>;
}) {
  return {
    request: () => ({ method: () => method }),
    url: () => `http://localhost:3000${path}`,
    status: () => status,
    json,
  };
}

function makeDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(async () => {
  originalEnv = {};
  for (const key of ENV_KEYS) {
    originalEnv[key] = process.env[key];
    delete process.env[key];
  }
  ({
    runLiaraUploadCleanup,
    createUploadTracker,
    trackUploadResponses,
    runLiaraE2ECleanup,
  } = await import("../e2e/product-rich-description.spec"));
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

describe("B2: E2E Liara cleanup failure visibility", () => {
  it("missing Liara environment variables produce a visible cleanup failure", async () => {
    const connect = vi.fn(async () => {});
    const disconnect = vi.fn(async () => {});
    const getFilesCollection = vi.fn();
    const createOwnership = vi.fn();
    const cleanup = vi.fn();
    const registry = makeRegistry();
    const log = makeLog();

    const error = await runLiaraUploadCleanup([registry], {
      connectDb: connect,
      disconnectDb: disconnect,
      getFilesCollection: getFilesCollection as never,
      createFileRecordOwnership: createOwnership as never,
      cleanupRunRegistry: cleanup as never,
      log,
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("[liara-cleanup] storage cleanup FAILED");
    expect(message).toContain("orphan-risk:liara-env-missing");
    expect(message).toContain("1-registered-object(s)-not-cleaned");
    expect(connect).not.toHaveBeenCalled();
    expect(getFilesCollection).not.toHaveBeenCalled();
    expect(createOwnership).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
    expect(disconnect).not.toHaveBeenCalled();
    expect(registry.size()).toBe(0);
    expect(log.warn).toHaveBeenCalled();
  });

  it("database initialization failure produces a visible cleanup failure with zero deletes", async () => {
    const { send, info } = makeFakeS3();
    const connect = vi.fn(async () => {
      const error = new Error("connect failed");
      (error as { name?: string }).name = "MongoServerError";
      throw error;
    });
    const disconnect = vi.fn(async () => {});
    const getFilesCollection = vi.fn();
    const registry = makeRegistry();
    const log = makeLog();

    const error = await runLiaraUploadCleanup([registry], {
      buildS3Client: () => info,
      connectDb: connect,
      disconnectDb: disconnect,
      getFilesCollection: getFilesCollection as never,
      log,
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("[liara-cleanup] storage cleanup FAILED");
    expect(message).toContain("orphan-risk:db-init-failed:MongoServerError");
    expect(connect).toHaveBeenCalledTimes(1);
    expect(getFilesCollection).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(registry.size()).toBe(0);
  });

  it("unavailable database after connect produces a visible cleanup failure with zero deletes", async () => {
    const { send, info } = makeFakeS3();
    const connect = vi.fn(async () => {});
    const disconnect = vi.fn(async () => {});
    const registry = makeRegistry();
    const log = makeLog();

    const error = await runLiaraUploadCleanup([registry], {
      buildS3Client: () => info,
      connectDb: connect,
      disconnectDb: disconnect,
      getFilesCollection: () => undefined,
      log,
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("[liara-cleanup] storage cleanup FAILED");
    expect(message).toContain("orphan-risk:db-unavailable");
    expect(send).not.toHaveBeenCalled();
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(registry.size()).toBe(0);
  });

  it("cleanup failure after a passing test body rejects (fails the test) and preserves ownership checks", async () => {
    const { send, info } = makeFakeS3();
    const connect = vi.fn(async () => {});
    const disconnect = vi.fn(async () => {});
    const registry = makeRegistry();
    const log = makeLog();
    const failingDb = makeLookupFailingDb();

    const error = await runLiaraUploadCleanup([registry], {
      buildS3Client: () => info,
      connectDb: connect,
      disconnectDb: disconnect,
      getFilesCollection: () => failingDb as never,
      log,
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("[liara-cleanup] storage cleanup FAILED");
    expect(message).toContain("skipped:db-lookup-failed");
    expect(send).not.toHaveBeenCalled();
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(registry.size()).toBe(0);
  });

  it("cleanup failure after an existing primary failure stays separate and does not mask it", async () => {
    const { send, info } = makeFakeS3();
    const registry = makeRegistry();
    const log = makeLog();
    const primary = new Error("primary test failure");
    const errors: unknown[] = [primary];

    try {
      await runLiaraUploadCleanup([registry], {
        buildS3Client: () => info,
        connectDb: vi.fn(async () => {}),
        disconnectDb: vi.fn(async () => {}),
        getFilesCollection: () => makeLookupFailingDb() as never,
        log,
      });
      throw new Error("cleanup should have failed");
    } catch (error) {
      errors.push(error);
    }

    expect(errors[0]).toBe(primary);
    expect((errors[0] as Error).message).toBe("primary test failure");
    expect(errors[1]).toBeInstanceOf(Error);
    expect(errors[1]).not.toBe(primary);
    const cleanupMessage = (errors[1] as Error).message;
    expect(cleanupMessage).toContain("[liara-cleanup] storage cleanup FAILED");
    expect(cleanupMessage).toContain("skipped:db-lookup-failed");
    expect(send).not.toHaveBeenCalled();
  });

  it("successful cleanup keeps exact-key delete order and does not throw", async () => {
    const { send, info } = makeFakeS3();
    const { db, deleteOne } = makeOwnedDb("record-1");
    const connect = vi.fn(async () => {});
    const disconnect = vi.fn(async () => {});
    const registry = makeRegistry();
    const log = makeLog();

    await expect(
      runLiaraUploadCleanup([registry], {
        buildS3Client: () => info,
        connectDb: connect,
        disconnectDb: disconnect,
        getFilesCollection: () => db as never,
        log,
      })
    ).resolves.toBeUndefined();

    expect(connect).toHaveBeenCalledTimes(1);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    const command = send.mock.calls[0]?.[0] as unknown as {
      constructor: { name: string };
      input: unknown;
    };
    expect(command.constructor.name).toBe("DeleteObjectCommand");
    expect(command.input).toEqual({ Bucket: BUCKET, Key: KEY });
    expect(deleteOne).toHaveBeenCalledTimes(1);
    expect(deleteOne).toHaveBeenCalledWith({ _id: "record-1", key: KEY });
    expect(registry.size()).toBe(0);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("empty registry keeps the existing no-op success behavior", async () => {
    const buildClient = vi.fn();
    const log = makeLog();
    await expect(
      runLiaraUploadCleanup([], { buildS3Client: buildClient as never, log })
    ).resolves.toBeUndefined();
    expect(buildClient).not.toHaveBeenCalled();
    expect(log.log).toHaveBeenCalledWith(
      "[liara-cleanup] no registered upload objects — nothing to clean"
    );
  });
});

describe("Phase S3/B2: upload response tracking and afterAll synchronization", () => {
  it("records a durable failure when a matching 201 JSON body is unreadable", async () => {
    const tracker = createUploadTracker(makeEmptyRegistry(), "unreadable");
    const { page, emit } = makeMockPage();
    trackUploadResponses(page as never, tracker);

    emit(
      "response",
      makeUploadResponse({
        json: async () => {
          throw new Error("bad body");
        },
      })
    );

    const failures = await tracker.sealAndDrain();
    expect(failures).toEqual([
      expect.stringContaining("unreadable:upload-201-body-unreadable:Error"),
    ]);
    expect(tracker.registry.size()).toBe(0);
  });

  it("records a durable failure when a matching 201 response fails B3 registration validation", async () => {
    const tracker = createUploadTracker(makeEmptyRegistry(), "invalid");
    const { page, emit } = makeMockPage();
    trackUploadResponses(page as never, tracker);

    emit(
      "response",
      makeUploadResponse({ json: async () => ({ success: false }) })
    );

    const failures = await tracker.sealAndDrain();
    expect(failures).toEqual([
      expect.stringContaining("invalid:upload-201-not-registrable:"),
    ]);
    expect(tracker.registry.size()).toBe(0);
  });

  it("observes a rejecting registration promise as a tracking failure", async () => {
    const tracker = createUploadTracker(makeEmptyRegistry(), "rejecting");
    tracker.track(Promise.reject(new Error("registration promise failed")));

    const failures = await tracker.sealAndDrain();
    expect(failures).toEqual([
      expect.stringContaining("rejecting:tracking-exception:Error"),
    ]);
    expect(tracker.registry.size()).toBe(0);
  });

  it("waits for a delayed pending registration when afterAll begins before making cleanup decisions", async () => {
    const { send, info } = makeFakeS3();
    const { db, deleteOne } = makeOwnedDb("record-delayed");
    const tracker = createUploadTracker(makeEmptyRegistry(), "delayed");
    const { page, emit } = makeMockPage();
    trackUploadResponses(page as never, tracker);
    const body = makeDeferred<unknown>();
    emit("response", makeUploadResponse({ json: () => body.promise }));

    let decided = false;
    const hook = runLiaraE2ECleanup([tracker], {
      buildS3Client: () => info,
      connectDb: vi.fn(async () => {}),
      disconnectDb: vi.fn(async () => {}),
      getFilesCollection: () => db as never,
      log: makeLog(),
    }).then(() => {
      decided = true;
    });

    await Promise.resolve();
    expect(decided).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(tracker.registry.size()).toBe(0);

    body.resolve(OK_201.data);
    await hook;

    expect(decided).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    const command = send.mock.calls[0]?.[0] as unknown as {
      constructor: { name: string };
      input: unknown;
    };
    expect(command.constructor.name).toBe("DeleteObjectCommand");
    expect(command.input).toEqual({ Bucket: BUCKET, Key: KEY });
    expect(deleteOne).toHaveBeenCalledWith({
      _id: "record-delayed",
      key: KEY,
    });
    expect(tracker.registry.size()).toBe(0);
  });

  it("settles multiple pending registrations where one succeeds and another fails", async () => {
    const tracker = createUploadTracker(makeEmptyRegistry(), "multiple");
    const { page, emit } = makeMockPage();
    trackUploadResponses(page as never, tracker);
    const goodBody = makeDeferred<unknown>();
    const badBody = makeDeferred<unknown>();
    emit("response", makeUploadResponse({ json: () => goodBody.promise }));
    emit("response", makeUploadResponse({ json: () => badBody.promise }));

    const drain = tracker.sealAndDrain();
    goodBody.resolve(OK_201.data);
    badBody.reject(new Error("body read failed"));
    const failures = await drain;

    expect(tracker.registry.size()).toBe(1);
    expect(failures).toEqual([
      expect.stringContaining("multiple:upload-201-body-unreadable:Error"),
    ]);
  });

  it("drains tracking work added while earlier tracking work is settling", async () => {
    const tracker = createUploadTracker(makeEmptyRegistry(), "nested");
    const gate = makeDeferred<void>();
    const second = makeDeferred<void>();
    let nestedAdded = false;
    tracker.track(
      gate.promise.then(() => {
        nestedAdded = true;
        tracker.track(second.promise);
      })
    );

    let settled = false;
    const drain = tracker.sealAndDrain().then((failures) => {
      settled = true;
      return failures;
    });
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(nestedAdded).toBe(true);
    expect(settled).toBe(false);
    second.resolve();

    expect(await drain).toEqual([]);
    expect(settled).toBe(true);
  });

  it("reports both tracking failures and Storage cleanup failures without suppressing either", async () => {
    const { send, info } = makeFakeS3();
    send.mockImplementation(async () => {
      throw Object.assign(new Error("boom"), { name: "InternalError" });
    });
    const { db, deleteOne } = makeOwnedDb("record-combined");
    const disconnect = vi.fn(async () => {});
    const tracker = createUploadTracker(makeRegistry(), "combined");
    tracker.track(Promise.reject(new Error("tracking failed")));

    const error = await runLiaraE2ECleanup([tracker], {
      buildS3Client: () => info,
      connectDb: vi.fn(async () => {}),
      disconnectDb: disconnect,
      getFilesCollection: () => db as never,
      log: makeLog(),
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("combined:tracking-exception:Error");
    expect(message).toContain("failed:InternalError");
    expect(send).toHaveBeenCalledTimes(1);
    expect(deleteOne).not.toHaveBeenCalled();
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(tracker.registry.size()).toBe(0);
  });

  it("still cleans valid registered keys when another response could not be registered", async () => {
    const { send, info } = makeFakeS3();
    const { db, deleteOne } = makeOwnedDb("record-valid");
    const tracker = createUploadTracker(makeEmptyRegistry(), "mixed");
    const { page, emit } = makeMockPage();
    trackUploadResponses(page as never, tracker);
    emit("response", makeUploadResponse({ json: async () => OK_201.data }));
    emit(
      "response",
      makeUploadResponse({
        json: async () => {
          throw new Error("unreadable");
        },
      })
    );
    const trackingFailures = await tracker.sealAndDrain();
    expect(trackingFailures).toHaveLength(1);
    expect(tracker.registry.size()).toBe(1);

    const error = await runLiaraUploadCleanup([tracker.registry], {
      trackingFailures,
      buildS3Client: () => info,
      connectDb: vi.fn(async () => {}),
      disconnectDb: vi.fn(async () => {}),
      getFilesCollection: () => db as never,
      log: makeLog(),
    }).catch((cause: unknown) => cause);

    expect(send).toHaveBeenCalledTimes(1);
    const command = send.mock.calls[0]?.[0] as unknown as {
      constructor: { name: string };
      input: unknown;
    };
    expect(command.constructor.name).toBe("DeleteObjectCommand");
    expect(command.input).toEqual({ Bucket: BUCKET, Key: KEY });
    expect(deleteOne).toHaveBeenCalledWith({
      _id: "record-valid",
      key: KEY,
    });
    expect(tracker.registry.size()).toBe(0);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(
      "mixed:upload-201-body-unreadable:Error"
    );
    expect((error as Error).message).not.toContain("skipped:");
  });

  it("causes no unhandled promise rejection when a tracked registration promise rejects", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const tracker = createUploadTracker(makeEmptyRegistry(), "no-unhandled");
      tracker.track(Promise.reject(new Error("classified failure")));
      const failures = await tracker.sealAndDrain();
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(failures).toEqual([
        expect.stringContaining("no-unhandled:tracking-exception:Error"),
      ]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("never returns a false passing cleanup result when registration failed", async () => {
    const buildClient = vi.fn();
    const tracker = createUploadTracker(makeEmptyRegistry(), "no-false-pass");
    tracker.track(Promise.reject(new Error("registration failed")));

    const error = await runLiaraE2ECleanup([tracker], {
      buildS3Client: buildClient as never,
      log: makeLog(),
    }).catch((cause: unknown) => cause);

    expect(buildClient).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("[liara-cleanup] storage cleanup FAILED");
    expect(message).toContain("no-false-pass:tracking-exception:Error");
  });

  it("does not allow late registration after the cleanup decision", async () => {
    const tracker = createUploadTracker(makeEmptyRegistry(), "late");
    const { page, emit, off } = makeMockPage();
    trackUploadResponses(page as never, tracker);

    const failures = await tracker.sealAndDrain();
    expect(failures).toEqual([]);
    expect(off).toHaveBeenCalledWith("response", expect.any(Function));

    const buildClient = vi.fn();
    await expect(
      runLiaraUploadCleanup([tracker.registry], {
        buildS3Client: buildClient as never,
        log: makeLog(),
      })
    ).resolves.toBeUndefined();
    expect(buildClient).not.toHaveBeenCalled();

    emit("response", makeUploadResponse({ json: async () => OK_201.data }));
    tracker.track(Promise.resolve());
    const lateFailures = await tracker.sealAndDrain();

    expect(tracker.registry.size()).toBe(0);
    expect(lateFailures).toEqual([
      expect.stringContaining("late:late-registration-after-seal"),
    ]);
  });
});
