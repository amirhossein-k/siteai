/**
 * File-owned mark-cycle ownership (Option A) — helper-level race,
 * authorization, legacy and crash-resume contracts.
 *
 * The File model is mocked with a FAITHFUL in-memory single-document store:
 * every `findOneAndUpdate` evaluates its filter against the CURRENT stored
 * document and applies `$set`/`$unset`/`$inc` atomically (the evaluation
 * and the write share one store read — the same single-document atomicity
 * MongoDB provides). This is the local contract harness for the mandatory
 * race matrix; real MongoDB behaviour is verified separately in the
 * Production-gated verification phase.
 *
 * Covered categories (mission race matrix):
 *   A. concurrent claim → exactly one winner (atomic claim/reclaim)
 *   B. expired lease reclaim with monotonic generation
 *   C. reclaim while the lease is still valid → refused
 *   D. stale release after reclaim → rejected, new claim survives
 *   E. stale mark after reclaim → ownership_lost, no tombstone overwrite
 *   F. mark + outbox created in ONE atomic update
 *   G. lease expired in place → mark refused even without reclaim
 *   H. unmark before cycle completion → refused (cycle_not_complete)
 *   I. unmark race: open-cycle mark landed → refused (final state decides)
 *   J. unmark after completion → tombstone + actor + outbox unset atomically
 *   K. completion is the only `cycleComplete:true` writer (claim released)
 *   L. crash resume: reclaim → status → completion on the SAME outbox
 *   M. duplicate operationId → already_marked_same_cycle (idempotent)
 *   N. legacy states: outbox-less tombstone unmark; corrupt generation
 *      fail-closed; supplier/admin authorization pinning
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findOneAndUpdate: vi.fn(),
  findOne: vi.fn(),
  find: vi.fn(),
}));

vi.mock("@/models/File", () => ({
  default: {
    findOneAndUpdate: mocks.findOneAndUpdate,
    findOne: mocks.findOne,
    find: mocks.find,
  },
}));

import {
  completeFileCycle,
  escalateFileCycle,
  findFilesWithOpenMarkOutbox,
  markFileWithOutbox,
  reclaimFileLease,
  releaseFileClaim,
  renewFileLease,
  claimFileForNewCycle,
  reclaimExpiredLeaseForNewCycle,
  recordOutboxIncidentStatus,
  resumeOpenMarkOutboxes,
  unmarkFile,
} from "@/lib/file-ownership";

const RECORD_ID = "rec-1";

// ---------- faithful in-memory single-document store ----------

type Doc = Record<string, unknown>;

function clone(v: unknown): unknown {
  if (v instanceof Date) return new Date(v.getTime());
  if (Array.isArray(v)) return v.map(clone);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Doc)) out[k] = clone(val);
    return out;
  }
  return v;
}

function getPath(doc: Doc, path: string): { found: boolean; value: unknown } {
  let cur: unknown = doc;
  for (const part of path.split(".")) {
    if (cur === null || cur === undefined || typeof cur !== "object") {
      return { found: false, value: undefined };
    }
    cur = (cur as Doc)[part];
  }
  return { found: cur !== undefined, value: cur };
}

function setPath(doc: Doc, path: string, value: unknown): void {
  const parts = path.split(".");
  let cur: Doc = doc;
  for (let i = 0; i < parts.length - 1; i++) {
    if (typeof cur[parts[i]] !== "object" || cur[parts[i]] === null) {
      cur[parts[i]] = {};
    }
    cur = cur[parts[i]] as Doc;
  }
  cur[parts[parts.length - 1]] = clone(value);
}

function unsetPath(doc: Doc, path: string): void {
  const parts = path.split(".");
  let cur: Doc = doc;
  for (let i = 0; i < parts.length - 1; i++) {
    const nxt = cur[parts[i]];
    if (nxt === null || typeof nxt !== "object") return;
    cur = nxt as Doc;
  }
  delete cur[parts[parts.length - 1]];
}

function bsonType(v: unknown): string {
  if (typeof v === "number") return Number.isInteger(v) ? "int" : "double";
  if (typeof v === "string") return "string";
  if (v instanceof Date) return "date";
  if (typeof v === "boolean") return "bool";
  return "object";
}

function eq(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  // MongoDB: {field: null} matches a MISSING field too.
  if ((a === null || a === undefined) && (b === null || b === undefined)) return true;
  if (a instanceof Date || b instanceof Date) return false;
  return a === b;
}

function cmp(a: unknown, b: unknown): number {
  const av = a instanceof Date ? a.getTime() : (a as number);
  const bv = b instanceof Date ? b.getTime() : (b as number);
  return av - bv;
}

function matchCondition(value: unknown, found: boolean, cond: Doc): boolean {
  for (const [op, expected] of Object.entries(cond)) {
    switch (op) {
      case "$exists":
        if (expected ? !found : found) return false;
        break;
      case "$ne":
        if (eq(value, expected)) return false;
        break;
      case "$eq":
        if (!eq(value, expected)) return false;
        break;
      case "$type":
        if (!found || bsonType(value) !== expected) return false;
        break;
      case "$gt":
        if (!found || value === null || cmp(value, expected) <= 0) return false;
        break;
      case "$gte":
        if (!found || value === null || cmp(value, expected) < 0) return false;
        break;
      case "$lt":
        if (!found || value === null || cmp(value, expected) >= 0) return false;
        break;
      case "$lte":
        if (!found || value === null || cmp(value, expected) > 0) return false;
        break;
      case "$in":
        if (!found || !(expected as unknown[]).some((e) => eq(value, e))) return false;
        break;
      case "$nin":
        if (!found || (expected as unknown[]).some((e) => eq(value, e))) return false;
        break;
      default:
        throw new Error(`unsupported operator in test harness: ${op}`);
    }
  }
  return true;
}

function matchFilter(doc: Doc, filter: Doc): boolean {
  for (const [key, condRaw] of Object.entries(filter)) {
    if (key === "$or") {
      const branches = condRaw as Doc[];
      if (!branches.some((b) => matchFilter(doc, b))) return false;
      continue;
    }
    if (key === "$and") {
      const branches = condRaw as Doc[];
      if (!branches.every((b) => matchFilter(doc, b))) return false;
      continue;
    }
    const { found, value } = getPath(doc, key);
    if (
      condRaw !== null &&
      typeof condRaw === "object" &&
      !Array.isArray(condRaw) &&
      Object.keys(condRaw as Doc).some((k) => k.startsWith("$"))
    ) {
      if (!matchCondition(value, found, condRaw as Doc)) return false;
    } else if (!eq(value, condRaw)) {
      return false;
    }
  }
  return true;
}

function applyUpdate(doc: Doc, update: Doc): Doc {
  const $set = update.$set as Doc | undefined;
  const $unset = update.$unset as Doc | undefined;
  const $inc = update.$inc as Doc | undefined;
  if ($set) for (const [k, v] of Object.entries($set)) setPath(doc, k, v);
  if ($unset) for (const k of Object.keys($unset)) unsetPath(doc, k);
  if ($inc) {
    for (const [k, d] of Object.entries($inc)) {
      const { found, value } = getPath(doc, k);
      const base = found && typeof value === "number" ? value : 0;
      setPath(doc, k, base + (d as number));
    }
  }
  return doc;
}

/**
 * Installs a faithful in-memory File mock. `setClockOffset` simulates the
 * passage of time by back-dating the stored absolute timestamps — the doc
 * is the ONLY state, so this is exactly equivalent to the clock advancing.
 */
function installStore(initial: Doc) {
  let doc = clone(initial) as Doc;
  const store = {
    get doc() {
      return doc;
    },
    set docForTest(next: Doc) {
      doc = next;
    },
    setClockOffset(ms: number) {
      const back = (v: unknown): unknown =>
        v instanceof Date ? new Date(v.getTime() - ms) : v;
      doc = Object.fromEntries(Object.entries(doc).map(([k, v]) => [k, back(v)])) as Doc;
      const outbox = doc.markOutbox as Doc | undefined;
      if (outbox) {
        for (const k of ["startedAt", "resolvedAt", "escalatedAt"]) {
          if (outbox[k] instanceof Date) outbox[k] = back(outbox[k]) as Date;
        }
      }
    },
  };
  mocks.findOneAndUpdate.mockReset();
  mocks.findOne.mockReset();
  mocks.find.mockReset();
  mocks.findOneAndUpdate.mockImplementation(
    (filter: Doc, update: Doc, opts?: { new?: boolean }) => {
      if (!matchFilter(doc, filter)) {
        return { lean: async () => null };
      }
      const before = clone(doc) as Doc;
      applyUpdate(doc, update);
      return { lean: async () => clone(opts?.new === false ? before : doc) };
    }
  );
  mocks.findOne.mockImplementation((filter: Doc) => ({
    lean: async () => (matchFilter(doc, filter) ? (clone(doc) as Doc) : null),
  }));
  return store;
}

