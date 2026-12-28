/**
 * F-2 hardening — stale-worker overwrite protection with a REAL concurrency
 * emulation at the helper level (an in-memory Mongo-like store that honors
 * ownership filters). A deferred promise stalls worker A mid-flight while
 * worker B reclaims the claim and completes; A's late final update MUST be
 * rejected (matchedCount 0) and B's state MUST remain untouched.
 *
 * NO real MongoDB / NO real Storage.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  incidentFindOne: vi.fn(),
  incidentFindOneAndUpdate: vi.fn(),
  incidentUpdateOne: vi.fn(),
  fileFindOne: vi.fn(),
  fileFindOneAndUpdate: vi.fn(),
  scan: vi.fn(),
  getFileObject: vi.fn(),
  incidentFind: vi.fn(),
}));

vi.mock("@/models/StorageServingIncident", () => ({
  default: {
    findOne: mocks.incidentFindOne,
    findOneAndUpdate: mocks.incidentFindOneAndUpdate,
    updateOne: mocks.incidentUpdateOne,
    find: mocks.incidentFind,
  },
}));
vi.mock("@/models/File", () => ({
  default: { findOne: mocks.fileFindOne, findOneAndUpdate: mocks.fileFindOneAndUpdate },
}));
vi.mock("@/lib/file-reference-scan", () => ({ scanFileReferences: mocks.scan }));
vi.mock("@/lib/upload", () => ({ getFileObject: mocks.getFileObject }));

import {
  ATTEMPT_LIMIT_ERROR_CODE,
  LEGACY_CLAIM_CUTOFF_MS,
  MAX_RECONCILE_ATTEMPTS,
  buildIncidentFenceFilter,
  claimIncidentFenced,
  findReconciliableIncidents,
  reconcileIncident,
} from "@/lib/storage-incident-reconcile";

const ADMIN = { id: "admin-1", role: "admin" as const };
const INC_ID = "inc-1";
const RECORD_ID = "record-1";
const KEY = "public/images/2025/01/abc123abcd.jpg";

// ─── In-memory Mongo-like store (honors ownership filters) ───

let store: Record<string, unknown> & { claimedBy?: string | null; status?: string } | null;
let fileRecord: Record<string, unknown> | null;

function clone<T>(v: T): T {
  return v === undefined ? v : JSON.parse(JSON.stringify(v));
}

function validGeneration(value: unknown): boolean {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value < 2147483647
  );
}

/**
 * Emulates the production CLAIM filter faithfully: a never-fenced row can be
 * claimed (fresh legacy claim windows are respected), an ACTIVE lease never
 * can, and only an EXPIRED lease is adopted — with a valid int generation.
 */
function attemptBudgetOk(row: Record<string, unknown>): boolean {
  const count = row.attemptCount;
  if (count === undefined) return true; // legacy rows default to 0
  return (
    typeof count === "number" &&
    Number.isInteger(count) &&
    count >= 0 &&
    count < MAX_RECONCILE_ATTEMPTS
  );
}

function claimWindowCheck(filter: Record<string, unknown>, row: Record<string, unknown>): boolean {
  if (!filter.$or) return false;
  const now = Date.now();
  const token = row.claimToken;
  const lease = row.leaseUntil as Date | null | undefined;
  const generation = row.claimGeneration;
  const claimedAt = row.claimedAt as Date | string | null | undefined;

  const neverFenced =
    (token === null || token === undefined) &&
    (lease === null || lease === undefined) &&
    (generation === undefined || validGeneration(generation)) &&
    (claimedAt === null ||
      claimedAt === undefined ||
      new Date(claimedAt).getTime() < now - LEGACY_CLAIM_CUTOFF_MS);

  const expiredLease =
    typeof token === "string" &&
    token !== "" &&
    lease instanceof Date &&
    lease.getTime() < now &&
    validGeneration(generation);

  return neverFenced || expiredLease;
}

function claimableCheck(filter: Record<string, unknown>, row: Record<string, unknown>): boolean {
  const statusOk =
    row.status === "pending" ||
    row.status === "outcome_unknown" ||
    row.status === "retrying";
  return statusOk && attemptBudgetOk(row) && claimWindowCheck(filter, row);
}

/**
 * Mini Mongo query evaluator for the REAL discovery filter (bounded set of
 * operators used by findReconciliableIncidents). Used ONLY by unit tests to
 * exercise the production discovery path; this is NOT a claim about real
 * MongoDB concurrency.
 */
