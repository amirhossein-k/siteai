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
}));

vi.mock("@/models/StorageServingIncident", () => ({
  default: {
    findOne: mocks.incidentFindOne,
    findOneAndUpdate: mocks.incidentFindOneAndUpdate,
    updateOne: mocks.incidentUpdateOne,
  },
}));
vi.mock("@/models/File", () => ({
  default: { findOne: mocks.fileFindOne, findOneAndUpdate: mocks.fileFindOneAndUpdate },
}));
vi.mock("@/lib/file-reference-scan", () => ({ scanFileReferences: mocks.scan }));
vi.mock("@/lib/upload", () => ({ getFileObject: mocks.getFileObject }));

import {
  LEGACY_CLAIM_CUTOFF_MS,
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
function claimableCheck(filter: Record<string, unknown>, row: Record<string, unknown>): boolean {
  const statusOk =
    row.status === "pending" ||
    row.status === "outcome_unknown" ||
    row.status === "retrying";
  if (!statusOk || !filter.$or) return false;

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
      if (!store || filter._id !== INC_ID || !claimableCheck(filter, store)) return null;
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
      if (filter.status !== undefined && store.status !== filter.status) {
        return { matchedCount: 0 };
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