function emptyFile(): Doc {
  return { _id: RECORD_ID, key: "public/images/a.jpg", deleteMarkedAt: null };
}

function openCycleFile(opts?: {
  token?: string;
  generation?: number;
  leasePast?: boolean;
  actor?: { id: string; role: string };
  escalated?: boolean;
}): Doc {
  const now = new Date();
  return {
    _id: RECORD_ID,
    key: "public/images/a.jpg",
    deleteMarkedAt: now,
    deleteMarkActor: opts?.actor ?? { id: "admin-1", role: "admin" },
    fileClaimToken: opts?.token ?? "filecycle:op-1",
    fileClaimGeneration: opts?.generation ?? 1,
    leaseUntil: opts?.leasePast ? new Date(now.getTime() - 1000) : new Date(now.getTime() + 300000),
    fileClaimedAt: now,
    markOutbox: {
      operationId: "op-1",
      generation: opts?.generation ?? 1,
      incidentStatus: "pending",
      cycleComplete: false,
      startedAt: now,
      resolvedAt: null,
      escalatedAt: opts?.escalated ? now : null,
    },
  };
}

const ADMIN = { id: "admin-1", role: "admin" };
const SUPPLIER = { id: "supplier-1", role: "supplier" };
const ADMIN_ACTOR = { id: "admin-1", role: "admin" };
const SUPPLIER_ACTOR = { id: "supplier-1", role: "supplier" };