function matchesQuery(filter: Record<string, unknown>, row: Record<string, unknown>): boolean {
  return Object.entries(filter).every(([key, condition]) => {
    if (key === "$and") {
      return (condition as Array<Record<string, unknown>>).every((sub) => matchesQuery(sub, row));
    }
    if (key === "$or") {
      return (condition as Array<Record<string, unknown>>).some((sub) => matchesQuery(sub, row));
    }
    if (key === "$nor") {
      return !(condition as Array<Record<string, unknown>>).some((sub) => matchesQuery(sub, row));
    }
    const value = row[key];
    if (condition === null) return value === null || value === undefined;
    if (condition instanceof Date) {
      return value instanceof Date && value.getTime() === condition.getTime();
    }
    if (typeof condition !== "object") return value === condition;
    const branch = condition as {
      $in?: unknown[];
      $nin?: unknown[];
      $ne?: unknown;
      $lt?: Date | number;
      $lte?: Date | number;
      $gte?: number;
      $exists?: boolean;
      $type?: string;
      $elemMatch?: Record<string, unknown>;
    };
    let recognized = false;
    if (branch.$exists !== undefined) {
      recognized = true;
      if (branch.$exists ? value === undefined : value !== undefined) return false;
    }
    if (typeof branch.$type === "string") {
      recognized = true;
      if (branch.$type === "number" && typeof value !== "number") return false;
      if (branch.$type === "int" && (typeof value !== "number" || !Number.isInteger(value))) {
        return false;
      }
      if (branch.$type === "string" && typeof value !== "string") return false;
      if (branch.$type === "date" && !(value instanceof Date)) return false;
    }
    if (Array.isArray(branch.$in)) {
      recognized = true;
      if (!branch.$in.includes(value)) return false;
    }
    if (Array.isArray(branch.$nin)) {
      recognized = true;
      if (branch.$nin.includes(value)) return false;
    }
    if ("$ne" in branch) {
      recognized = true;
      if (branch.$ne === null) {
        if (value === null || value === undefined) return false;
      } else if (value === branch.$ne) return false;
    }
    if (branch.$lt instanceof Date) {
      recognized = true;
      if (!(value instanceof Date) || value >= branch.$lt) return false;
    }
    if (branch.$lte instanceof Date) {
      recognized = true;
      if (!(value instanceof Date) || value > branch.$lte) return false;
    }
    if (typeof branch.$gte === "number") {
      recognized = true;
      if (typeof value !== "number" || value < branch.$gte) return false;
    }
    if (typeof branch.$lt === "number") {
      recognized = true;
      if (typeof value !== "number" || value >= branch.$lt) return false;
    }
    if (typeof branch.$lte === "number") {
      recognized = true;
      if (typeof value !== "number" || value > branch.$lte) return false;
    }
    if (branch.$elemMatch) {
      recognized = true;
      if (
        !Array.isArray(value) ||
        !value.some((item) => matchesQuery(branch.$elemMatch!, item as Record<string, unknown>))
      ) {
        return false;
      }
    }
    if (!recognized) throw new Error(`unsupported filter condition for ${key}`);
    return true;
  });
}

/** Wire the REAL discovery query to the in-memory store for unit tests. */
function installDiscoveryFilter() {
  mocks.incidentFind.mockReset().mockImplementation((filter: Record<string, unknown>) => ({
    sort: () => ({
      limit: (n: number) => ({
        lean: async () => {
          if (!store) return [];
          const matched = matchesQuery(filter, store) ? [store] : [];
          return matched.slice(0, n);
        },
      }),
    }),
  }));
}

