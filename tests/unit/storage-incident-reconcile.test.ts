/**
 * Tier 1 — Incident reconciliation: atomic claim, seven V3 re-mark
 * conditions, unknown preservation, privacy and NO-DELETE invariant.
 *
 * NO real MongoDB, NO real Storage: StorageServingIncident, File,
 * file-reference-scan and the storage client are mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  incidentFindOne: vi.fn(),
  incidentFindOneAndUpdate: vi.fn(),
  incidentUpdateOne: vi.fn(),
  incidentFind: vi.fn(),
  fileFindOne: vi.fn(),
  fileFindOneAndUpdate: vi.fn(),
  scan: vi.fn(),
  getFileObject: vi.fn(),
  send: vi.fn(),
}));

let currentClaimToken: string | null = null;
let currentClaimGeneration = 0;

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
vi.mock("@/lib/file-reference-scan", () => ({
  scanFileReferences: mocks.scan,
}));
vi.mock("@/lib/upload", () => ({
  getFileObject: mocks.getFileObject,
  deleteFile: vi.fn(), // present ONLY so accidental use would still be mocked
}));

import { MAX_RECONCILE_ATTEMPTS, reconcileIncident } from "@/lib/storage-incident-reconcile";
import { deleteFile } from "@/lib/upload";

const ADMIN = { id: "admin-1", role: "admin" as const };
const INC_ID = "inc-1";
const RECORD_ID = "record-1";
const KEY = "public/images/2025/01/abc123abcd.jpg";

function lean(row: unknown) {
  return { lean: async () => row };
}
function leanSync(row: unknown) {
  return { lean: () => Promise.resolve(row) };
}

function incidentRow(overrides: Record<string, unknown> = {}) {
  return {
    _id: INC_ID,
    key: KEY,
    purpose: "product-image",
    namespace: "public/images",
    recordId: RECORD_ID,
    provenance: { via: "probe_reject_path", at: new Date() },
    recordAccessBlocked: "false",
    objectUnavailable: "unknown",
    cleanupResolved: "unknown",
    cleanupState: "unknown",
    cleanupEvidence: { type: "none" },
    endUserExposureResolved: "unknown",
    status: "pending",
    recoveryOps: [],
    ...overrides,
  };
}

beforeEach(() => {
  mocks.incidentFindOne.mockReset().mockImplementation(() =>
    lean(incidentRow({ claimedBy: currentClaimToken }))
  );
  currentClaimToken = null;
  currentClaimGeneration = 0;
  mocks.incidentFindOneAndUpdate
    .mockReset()
    .mockImplementation((filter, update) => {
      // emulate the FENCED atomic claim: capture the token AND generation it
      // wrote — every later write is filtered on that triple.
      currentClaimToken = (update?.$set?.claimToken) ?? null;
      currentClaimGeneration = Number(update?.$inc?.claimGeneration ?? 1);
      return leanSync({
        status: "retrying",
        claimedAt: new Date(),
        attemptCount: 1,
        claimedBy: update?.$set?.claimedBy ?? null,
        claimToken: currentClaimToken,
        claimGeneration: currentClaimGeneration,
        leaseUntil: update?.$set?.leaseUntil ?? new Date(Date.now() + 300000),
      });
    });
  mocks.incidentUpdateOne.mockReset().mockResolvedValue({});
  mocks.incidentFind.mockReset().mockResolvedValue([]);
  mocks.fileFindOne.mockReset().mockImplementation(() => lean({
    _id: RECORD_ID,
    key: KEY,
    purpose: "product-image",
    namespace: "public/images",
    deleteMarkedAt: null,
  }));
  mocks.fileFindOneAndUpdate.mockReset().mockImplementation(() => leanSync({
    _id: RECORD_ID,
    deleteMarkedAt: new Date(),
  }));
  mocks.scan.mockReset().mockResolvedValue({ status: "clean", location: "none" });
  mocks.getFileObject.mockReset().mockResolvedValue({ success: true, error: "x" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ─── Claim semantics ───

describe("atomic claim", () => {
  it("claim uses an atomic conditional update and marks the incident retrying", async () => {
    mocks.getFileObject.mockResolvedValue({ notFound: true });
    mocks.fileFindOneAndUpdate.mockImplementation(() => leanSync({
      _id: RECORD_ID,
      deleteMarkedAt: new Date(),
    }));
    await reconcileIncident(INC_ID, ADMIN);
    const claimUpdate = mocks.incidentFindOneAndUpdate.mock.calls[0];
    const [filter, update] = claimUpdate as unknown as [
      Record<string, unknown>,
      { $set?: Record<string, unknown>; $inc?: Record<string, unknown> },
    ];
    // claim filter restricts to claimable states and fenced/unfenced rows
    expect(filter.status).toMatchObject({ $in: ["pending", "outcome_unknown", "retrying"] });
    const branches = filter.$or as Array<Record<string, unknown>>;
    expect(branches).toHaveLength(2);
    // A. never fenced: released row or legacy row (generation absent/valid)
    expect(branches[0]).toMatchObject({ claimToken: null, leaseUntil: null });
    expect((branches[0].$or as unknown[]).length).toBe(2);
    // B. expired fenced lease — ONLY with a valid int generation
    expect(branches[1]).toMatchObject({
      claimToken: expect.objectContaining({ $type: "string" }),
      leaseUntil: expect.objectContaining({ $type: "date", $lt: expect.any(Date) }),
      claimGeneration: expect.objectContaining({ $type: "int", $gte: 0 }),
    });
    // The claim writes the fencing triple and bumps the generation — a claim
    // can never inherit an older attempt's identity.
    expect(update.$set).toMatchObject({
      status: "retrying",
      claimToken: expect.stringMatching(/^reconcile:/),
      leaseUntil: expect.any(Date),
    });
    expect(update.$inc).toMatchObject({ claimGeneration: 1, attemptCount: 1 });
  });

  it("a second worker cannot claim an actively-claimed incident → skipped_already_claimed", async () => {
    mocks.getFileObject.mockResolvedValue({ notFound: true });
    // first call (claim) wins, but simulate another worker by having the
    // initial incident row show a FRESH claim → claimIncident returns null
    mocks.incidentFindOneAndUpdate.mockImplementation(() => leanSync(null));
    const res = await reconcileIncident(INC_ID, ADMIN);
    expect(res.outcome).toBe("skipped_already_claimed");
  });

  it("expired leases are reclaimable, ACTIVE leases are not: the reclaim branch requires leaseUntil < now", async () => {
    const old = new Date(Date.now() - 10 * 60 * 1000);
    mocks.getFileObject.mockResolvedValue({ notFound: true });
    mocks.incidentFindOne.mockImplementation(() => lean(incidentRow({ claimedAt: old })));
    await reconcileIncident(INC_ID, ADMIN);
    const [filter] = mocks.incidentFindOneAndUpdate.mock.calls[0] as unknown as [
      Record<string, unknown>,
    ];
    const branches = filter.$or as Array<Record<string, unknown>>;
    // Legacy gate: an old-style (claimedAt-only) claim must be stale before
    // its row can be adopted by the fenced path.
    const legacyGate = (branches[0].$and as Array<{ $or: unknown[] }>)[0].$or;
    expect(legacyGate).toEqual([
      { claimedAt: null },
      { claimedAt: { $lt: expect.any(Date) } },
    ]);
    // Reclaim branch: strictly EXPIRED lease → an active claim can never be
    // stolen (there is no branch that matches a future leaseUntil).
    const lease = branches[1].leaseUntil as { $lt: Date };
    expect(lease.$lt).toBeInstanceOf(Date);
    expect(lease.$lt.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("escalated / permanently_failed / resolved are NEVER claimed automatically", async () => {
    for (const status of ["escalated", "permanently_failed", "resolved"] as const) {
      mocks.incidentFindOne.mockImplementation(() => lean(incidentRow({ status })));
      const res = await reconcileIncident(INC_ID, ADMIN);
      expect(res.outcome).toBe("skipped_not_claimable");
      // no domain ops at all
      expect(mocks.fileFindOneAndUpdate).not.toHaveBeenCalled();
      expect(mocks.getFileObject).not.toHaveBeenCalled();
    }
  });

  it("missing incident → skipped_missing_incident, no domain ops", async () => {
    mocks.incidentFindOne.mockImplementation(() => lean(null));
    const res = await reconcileIncident(INC_ID, ADMIN);
    expect(res.outcome).toBe("skipped_missing_incident");
    expect(mocks.getFileObject).not.toHaveBeenCalled();
  });
});

// ─── Object probe → cleanupResolved contract ───

describe("cleanup verification contract", () => {
  it("exact-key NoSuchKey probe → cleanupResolved true with exact_key_nosuchkey evidence", async () => {
    mocks.getFileObject.mockResolvedValue({ notFound: true });
    const res = await reconcileIncident(INC_ID, ADMIN);
    expect(mocks.getFileObject).toHaveBeenCalledWith(KEY);
    expect(res.cleanupResolved).toBe("true");
    expect(res.objectUnavailable).toBe("true");
    expect(res.originIncidentResolved).toBe("true");
    // the persisted evidence carries the exact key checked
    const persisted = mocks.incidentUpdateOne.mock.calls.find(
      (c) => (c[1] as { $set?: Record<string, unknown> }).$set?.cleanupEvidence
    );
    expect(persisted).toBeTruthy();
    const evidence = (persisted![1] as { $set: { cleanupEvidence: Record<string, unknown> } }).$set.cleanupEvidence;
    expect(evidence.type).toBe("exact_key_nosuchkey");
    expect(evidence.exactKeyChecked).toBe(KEY);
  });

  it("object EXISTS → cleanupResolved false (not resolved)", async () => {
    mocks.getFileObject.mockResolvedValue({ success: true });
    const res = await reconcileIncident(INC_ID, ADMIN);
    expect(res.cleanupResolved).toBe("false");
    expect(res.originIncidentResolved).not.toBe("true");
  });

  it("probe timeout/error → cleanupResolved unknown; NO domain change claims", async () => {
    mocks.getFileObject.mockRejectedValue(new Error("network down"));
    const res = await reconcileIncident(INC_ID, ADMIN);
    expect(res.cleanupResolved).toBe("unknown");
    expect(res.objectUnavailable).toBe("unknown");
    expect(res.originIncidentResolved).toBe("unknown");
  });

  it("NO DeleteObject / deleteFile call ever happens in reconciliation", async () => {
    mocks.getFileObject.mockResolvedValue({ notFound: true });
    await reconcileIncident(INC_ID, ADMIN);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(deleteFile).not.toHaveBeenCalled();
  });
});

// ─── The seven V3 re-mark conditions ───

describe("seven re-mark conditions (record ACTIVE + object exists)", () => {
  beforeEach(() => {
    mocks.getFileObject.mockResolvedValue({ success: true }); // object exists
  });

  it("all conditions hold → fenced atomic mark+outbox (object still exists → NOT origin-resolved)", async () => {
    const res = await reconcileIncident(INC_ID, ADMIN);
    expect(res.recordAccessBlocked).toBe("true");
    // File-owned cycle: claim → mark+outbox → status → completion. The MARK
    // is the SECOND update and carries tombstone + actor + outbox in ONE
    // atomic $set.
    // Cycle: claim (1) → mark+outbox (2) → outbox status "pushed" after the
    // proven mark-op push (R-3, 3) → completion (4).
    expect(mocks.fileFindOneAndUpdate).toHaveBeenCalledTimes(4);
    const markCall = mocks.fileFindOneAndUpdate.mock.calls.find(
      ([, u]) =>
        !!((u as { $set?: Record<string, unknown> }).$set as
          | Record<string, unknown>
          | undefined)?.deleteMarkActor
    );
    expect(markCall).toBeTruthy();
    const [markFilter, markUpdate] = markCall as unknown as [
      Record<string, unknown>,
      { $set: Record<string, unknown> },
    ];
    expect(markFilter).toMatchObject({ _id: RECORD_ID, deleteMarkedAt: null });
    expect(typeof markFilter.fileClaimToken).toBe("string");
    expect(
      (markUpdate.$set as Record<string, unknown>).deleteMarkActor
    ).toEqual({ id: "admin-1", role: "admin" });
    // The mock does NOT simulate `$inc` (returns the fixture doc unchanged),
    // so the generation here mirrors whatever the fixture carries; the
    // CONTRACT is: the outbox is created ATOMICALLY with the tombstone and
    // is stamped with the CURRENT cycle generation.
    expect(
      typeof (markUpdate.$set as Record<string, unknown>).markOutbox !== "undefined"
    ).toBe(true);
    expect((markUpdate.$set as Record<string, unknown>).markOutbox).toMatchObject({
      incidentStatus: "pending",
      cycleComplete: false,
    });
    // object EXISTS → cleanup NOT resolved → origin NOT resolved (honest)
    expect(res.cleanupResolved).toBe("false");
    expect(res.originIncidentResolved).toBe("false");
    expect(res.outcome).toBe("marked_cleanup_unresolved");
    // the mark operation was registered in recoveryOps with its own id
    const ops = mocks.incidentUpdateOne.mock.calls
      .map(
        (c) =>
          (c[1] as { $push?: { recoveryOps?: Record<string, unknown> } }).$push?.recoveryOps
      )
      .filter((op): op is Record<string, unknown> => Boolean(op));
    expect(ops.some((op) => op.opType === "mark")).toBe(true);
  });

  it("condition 2 violated (no provenance) → NO mark, escalated", async () => {
    mocks.incidentFindOne.mockImplementation(() =>
      lean(incidentRow({ provenance: { via: "unknown_source", at: new Date() } }))
    );
    const res = await reconcileIncident(INC_ID, ADMIN);
    expect(mocks.fileFindOneAndUpdate).not.toHaveBeenCalled();
    expect(res.outcome).toBe("escalated");
  });

  it("condition 3/4 violated (record missing) → NO mark, escalated", async () => {
    mocks.fileFindOne.mockImplementation(() => lean(null));
    const res = await reconcileIncident(INC_ID, ADMIN);
    expect(mocks.fileFindOneAndUpdate).not.toHaveBeenCalled();
    expect(res.outcome).toBe("escalated");
  });

  it("condition 4 violated (record key mismatch) → NO mark", async () => {
    mocks.fileFindOne.mockImplementation(() => lean({
      _id: RECORD_ID,
      key: "public/images/other.jpg",
      purpose: "product-image",
      namespace: "public/images",
      deleteMarkedAt: null,
    }));
    const res = await reconcileIncident(INC_ID, ADMIN);
    expect(mocks.fileFindOneAndUpdate).not.toHaveBeenCalled();
    expect(res.outcome).toBe("escalated");
  });

  it("condition 5/6 violated (active reference) → NO mark, escalated", async () => {
    mocks.scan.mockResolvedValue({ status: "referenced", location: "Product.images" });
    const res = await reconcileIncident(INC_ID, ADMIN);
    expect(mocks.fileFindOneAndUpdate).not.toHaveBeenCalled();
    expect(res.outcome).toBe("escalated");
  });

  it("condition 5 violated (scan unknown → fail-closed) → NO mark", async () => {
    mocks.scan.mockResolvedValue({ status: "unknown", location: "prefilter" });
    const res = await reconcileIncident(INC_ID, ADMIN);
    expect(mocks.fileFindOneAndUpdate).not.toHaveBeenCalled();
    expect(res.outcome).not.toBe("marked_origin_resolved");
  });

  it("scan exception → treated as unknown → NO mark", async () => {
    mocks.scan.mockRejectedValue(new Error("db error"));
    const res = await reconcileIncident(INC_ID, ADMIN);
    expect(mocks.fileFindOneAndUpdate).not.toHaveBeenCalled();
    expect(res.outcome).not.toBe("marked_origin_resolved");
  });

  it("race: lost mark race but record became marked → reread decides (already marked)", async () => {
    mocks.fileFindOneAndUpdate.mockImplementation(() => leanSync(null)); // lost race
    mocks.fileFindOne
      .mockImplementationOnce(() => lean({
        _id: RECORD_ID, key: KEY, purpose: "product-image", namespace: "public/images", deleteMarkedAt: null,
      }))
      .mockImplementationOnce(() => lean({ deleteMarkedAt: new Date() })); // reread
    const res = await reconcileIncident(INC_ID, ADMIN);
    expect(res.recordAccessBlocked).toBe("true");
  });

  it("race: lost mark race and record still active → escalated, no blind retry", async () => {
    mocks.fileFindOneAndUpdate.mockImplementation(() => leanSync(null));
    mocks.fileFindOne
      .mockImplementationOnce(() => lean({
        _id: RECORD_ID, key: KEY, purpose: "product-image", namespace: "public/images", deleteMarkedAt: null,
      }))
      .mockImplementationOnce(() => lean({ deleteMarkedAt: null }));
    const res = await reconcileIncident(INC_ID, ADMIN);
    expect(res.outcome).toBe("escalated");
    // 2 update attempts, ZERO blind retries: the refused claim (1) and the
    // R-1 orphan-adoption attempt (2) — refused because the mock record has
    // no claim token (the filter demands one). The 4th condition ("lease
    // still valid") is equally fail-closed.
    expect(mocks.fileFindOneAndUpdate).toHaveBeenCalledTimes(2);
  });

  it("File read throws → recordAccessBlocked unknown → NO mark, unknown preserved", async () => {
    mocks.fileFindOne.mockImplementation(() => { throw new Error("db down"); });
    const res = await reconcileIncident(INC_ID, ADMIN);
    expect(res.recordAccessBlocked).toBe("unknown");
    expect(mocks.fileFindOneAndUpdate).not.toHaveBeenCalled();
  });
});

// ─── Record already marked / unknown ───

describe("already-marked and unknown record paths", () => {
  it("record marked + object removed → origin resolved, NO mark attempt", async () => {
    mocks.getFileObject.mockResolvedValue({ notFound: true });
    mocks.fileFindOne.mockImplementation(() => lean({
      _id: RECORD_ID, key: KEY, purpose: "product-image", namespace: "public/images", deleteMarkedAt: new Date(),
    }));
    const res = await reconcileIncident(INC_ID, ADMIN);
    expect(res.originIncidentResolved).toBe("true");
    expect(mocks.fileFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it("record marked + object still exists → marked_cleanup_unresolved (NOT resolved)", async () => {
    mocks.getFileObject.mockResolvedValue({ success: true });
    mocks.fileFindOne.mockImplementation(() => lean({
      _id: RECORD_ID, key: KEY, purpose: "product-image", namespace: "public/images", deleteMarkedAt: new Date(),
    }));
    const res = await reconcileIncident(INC_ID, ADMIN);
    expect(res.originIncidentResolved).not.toBe("true");
    expect(res.outcome).toBe("marked_cleanup_unresolved");
  });
});

// ─── Final transition source (post-claim state) ───

/**
 * The FINAL, ownership-filtered update is the only one that carries both a
 * `claimedBy` filter and a `$set.status` — return that $set so tests can
 * assert what was actually persisted (not just the reported outcome).
 */