describe("file-ownership (Option A race matrix)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // A. concurrent claim → exactly one winner
  it("A: two workers race the claim → exactly ONE wins; loser not_claimable", async () => {
    installStore(emptyFile());
    const [a, b] = await Promise.all([
      claimFileForNewCycle(RECORD_ID, "filecycle:op-A"),
      claimFileForNewCycle(RECORD_ID, "filecycle:op-B"),
    ]);
    const winners = [a, b].filter((r) => r.ok);
    expect(winners).toHaveLength(1);
    expect(winners[0].generation).toBe(1);
    const losers = [a, b].filter((r) => !r.ok);
    expect(losers).toHaveLength(1);
    expect(losers[0].reason).toBe("not_claimable");
  });

  // B. expired lease reclaim → monotonic generation
  it("B: lease expired → worker B reclaims; generation increments monotonically", async () => {
    const store = installStore(emptyFile());
    await claimFileForNewCycle(RECORD_ID, "filecycle:op-A");
    // Simulate the clock passing the lease window.
    store.setClockOffset(6 * 60 * 1000);
    const genBefore = store.doc.fileClaimGeneration as number;
    const b = await reclaimFileLease(RECORD_ID, "filecycle:op-B");
    expect(b.ok).toBe(true);
    expect(b.generation).toBe(genBefore + 1);
    expect(store.doc.fileClaimToken).toBe("filecycle:op-B");
  });

  // C. reclaim while the lease is still valid → refused
  it("C: lease still valid → reclaim REFUSED (owner keeps the claim)", async () => {
    const store = installStore(emptyFile());
    await claimFileForNewCycle(RECORD_ID, "filecycle:op-A");
    const r = await reclaimFileLease(RECORD_ID, "filecycle:op-B");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("lease_not_expired");
    expect(store.doc.fileClaimToken).toBe("filecycle:op-A");
    expect(store.doc.fileClaimGeneration).toBe(1);
  });

  // D. stale release after reclaim → rejected, new claim survives
  it("D: worker A releases with its STALE generation after B reclaimed → rejected", async () => {
    const store = installStore(emptyFile());
    await claimFileForNewCycle(RECORD_ID, "filecycle:op-A");
    store.setClockOffset(6 * 60 * 1000);
    await reclaimFileLease(RECORD_ID, "filecycle:op-B");
    // A wakes up and releases with its stale generation.
    const released = await releaseFileClaim(RECORD_ID, "filecycle:op-A", 1);
    expect(released).toBe(false);
    // B's claim survives untouched.
    expect(store.doc.fileClaimToken).toBe("filecycle:op-B");
    expect(store.doc.fileClaimGeneration).toBe(2);
    expect(store.doc.leaseUntil).toBeTruthy();
  });

  // E. stale mark after reclaim → ownership_lost; B's tombstone survives
  it("E: stale worker A marks after B reclaimed → ownership_lost, then B marks", async () => {
    const store = installStore(emptyFile());
    await claimFileForNewCycle(RECORD_ID, "filecycle:op-A");
    store.setClockOffset(6 * 60 * 1000);
    const bClaim = await reclaimFileLease(RECORD_ID, "filecycle:op-B");
    expect(bClaim.ok).toBe(true);
    // A (stale, generation 1) tries to mark.
    const aMark = await markFileWithOutbox(
      RECORD_ID,
      "filecycle:op-A",
      1,
      ADMIN_ACTOR,
      "op-A"
    );
    expect(aMark.outcome).toBe("ownership_lost");
    // NO tombstone was created by the stale worker.
    expect(store.doc.deleteMarkedAt).toBeNull();
    expect(store.doc.markOutbox).toBeUndefined();
    // B (generation 2) marks successfully.
    const bMark = await markFileWithOutbox(
      RECORD_ID,
      "filecycle:op-B",
      2,
      ADMIN_ACTOR,
      "op-B"
    );
    expect(bMark.outcome).toBe("marked");
    expect((store.doc.markOutbox as Doc).operationId).toBe("op-B");
    expect((store.doc.markOutbox as Doc).generation).toBe(2);
  });

  // F. mark + outbox created in ONE atomic update
  it("F: mark writes tombstone + actor + outbox in ONE atomic update", async () => {
    installStore(emptyFile());
    await claimFileForNewCycle(RECORD_ID, "filecycle:op-1");
    mocks.findOneAndUpdate.mockClear();
    const r = await markFileWithOutbox(RECORD_ID, "filecycle:op-1", 1, ADMIN_ACTOR, "op-1");
    expect(r.outcome).toBe("marked");
    expect(mocks.findOneAndUpdate).toHaveBeenCalledTimes(1);
    const [filter, update] = mocks.findOneAndUpdate.mock.calls[0] as unknown as [
      Doc,
      { $set: Doc },
    ];
    expect(filter).toMatchObject({
      _id: RECORD_ID,
      deleteMarkedAt: null,
      fileClaimToken: "filecycle:op-1",
      fileClaimGeneration: 1,
    });
    // Lease validity is checked INSIDE the same filter.
    expect(filter.leaseUntil).toMatchObject({ $gt: expect.any(Date) });
    expect(update.$set.deleteMarkedAt).toBeInstanceOf(Date);
    expect(update.$set.deleteMarkActor).toEqual(ADMIN_ACTOR);
    expect(update.$set.markOutbox).toMatchObject({
      operationId: "op-1",
      generation: 1,
      incidentStatus: "pending",
      cycleComplete: false,
    });
  });

  // G. lease expired in place → mark refused even without reclaim
  it("G: lease expired with NO reclaim yet → mark refused (lease in the same filter)", async () => {
    const store = installStore(emptyFile());
    await claimFileForNewCycle(RECORD_ID, "filecycle:op-1");
    store.setClockOffset(6 * 60 * 1000);
    const r = await markFileWithOutbox(RECORD_ID, "filecycle:op-1", 1, ADMIN_ACTOR, "op-1");
    expect(r.outcome).toBe("ownership_lost");
    expect(store.doc.deleteMarkedAt).toBeNull();
  });

  // H. unmark before cycle completion → refused
  it("H: open outbox → admin unmark REFUSED (cycle_not_complete); file stays marked", async () => {
    const store = installStore(openCycleFile());
    const r = await unmarkFile(RECORD_ID, ADMIN);
    expect(r.outcome).toBe("cycle_not_complete");
    expect(store.doc.deleteMarkedAt).toBeTruthy();
    expect(store.doc.markOutbox).toBeTruthy();
  });

  // I. unmark race: a fresh open-cycle mark landed → refused (final state decides)
  it("I: mark lands between read and unset → unmark refused; the mark is NOT removed", async () => {
    const store = installStore(emptyFile());
    // Simulate the interleaving: the route read the file UNMARKED, then a
    // concurrent cycle marked it (open outbox), THEN the unmark update runs.
    const raceDoc = openCycleFile();
    // The unmark's conditional update evaluates against the CURRENT state.
    Object.assign(store.doc, raceDoc); // mark landed first
    const r = await unmarkFile(RECORD_ID, ADMIN);
    expect(r.outcome).toBe("cycle_not_complete");
    // The raced mark SURVIVES (never removed underneath its cycle worker).
    expect(store.doc.deleteMarkedAt).toBeTruthy();
    expect((store.doc.markOutbox as Doc).cycleComplete).toBe(false);
  });

  // J. unmark after completion → tombstone + actor + outbox unset atomically
  it("J: completed cycle → unmark removes tombstone + actor + outbox in ONE update; generation preserved", async () => {
    installStore(openCycleFile());
    // Production order: the owner records a TERMINAL delivery status first —
    // completeFileCycle now REQUIRES it (P2-5 guard).
    expect(
      await recordOutboxIncidentStatus(RECORD_ID, "filecycle:op-1", 1, "op-1", "skipped")
    ).toBe(true);
    await completeFileCycle(RECORD_ID, "filecycle:op-1", 1, "op-1");
    mocks.findOneAndUpdate.mockClear();
    const r = await unmarkFile(RECORD_ID, ADMIN);
    expect(r.outcome).toBe("unmarked");
    expect(mocks.findOneAndUpdate).toHaveBeenCalledTimes(1);
    const [filter, update] = mocks.findOneAndUpdate.mock.calls[0] as unknown as [
      Doc,
      { $unset: Doc },
    ];
    expect(filter).toMatchObject({ _id: RECORD_ID, deleteMarkedAt: { $ne: null } });
    expect(Object.keys(update.$unset).sort()).toEqual([
      "deleteMarkActor",
      "deleteMarkedAt",
      "markOutbox",
    ]);
    // Legacy state is fully cleared; the generation would carry into the
    // next cycle's claim (it is never unset by release/completion/unmark).
  });

  // K. completion is the only cycleComplete writer; releases the claim
  it("K: completion sets cycleComplete + releases the claim ATOMICALLY (one update)", async () => {
    const store = installStore(openCycleFile());
    expect(
      await recordOutboxIncidentStatus(RECORD_ID, "filecycle:op-1", 1, "op-1", "skipped")
    ).toBe(true);
    mocks.findOneAndUpdate.mockClear();
    const done = await completeFileCycle(RECORD_ID, "filecycle:op-1", 1, "op-1");
    expect(done).toBe(true);
    expect(mocks.findOneAndUpdate).toHaveBeenCalledTimes(1);
    const [, update] = mocks.findOneAndUpdate.mock.calls[0] as unknown as [
      Doc,
      { $set: Doc; $unset: Doc },
    ];
    expect(update.$set["markOutbox.cycleComplete"]).toBe(true);
    expect(Object.keys(update.$unset).sort()).toEqual([
      "fileClaimToken",
      "fileClaimedAt",
      "leaseUntil",
    ]);
    expect(store.doc.fileClaimToken).toBeUndefined();
    expect(store.doc.fileClaimGeneration).toBe(1); // NEVER unset
    expect((store.doc.markOutbox as Doc).cycleComplete).toBe(true);
  });

  // L. crash resume: reclaim → status → completion on the SAME outbox
  it("L: crashed worker (marked, claim expired) → new worker reclaims and completes the SAME cycle", async () => {
    const store = installStore(openCycleFile({ leasePast: true }));
    const reclaimed = await reclaimFileLease(RECORD_ID, "filecycle:op-2");
    expect(reclaimed.ok).toBe(true);
    expect(reclaimed.generation).toBe(2);
    // The SAME outbox operationId continues (cycle identity is the file's).
    expect((store.doc.markOutbox as Doc).operationId).toBe("op-1");
    const status = await recordOutboxIncidentStatus(
      RECORD_ID,
      "filecycle:op-2",
      2,
      "op-1",
      "pushed"
    );
    expect(status).toBe(true);
    expect((store.doc.markOutbox as Doc).incidentStatus).toBe("pushed");
    const done = await completeFileCycle(RECORD_ID, "filecycle:op-2", 2, "op-1");
    expect(done).toBe(true);
    expect(store.doc.fileClaimToken).toBeUndefined();
    // Unmark is now authorized.
    const r = await unmarkFile(RECORD_ID, ADMIN);
    expect(r.outcome).toBe("unmarked");
  });

  // M. duplicate operationId → idempotent already_marked_same_cycle
  it("M: mark retried with the SAME operationId after the tombstone landed → already_marked_same_cycle", async () => {
    installStore(openCycleFile({ escalated: false }));
    const r = await markFileWithOutbox(
      RECORD_ID,
      "filecycle:op-1",
      1,
      ADMIN_ACTOR,
      "op-1"
    );
    expect(r.outcome).toBe("already_marked_same_cycle");
  });

  // N-1. legacy tombstone (NO outbox) → unmark unchanged
  it("N-1: legacy tombstone without outbox → unmark works exactly as before", async () => {
    installStore({
      _id: RECORD_ID,
      deleteMarkedAt: new Date(),
      deleteMarkActor: ADMIN_ACTOR,
    });
    const r = await unmarkFile(RECORD_ID, ADMIN);
    expect(r.outcome).toBe("unmarked");
  });

  // N-2. corrupt generation → fail-closed claim/reclaim (no $inc on bad BSON)
  it("N-2: null/corrupt generation → claim and reclaim REFUSED (fail-closed)", async () => {
    const store = installStore({
      _id: RECORD_ID,
      deleteMarkedAt: null,
      fileClaimGeneration: null,
    });
    const c = await claimFileForNewCycle(RECORD_ID, "filecycle:op-1");
    expect(c.ok).toBe(false);
    expect(c.reason).toBe("not_claimable");
    // Fractional (non-int BSON) generation is equally excluded.
    store.docForTest = { ...store.doc, fileClaimGeneration: 1.5 };
    const c2 = await claimFileForNewCycle(RECORD_ID, "filecycle:op-1");
    expect(c2.ok).toBe(false);
    // Reclaim is also fenced by the valid-int condition.
    store.docForTest = {
      ...store.doc,
      fileClaimToken: "filecycle:old",
      leaseUntil: new Date(Date.now() - 1000),
      fileClaimGeneration: null,
    };
    const rc = await reclaimFileLease(RECORD_ID, "filecycle:op-1");
    expect(rc.ok).toBe(false);
  });

  // N-3. supplier/admin authorization pinning (same atomic filter)
  it("N-3: supplier can unmark ONLY their own completed mark; admin any mark", async () => {
    // Supplier's own mark (completed cycle).
    installStore(openCycleFile({ actor: SUPPLIER_ACTOR }));
    await recordOutboxIncidentStatus(RECORD_ID, "filecycle:op-1", 1, "op-1", "skipped");
    await completeFileCycle(RECORD_ID, "filecycle:op-1", 1, "op-1");
    const own = await unmarkFile(RECORD_ID, SUPPLIER);
    expect(own.outcome).toBe("unmarked");

    // Supplier vs ADMIN's mark → not_authorized (actor pinned in the filter).
    installStore(openCycleFile({ actor: ADMIN_ACTOR }));
    await recordOutboxIncidentStatus(RECORD_ID, "filecycle:op-1", 1, "op-1", "skipped");
    await completeFileCycle(RECORD_ID, "filecycle:op-1", 1, "op-1");
    const foreign = await unmarkFile(RECORD_ID, SUPPLIER);
    expect(foreign.outcome).toBe("not_authorized");

    // Admin CAN unmark the supplier's mark.
    installStore(openCycleFile({ actor: SUPPLIER_ACTOR }));
    await recordOutboxIncidentStatus(RECORD_ID, "filecycle:op-1", 1, "op-1", "skipped");
    await completeFileCycle(RECORD_ID, "filecycle:op-1", 1, "op-1");
    const adminVsSupplier = await unmarkFile(RECORD_ID, ADMIN);
    expect(adminVsSupplier.outcome).toBe("unmarked");
  });

  // N-4. authorization is checked BEFORE cycle status in the read-back
  it("N-4: raced mark by ANOTHER actor → supplier gets not_authorized (not cycle_not_complete)", async () => {
    // Supplier raced: the filter pinned THEIR actor id, but the current
    // tombstone belongs to admin with an OPEN cycle.
    installStore(openCycleFile({ actor: ADMIN_ACTOR, escalated: false }));
    const r = await unmarkFile(RECORD_ID, SUPPLIER);
    expect(r.outcome).toBe("not_authorized");
  });

  it("escalated open cycle → admin unmark ALLOWED (deadlock-free human path)", async () => {
    installStore(openCycleFile({ escalated: true }));
    const r = await unmarkFile(RECORD_ID, ADMIN);
    expect(r.outcome).toBe("unmarked");
  });

  it("escalateFileCycle releases the claim and stamps escalatedAt in ONE update", async () => {
    const store = installStore(openCycleFile());
    const r = await escalateFileCycle(RECORD_ID, "filecycle:op-1", 1, "op-1");
    expect(r).toBe(true);
    expect(store.doc.fileClaimToken).toBeUndefined();
    expect((store.doc.markOutbox as Doc).escalatedAt).toBeInstanceOf(Date);
    expect((store.doc.markOutbox as Doc).cycleComplete).toBe(false);
  });

  it("renewFileLease: valid lease extends; expired lease can NEVER be renewed", async () => {
    const store = installStore(emptyFile());
    await claimFileForNewCycle(RECORD_ID, "filecycle:op-1");
    const renewed = await renewFileLease(RECORD_ID, "filecycle:op-1", 1);
    expect(renewed).toBe(true);
    store.setClockOffset(6 * 60 * 1000);
    const renewedLate = await renewFileLease(RECORD_ID, "filecycle:op-1", 1);
    expect(renewedLate).toBe(false);
    expect(store.doc.leaseUntil).toBeTruthy(); // unchanged (not re-armed)
  });

  it("release keeps the generation monotonic: release → new claim starts at gen+1", async () => {
    const store = installStore(emptyFile());
    await claimFileForNewCycle(RECORD_ID, "filecycle:op-1");
    await releaseFileClaim(RECORD_ID, "filecycle:op-1", 1);
    expect(store.doc.fileClaimToken).toBeUndefined();
    expect(store.doc.fileClaimGeneration).toBe(1); // preserved
    const next = await claimFileForNewCycle(RECORD_ID, "filecycle:op-2");
    expect(next.ok).toBe(true);
    expect(next.generation).toBe(2); // monotonic, never reset
  });

  it("projection bookkeeping is fenced: a lost claim does NOT let a stale worker write the outbox status", async () => {
    const store = installStore(openCycleFile({ leasePast: true }));
    // Stale worker (old token/gen after reclaim by someone else would fail
    // here; the simplest stale case: wrong generation).
    const r = await recordOutboxIncidentStatus(
      RECORD_ID,
      "filecycle:op-1",
      99,
      "op-1",
      "pushed"
    );
    expect(r).toBe(false);
    expect((store.doc.markOutbox as Doc).incidentStatus).toBe("pending");
  });
});