beforeEach(() => {
  mocks.incidentFindOne.mockReset();
  mocks.incidentFindOneAndUpdate.mockReset();
  mocks.incidentUpdateOne.mockReset();
  mocks.fileFindOne.mockReset();
  mocks.fileFindOneAndUpdate.mockReset();
  store = {
    _id: INC_ID,
    key: KEY,
    purpose: "product-image",
    namespace: "public/images",
    recordId: RECORD_ID,
    provenance: { via: "probe_reject_path", at: new Date().toISOString() },
    recordAccessBlocked: "false",
    objectUnavailable: "unknown",
    cleanupResolved: "unknown",
    cleanupState: "unknown",
    cleanupEvidence: { type: "none" },
    status: "pending",
    attemptCount: 0,
    claimedAt: null,
    claimedBy: null,
    claimToken: null,
    claimGeneration: undefined,
    leaseUntil: null,
    recoveryOps: [],
  } as never;
  fileRecord = {
    _id: RECORD_ID,
    key: KEY,
    purpose: "product-image",
    namespace: "public/images",
    deleteMarkedAt: null,
  };

  // findOne = the ownership RE-CHECK: it must honor the fence exactly like
  // MongoDB would (token + generation + unexpired lease), otherwise a fenced
  // worker would look "fresh" and proceed with domain writes.
  mocks.incidentFindOne.mockImplementation((q: Record<string, unknown>) => {
    const nullRow = { lean: async () => null };
    if (!store || q._id !== INC_ID) return nullRow;
    if (q.claimToken !== undefined && store.claimToken !== q.claimToken) return nullRow;
    if (
      q.claimGeneration !== undefined &&
      store.claimGeneration !== q.claimGeneration
    ) {
      return nullRow;
    }
    if (q.$expr) {
      const lease = store.leaseUntil as Date | null;
      if (!(lease instanceof Date) || lease.getTime() <= Date.now()) return nullRow;
    }
    return { lean: async () => clone(store) };
  });
  // findOneAndUpdate = the atomic claim (emulates status/$or conditions)
  mocks.incidentFindOneAndUpdate.mockImplementation(
    (filter: Record<string, unknown>, update: Record<string, unknown>) => {
      if (!store || filter._id !== INC_ID || !claimableCheck(filter, store)) {
        return { lean: async () => null };
      }
      const $set = update.$set as Record<string, unknown>;
      const $inc = update.$inc as Record<string, unknown> | undefined;
      Object.assign(store, $set);
      if ($inc) {
        for (const [k, v] of Object.entries($inc)) {
          (store as Record<string, unknown>)[k] = Number((store as Record<string, unknown>)[k] ?? 0) + Number(v);
        }
      }
      return { lean: async () => clone(store) };
    }
  );
  // updateOne = HONORS the FENCED ownership filter (token + generation +
  // unexpired lease) — the crux of F-2.
  mocks.incidentUpdateOne.mockImplementation(
    async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
      if (!store || filter._id !== INC_ID) return { matchedCount: 0 };
      if (filter.claimedBy !== undefined && store.claimedBy !== filter.claimedBy) {
        return { matchedCount: 0 };
      }
      if (filter.claimToken !== undefined && store.claimToken !== filter.claimToken) {
        return { matchedCount: 0 };
      }
      if (
        filter.claimGeneration !== undefined &&
        store.claimGeneration !== filter.claimGeneration
      ) {
        return { matchedCount: 0 };
      }
      if (filter.$expr) {
        // `leaseUntil > $$NOW` — an expired lease authorizes NOTHING.
        const lease = store.leaseUntil as Date | null;
        if (!(lease instanceof Date) || lease.getTime() <= Date.now()) {
          return { matchedCount: 0 };
        }
      }
      if (filter.status !== undefined) {
        const statusFilter = filter.status;
        if (typeof statusFilter === "string") {
          if (store.status !== statusFilter) return { matchedCount: 0 };
        } else {
          const included = (statusFilter as { $in?: string[] }).$in;
          if (!Array.isArray(included) || !included.includes(store.status as string)) {
            return { matchedCount: 0 };
          }
        }
      }
      const attemptFilter = filter.attemptCount as
        | { $gte?: number; $lt?: number }
        | undefined;
      if (attemptFilter) {
        const count = store.attemptCount as number | undefined;
        if (attemptFilter.$gte !== undefined) {
          if (typeof count !== "number" || count < attemptFilter.$gte) {
            return { matchedCount: 0 };
          }
        }
        if (attemptFilter.$lt !== undefined) {
          if (typeof count !== "number" || count >= attemptFilter.$lt) {
            return { matchedCount: 0 };
          }
        }
      }
      // The exhaustion terminalization filter still requires a claimable
      // window (released/legacy or expired lease); an active claim is safe.
      if (filter.$or && !claimWindowCheck(filter, store)) {
        return { matchedCount: 0 };
      }
      const $nor = filter.$nor as Array<Record<string, unknown>> | undefined;
      if ($nor?.length) {
        const neg = $nor[0].recoveryOps as { $elemMatch?: Record<string, unknown> };
        const em = neg?.$elemMatch;
        const exists = ((store.recoveryOps as Array<Record<string, unknown>>) ?? []).some(
          (op) =>
            (!em?.operationId || op.operationId === em.operationId) &&
            (!em?.opType || op.opType === em.opType)
        );
        if (exists) return { matchedCount: 0 };
      }
      const $set = update.$set as Record<string, unknown> | undefined;
      const $push = update.$push as Record<string, unknown> | undefined;
      if ($set) Object.assign(store, $set);
      if ($push?.recoveryOps) {
        store.recoveryOps = [
          ...((store.recoveryOps as unknown[]) ?? []),
          $push.recoveryOps,
        ];
      }
      return { matchedCount: 1 };
    }
  );
  mocks.fileFindOne.mockImplementation(() => ({ lean: async () => clone(fileRecord) }));
  // Faithful mini-evaluator: honours the ACTUAL fences used by the
  // file-owned cycle helpers (_id, deleteMarkedAt, token, generation,
  // outbox dotted paths, lease `$gt`) so post-mark status/completion
  // updates behave like real MongoDB single-document updates.
  mocks.fileFindOneAndUpdate.mockImplementation(
    (filter: Record<string, unknown>, update: Record<string, unknown>) => {
      if (!fileRecord || fileRecord._id !== filter._id) {
        return { lean: async () => null };
      }
      // NOTE: the legacy JSON `clone` stringifies Dates — coerce before
      // comparing (real MongoDB compares true Dates).
      const leaseFilter = filter.leaseUntil as { $gt?: Date | string } | undefined;
      const leaseUntilRaw = fileRecord.leaseUntil as Date | string | undefined;
      const asMs = (v: unknown) =>
        new Date(v as string | number | Date).getTime();
      if (
        leaseFilter &&
        leaseFilter.$gt !== undefined &&
        (!leaseUntilRaw || asMs(leaseUntilRaw) <= asMs(leaseFilter.$gt))
      ) {
        return { lean: async () => null }; // expired lease → fenced OUT
      }
      if (filter.deleteMarkedAt === null && fileRecord.deleteMarkedAt !== null) {
        return { lean: async () => null }; // unmarked-only fence (claim/mark)
      }
      const isPrimitive = (v: unknown) =>
        typeof v === "string" || typeof v === "number" || typeof v === "boolean";
      if (
        isPrimitive(filter.fileClaimToken) &&
        filter.fileClaimToken !== fileRecord.fileClaimToken
      ) {
        return { lean: async () => null }; // ownership fence
      }
      if (
        isPrimitive(filter.fileClaimGeneration) &&
        filter.fileClaimGeneration !== fileRecord.fileClaimGeneration
      ) {
        return { lean: async () => null }; // generation fence
      }
      const outbox = fileRecord.markOutbox as Record<string, unknown> | undefined;
      const outboxOp = filter["markOutbox.operationId"];
      if (outboxOp !== undefined && (!outbox || outbox.operationId !== outboxOp)) {
        return { lean: async () => null };
      }
      if (
        filter["markOutbox.cycleComplete"] === false &&
        (!outbox || outbox.cycleComplete !== false)
      ) {
        return { lean: async () => null };
      }
      const $set = update.$set as Record<string, unknown>;
      const $inc = update.$inc as Record<string, unknown> | undefined;
      const $unset = update.$unset as Record<string, unknown> | undefined;
      for (const [k, v] of Object.entries($set ?? {})) {
        (fileRecord as Record<string, unknown>)[k] = clone(v);
      }
      for (const k of Object.keys($unset ?? {})) {
        delete (fileRecord as Record<string, unknown>)[k];
      }
      if ($inc) {
        for (const [k, v] of Object.entries($inc)) {
          (fileRecord as Record<string, unknown>)[k] =
            Number((fileRecord as Record<string, unknown>)[k] ?? 0) + Number(v);
        }
      }
      return { lean: async () => clone(fileRecord) };
    }
  );
  mocks.scan.mockReset().mockResolvedValue({ status: "clean", location: "none" });
  mocks.getFileObject.mockReset().mockResolvedValue({ success: true });
  mocks.incidentFind.mockReset().mockResolvedValue([]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("F-2: stale-worker overwrite protection (real concurrency)", () => {
  function deferred<T>() {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => { resolve = r; });
    return { promise, resolve };
  }

  it("worker A stalls past the claim window → B reclaims and completes → A's final update is REJECTED (ownership_lost) and B's state survives", async () => {
    // A stalls on the object probe (deferred promise).
    const gate = deferred<{ success: boolean }>();
    mocks.getFileObject.mockImplementationOnce(() => gate.promise as Promise<{ success: boolean }>);

    const aPromise = reconcileIncident(INC_ID, ADMIN);
    // flush microtasks so A reaches its deferred probe (claim done)
    await new Promise((r) => setTimeout(r, 0));
    // A has claimed now (claimedBy = reconcile:<opId-A>)
    expect(store!.claimedBy).toMatch(/^reconcile:/);

    // Simulate the LEASE expiry: A's claim now authorizes nothing — its own
    // token/generation are intact, only `leaseUntil` has lapsed.
    (store as Record<string, unknown>).leaseUntil = new Date(Date.now() - 60 * 1000);
    expect(store!.claimToken).toMatch(/^reconcile:/);

    // Worker B runs to completion (probe: object exists → mark).
    const bResult = await reconcileIncident(INC_ID, ADMIN);
    expect(bResult.outcome).toBe("marked_cleanup_unresolved");
    expect((fileRecord as Record<string, unknown>).deleteMarkedAt).toBeTruthy(); // B marked
    const bOps = (store!.recoveryOps as Array<Record<string, unknown>>).length;
    expect(bOps).toBeGreaterThan(0);

    // A wakes up and finishes its late pass.
    gate.resolve({ success: true });
    const aResult = await aPromise;

    // A's final update was REJECTED: ownership lost — no state overwrite.
    expect(aResult.outcome).toBe("ownership_lost");
    expect(aResult.reason).toContain("ownership_lost");
    // B's state survived UNTOUCHED: status/claim cleared by B, ops intact.
    expect(store!.claimedBy).toBeNull(); // B's completion cleared the claim
    expect(store!.status).toBe("outcome_unknown"); // B's final status (mark ok, object exists)
    expect((store!.recoveryOps as unknown[]).length).toBe(bOps); // A pushed NOTHING
    // B's file-owned cycle = 4 atomic updates (claim → mark+outbox →
    // outbox status "pushed" after the proven mark-op push → completion).
    // A performed NO additional update: its claim was never taken (B holds
    // the cycle) and B's completion closed the outbox.
    expect(mocks.fileFindOneAndUpdate).toHaveBeenCalledTimes(4);
    const calls = mocks.fileFindOneAndUpdate.mock.calls as unknown as [
      Record<string, unknown>,
      { $set: Record<string, unknown>; $unset?: Record<string, unknown> },
    ][];
    // Mark (2nd update): fenced by B's fresh claim; outbox open at mark time.
    expect(calls[1][0].deleteMarkedAt).toBeNull();
    expect(typeof calls[1][0].fileClaimToken).toBe("string");
    expect(calls[1][1].$set.deleteMarkedAt).toBeTruthy();
    expect((calls[1][1].$set.markOutbox as Record<string, unknown>).cycleComplete).toBe(false);
    // Outbox status (3rd): the mark-op push PROVEN (incident claimed by B's
    // token, dedup $nor) → "pushed" is recorded honestly (R-3).
    expect(calls[2][1].$set["markOutbox.incidentStatus"]).toBe("pushed");
    // Completion (4th update): cycleComplete + claim release in ONE update.
    expect(calls[3][1].$set["markOutbox.cycleComplete"]).toBe(true);
    expect(Object.keys(calls[3][1].$unset ?? {}).sort()).toEqual([
      "fileClaimGeneration",
      "fileClaimToken",
      "fileClaimedAt",
      "leaseUntil",
    ].filter((k) => k !== "fileClaimGeneration"));
  });

  it("A finishes BEFORE any reclaim → normal ownership (ownership filter matches its own token)", async () => {
    const res = await reconcileIncident(INC_ID, ADMIN);
    expect(res.outcome).not.toBe("ownership_lost");
    expect(store!.claimedBy).toBeNull(); // cleared by the owner itself
  });

  it("A's final update UNKNOWN (throws) → no blind retry, claim left reclaimable, honest audit op", async () => {
    mocks.incidentUpdateOne.mockImplementation(
      async (filter: Record<string, unknown>) => {
        if (filter.claimToken !== undefined && store!.claimToken !== filter.claimToken) {
          return { matchedCount: 0 };
        }
        if (
          filter.claimGeneration !== undefined &&
          store!.claimGeneration !== filter.claimGeneration
        ) {
          return { matchedCount: 0 };
        }
        if (filter.$expr) {
          const lease = store!.leaseUntil as Date | null;
          if (!(lease instanceof Date) || lease.getTime() <= Date.now()) {
            return { matchedCount: 0 };
          }
        }
        throw new Error("db down");
      }
    );
    const res = await reconcileIncident(INC_ID, ADMIN);
    // unknown outcome: NOT ownership_lost (the write may have landed), no retry
    expect(res.outcome).not.toBe("ownership_lost");
    // exactly ONE final update attempt happened (no blind retry)
    const finalCalls = mocks.incidentUpdateOne.mock.calls.filter(
      (c) =>
        (c[0] as Record<string, unknown>).status === "retrying" &&
        ((c[1] as Record<string, unknown>).$set as Record<string, unknown>)?.status !==
          undefined
    );
    // exactly ONE final state-write attempt (the ownership-filtered update);
    // every other update is an ownership-filtered audit push (no state).
    expect(finalCalls.length).toBe(1);
    // claim NOT cleared (state unknown) → reclaimable after the timeout
    expect(store!.claimedBy).toMatch(/^reconcile:/);
  });

  it("B also times out later — B's final update keeps its own ownership semantics", async () => {
    // Worker A completes normally.
    const aResult = await reconcileIncident(INC_ID, ADMIN);
    expect(aResult.outcome).not.toBe("ownership_lost");
    // The row is now outcome_unknown (mark ok, object exists). B claims it.
    const bResult = await reconcileIncident(INC_ID, ADMIN);
    expect(bResult.outcome).not.toBe("ownership_lost");
    expect(store!.claimedBy).toBeNull();
  });
});

describe("F-07: bounded attempt lifecycle", () => {
  it("at/above max is never claimable and transitions to observable permanently_failed", async () => {
    store!.attemptCount = MAX_RECONCILE_ATTEMPTS;

    const claim = await claimIncidentFenced(INC_ID, "worker-1", "tok-1");

    expect(claim.ok).toBe(false);
    expect(claim.reason).toBe("attempts_exhausted");
    expect(store!.status).toBe("permanently_failed");
    expect(store!.attemptCount).toBe(MAX_RECONCILE_ATTEMPTS);
    expect(store!.claimedAt).toBeNull();
    expect(store!.claimedBy).toBeNull();
    expect(store!.claimToken).toBeNull();
    expect(store!.leaseUntil).toBeNull();
    expect(store!.nextAttemptAt).toBeNull();
    expect(store!.lastErrorCode).toBe(ATTEMPT_LIMIT_ERROR_CODE);
    const ops = store!.recoveryOps as Array<Record<string, unknown>>;
    expect(
      ops.some(
        (op) =>
          op.operationId === ATTEMPT_LIMIT_ERROR_CODE &&
          op.opType === "evaluate" &&
          op.outcome === "failed"
      )
    ).toBe(true);

    // A second claim cannot mutate or append another terminal marker.
    const again = await claimIncidentFenced(INC_ID, "worker-2", "tok-2");
    expect(again.ok).toBe(false);
    expect(again.reason).toBe("not_claimable");
    expect((store!.recoveryOps as unknown[]).length).toBe(ops.length);
  });

  it("claim filter carries the attempt budget gate and concurrent claims increment exactly once", async () => {
    store!.attemptCount = MAX_RECONCILE_ATTEMPTS - 2;

    const [a, b] = await Promise.all([
      claimIncidentFenced(INC_ID, "worker-a", "tok-a"),
      claimIncidentFenced(INC_ID, "worker-b", "tok-b"),
    ]);

    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    expect(store!.attemptCount).toBe(MAX_RECONCILE_ATTEMPTS - 1);
    expect(store!.claimGeneration).toBe(1);
    const [filter] = mocks.incidentFindOneAndUpdate.mock.calls[0] as unknown as [
      Record<string, unknown>,
    ];
    expect(filter.$and).toEqual([
      {
        $or: [
          { attemptCount: { $exists: false } },
          { attemptCount: { $type: "number", $gte: 0, $lt: MAX_RECONCILE_ATTEMPTS } },
        ],
      },
    ]);
  });

  it("expired lease recovery reaches the limit without exceeding it and protects the active final attempt", async () => {
    store!.status = "retrying";
    store!.attemptCount = MAX_RECONCILE_ATTEMPTS - 1;
    store!.claimToken = "old-token";
    store!.claimGeneration = 1;
    store!.leaseUntil = new Date(Date.now() - 60_000);

    const recovered = await claimIncidentFenced(INC_ID, "worker-2", "tok-2");
    expect(recovered.ok).toBe(true);
    expect(recovered.attemptCount).toBe(MAX_RECONCILE_ATTEMPTS);
    expect(store!.attemptCount).toBe(MAX_RECONCILE_ATTEMPTS);
    expect(store!.claimGeneration).toBe(2);
    expect(store!.claimToken).toBe("tok-2");

    // The final permitted attempt has an ACTIVE lease: another worker must not
    // terminalize or steal it while it is still in flight.
    const whileActive = await claimIncidentFenced(INC_ID, "worker-3", "tok-3");
    expect(whileActive.ok).toBe(false);
    expect(whileActive.reason).toBe("not_claimable");
    expect(store!.status).toBe("retrying");
    expect(store!.claimToken).toBe("tok-2");
    expect(store!.attemptCount).toBe(MAX_RECONCILE_ATTEMPTS);

    // Once the final lease expires, the exhausted row terminalizes instead of
    // being reclaimed for an over-limit attempt.
    store!.leaseUntil = new Date(Date.now() - 60_000);
    const exhausted = await claimIncidentFenced(INC_ID, "worker-4", "tok-4");
    expect(exhausted.ok).toBe(false);
    expect(exhausted.reason).toBe("attempts_exhausted");
    expect(store!.status).toBe("permanently_failed");
    expect(store!.attemptCount).toBe(MAX_RECONCILE_ATTEMPTS);
    expect(store!.claimToken).toBeNull();
  });

  it("final permitted attempt failure transitions to permanently_failed and records evaluate:succeeded", async () => {
    store!.attemptCount = MAX_RECONCILE_ATTEMPTS - 1;
    mocks.fileFindOne.mockImplementation(() => ({ lean: async () => null }));

    const res = await reconcileIncident(INC_ID, ADMIN);

    expect(res.outcome).toBe("attempts_exhausted");
    expect(store!.attemptCount).toBe(MAX_RECONCILE_ATTEMPTS);
    expect(store!.status).toBe("permanently_failed");
    expect(store!.lastErrorCode).toBe(ATTEMPT_LIMIT_ERROR_CODE);
    expect(store!.nextAttemptAt).toBeNull();
    expect(store!.claimedBy).toBeNull();
    expect(store!.claimToken).toBeNull();
    expect(store!.leaseUntil).toBeNull();
    const evaluateOps = (store!.recoveryOps as Array<Record<string, unknown>>).filter(
      (op) => op.opType === "evaluate" && op.outcome === "succeeded"
    );
    expect(evaluateOps).toHaveLength(1);
    expect(evaluateOps[0].detail).toBe("status:permanently_failed");
  });

  it("a stale final-attempt worker cannot overwrite the terminal exhaustion state", async () => {
    store!.attemptCount = MAX_RECONCILE_ATTEMPTS - 1;
    let releaseProbe!: (value: { notFound: boolean }) => void;
    const gate = new Promise<{ notFound: boolean }>((resolve) => {
      releaseProbe = resolve;
    });
    mocks.getFileObject.mockImplementationOnce(() => gate as Promise<{ notFound: boolean }>);

    const aPromise = reconcileIncident(INC_ID, ADMIN);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store!.attemptCount).toBe(MAX_RECONCILE_ATTEMPTS);
    expect(store!.claimedBy).toMatch(/^reconcile:/);

    // Lease expires while A is stalled; B observes the exhausted row and
    // terminalizes it without claiming an over-limit attempt.
    store!.leaseUntil = new Date(Date.now() - 60_000);
    const bResult = await reconcileIncident(INC_ID, ADMIN);
    expect(bResult.outcome).toBe("skipped_attempts_exhausted");
    expect(store!.status).toBe("permanently_failed");
    expect(store!.claimToken).toBeNull();

    releaseProbe({ notFound: true });
    const aResult = await aPromise;
    expect(aResult.outcome).toBe("ownership_lost");
    expect(store!.status).toBe("permanently_failed");
    expect(store!.attemptCount).toBe(MAX_RECONCILE_ATTEMPTS);
    expect(store!.claimedBy).toBeNull();
    const succeeded = (store!.recoveryOps as Array<Record<string, unknown>>).filter(
      (op) => op.opType === "evaluate" && op.outcome === "succeeded"
    );
    expect(succeeded).toHaveLength(0);
  });
});