function finalTransitionSet(): Record<string, unknown> | undefined {
  const calls = mocks.incidentUpdateOne.mock.calls as unknown as Array<
    [Record<string, unknown>, { $set?: Record<string, unknown> }]
  >;
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const [filter, update] = calls[i];
    if (
      filter?.claimToken &&
      update?.$set &&
      Object.prototype.hasOwnProperty.call(update.$set, "status")
    ) {
      return update.$set;
    }
  }
  return undefined;
}

describe("final transition uses the durable post-claim state", () => {
  function markedRecord() {
    mocks.fileFindOne.mockImplementation(() => lean({
      _id: RECORD_ID,
      key: KEY,
      purpose: "product-image",
      namespace: "public/images",
      deleteMarkedAt: new Date(),
    }));
  }

  it("R1: 'pending' + proven resolution persists 'resolved' and clears the claim", async () => {
    markedRecord();
    mocks.getFileObject.mockResolvedValue({ notFound: true });

    const res = await reconcileIncident(INC_ID, ADMIN);

    expect(res.originIncidentResolved).toBe("true");
    const set = finalTransitionSet();
    expect(set?.status).toBe("resolved");
    expect(set?.nextAttemptAt).toBeNull();
    expect(set?.claimedAt).toBeNull();
    expect(set?.claimedBy).toBeNull();
    expect(set?.originIncidentResolved).toBe("true");
  });

  it("R2: 'outcome_unknown' + proven resolution persists 'resolved'", async () => {
    markedRecord();
    mocks.incidentFindOne.mockImplementation(() =>
      lean(incidentRow({ status: "outcome_unknown", claimedBy: currentClaimToken }))
    );
    mocks.getFileObject.mockResolvedValue({ notFound: true });

    const res = await reconcileIncident(INC_ID, ADMIN);

    expect(res.originIncidentResolved).toBe("true");
    const set = finalTransitionSet();
    expect(set?.status).toBe("resolved");
    expect(set?.nextAttemptAt).toBeNull();
  });

  it("R3: insufficient evidence never resolves; state stays recoverable", async () => {
    // Object still EXISTS and the record is NOT marked → no resolution proof.
    mocks.getFileObject.mockResolvedValue({ success: true });

    await reconcileIncident(INC_ID, ADMIN);

    const set = finalTransitionSet();
    expect(set?.status).toBe("outcome_unknown");
    expect(set?.status).not.toBe("resolved");
    expect(set?.nextAttemptAt).toBeInstanceOf(Date);
    expect(set?.originIncidentResolved).not.toBe("true");
  });
});