// ─── R-1/R-2/M-7 additions (liveness + release guard) ───

describe("file-ownership R-1/R-2/M-7", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // E-1: crash before mark → expired-lease adoption on the UNMARKED file
  it("R-1: orphan claim on an UNMARKED file with EXPIRED lease is adopted atomically (gen+1, filter proven)", async () => {
    const store = installStore(emptyFile());
    await claimFileForNewCycle(RECORD_ID, "filecycle:op-A");
    store.setClockOffset(6 * 60 * 1000); // crash + lease expiry
    mocks.findOneAndUpdate.mockClear();
    const adopted = await reclaimExpiredLeaseForNewCycle(RECORD_ID, "filecycle:op-B");
    expect(adopted.ok).toBe(true);
    expect(adopted.generation).toBe(2);
    expect(store.doc.fileClaimToken).toBe("filecycle:op-B");
    expect(store.doc.deleteMarkedAt).toBeNull(); // never touched
    // The ATOMIC filter demanded: unmarked + no outbox + token present +
    // expired lease + valid generation (all in ONE update).
    expect(mocks.findOneAndUpdate).toHaveBeenCalledTimes(1);
    const [filter, update] = mocks.findOneAndUpdate.mock.calls[0] as unknown as [
      Doc,
      { $set: Doc; $inc: Doc },
    ];
    expect(filter).toMatchObject({ _id: RECORD_ID, deleteMarkedAt: null });
    expect(filter.markOutbox).toMatchObject({ $exists: false });
    expect(filter.fileClaimToken).toMatchObject({ $exists: true, $ne: null });
    expect(filter.leaseUntil).toMatchObject({ $lt: expect.any(Date) });
    expect(filter.fileClaimGeneration).toMatchObject({ $type: "int", $lt: 2147483647 });
    expect(update.$inc.fileClaimGeneration).toBe(1);
  });

  // E-1 continuation: adoption succeeds only for an expired lease
  it("R-1: adoption REFUSED while the lease is still valid (owner may be alive) — fail-closed", async () => {
    const store = installStore(emptyFile());
    await claimFileForNewCycle(RECORD_ID, "filecycle:op-A");
    const r = await reclaimExpiredLeaseForNewCycle(RECORD_ID, "filecycle:op-B");
    expect(r.ok).toBe(false);
    expect(store.doc.fileClaimToken).toBe("filecycle:op-A"); // untouched
    expect(store.doc.fileClaimGeneration).toBe(1);
  });

  // E-1 refusal variant: the file is MARKED (open outbox) → never adopted
  it("R-1: adoption never touches a MARKED file (open outbox protected)", async () => {
    const store = installStore(openCycleFile({ leasePast: true }));
    const r = await reclaimExpiredLeaseForNewCycle(RECORD_ID, "filecycle:op-B");
    expect(r.ok).toBe(false);
    expect(store.doc.fileClaimToken).toBe("filecycle:op-1"); // the cycle's own claim
    expect((store.doc.markOutbox as Doc).cycleComplete).toBe(false);
  });

  // E-3: the OLD (pre-adoption) identity can never adopt/release again
  it("R-1: stale worker with the pre-adoption identity cannot adopt or release again", async () => {
    const store = installStore(emptyFile());
    await claimFileForNewCycle(RECORD_ID, "filecycle:op-A"); // gen 1
    store.setClockOffset(6 * 60 * 1000);
    await reclaimExpiredLeaseForNewCycle(RECORD_ID, "filecycle:op-B"); // gen 2
    // NOTE: B's fresh lease (now()+5min) is still VALID — the crashed
    // worker retries immediately: its token is GONE (swapped by the
    // adoption) so identity-fenced mutations miss. Re-adoption by ANYONE is
    // legitimate ONLY after the NEW lease expires — while B's fresh lease
    // is valid, the old worker can neither release nor adopt.
    const staleRelease = await releaseFileClaim(RECORD_ID, "filecycle:op-A", 1);
    expect(staleRelease).toBe(false);
    const staleAdopt = await reclaimExpiredLeaseForNewCycle(RECORD_ID, "filecycle:op-A");
    expect(staleAdopt.ok).toBe(false); // B's lease is still VALID
    const staleMark = await markFileWithOutbox(
      RECORD_ID,
      "filecycle:op-A",
      1,
      ADMIN_ACTOR,
      "op-A",
    );
    expect(staleMark.outcome).toBe("ownership_lost"); // unmarked, no tombstone created
    expect(store.doc.fileClaimToken).toBe("filecycle:op-B");
    expect(store.doc.fileClaimGeneration).toBe(2);
  });

  // E-4: discovery finds the open outbox WITHOUT any incident dependency
  it("R-2: discovery query selects ONLY tombstoned + open-outbox + not-escalated + stale-lease files", async () => {
    const openPast = openCycleFile({ leasePast: true });
    mocks.find.mockImplementation(function () {
      return {
        limit: () => ({
          lean: async () => [openPast],
        }),
      };
    });
    const rows = await findFilesWithOpenMarkOutbox(20);
    expect(rows).toHaveLength(1);
    expect(rows[0].markOutbox.operationId).toBe("op-1");
    const [filter] = mocks.find.mock.calls[0] as unknown as [Doc];
    expect(filter).toMatchObject({
      deleteMarkedAt: { $ne: null },
      "markOutbox.cycleComplete": false,
      "markOutbox.escalatedAt": null,
    });
    // lease expired OR absent (defensive: the unreachable S-state, if it
    // ever existed, is surfaced for humans instead of silently skipped)
    const branches = filter.$or as Doc[];
    expect(branches).toHaveLength(3);
    expect(branches[0].leaseUntil).toMatchObject({ $lt: expect.any(Date) });
    expect(branches[1].leaseUntil).toMatchObject({ $exists: false });
    expect(branches[2].leaseUntil).toBeNull();
  });

  // E-5 + E-7: resume reclaims the expired lease and completes the SAME outbox operationId
  it("R-2: resume completes the SAME opId and keeps the outbox identity (never overwritten)", async () => {
    const store = installStore(openCycleFile({ leasePast: true }));
    mocks.find.mockImplementation(function () {
      return { limit: () => ({ lean: async () => [clone(store.doc)] }) };
    });
    mocks.findOneAndUpdate.mockClear();
    const summary = await resumeOpenMarkOutboxes(20);
    expect(summary.examined).toBe(1);
    expect(summary.resumed).toBe(1);
    const calls = mocks.findOneAndUpdate.mock.calls as unknown as [
      Doc,
      { $set: Doc; $unset?: Doc },
    ][];
    // Reclaim + completion (the sweep reads, never mutates via find).
    const reclaimCall = calls.find(([f]) => f.leaseUntil && typeof (f.leaseUntil as Doc).$lt !== "undefined");
    expect(reclaimCall).toBeTruthy();
    const completionCall = calls.find(
      ([, u]) => u.$set["markOutbox.cycleComplete"] === true
    );
    expect(completionCall).toBeTruthy();
    // The SAME outbox operationId (read from the file, never invented) and
    // claim release in the ONE atomic completion update.
    expect(completionCall![0]["markOutbox.operationId"]).toBe("op-1");
    expect(Object.keys(completionCall![1].$unset ?? {}).sort()).toEqual([
      "fileClaimToken",
      "fileClaimedAt",
      "leaseUntil",
    ]);
    expect(store.doc.fileClaimToken).toBeUndefined();
    expect((store.doc.markOutbox as Doc).cycleComplete).toBe(true);
    expect((store.doc.markOutbox as Doc).operationId).toBe("op-1");
  });

  // E-7: an ACTIVE (valid-lease) claim is NEVER adopted; the file is untouched
  it("R-2: resume refuses an ACTIVE claim and leaves the file untouched", async () => {
    const store = installStore(openCycleFile()); // lease VALID
    mocks.find.mockImplementation(function () {
      return { limit: () => ({ lean: async () => [clone(store.doc)] }) };
    });
    const summary = await resumeOpenMarkOutboxes(20);
    expect(summary).toMatchObject({
      examined: 1,
      resumed: 0,
      activeClaimSkipped: 1,
      failed: 0,
    });
    expect(store.doc.fileClaimToken).toBe("filecycle:op-1"); // untouched
    expect((store.doc.markOutbox as Doc).cycleComplete).toBe(false);
  });

  // E-14: discovery failure is fail-closed — NO File mutation at all
  it("R-2: discovery failure mutates NOTHING (fail-closed)", async () => {
    const store = installStore(openCycleFile({ leasePast: true }));
    mocks.find.mockImplementation(() => {
      throw new Error("discovery db down");
    });
    const summary = await resumeOpenMarkOutboxes(20);
    expect(summary.examined).toBe(0);
    expect(summary.resumed).toBe(0);
    expect(mocks.findOneAndUpdate).not.toHaveBeenCalled();
    expect(store.doc.deleteMarkedAt).toBeTruthy();
    expect((store.doc.markOutbox as Doc).cycleComplete).toBe(false);
    expect(store.doc.fileClaimToken).toBe("filecycle:op-1");
  });

  // E-8/E-9/E-10: the M-7 release guard
  it("M-7: release on an UNMARKED, un-outboxed claim succeeds", async () => {
    const store = installStore(emptyFile());
    await claimFileForNewCycle(RECORD_ID, "filecycle:op-1");
    const r = await releaseFileClaim(RECORD_ID, "filecycle:op-1", 1);
    expect(r).toBe(true);
    expect(store.doc.fileClaimToken).toBeUndefined();
    expect(store.doc.fileClaimGeneration).toBe(1);
  });

  it("M-7: release on a file with an OPEN outbox (marked) is REFUSED — the claim stays reclaimable", async () => {
    const store = installStore(openCycleFile({ leasePast: true }));
    const r = await releaseFileClaim(RECORD_ID, "filecycle:op-1", 1);
    expect(r).toBe(false);
    expect(store.doc.deleteMarkedAt).toBeTruthy();
    expect((store.doc.markOutbox as Doc).cycleComplete).toBe(false);
    expect(store.doc.fileClaimToken).toBe("filecycle:op-1"); // reclaimable
  });

  it("M-7: STALE release after reclaim is refused (token fence)", async () => {
    const store = installStore(emptyFile());
    await claimFileForNewCycle(RECORD_ID, "filecycle:op-A");
    store.setClockOffset(6 * 60 * 1000);
    await reclaimFileLease(RECORD_ID, "filecycle:op-B");
    const r = await releaseFileClaim(RECORD_ID, "filecycle:op-A", 1);
    expect(r).toBe(false);
    expect(store.doc.fileClaimToken).toBe("filecycle:op-B");
  });

  // E-12: after unmark, a mark is possible ONLY as a NEW cycle
  it("E-12: after unmark the next claim starts a NEW cycle (fresh opId, gen+1)", async () => {
    const store = installStore(openCycleFile());
    await recordOutboxIncidentStatus(RECORD_ID, "filecycle:op-1", 1, "op-1", "skipped");
    await completeFileCycle(RECORD_ID, "filecycle:op-1", 1, "op-1");
    const r = await unmarkFile(RECORD_ID, ADMIN);
    expect(r.outcome).toBe("unmarked");
    expect(store.doc.markOutbox).toBeUndefined();
    const next = await claimFileForNewCycle(RECORD_ID, "filecycle:op-2");
    expect(next.ok).toBe(true);
    expect(next.generation).toBe(2); // monotonic — never reset by unmark
    const mark = await markFileWithOutbox(
      RECORD_ID,
      "filecycle:op-2",
      2,
      ADMIN_ACTOR,
      "op-2",
    );
    expect(mark.outcome).toBe("marked");
    expect((store.doc.markOutbox as Doc).operationId).toBe("op-2");
  });

  // E-13: legacy tombstones are invisible to discovery
  it("R-2: discovery does NOT select legacy outbox-less tombstones", async () => {
    installStore({
      _id: RECORD_ID,
      deleteMarkedAt: new Date(),
      deleteMarkActor: ADMIN_ACTOR,
    });
    mocks.find.mockImplementationOnce(function () {
      return { limit: () => ({ lean: async () => [] }) }; // honest: nothing selected
    });
    const rows = await findFilesWithOpenMarkOutbox(20);
    expect(rows).toHaveLength(0);
    // And the filter provably excludes the missing-path: equality to
    // `false` never matches a MISSING field in MongoDB.
    const [filter] = mocks.find.mock.calls[0] as unknown as [Doc];
    expect(filter["markOutbox.cycleComplete"]).toBe(false);
  });
});