describe("F-09: evaluate:succeeded persists under valid fencing", () => {
  function installResolvedFixture() {
    fileRecord = {
      _id: RECORD_ID,
      key: KEY,
      purpose: "product-image",
      namespace: "public/images",
      deleteMarkedAt: new Date(),
    };
    mocks.getFileObject.mockResolvedValue({ notFound: true });
  }

  it("persists evaluate:succeeded in the same fenced write that releases the claim", async () => {
    installResolvedFixture();

    const res = await reconcileIncident(INC_ID, ADMIN);

    expect(res.outcome).toBe("marked_origin_resolved");
    expect(store!.status).toBe("resolved");
    expect(store!.claimedBy).toBeNull();
    expect(store!.claimToken).toBeNull();
    expect(store!.leaseUntil).toBeNull();
    expect(store!.attemptCount).toBe(1);

    const evaluateOps = (store!.recoveryOps as Array<Record<string, unknown>>).filter(
      (op) => op.opType === "evaluate" && op.outcome === "succeeded"
    );
    expect(evaluateOps).toHaveLength(1);
    expect(evaluateOps[0].operationId).toBe(res.operationId);
    expect(evaluateOps[0].detail).toBe("status:resolved");

    const finalCall = (mocks.incidentUpdateOne.mock.calls as unknown as Array<
      [Record<string, unknown>, { $set?: Record<string, unknown>; $push?: { recoveryOps?: Record<string, unknown> } }]
    >).find(
      ([, update]) =>
        update.$set &&
        Object.prototype.hasOwnProperty.call(update.$set, "status") &&
        update.$push?.recoveryOps?.opType === "evaluate"
    );
    expect(finalCall).toBeTruthy();
    const [filter, update] = finalCall!;
    expect(filter.claimToken).toMatch(/^reconcile:/);
    expect(filter.claimGeneration).toBe(1);
    expect(filter.status).toBe("retrying");
    expect(filter.leaseUntil).toMatchObject({ $exists: true, $ne: null, $type: "date" });
    expect(filter.$expr).toEqual({ $gt: ["$leaseUntil", "$$NOW"] });
    expect(filter.$nor).toEqual([
      { recoveryOps: { $elemMatch: { operationId: res.operationId, opType: "evaluate" } } },
    ]);
    expect(update.$set?.claimToken).toBeNull();
    expect(update.$set?.leaseUntil).toBeNull();
    expect(update.$push?.recoveryOps).toMatchObject({
      operationId: res.operationId,
      opType: "evaluate",
      outcome: "succeeded",
    });
  });

  it("repeated execution after success is idempotent (no duplicate evaluate:succeeded)", async () => {
    installResolvedFixture();
    const first = await reconcileIncident(INC_ID, ADMIN);
    expect(first.outcome).toBe("marked_origin_resolved");
    const opsAfterFirst = (store!.recoveryOps as unknown[]).length;

    const second = await reconcileIncident(INC_ID, ADMIN);

    expect(second.outcome).toBe("skipped_not_claimable");
    expect(store!.status).toBe("resolved");
    expect(store!.attemptCount).toBe(1);
    expect((store!.recoveryOps as unknown[]).length).toBe(opsAfterFirst);
    expect(
      (store!.recoveryOps as Array<Record<string, unknown>>).filter(
        (op) => op.opType === "evaluate" && op.outcome === "succeeded"
      )
    ).toHaveLength(1);
  });

  it("a failed final persistence write is not reported as success and leaves an honest unknown audit op", async () => {
    installResolvedFixture();
    const baseUpdate = mocks.incidentUpdateOne.getMockImplementation()!;
    mocks.incidentUpdateOne.mockImplementation(
      async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
        const set = update.$set as Record<string, unknown> | undefined;
        if (set && Object.prototype.hasOwnProperty.call(set, "status")) {
          throw new Error("db down");
        }
        return baseUpdate(filter, update);
      }
    );

    const res = await reconcileIncident(INC_ID, ADMIN);

    expect(res.outcome).toBe("unknown_state_preserved");
    expect(res.reason).toBe("evaluate_persist_unknown");
    expect(store!.status).toBe("retrying");
    expect(store!.claimedBy).toMatch(/^reconcile:/);
    const ops = store!.recoveryOps as Array<Record<string, unknown>>;
    expect(ops.some((op) => op.opType === "evaluate" && op.outcome === "succeeded")).toBe(false);
    expect(ops.some((op) => op.opType === "evaluate" && op.outcome === "unknown")).toBe(true);
  });

  it("a stale worker cannot write evaluate:succeeded or overwrite the newer worker's claim", async () => {
    installResolvedFixture();
    let releaseProbe!: (value: { notFound: boolean }) => void;
    const gate = new Promise<{ notFound: boolean }>((resolve) => {
      releaseProbe = resolve;
    });
    mocks.getFileObject.mockImplementationOnce(() => gate as Promise<{ notFound: boolean }>);

    const aPromise = reconcileIncident(INC_ID, ADMIN);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store!.claimedBy).toMatch(/^reconcile:/);

    store!.leaseUntil = new Date(Date.now() - 60_000);
    const bResult = await reconcileIncident(INC_ID, ADMIN);
    expect(bResult.outcome).toBe("marked_origin_resolved");
    expect(store!.status).toBe("resolved");
    expect(store!.claimedBy).toBeNull();

    releaseProbe({ notFound: true });
    const aResult = await aPromise;
    expect(aResult.outcome).toBe("ownership_lost");
    expect(store!.status).toBe("resolved");
    expect(store!.claimedBy).toBeNull();
    const succeeded = (store!.recoveryOps as Array<Record<string, unknown>>).filter(
      (op) => op.opType === "evaluate" && op.outcome === "succeeded"
    );
    expect(succeeded).toHaveLength(1);
    expect(succeeded[0].operationId).toBe(bResult.operationId);
  });
});