// ─── Discovery + privacy ───

describe("discovery and privacy", () => {
  /**
   * Minimal evaluator for the EXACT discovery filter shape ($and/$or/`null`/
   * $in/$lt/$lte). It lets unit tests prove the SELECTION semantics — the same
   * semantics the real query runs on MongoDB (also covered end-to-end by the
   * integration suite).
   */
  function matches(filter: Record<string, unknown>, row: Record<string, unknown>): boolean {
    return Object.entries(filter).every(([key, condition]) => {
      if (key === "$and") {
        return (condition as Array<Record<string, unknown>>).every((sub) => matches(sub, row));
      }
      if (key === "$or") {
        return (condition as Array<Record<string, unknown>>).some((sub) => matches(sub, row));
      }
      if (key === "$nor") {
        return !(condition as Array<Record<string, unknown>>).some((sub) => matches(sub, row));
      }
      const value = row[key];
      // `{ field: null }` matches null AND a missing field (MongoDB semantics).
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
        if (branch.$type === "int") {
          if (typeof value !== "number" || !Number.isInteger(value)) return false;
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
        if (!Array.isArray(value) || !value.some((item) => matches(branch.$elemMatch!, item as Record<string, unknown>))) {
          return false;
        }
      }
      if (!recognized) {
        throw new Error(`unsupported filter condition for ${key}`);
      }
      return true;
    });
  }

  async function discoveryFilter(): Promise<Record<string, unknown>> {
    const { findReconciliableIncidents } = await import("@/lib/storage-incident-reconcile");
    mocks.incidentFind.mockReset().mockReturnValue({
      sort: () => ({
        limit: () => ({ lean: async () => [] }),
      }),
    });
    await findReconciliableIncidents(5);
    const [filter] = mocks.incidentFind.mock.calls[0] as unknown as [Record<string, unknown>];
    return filter;
  }

  function rowWithNextAttempt(value: Date | null | undefined): Record<string, unknown> {
    const row: Record<string, unknown> = { _id: "row", status: "pending", claimedAt: null };
    if (value !== undefined) row.nextAttemptAt = value;
    return row;
  }

  it("findReconciliableIncidents returns claimable rows only (backoff gate + ordinary/exhausted branches)", async () => {
    const filter = await discoveryFilter();
    expect(filter.status).toMatchObject({ $in: ["pending", "outcome_unknown", "retrying"] });
    const gates = filter.$and as Array<Record<string, unknown>>;
    expect(gates).toHaveLength(2);
    expect(gates[0].$or).toEqual([
      { nextAttemptAt: null },
      { nextAttemptAt: { $lte: expect.any(Date) } },
    ]);
    const branches = (gates[1].$or as Array<Record<string, unknown>>);
    expect(branches).toHaveLength(2);
    // A. Ordinary within-budget rows: unchanged claim + budget gates.
    expect(branches[0].$and).toEqual([
      {
        $or: [
          { attemptCount: { $exists: false } },
          { attemptCount: { $type: "number", $gte: 0, $lt: expect.any(Number) } },
        ],
      },
      { $or: [{ claimedAt: null }, { claimedAt: { $lt: expect.any(Date) } }] },
    ]);
    // B. Exhausted rows: no active lease + no terminal marker yet.
    const exhaustedBranch = (branches[1].$and as Array<Record<string, unknown>>);
    expect(exhaustedBranch).toHaveLength(3);
    expect(exhaustedBranch[0]).toEqual({
      attemptCount: { $type: "number", $gte: MAX_RECONCILE_ATTEMPTS },
    });
    expect(exhaustedBranch[1].$or).toHaveLength(2);
    expect(exhaustedBranch[2].$nor).toEqual([
      {
        recoveryOps: {
          $elemMatch: { operationId: expect.any(String), opType: "evaluate" },
        },
      },
    ]);
  });

  it("backoff: null, missing, past and exactly-now are selectable; a future attempt is NOT", async () => {
    const fixedNow = new Date("2026-01-15T12:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);
    try {
      const filter = await discoveryFilter();
      expect(matches(filter, rowWithNextAttempt(null))).toBe(true);
      expect(matches(filter, rowWithNextAttempt(undefined))).toBe(true); // legacy: field absent
      expect(matches(filter, rowWithNextAttempt(new Date(fixedNow.getTime() - 60_000)))).toBe(true);
      expect(matches(filter, rowWithNextAttempt(fixedNow))).toBe(true);
      expect(matches(filter, rowWithNextAttempt(new Date(fixedNow.getTime() + 1)))).toBe(false);
      expect(matches(filter, rowWithNextAttempt(new Date(fixedNow.getTime() + 60_000)))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("backoff and claim expiry combine: both gates must pass", async () => {
    const filter = await discoveryFilter();
    const now = new Date();
    const due = new Date(now.getTime() - 60_000);
    const future = new Date(now.getTime() + 60_000);
    const fresh = new Date(); // claim younger than the expiry timeout
    const stale = new Date(now.getTime() - 10 * 60 * 1000);
    const row = (overrides: Record<string, unknown>) =>
      ({ _id: "row", status: "pending", claimedAt: null, ...overrides });

    expect(matches(filter, row({ nextAttemptAt: due, claimedAt: null }))).toBe(true);
    expect(matches(filter, row({ nextAttemptAt: due, claimedAt: stale }))).toBe(true);
    // Due, but the claim is still fresh → NOT selectable.
    expect(matches(filter, row({ nextAttemptAt: due, claimedAt: fresh }))).toBe(false);
    // Claim stale, but the next attempt is not due yet → NOT selectable.
    expect(matches(filter, row({ nextAttemptAt: future, claimedAt: stale }))).toBe(false);
  });

  it("attempt budget: within-budget and recoverable exhausted rows are selectable; corrupt, active-lease and terminal rows are excluded", async () => {
    const filter = await discoveryFilter();
    const due = new Date(Date.now() - 60_000);
    const row = (overrides: Record<string, unknown>) => ({
      _id: "row",
      status: "pending",
      claimedAt: null,
      nextAttemptAt: due,
      ...overrides,
    });

    expect(matches(filter, row({ attemptCount: 0 }))).toBe(true);
    expect(matches(filter, row({ attemptCount: MAX_RECONCILE_ATTEMPTS - 1 }))).toBe(true);
    // Exhausted + no lease (absent claim window) → now discoverable for the
    // atomic terminal transition.
    expect(matches(filter, row({ attemptCount: MAX_RECONCILE_ATTEMPTS }))).toBe(true);
    expect(matches(filter, row({ attemptCount: MAX_RECONCILE_ATTEMPTS + 1 }))).toBe(true);
    // Exhausted + expired fenced lease → discoverable.
    expect(
      matches(
        filter,
        row({
          status: "retrying",
          attemptCount: MAX_RECONCILE_ATTEMPTS,
          claimToken: "old-token",
          claimGeneration: 2,
          claimedAt: new Date(Date.now() - 10 * 60_000),
          leaseUntil: new Date(Date.now() - 60_000),
        })
      )
    ).toBe(true);
    // Exhausted + ACTIVE lease → never discoverable/terminable.
    expect(
      matches(
        filter,
        row({
          status: "retrying",
          attemptCount: MAX_RECONCILE_ATTEMPTS,
          claimToken: "live-token",
          claimGeneration: 2,
          claimedAt: new Date(),
          leaseUntil: new Date(Date.now() + 60_000),
        })
      )
    ).toBe(false);
    expect(matches(filter, row({ attemptCount: "corrupt" }))).toBe(false);
    expect(matches(filter, row({ status: "permanently_failed", attemptCount: 0 }))).toBe(false);
    // Already terminal-marked exhausted row is not discovered again.
    expect(
      matches(
        filter,
        row({
          attemptCount: MAX_RECONCILE_ATTEMPTS,
          recoveryOps: [{ operationId: "attempt_limit_exhausted", opType: "evaluate" }],
        })
      )
    ).toBe(false);
  });

  it("sort (nextAttemptAt, createdAt) and limit are preserved", async () => {
    const { findReconciliableIncidents } = await import("@/lib/storage-incident-reconcile");
    const sort = vi.fn();
    const limit = vi.fn();
    mocks.incidentFind.mockReset().mockReturnValue({
      sort: (spec: unknown) => {
        sort(spec);
        return { limit: (n: unknown) => { limit(n); return { lean: async () => [] }; } };
      },
    });

    await findReconciliableIncidents(7);

    expect(sort).toHaveBeenCalledWith({ nextAttemptAt: 1, createdAt: 1 });
    expect(limit).toHaveBeenCalledWith(7);
  });

  it("P1-1: a row written by the incident writer (`pending`) IS discoverable; a legacy `detected` row is NOT (no migration, no promotion)", async () => {
    const { findReconciliableIncidents } = await import("@/lib/storage-incident-reconcile");
    // Discovery must select by the REAL filter, not by a canned row: emulate
    // the two candidate documents and let the filter decide.
    const rows = [
      { _id: "new", status: "pending", claimedAt: null },
      { _id: "legacy", status: "detected", claimedAt: null },
    ];
    mocks.incidentFind.mockReset().mockImplementation((filter: Record<string, unknown>) => ({
      sort: () => ({
        limit: () => ({
          lean: async () => {
            const states = (filter.status as { $in: string[] }).$in;
            return rows.filter((row) => states.includes(row.status));
          },
        }),
      }),
    }));

    const found = (await findReconciliableIncidents(20)) as Array<{ _id: string }>;

    expect(found.map((row) => row._id)).toEqual(["new"]);
  });

  it("recoveryOps entries never embed raw errors (short sanitized detail only)", async () => {
    mocks.getFileObject.mockRejectedValue(new Error("NoSuchKey: http://secret-endpoint?sig=abc"));
    await reconcileIncident(INC_ID, ADMIN);
    const pushed = mocks.incidentUpdateOne.mock.calls
      .map((c) => (c[1] as { $push?: { recoveryOps?: Record<string, unknown> } }).$push?.recoveryOps)
      .filter(Boolean) as Array<Record<string, unknown>>;
    const joined = JSON.stringify(pushed);
    expect(joined).not.toContain("secret-endpoint");
    expect(joined).not.toContain("sig=abc");
  });

  it("a pushed probe op is registered with an independent operation id", async () => {
    mocks.getFileObject.mockResolvedValue({ notFound: true });
    await reconcileIncident(INC_ID, ADMIN);
    const pushed = mocks.incidentUpdateOne.mock.calls
      .map((c) => (c[1] as { $push?: { recoveryOps?: Record<string, unknown> } }).$push?.recoveryOps)
      .filter(Boolean) as Array<Record<string, unknown>>;
    expect(pushed.every((op) => typeof op.operationId === "string" && op.operationId.length > 0)).toBe(true);
  });
});

// ─── DEF-2/DEF-1: tombstone-resume branch — read-back order + terminal status ───

describe("resume branch (crashed cycle): delivery read-back BEFORE any completion", () => {
  const CUTOFF_MS = 10 * 60 * 1000;

  // Faithful File store for the resume path (tombstoned + open outbox).
  function installFileResumeStore() {
    const file: Record<string, unknown> = {
      _id: RECORD_ID,
      key: KEY,
      purpose: "product-image",
      namespace: "public/images",
      deleteMarkedAt: new Date(),
      deleteMarkActor: { id: "admin-1", role: "admin" },
      fileClaimToken: "filecycle:op-1",
      fileClaimGeneration: 1,
      leaseUntil: new Date(Date.now() - CUTOFF_MS), // EXPIRED
      markOutbox: {
        operationId: "op-1",
        generation: 1,
        incidentStatus: "pending",
        cycleComplete: false,
        startedAt: new Date(),
        resolvedAt: null,
        escalatedAt: null,
      },
    };
    return file;
  }

  function installIncidentStore(withMarkEntry: boolean) {
    const incident: Record<string, unknown> = {
      ...incidentRow({ recordAccessBlocked: "unknown" }),
      status: "pending",
      claimedBy: null,
      claimedAt: null,
      recoveryOps: withMarkEntry
        ? [
            {
              operationId: "op-1",
              opType: "mark",
              actor: "admin-1",
              startedAt: new Date(),
              finishedAt: new Date(),
              outcome: "succeeded",
              detail: "file_cycle:op-1",
            },
          ]
        : [],
    };
    return incident;
  }

  function installFileMock(file: Record<string, unknown>) {
    const asMs = (v: unknown) => new Date(v as string).getTime();
    mocks.fileFindOne.mockImplementation((filter: Record<string, unknown>) => ({
      lean: async () => (filter._id === RECORD_ID ? JSON.parse(JSON.stringify(file)) : null),
    }));
    mocks.fileFindOneAndUpdate.mockImplementation(
      (filter: Record<string, unknown>, update: Record<string, unknown>) => {
        if (!file || filter._id !== RECORD_ID) return { lean: async () => null };
        const leaseFilter = filter.leaseUntil as { $gt?: string | Date } | undefined;
        if (
          leaseFilter &&
          leaseFilter.$gt !== undefined &&
          (!file.leaseUntil || asMs(file.leaseUntil) <= asMs(leaseFilter.$gt))
        ) {
          return { lean: async () => null }; // expired lease → fenced OUT
        }
        if (filter.deleteMarkedAt === null && file.deleteMarkedAt !== null) {
          return { lean: async () => null };
        }
        const isPrim = (v: unknown) =>
          typeof v === "string" || typeof v === "number";
        if (isPrim(filter.fileClaimToken) && filter.fileClaimToken !== file.fileClaimToken) {
          return { lean: async () => null };
        }
        if (
          isPrim(filter.fileClaimGeneration) &&
          filter.fileClaimGeneration !== file.fileClaimGeneration
        ) {
          return { lean: async () => null };
        }
        if (
          filter["markOutbox.operationId"] !== undefined &&
          (file.markOutbox as Record<string, unknown> | undefined)?.operationId !==
            filter["markOutbox.operationId"]
        ) {
          return { lean: async () => null };
        }
        if (
          filter["markOutbox.cycleComplete"] === false &&
          (file.markOutbox as Record<string, unknown> | undefined)?.cycleComplete !== false
        ) {
          return { lean: async () => null };
        }
        // apply the update
        const $set = (update.$set ?? {}) as Record<string, unknown>;
        const $inc = (update.$inc ?? {}) as Record<string, unknown>;
        const $unset = (update.$unset ?? {}) as Record<string, unknown>;
        for (const [k, v] of Object.entries($set)) {
          if (k.includes(".")) {
            const [parent, child] = k.split(".");
            (file[parent] as Record<string, unknown>)[child] = JSON.parse(JSON.stringify(v));
          } else {
            file[k] = JSON.parse(JSON.stringify(v));
          }
        }
        for (const k of Object.keys($unset)) {
          delete file[k];
        }
        for (const [k, v] of Object.entries($inc)) {
          file[k] = Number(file[k] ?? 0) + Number(v);
        }
        return { lean: async () => JSON.parse(JSON.stringify(file)) };
      }
    );
  }

  function installIncidentMock(
    incident: Record<string, unknown>,
    opts?: { readbackThrows?: boolean; updateThrows?: boolean }
  ) {
    mocks.incidentFindOneAndUpdate.mockImplementation((filter, update) => {
      // atomic FENCED incident claim (status + generation bump simplified to
      // the fields the resume path actually relies on)
      if (filter._id !== INC_ID) return null;
      currentClaimToken = update?.$set?.claimToken ?? null;
      currentClaimGeneration =
        Number(incident.claimGeneration ?? 0) +
        Number(update?.$inc?.claimGeneration ?? 1);
      incident.claimToken = currentClaimToken;
      incident.claimGeneration = currentClaimGeneration;
      incident.leaseUntil = update?.$set?.leaseUntil ?? null;
      incident.claimedBy = update?.$set?.claimedBy ?? null;
      incident.status = "retrying";
      return leanSync({ ...incident });
    });
    mocks.incidentUpdateOne.mockImplementation(
      async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
        if (opts?.updateThrows) throw new Error("incident update down");
        if (filter._id !== INC_ID) return { matchedCount: 0 };
        // Fencing: token AND generation must both still match; an expired
        // lease is emulated by the caller clearing incident.leaseUntil.
        if (
          (filter.claimToken !== undefined &&
            incident.claimToken !== filter.claimToken) ||
          (filter.claimGeneration !== undefined &&
            incident.claimGeneration !== filter.claimGeneration)
        ) {
          return { matchedCount: 0 };
        }
        const $nor = filter.$nor as Array<Record<string, unknown>> | undefined;
        if ($nor?.length) {
          const neg = $nor[0].recoveryOps as { $elemMatch?: Record<string, unknown> };
          const em = neg?.$elemMatch;
          const exists = (incident.recoveryOps as Array<Record<string, unknown>>).some(
            (op) =>
              (!em?.operationId || op.operationId === em.operationId) &&
              (!em?.opType || op.opType === em.opType)
          );
          if (exists) return { matchedCount: 0 }; // dedup → no-op, honestly
        }
        const pushedOps = (update.$push as
          | { recoveryOps?: unknown }
          | undefined)?.recoveryOps;
        if (pushedOps) {
          (incident.recoveryOps as Array<Record<string, unknown>>).push(
            JSON.parse(JSON.stringify(pushedOps))
          );
        }
        if (update.$set) Object.assign(incident, update.$set);
        return { matchedCount: 1 };
      }
    );
    mocks.incidentFindOne.mockImplementation((filter: Record<string, unknown>) => {
      if (filter._id !== INC_ID) return lean(null);
      if (opts?.readbackThrows && filter.recoveryOps !== undefined) {
        // the throw is ONLY for the DELIVERY read-back (the elemMatch
        // query), never for the plain fresh/ownership reads.
        return { lean: async () => { throw new Error("readback down"); } };
      }
      // HONOR the $elemMatch: the read-back proof is the EXACT operationId
      // + opType inside recoveryOps (never a generic id match).
      const em = (filter.recoveryOps as { $elemMatch?: Record<string, unknown> })
        ?.$elemMatch;
      if (em) {
        const found = (incident.recoveryOps as Array<Record<string, unknown>>).some(
          (op) =>
            (!em.operationId || op.operationId === em.operationId) &&
            (!em.opType || op.opType === em.opType)
        );
        return lean(found ? incident : null);
      }
      return lean(incident);
    });
  }

  it("DEF-2: pushOp=false because of a DEDUP-HIT (entry already exists) → read-back runs, status `pushed`, cycle completes (NO early-return)", async () => {
    const incident = installIncidentStore(true); // mark entry EXISTS for op-1
    const file = installFileResumeStore();
    installFileMock(file);
    installIncidentMock(incident);

    const res = await reconcileIncident(INC_ID, ADMIN);

    // NOT the old `file_cycle_push_unknown_left_open` early-return.
    expect(res.outcome).not.toBe("unknown_state_preserved");
    expect(res.outcome).toBe("marked_cleanup_unresolved");
    // Exactly ONE mark entry (dedup prevented duplicates).
    const markOps = (incident.recoveryOps as Array<Record<string, unknown>>).filter(
      (op) => op.opType === "mark"
    );
    expect(markOps).toHaveLength(1);
    expect(markOps[0].operationId).toBe("op-1"); // SAME cycle operationId
    // The outbox reached the PROVEN terminal status, then completed.
    expect((file.markOutbox as Record<string, unknown>).incidentStatus).toBe("pushed");
    expect((file.markOutbox as Record<string, unknown>).cycleComplete).toBe(true);
    expect(file.fileClaimToken).toBeUndefined(); // claim released by completion
    expect(file.fileClaimGeneration).toBe(2); // monotonic, preserved
  });

  it("DEF-2: response-loss (push NOT landed, read-back finds nothing) → explicit `skipped`, cycle completes, no fabricated `pushed`", async () => {
    const incident = installIncidentStore(false); // NO mark entry reachable
    const file = installFileResumeStore();
    installFileMock(file);
    installIncidentMock(incident, { updateThrows: true }); // every push fails

    const res = await reconcileIncident(INC_ID, ADMIN);

    // F-09: every incident update failed, so the pass must NOT report success.
    expect(res.outcome).toBe("unknown_state_preserved");
    expect(res.reason).toBe("evaluate_persist_unknown");
    const markOps = (incident.recoveryOps as Array<Record<string, unknown>>).filter(
      (op) => op.opType === "mark"
    );
    expect(markOps).toHaveLength(0); // nothing was fabricated
    // Best-effort terminal status, explicit and NOT success.
    expect((file.markOutbox as Record<string, unknown>).incidentStatus).toBe("skipped");
    expect((file.markOutbox as Record<string, unknown>).cycleComplete).toBe(true);
  });

  it("DEF-2: read-back THROWS → NOT completed, outbox stays open+pending, honest unknown", async () => {
    const incident = installIncidentStore(false);
    const file = installFileResumeStore();
    installFileMock(file);
    installIncidentMock(incident, { readbackThrows: true });

    const res = await reconcileIncident(INC_ID, ADMIN);

    expect(res.outcome).toBe("unknown_state_preserved");
    expect(res.reason).toContain("file_cycle_push_readback_unknown_left_open");
    expect((file.markOutbox as Record<string, unknown>).cycleComplete).toBe(false);
    expect((file.markOutbox as Record<string, unknown>).incidentStatus).toBe("pending");
    expect(file.fileClaimToken).not.toBeUndefined(); // claim kept → reclaimable
  });

  it("DEF-1: terminal-status update FAILS after unproven delivery → NO completion, `pending` preserved, open for retry", async () => {
    const incident = installIncidentStore(false);
    const file = installFileResumeStore();
    installFileMock(file);
    installIncidentMock(incident);
    // Every token-fenced File update after the reclaim fails...
    const realFileUpdate = mocks.fileFindOneAndUpdate.getMockImplementation();
    mocks.fileFindOneAndUpdate.mockImplementation((filter, update) => {
      const leaseFilter = filter.leaseUntil as { $lt?: unknown } | undefined;
      if (leaseFilter && leaseFilter.$lt !== undefined) {
        return realFileUpdate!(filter as never, update as never); // reclaim OK
      }
      return { lean: async () => null }; // status/completion fenced-out by the mock
    });

    const res = await reconcileIncident(INC_ID, ADMIN);

    expect(res.outcome).toBe("unknown_state_preserved");
    expect(res.reason).toContain("file_cycle_status_unknown_left_open");
    expect((file.markOutbox as Record<string, unknown>).cycleComplete).toBe(false);
    expect((file.markOutbox as Record<string, unknown>).incidentStatus).toBe("pending");
  });

  it("GLOBAL: a completed cycle NEVER reads `pending` (resume-path invariant)", async () => {
    for (const withEntry of [true, false]) {
      const incident = installIncidentStore(withEntry);
      const file = installFileResumeStore();
      installFileMock(file);
      installIncidentMock(incident);
      await reconcileIncident(INC_ID, ADMIN);
      if ((file.markOutbox as Record<string, unknown>).cycleComplete === true) {
        expect(
          (file.markOutbox as Record<string, unknown>).incidentStatus
        ).not.toBe("pending");
      }
    }
  });
  // ── T1: resume from an already-`pushed` outbox (crash after status projection) ──

  it("T1: resume from incidentStatus:'pushed' skips the push, keeps the SAME operationId, completes with valid ownership only", async () => {
    // State: tombstone + OPEN outbox (incidentStatus already terminal
    // "pushed" — the previous worker crashed between the status projection
    // and completion); the Incident ALREADY carries the mark entry.
    const incident = installIncidentStore(true);
    const file = installFileResumeStore();
    (file.markOutbox as Record<string, unknown>).incidentStatus = "pushed";
    installFileMock(file);
    installIncidentMock(incident);
    const incidentUpdateCallsBefore = mocks.incidentUpdateOne.mock.calls.length;
    const incidentFindCallsBefore = mocks.incidentFindOne.mock.calls.length;

    const res = await reconcileIncident(INC_ID, ADMIN);

    // The push branch was SKIPPED entirely: no second mark entry, and the
    // delivery read-back was not even needed.
    const markOps = (incident.recoveryOps as Array<Record<string, unknown>>).filter(
      (op) => op.opType === "mark"
    );
    expect(markOps).toHaveLength(1); // the pre-existing entry — no duplicate
    expect(markOps[0].operationId).toBe("op-1");
    // No `close` audit op was appended by the resume (completion succeeded
    // — the "claim" pushOp and the final resolution update are normal flow).
    const closeOps = (incident.recoveryOps as Array<Record<string, unknown>>).filter(
      (op) => op.opType === "close"
    );
    expect(closeOps).toHaveLength(0);
    void incidentUpdateCallsBefore;
    void incidentFindCallsBefore;
    // The cycle reached completion WITHOUT ever regressing the status.
    expect((file.markOutbox as Record<string, unknown>).incidentStatus).toBe("pushed");
    expect((file.markOutbox as Record<string, unknown>).cycleComplete).toBe(true);
    // Completion required the reclaimed ownership: token swapped (reclaim
    // gen+1) and then RELEASED by the completion — never completed without it.
    expect(file.fileClaimGeneration).toBe(2);
    expect(file.fileClaimToken).toBeUndefined();
    expect(res.outcome).not.toBe("unknown_state_preserved");
  });

});