// ─── DEF-1: terminal delivery status BEFORE completion (sweep path) ───

describe("file-ownership DEF-1 (outbox status resolved before completion)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function openPendingExpired(): Doc {
    return openCycleFile({ leasePast: true }); // incidentStatus: "pending"
  }

  it("DEF-1/a: no resolver (no Incident provable) → sweep completes with EXPLICIT `skipped` (never pending, never pushed)", async () => {
    const store = installStore(openPendingExpired());
    mocks.find.mockImplementation(function () {
      return { limit: () => ({ lean: async () => [clone(store.doc)] }) };
    });
    mocks.findOneAndUpdate.mockClear();
    const summary = await resumeOpenMarkOutboxes(20); // NO resolver
    expect(summary.resumed).toBe(1);
    // Terminal status was written BEFORE completion, fenced by the adopted claim.
    const statusCall = (mocks.findOneAndUpdate.mock.calls as unknown as [
      Doc,
      { $set: Doc },
    ][]).find(([, u]) => typeof u.$set["markOutbox.incidentStatus"] === "string");
    expect(statusCall).toBeTruthy();
    // The tangled write is fenced by the ADOPTED claim (token+generation)
    // and addresses the EXACT outbox operationId.
    expect(typeof statusCall![0].fileClaimToken).toBe("string");
    expect(statusCall![1].$set["markOutbox.incidentStatus"]).toBe("skipped");
    // FINAL STATE: closed cycle must NOT read "pending" (global invariant).
    expect(store.doc.fileClaimToken).toBeUndefined(); // completed → claim released
    expect((store.doc.markOutbox as Doc).cycleComplete).toBe(true);
    expect((store.doc.markOutbox as Doc).incidentStatus).toBe("skipped");
  });

  it("DEF-1/b: resolver PROVES the Incident entry (exact operationId read-back) → `pushed`, then completion", async () => {
    const store = installStore(openPendingExpired());
    mocks.find.mockImplementation(function () {
      return { limit: () => ({ lean: async () => [clone(store.doc)] }) };
    });
    const seenLookups: Array<[unknown, string]> = [];
    const resolver = vi.fn(async (recordId: unknown, operationId: string) => {
      seenLookups.push([recordId, operationId]);
      return "pushed" as const;
    });
    mocks.findOneAndUpdate.mockClear();
    const summary = await resumeOpenMarkOutboxes(20, resolver);
    expect(summary.resumed).toBe(1);
    // The lookup was per exact outbox operationId (never invented).
    expect(seenLookups).toEqual([[RECORD_ID, "op-1"]]);
    const statusCall = (mocks.findOneAndUpdate.mock.calls as unknown as [
      Doc,
      { $set: Doc },
    ][]).find(([, u]) => typeof u.$set["markOutbox.incidentStatus"] === "string");
    expect(statusCall![1].$set["markOutbox.incidentStatus"]).toBe("pushed");
    expect((store.doc.markOutbox as Doc).incidentStatus).toBe("pushed");
    expect((store.doc.markOutbox as Doc).cycleComplete).toBe(true);
    // Status was recorded BEFORE the completion (call-order proof).
    const calls = mocks.findOneAndUpdate.mock.calls as unknown as [
      Doc,
      { $set: Doc; $unset?: Doc },
    ][];
    const statusIdx = calls.findIndex(
      ([, u]) => typeof u.$set["markOutbox.incidentStatus"] === "string"
    );
    const completionIdx = calls.findIndex(
      ([, u]) => u.$set["markOutbox.cycleComplete"] === true
    );
    expect(statusIdx).toBeGreaterThan(-1);
    expect(completionIdx).toBeGreaterThan(statusIdx);
  });

  it("DEF-1/c: resolver verdict `unknown` → cycle NEVER completed, outbox stays open+pending for the next run", async () => {
    const store = installStore(openPendingExpired());
    mocks.find.mockImplementation(function () {
      return { limit: () => ({ lean: async () => [clone(store.doc)] }) };
    });
    const resolver = vi.fn(async () => "unknown" as const);
    const summary = await resumeOpenMarkOutboxes(20, resolver);
    expect(summary).toMatchObject({ examined: 1, resumed: 0, statusUnknownLeftOpen: 1 });
    // Untouched (beyond the reclaim adoption): still open, still pending.
    expect(store.doc.deleteMarkedAt).toBeTruthy();
    expect((store.doc.markOutbox as Doc).cycleComplete).toBe(false);
    expect((store.doc.markOutbox as Doc).incidentStatus).toBe("pending");
    // And the SAME operationId is preserved for the retry (never re-invented):
    expect((store.doc.markOutbox as Doc).operationId).toBe("op-1");
  });

  it("DEF-1/d: terminal-status update FAILED/lost → cycle NOT completed (stays open, still pending)", async () => {
    const store = installStore(openPendingExpired());
    mocks.find.mockImplementation(function () {
      return { limit: () => ({ lean: async () => [clone(store.doc)] }) };
    });
    // The fenced status update misses (simulates lost ownership/persistence).
    mocks.findOneAndUpdate.mockReset();
    mocks.findOne.mockReset();
    mocks.findOneAndUpdate.mockImplementation((filter: Doc) => {
        // Only the reclaim is allowed to land; every token-fenced terminal
        // status update "fails".
        if ((filter.leaseUntil as Doc)?.$lt) {
          return { lean: async () => clone({ ...store.doc, fileClaimToken: "filecycle:x", fileClaimGeneration: 2, leaseUntil: new Date(Date.now() + 300000) }) };
        }
        return { lean: async () => null };
      }
    );
    mocks.findOne.mockImplementation(() => ({ lean: async () => clone(store.doc) }));
    const summary = await resumeOpenMarkOutboxes(20);
    expect(summary.statusUnknownLeftOpen).toBe(1);
    expect(summary.resumed).toBe(0);
    expect((store.doc.markOutbox as Doc).cycleComplete).toBe(false);
    expect((store.doc.markOutbox as Doc).incidentStatus).toBe("pending");
  });

  it("GLOBAL INVARIANT: no sweep path can produce cycleComplete:true with incidentStatus:'pending'", async () => {
    // (a) no resolver → skipped
    const storeA = installStore(openPendingExpired());
    mocks.find.mockImplementation(function () {
      return { limit: () => ({ lean: async () => [clone(storeA.doc)] }) };
    });
    await resumeOpenMarkOutboxes(20);
    expect((storeA.doc.markOutbox as Doc).incidentStatus).not.toBe("pending");
    // (b) resolver → pushed
    const storeB = installStore(openPendingExpired());
    mocks.find.mockImplementation(function () {
      return { limit: () => ({ lean: async () => [clone(storeB.doc)] }) };
    });
    await resumeOpenMarkOutboxes(20, async () => "pushed");
    expect((storeB.doc.markOutbox as Doc).incidentStatus).toBe("pushed");
    expect((storeB.doc.markOutbox as Doc).cycleComplete).toBe(true);
  });
});