describe("B1: exhausted incident recovery through the production discovery path", () => {
  function exhaustedExpiredRow(overrides: Record<string, unknown> = {}) {
    Object.assign(store!, {
      status: "retrying",
      attemptCount: MAX_RECONCILE_ATTEMPTS,
      claimedAt: new Date(Date.now() - 10 * 60_000),
      claimedBy: "reconcile:old",
      claimToken: "old-token",
      claimGeneration: 2,
      leaseUntil: new Date(Date.now() - 60_000),
      recoveryOps: [],
      lastErrorCode: "",
      ...overrides,
    });
  }

  function terminalMarkers(): Array<Record<string, unknown>> {
    return ((store!.recoveryOps as Array<Record<string, unknown>>) ?? []).filter(
      (op) => op.operationId === ATTEMPT_LIMIT_ERROR_CODE && op.opType === "evaluate"
    );
  }

  it("exhausted retrying row with an expired lease is discovered and reaches permanently_failed", async () => {
    installDiscoveryFilter();
    exhaustedExpiredRow();

    const discovered = (await findReconciliableIncidents(20)) as Array<{ _id: string }>;
    expect(discovered.map((r) => r._id)).toEqual([INC_ID]);

    const res = await reconcileIncident(INC_ID, ADMIN);

    expect(res.outcome).toBe("skipped_attempts_exhausted");
    expect(res.reason).toBe(ATTEMPT_LIMIT_ERROR_CODE);
    expect(store!.status).toBe("permanently_failed");
    expect(store!.attemptCount).toBe(MAX_RECONCILE_ATTEMPTS); // budget never increased/reset
    expect(store!.claimToken).toBeNull();
    expect(store!.leaseUntil).toBeNull();
    expect(store!.claimedBy).toBeNull();
    expect(store!.lastErrorCode).toBe(ATTEMPT_LIMIT_ERROR_CODE);
    expect(terminalMarkers()).toHaveLength(1);
  });

  it("exhausted retrying row with no lease follows the existing lease contract", async () => {
    installDiscoveryFilter();
    exhaustedExpiredRow({
      claimToken: null,
      leaseUntil: null,
      claimGeneration: undefined,
      claimedAt: null,
      claimedBy: null,
    });

    const discovered = await findReconciliableIncidents(20);
    expect(discovered).toHaveLength(1);

    const res = await reconcileIncident(INC_ID, ADMIN);
    expect(res.outcome).toBe("skipped_attempts_exhausted");
    expect(store!.status).toBe("permanently_failed");

    // A fresh legacy claimedAt window is still protected (not discoverable).
    exhaustedExpiredRow({
      claimToken: null,
      leaseUntil: null,
      claimGeneration: undefined,
      claimedAt: new Date(),
      claimedBy: null,
    });
    expect(await findReconciliableIncidents(20)).toEqual([]);
    expect(store!.status).toBe("retrying");
  });

  it("exhausted row with an ACTIVE lease is never discovered, claimed or terminalized (concurrent discovery)", async () => {
    installDiscoveryFilter();
    exhaustedExpiredRow({
      claimedAt: new Date(),
      claimedBy: "reconcile:live",
      claimToken: "live-token",
      leaseUntil: new Date(Date.now() + 60_000),
    });

    const [a, b] = await Promise.all([
      findReconciliableIncidents(20),
      findReconciliableIncidents(20),
    ]);
    expect(a).toEqual([]);
    expect(b).toEqual([]);

    const [r1, r2] = await Promise.all([
      reconcileIncident(INC_ID, ADMIN),
      reconcileIncident(INC_ID, ADMIN),
    ]);
    expect(r1.outcome).toBe("skipped_already_claimed");
    expect(r2.outcome).toBe("skipped_already_claimed");
    expect(store!.status).toBe("retrying");
    expect(store!.claimToken).toBe("live-token");
    expect(store!.attemptCount).toBe(MAX_RECONCILE_ATTEMPTS);
    expect(terminalMarkers()).toHaveLength(0);
  });

  it("a stale worker cannot overwrite the terminal state reached through discovery", async () => {
    installDiscoveryFilter();
    exhaustedExpiredRow();
    expect(await findReconciliableIncidents(20)).toHaveLength(1);

    const res = await reconcileIncident(INC_ID, ADMIN);
    expect(res.outcome).toBe("skipped_attempts_exhausted");
    expect(store!.status).toBe("permanently_failed");

    const stale = await mocks.incidentUpdateOne(
      buildIncidentFenceFilter(INC_ID, { token: "old-token", generation: 2 }),
      { $set: { status: "resolved", claimedBy: "stale-worker" } }
    );

    expect(stale.matchedCount).toBe(0);
    expect(store!.status).toBe("permanently_failed");
    expect(store!.claimedBy).toBeNull();
    expect(store!.attemptCount).toBe(MAX_RECONCILE_ATTEMPTS);
  });

  it("repeated discovery and reconciliation after terminalization is idempotent", async () => {
    installDiscoveryFilter();
    exhaustedExpiredRow();

    const first = await reconcileIncident(INC_ID, ADMIN);
    expect(first.outcome).toBe("skipped_attempts_exhausted");
    expect(terminalMarkers()).toHaveLength(1);

    expect(await findReconciliableIncidents(20)).toEqual([]);
    const second = await reconcileIncident(INC_ID, ADMIN);
    expect(second.outcome).toBe("skipped_not_claimable");
    expect(store!.status).toBe("permanently_failed");
    expect(store!.attemptCount).toBe(MAX_RECONCILE_ATTEMPTS);
    expect(terminalMarkers()).toHaveLength(1);
  });

  it("a failed conditional terminal update is never reported as a successful terminal transition", async () => {
    installDiscoveryFilter();
    exhaustedExpiredRow();
    expect(await findReconciliableIncidents(20)).toHaveLength(1);

    mocks.incidentUpdateOne.mockResolvedValueOnce({ matchedCount: 0 });
    let res = await reconcileIncident(INC_ID, ADMIN);
    expect(res.outcome).toBe("skipped_already_claimed");
    expect(res.outcome).not.toBe("skipped_attempts_exhausted");
    expect(store!.status).toBe("retrying");
    expect(store!.attemptCount).toBe(MAX_RECONCILE_ATTEMPTS);
    expect(terminalMarkers()).toHaveLength(0);

    mocks.incidentUpdateOne.mockRejectedValueOnce(new Error("db down"));
    res = await reconcileIncident(INC_ID, ADMIN);
    expect(res.outcome).not.toBe("skipped_attempts_exhausted");
    expect(res.outcome).not.toBe("attempts_exhausted");
    expect(store!.status).toBe("retrying");
    expect(terminalMarkers()).toHaveLength(0);
  });

  it("ordinary non-exhausted rows still follow the existing retry path through discovery", async () => {
    installDiscoveryFilter();
    Object.assign(store!, {
      status: "pending",
      attemptCount: 1,
      claimedAt: null,
      claimedBy: null,
      claimToken: null,
      claimGeneration: undefined,
      leaseUntil: null,
      recoveryOps: [],
      lastErrorCode: "",
    });

    const discovered = await findReconciliableIncidents(20);
    expect(discovered).toHaveLength(1);

    const res = await reconcileIncident(INC_ID, ADMIN);

    expect(res.outcome).not.toBe("skipped_attempts_exhausted");
    expect(res.outcome).not.toBe("attempts_exhausted");
    expect(store!.attemptCount).toBe(2); // one normal claim increment
    expect(terminalMarkers()).toHaveLength(0);
  });

  it("legacy rows with a missing attemptCount keep their existing claim semantics", async () => {
    installDiscoveryFilter();
    Object.assign(store!, {
      status: "pending",
      claimedAt: null,
      claimedBy: null,
      claimToken: null,
      claimGeneration: undefined,
      leaseUntil: null,
      recoveryOps: [],
      lastErrorCode: "",
    });
    delete (store as Record<string, unknown>).attemptCount;

    const discovered = await findReconciliableIncidents(20);
    expect(discovered).toHaveLength(1);

    const res = await reconcileIncident(INC_ID, ADMIN);

    expect(res.outcome).not.toBe("skipped_attempts_exhausted");
    expect(store!.attemptCount).toBe(1); // first claim creates 1 exactly as before
    expect(store!.status).not.toBe("permanently_failed");
    expect(terminalMarkers()).toHaveLength(0);
  });
});