// ─── T3: lease expiry BETWEEN status and completion ───

describe("file-ownership T3/T5 (lease window + status response loss)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("T3: lease expires between terminal status and completion → worker 1 refused; worker 2 reclaims (gen+1), keeps SAME operationId + terminal status, completes; worker 1 fenced out forever", async () => {
    const store = installStore(emptyFile());
    // Worker 1: full cycle up to (and including) the terminal status.
    const claim1 = await claimFileForNewCycle(RECORD_ID, "filecycle:op-1");
    expect(claim1.ok).toBe(true);
    const mark1 = await markFileWithOutbox(
      RECORD_ID, "filecycle:op-1", 1, ADMIN_ACTOR, "op-1"
    );
    expect(mark1.outcome).toBe("marked");
    const status1 = await recordOutboxIncidentStatus(
      RECORD_ID, "filecycle:op-1", 1, "op-1", "pushed"
    );
    expect(status1).toBe(true);

    // Clock passes the lease BEFORE the completion runs.
    store.setClockOffset(6 * 60 * 1000);
    const completion1 = await completeFileCycle(RECORD_ID, "filecycle:op-1", 1, "op-1");
    expect(completion1).toBe(false); // expired lease → fenced OUT (same filter)
    expect(store.doc.fileClaimToken).toBe("filecycle:op-1"); // claim intact

    // Worker 2 reclaims the EXPIRED lease → generation increments.
    const reclaim2 = await reclaimFileLease(RECORD_ID, "filecycle:op-2");
    expect(reclaim2.ok).toBe(true);
    expect(reclaim2.generation).toBe(2);
    // Worker 2 keeps the SAME outbox operationId and the terminal status
    // (idempotent re-write of the terminal value — never a regression).
    const status2 = await recordOutboxIncidentStatus(
      RECORD_ID, "filecycle:op-2", 2, "op-1", "pushed"
    );
    expect(status2).toBe(true);
    expect((store.doc.markOutbox as Doc).incidentStatus).toBe("pushed");
    const completion2 = await completeFileCycle(RECORD_ID, "filecycle:op-2", 2, "op-1");
    expect(completion2).toBe(true);

    // Worker 1 (stale identity) can no longer change status or lifecycle.
    expect(
      await recordOutboxIncidentStatus(RECORD_ID, "filecycle:op-1", 1, "op-1", "skipped")
    ).toBe(false);
    expect(await completeFileCycle(RECORD_ID, "filecycle:op-1", 1, "op-1")).toBe(false);

    // Final STORAGE state (not return values): completed + terminal + same opId.
    expect(store.doc.markOutbox).toMatchObject({
      cycleComplete: true,
      incidentStatus: "pushed",
      operationId: "op-1",
    });
    expect(store.doc.fileClaimToken).toBeUndefined(); // released by completion
    expect(store.doc.fileClaimGeneration).toBe(2);    // monotonic, preserved
  });

  it("T5: terminal-status COMMITS but the response is lost → the run does NOT complete; the next run keeps the SAME operationId and completes without Incident duplication", async () => {
    const store = installStore(openCycleFile({ leasePast: true }));
    // Commit-and-lose wrapper: real updates ARE applied; the status call's
    // response is swallowed (indistinguishable from failure for the helper).
    const base = mocks.findOneAndUpdate.getMockImplementation()!;
    let loseNextStatus = true;
    mocks.findOneAndUpdate.mockImplementation((filter: Doc, update: Doc, opts?: { new?: boolean }) => {
      const result = base(filter, update, opts);
      if (
        loseNextStatus &&
        (update.$set as Doc | undefined)?.["markOutbox.incidentStatus"] !== undefined
      ) {
        return { lean: async () => null }; // response LOST (commit happened)
      }
      return result;
    });
    mocks.find.mockImplementation(function () {
      return { limit: () => ({ lean: async () => [clone(store.doc)] }) };
    });
    const resolver = vi.fn(async (_recordId: unknown, operationId: string) => "pushed" as const);

    const summary1 = await resumeOpenMarkOutboxes(20, resolver);
    // Run 1: NO completion (never complete on an unresolved status).
    expect(summary1).toMatchObject({ examined: 1, resumed: 0, statusUnknownLeftOpen: 1, failed: 0 });
    // STORAGE truth: the status DID commit (terminal `pushed`), cycle OPEN.
    expect((store.doc.markOutbox as Doc).incidentStatus).toBe("pushed");
    expect((store.doc.markOutbox as Doc).cycleComplete).toBe(false);
    expect(store.doc.fileClaimToken).not.toBeUndefined(); // adopted claim kept

    // Re-arm the sweep: the reclaim re-armed the lease → expire it again.
    loseNextStatus = false;
    store.setClockOffset(6 * 60 * 1000);
    const summary2 = await resumeOpenMarkOutboxes(20, resolver);
    expect(summary2.resumed).toBe(1);

    // The SAME operationId both times (never re-invented).
    expect(resolver.mock.calls.length).toBe(2);
    expect(resolver.mock.calls.every(([, opId]) => opId === "op-1")).toBe(true);
    // The sweep NEVER wrote to the Incident subsystem (resolver is read-only)
    // → no duplicate incident entries are even possible on this path.
    // Final STORAGE state: completed + terminal preserved + claim released.
    expect(store.doc.markOutbox).toMatchObject({
      cycleComplete: true,
      incidentStatus: "pushed",
      operationId: "op-1",
    });
    expect(store.doc.fileClaimToken).toBeUndefined();
  });
});

// ─── T4-state: a marked file whose outbox is still OPEN (terminal status never
// recorded). The tombstone and the cycle are independent: the sweep may only
// take it over AFTER the lease expires, and a live lease is never reclaimed.

describe("file-ownership: T4-state discoverability (open outbox)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("T4-state: a LIVE lease is neither discovered nor reclaimed; after expiry the SAME cycle (pending → skipped) is completed by the sweep", async () => {
    // Exactly the state the probe-reject path leaves behind: tombstone in
    // place, outbox OPEN + still "pending", claim held with a valid lease.
    const store = installStore(openCycleFile({ leasePast: false }));
    mocks.find.mockImplementation((filter: Doc) => ({
      limit: () => ({
        lean: async () => (matchFilter(store.doc, filter) ? [clone(store.doc) as Doc] : []),
      }),
    }));
    const resolver = vi.fn(async (_recordId: unknown, operationId: string) => {
      void operationId;
      return "skipped" as const;
    });

    // Live lease → NOT discoverable, NOT reclaimed, NOTHING written.
    const writesBefore = mocks.findOneAndUpdate.mock.calls.length;
    const firstPass = await resumeOpenMarkOutboxes(20, resolver);
    expect(firstPass).toMatchObject({ examined: 0, resumed: 0, activeClaimSkipped: 0 });
    expect(mocks.findOneAndUpdate.mock.calls.length).toBe(writesBefore);
    expect(resolver).not.toHaveBeenCalled();
    expect((store.doc.markOutbox as Doc).cycleComplete).toBe(false);
    expect((store.doc.markOutbox as Doc).incidentStatus).toBe("pending");
    expect(store.doc.fileClaimToken).toBe("filecycle:op-1");

    // Lease expires → the SAME cycle is selected and finished by the sweep.
    store.setClockOffset(6 * 60 * 1000);
    const secondPass = await resumeOpenMarkOutboxes(20, resolver);
    expect(secondPass).toMatchObject({ examined: 1, resumed: 1, failed: 0 });
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(store.doc.markOutbox).toMatchObject({
      cycleComplete: true,
      incidentStatus: "skipped",
      operationId: "op-1",
    });
    expect(store.doc.deleteMarkedAt).toBeTruthy(); // tombstone stays
    expect(store.doc.fileClaimToken).toBeUndefined(); // release by completion
    expect(store.doc.fileClaimGeneration).toBe(2); // reclaim gen+1, monotonic
  });
});

// ─── P2-5: the completion primitive ITSELF requires a terminal delivery
// projection. These tests call completeFileCycle DIRECTLY (no caller
// discipline, no sweep) and assert the invariant persists in storage.

describe("completeFileCycle — delivery-terminal guard (P2-5)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("P2-5/1: incidentStatus 'pending' → completion REFUSED; cycleComplete stays false and the claim/lease stay intact", async () => {
    const store = installStore(openCycleFile()); // incidentStatus: "pending"
    expect((store.doc.markOutbox as Doc).incidentStatus).toBe("pending");

    const done = await completeFileCycle(RECORD_ID, "filecycle:op-1", 1, "op-1");

    expect(done).toBe(false);
    expect((store.doc.markOutbox as Doc).cycleComplete).toBe(false);
    expect((store.doc.markOutbox as Doc).resolvedAt).toBeNull();
    expect(store.doc.fileClaimToken).toBe("filecycle:op-1");
    expect(store.doc.leaseUntil).toBeTruthy();
    expect(store.doc.fileClaimGeneration).toBe(1);
  });

  it("P2-5/2: incidentStatus 'pushed' → completion succeeds and releases the claim", async () => {
    const store = installStore(openCycleFile());
    expect(
      await recordOutboxIncidentStatus(RECORD_ID, "filecycle:op-1", 1, "op-1", "pushed")
    ).toBe(true);

    expect(await completeFileCycle(RECORD_ID, "filecycle:op-1", 1, "op-1")).toBe(true);

    expect(store.doc.markOutbox).toMatchObject({
      incidentStatus: "pushed",
      cycleComplete: true,
    });
    expect(store.doc.fileClaimToken).toBeUndefined();
    expect(store.doc.fileClaimGeneration).toBe(1); // monotonic, never unset
  });

  it("P2-5/3: incidentStatus 'skipped' → completion succeeds (skipped = delivery NOT confirmed, but it IS terminal)", async () => {
    const store = installStore(openCycleFile());
    expect(
      await recordOutboxIncidentStatus(RECORD_ID, "filecycle:op-1", 1, "op-1", "skipped")
    ).toBe(true);

    expect(await completeFileCycle(RECORD_ID, "filecycle:op-1", 1, "op-1")).toBe(true);

    expect(store.doc.markOutbox).toMatchObject({
      incidentStatus: "skipped",
      cycleComplete: true,
    });
    // Never fabricated as success by the guard: the terminal value is preserved.
    expect((store.doc.markOutbox as Doc).incidentStatus).not.toBe("pushed");
  });

  it("P2-5/4: a SECOND completion is idempotent → false, no second mutation, resolvedAt unchanged", async () => {
    const store = installStore(openCycleFile());
    await recordOutboxIncidentStatus(RECORD_ID, "filecycle:op-1", 1, "op-1", "pushed");
    expect(await completeFileCycle(RECORD_ID, "filecycle:op-1", 1, "op-1")).toBe(true);
    const resolvedAt = (store.doc.markOutbox as Doc).resolvedAt;
    expect(resolvedAt).toBeTruthy();

    mocks.findOneAndUpdate.mockClear();
    expect(await completeFileCycle(RECORD_ID, "filecycle:op-1", 1, "op-1")).toBe(false);

    // Exactly one attempted update (refused by the filter) — never a blind retry.
    expect(mocks.findOneAndUpdate).toHaveBeenCalledTimes(1);
    expect((store.doc.markOutbox as Doc).resolvedAt).toBe(resolvedAt);
    expect((store.doc.markOutbox as Doc).cycleComplete).toBe(true);
  });

  it("P2-5/5: incidentStatus 'failed' (reserved, NOT a success terminal) → completion REFUSED", async () => {
    const doc = openCycleFile();
    (doc.markOutbox as Doc).incidentStatus = "failed";
    const store = installStore(doc);

    expect(await completeFileCycle(RECORD_ID, "filecycle:op-1", 1, "op-1")).toBe(false);

    expect((store.doc.markOutbox as Doc).cycleComplete).toBe(false);
    expect((store.doc.markOutbox as Doc).incidentStatus).toBe("failed");
    expect(store.doc.fileClaimToken).toBe("filecycle:op-1"); // still recoverable
  });

  it("P2-5/6: NO markOutbox (legacy tombstone) → fail-closed refusal, nothing mutated", async () => {
    const legacy = openCycleFile();
    delete legacy.markOutbox;
    const store = installStore(legacy);

    expect(await completeFileCycle(RECORD_ID, "filecycle:op-1", 1, "op-1")).toBe(false);

    expect(store.doc.markOutbox).toBeUndefined();
    expect(store.doc.fileClaimToken).toBe("filecycle:op-1");
    expect(store.doc.deleteMarkedAt).toBeTruthy(); // tombstone untouched
  });

  it("P2-5/7: GLOBAL INVARIANT — no direct completion path can persist cycleComplete:true together with 'pending'", async () => {
    // The forbidden state is unreachable through the primitive, whatever the
    // caller forgets to do first.
    const store = installStore(openCycleFile());
    const direct = await completeFileCycle(RECORD_ID, "filecycle:op-1", 1, "op-1");
    expect(direct).toBe(false);

    const outbox = store.doc.markOutbox as Doc;
    expect(outbox.cycleComplete).toBe(false);
    expect(outbox.incidentStatus).toBe("pending");
    expect(Boolean(outbox.cycleComplete) && outbox.incidentStatus === "pending").toBe(false);

    // Even flooding the primitive cannot complete it while pending.
    for (let i = 0; i < 3; i += 1) {
      expect(await completeFileCycle(RECORD_ID, "filecycle:op-1", 1, "op-1")).toBe(false);
    }
    expect((store.doc.markOutbox as Doc).cycleComplete).toBe(false);
  });
});

// ─── T2: completion COMMITS but its response is lost ───

describe("file-ownership T2 (completion commit with a lost response)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * Commit-and-lose: the FIRST completion update is EVALUATED and APPLIED by
   * the store (the single-document write really happens), but its response is
   * swallowed — from the helper's point of view "committed" and "failed" are
   * indistinguishable, exactly like a lost network response.
   */
  function loseCompletionResponseOnce(): { wasLost: () => boolean } {
    const base = mocks.findOneAndUpdate.getMockImplementation()!;
    let lost = false;
    mocks.findOneAndUpdate.mockImplementation(
      (filter: Doc, update: Doc, opts?: { new?: boolean }) => {
        const result = base(filter, update, opts);
        const isCompletion =
          (update.$set as Doc | undefined)?.["markOutbox.cycleComplete"] === true;
        if (isCompletion && !lost) {
          lost = true;
          return { lean: async () => null }; // committed, response LOST
        }
        return result;
      }
    );
    return { wasLost: () => lost };
  }

  it("T2/a: completeFileCycle COMMITS (cycleComplete + claim release) but its response is lost → honest `false`, storage stays COMPLETE and every reopen/regression path is fenced out", async () => {
    const store = installStore(emptyFile());
    expect((await claimFileForNewCycle(RECORD_ID, "filecycle:op-1")).ok).toBe(true);
    expect(
      (await markFileWithOutbox(RECORD_ID, "filecycle:op-1", 1, ADMIN_ACTOR, "op-1"))
        .outcome
    ).toBe("marked");
    expect(
      await recordOutboxIncidentStatus(RECORD_ID, "filecycle:op-1", 1, "op-1", "skipped")
    ).toBe(true);

    const { wasLost } = loseCompletionResponseOnce();
    const completed = await completeFileCycle(RECORD_ID, "filecycle:op-1", 1, "op-1");
    expect(wasLost()).toBe(true); // the completion really did commit
    expect(completed).toBe(false); // the worker cannot tell commit from failure

    // STORAGE truth (not a return value): the completion landed atomically.
    expect(store.doc.markOutbox).toMatchObject({
      cycleComplete: true,
      incidentStatus: "skipped",
      operationId: "op-1",
    });
    expect((store.doc.markOutbox as Doc).resolvedAt).toBeInstanceOf(Date);
    expect(store.doc.fileClaimToken).toBeUndefined(); // claim released
    expect(store.doc.leaseUntil).toBeUndefined();
    expect(store.doc.fileClaimGeneration).toBe(1); // never reset by completion

    // A retry cannot double-apply: the `cycleComplete: false` filter no longer
    // matches, so the state is answered, never rewritten.
    expect(await completeFileCycle(RECORD_ID, "filecycle:op-1", 1, "op-1")).toBe(false);
    // Escalation can never reopen a completed cycle.
    expect(await escalateFileCycle(RECORD_ID, "filecycle:op-1", 1, "op-1")).toBe(false);
    // The claim is gone → a stale worker can never regress the terminal status.
    expect(
      await recordOutboxIncidentStatus(RECORD_ID, "filecycle:op-1", 1, "op-1", "failed")
    ).toBe(false);

    // And the COMMITTED completion is honored by the human path: unmark is now
    // authorized and removes tombstone + actor + outbox in one update.
    expect((await unmarkFile(RECORD_ID, ADMIN_ACTOR)).outcome).toBe("unmarked");
    expect(store.doc.deleteMarkedAt).toBeUndefined();
    expect(store.doc.markOutbox).toBeUndefined();
    expect(store.doc.fileClaimGeneration).toBe(1); // monotonic across the cycle
  });

  it("T2/b: sweep completion commits but the response is lost → the run reports failure (never a false success), the cycle is FINISHED in storage, and the next sweep selects NOTHING", async () => {
    const store = installStore(openCycleFile({ leasePast: true }));
    // Faithful discovery: the REAL query filter decides what is selected.
    const installDiscovery = () => {
      mocks.find.mockImplementation((filter: Doc) => ({
        limit: () => ({
          lean: async () =>
            matchFilter(store.doc, filter) ? [clone(store.doc) as Doc] : [],
        }),
      }));
    };
    installDiscovery();

    const { wasLost } = loseCompletionResponseOnce();
    const resolver = vi.fn(async (_recordId: unknown, operationId: string) => {
      void operationId;
      return "pushed" as const;
    });

    const summary1 = await resumeOpenMarkOutboxes(20, resolver);
    expect(wasLost()).toBe(true);
    // Honest bookkeeping: the sweep never claims a success it cannot verify.
    expect(summary1).toMatchObject({
      examined: 1,
      resumed: 0,
      failed: 1,
      statusUnknownLeftOpen: 0,
      activeClaimSkipped: 0,
    });

    // STORAGE truth: the cycle finished exactly once — terminal status,
    // completion set, claim released, generation monotonic.
    expect(store.doc.markOutbox).toMatchObject({
      cycleComplete: true,
      incidentStatus: "pushed",
      operationId: "op-1",
    });
    expect(store.doc.fileClaimToken).toBeUndefined();
    expect(store.doc.fileClaimGeneration).toBe(2); // reclaim gen+1, preserved

    // The next sweep selects nothing → no duplicate completion, no status
    // regression, no resurrected claim, no second delivery lookup.
    const writesBefore = mocks.findOneAndUpdate.mock.calls.length;
    const summary2 = await resumeOpenMarkOutboxes(20, resolver);
    expect(summary2).toMatchObject({ examined: 0, resumed: 0, failed: 0 });
    expect(mocks.findOneAndUpdate.mock.calls.length).toBe(writesBefore);
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(store.doc.markOutbox).toMatchObject({
      cycleComplete: true,
      incidentStatus: "pushed",
      operationId: "op-1",
    });
    expect(store.doc.fileClaimToken).toBeUndefined();
  });
});
