import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * MARLOO — Incident Recovery, REAL MongoDB (A1–A6).
 *
 * Proven here against a real mongod (NOT mocks): schema/enum persistence, real
 * discovery query semantics, the real unique partial index (server error 11000),
 * atomic claim + stale-claim reclamation, real reconcile passes with the
 * Storage dependency mocked (NO network/bucket access), and claim concurrency.
 *
 * Isolation: own `it_...` database on 127.0.0.1:27018 started by the harness.
 * Without INTEGRATION_MONGO=1 this whole suite is skipped and nothing runs.
 */

const mocks = vi.hoisted(() => ({
  getFileObject: vi.fn(),
  scanFileReferences: vi.fn(),
}));

// The ONLY external dependencies of the reconcile worker: Storage read + the
// cross-collection reference scan. Both are mocked so no S3/Liara traffic can
// ever happen; everything below them is the project's real code + real DB.
vi.mock("@/lib/upload", () => ({
  getFileObject: mocks.getFileObject,
  deleteFile: vi.fn(),
}));
vi.mock("@/lib/file-reference-scan", () => ({
  scanFileReferences: mocks.scanFileReferences,
}));

import mongoose from "mongoose";
import File from "@/models/File";
import StorageServingIncident from "@/models/StorageServingIncident";
import {
  recordServingRiskIncident,
  type RecordServingRiskIncidentInput,
} from "@/lib/storage-incident";
import {
  RECONCILE_CLAIM_TIMEOUT_MS,
  claimIncident,
  findReconciliableIncidents,
  reconcileIncident,
} from "@/lib/storage-incident-reconcile";
import {
  INTEGRATION_ENABLED,
  assertLoopbackOnly,
  bsonTypeOf,
  connectTestDb,
  dropAndDisconnect,
  newTestDatabaseName,
} from "./mongo-harness";

const DB_NAME = newTestDatabaseName("incident_recovery");
const ACTOR = { id: "admin-integration", role: "admin" as const };
const INCIDENT_COLLECTION = StorageServingIncident.collection.name;

let seq = 0;
function uniq(prefix: string): string {
  seq += 1;
  return `${prefix}-${Date.now().toString(36)}-${seq.toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

function incidentInput(
  overrides: Partial<RecordServingRiskIncidentInput> = {}
): RecordServingRiskIncidentInput {
  const correlationId = uniq("corr");
  return {
    correlationId,
    key: `public/images/2026/12/${correlationId}.jpg`,
    purpose: "product-image",
    namespace: "public/images",
    recordAccessBlocked: "unknown",
    objectUnavailable: "unknown",
    cleanupState: "unknown",
    logWriteStatus: "succeeded",
    ...overrides,
  };
}

type IncidentDoc = {
  _id: mongoose.Types.ObjectId;
  status?: string;
  claimedAt?: Date | null;
  claimedBy?: string | null;
  claimToken?: string | null;
  claimGeneration?: number | null;
  leaseUntil?: Date | null;
  attemptCount?: number;
  cleanupEvidence?: { type?: string } | null;
  nextAttemptAt?: Date | null;
  originIncidentResolved?: string;
};

async function createFile(overrides: Record<string, unknown> = {}) {
  const key = overrides.key ?? `public/images/2026/12/${uniq("file")}.jpg`;
  return File.create({
    url: `https://example.invalid/${uniq("obj")}.jpg`,
    key,
    name: "integration.jpg",
    size: 1234,
    mimeType: "image/jpeg",
    category: "image",
    purpose: "product-image",
    namespace: "public/images",
    ...overrides,
  });
}

async function seedIncident(
  status: string,
  overrides: Record<string, unknown> = {}
): Promise<IncidentDoc> {
  const tag = uniq(`seed-${status}`);
  const doc = await StorageServingIncident.create({
    correlationId: tag,
    incidentKey: `serving-risk:${tag}`,
    key: `public/images/2026/12/${tag}.jpg`,
    purpose: "product-image",
    namespace: "public/images",
    provenance: { via: "probe_reject_path", at: new Date() },
    recordAccessBlocked: "unknown",
    objectUnavailable: "unknown",
    cleanupState: "unknown",
    status,
    ...overrides,
  });
  return doc.toObject() as IncidentDoc;
}

const describeDb = describe.skipIf(!INTEGRATION_ENABLED);

describeDb("Incident Recovery — real MongoDB", () => {
  beforeAll(async () => {
    await connectTestDb(DB_NAME);
    assertLoopbackOnly();
    // Wait for the REAL index builds (unique partial index included).
    await StorageServingIncident.init();
    await File.init();
  }, 180_000);

  afterEach(async () => {
    await StorageServingIncident.deleteMany({});
    await File.deleteMany({});
    mocks.getFileObject.mockReset();
    mocks.scanFileReferences.mockReset();
  });

  afterAll(async () => {
    await dropAndDisconnect();
  });

  // ── A1 ────────────────────────────────────────────────────────────────────
  it("A1: a new incident is persisted with status 'pending' (real schema)", async () => {
    const input = incidentInput();
    const result = await recordServingRiskIncident(input);

    expect(result.dbWriteStatus).toBe("succeeded");
    expect(result.duplicate).toBe(false);

    const stored = (await StorageServingIncident.findOne({
      incidentKey: `serving-risk:${input.correlationId}`,
    }).lean()) as IncidentDoc | null;

    expect(stored).not.toBeNull();
    expect(stored?.status).toBe("pending");
    // Real BSON storage type, computed server-side.
    expect(await bsonTypeOf(INCIDENT_COLLECTION, { _id: stored?._id }, "status")).toBe("string");
  });

  // ── A2 ────────────────────────────────────────────────────────────────────
  it("A2: discovery returns claimable rows only (pending/outcome_unknown/stale), never detected/resolved/escalated", async () => {
    const pending = await seedIncident("pending");
    const detected = await seedIncident("detected");
    const resolved = await seedIncident("resolved");
    const escalated = await seedIncident("escalated");
    const outcomeUnknown = await seedIncident("outcome_unknown");
    const freshClaim = await seedIncident("pending", {
      claimedAt: new Date(),
      claimedBy: "other-worker",
    });
    const staleClaim = await seedIncident("pending", {
      claimedAt: new Date(Date.now() - RECONCILE_CLAIM_TIMEOUT_MS - 60_000),
      claimedBy: "crashed-worker",
    });

    const rows = (await findReconciliableIncidents(200)) as IncidentDoc[];
    const ids = new Set(rows.map((row) => String(row._id)));

    expect(ids.has(String(pending._id))).toBe(true);
    expect(ids.has(String(outcomeUnknown._id))).toBe(true);
    expect(ids.has(String(staleClaim._id))).toBe(true);
    expect(ids.has(String(freshClaim._id))).toBe(false);
    expect(ids.has(String(detected._id))).toBe(false);
    expect(ids.has(String(resolved._id))).toBe(false);
    expect(ids.has(String(escalated._id))).toBe(false);
  });

  // ── A3 ────────────────────────────────────────────────────────────────────
  it("A3: the unique partial index exists and a duplicate insert yields real 11000 handling", async () => {
    const indexes = await StorageServingIncident.collection.indexes();
    const incidentKeyIndex = indexes.find((index) => {
      const key = index.key as Record<string, unknown>;
      return key.incidentKey === 1;
    });

    expect(incidentKeyIndex).toBeTruthy();
    expect(incidentKeyIndex?.unique).toBe(true);
    expect(incidentKeyIndex?.partialFilterExpression).toEqual({
      incidentKey: { $type: "string" },
    });

    const input = incidentInput();
    const first = await recordServingRiskIncident(input);
    const second = await recordServingRiskIncident(input);

    expect(second.dbWriteStatus).toBe("succeeded");
    expect(second.duplicate).toBe(true);
    expect(String(second.incident?._id)).toBe(String(first.incident?._id));

    // Exactly one row; the original row was not mutated by the duplicate path.
    expect(
      await StorageServingIncident.countDocuments({
        incidentKey: `serving-risk:${input.correlationId}`,
      })
    ).toBe(1);
    const stored = (await StorageServingIncident.findOne({
      incidentKey: `serving-risk:${input.correlationId}`,
    }).lean()) as IncidentDoc | null;
    expect(stored?.attemptCount).toBe(0);
  });

  // ── A4 ────────────────────────────────────────────────────────────────────
  describe("A4: real reconcile passes", () => {
    it("A4a: tombstoned record + exact-key NoSuchKey evidence → resolved", async () => {
      const file = await createFile({
        deleteMarkedAt: new Date(),
        deleteMarkActor: { id: ACTOR.id, role: "admin" },
      });
      const incident = await seedIncident("retrying", {
        recordId: file._id,
        key: file.key,
      });

      mocks.getFileObject.mockResolvedValue({ success: false, notFound: true });
      mocks.scanFileReferences.mockResolvedValue({ status: "clean", location: "none" });

      const result = await reconcileIncident(incident._id, ACTOR);

      expect(result.outcome).toBe("marked_origin_resolved");
      expect(result.originIncidentResolved).toBe("true");
      expect(result.cleanupResolved).toBe("true");
      expect(result.recordAccessBlocked).toBe("true");
      expect(result.objectUnavailable).toBe("true");

      const stored = (await StorageServingIncident.findById(incident._id).lean()) as IncidentDoc;
      expect(stored.status).toBe("resolved");
      expect(stored.cleanupEvidence?.type).toBe("exact_key_nosuchkey");
      expect(stored.claimedAt).toBeNull();
      expect(stored.claimedBy).toBeNull();
    });

    it("A4b: active record + existing object → real mark cycle completes, incident becomes outcome_unknown", async () => {
      const file = await createFile();
      const incident = await seedIncident("pending", {
        recordId: file._id,
        key: file.key,
      });

      mocks.getFileObject.mockResolvedValue({ success: true, body: null });
      mocks.scanFileReferences.mockResolvedValue({ status: "clean", location: "none" });

      const result = await reconcileIncident(incident._id, ACTOR);

      expect(result.outcome).toBe("marked_cleanup_unresolved");
      expect(result.recordAccessBlocked).toBe("true");
      expect(result.objectUnavailable).toBe("false");
      expect(result.cleanupResolved).toBe("false");

      const stored = (await StorageServingIncident.findById(incident._id).lean()) as IncidentDoc;
      expect(stored.status).toBe("outcome_unknown");

      // The File-side cycle really ran and really completed (P2-5 guard path).
      const storedFile = (await File.findById(file._id).lean()) as {
        deleteMarkedAt?: Date | null;
        fileClaimToken?: string | null;
        leaseUntil?: Date | null;
        markOutbox?: { incidentStatus?: string; cycleComplete?: boolean } | null;
      };
      expect(storedFile.deleteMarkedAt).toBeInstanceOf(Date);
      expect(storedFile.markOutbox?.incidentStatus).toBe("pushed");
      expect(storedFile.markOutbox?.cycleComplete).toBe(true);
      expect(storedFile.fileClaimToken).toBeUndefined();
      expect(storedFile.leaseUntil).toBeUndefined();
    });

    it("A4c: missing File record → escalated (never resolved, never marked)", async () => {
      const incident = await seedIncident("pending", {
        recordId: new mongoose.Types.ObjectId(),
      });
      mocks.getFileObject.mockResolvedValue({ success: false, notFound: true });

      const result = await reconcileIncident(incident._id, ACTOR);

      // The OBJECT side is proven absent (cleanupResolved true), but the
      // RECORD side is unverifiable — the design escalates for a human and
      // must never auto-resolve an incident whose File record no longer
      // resolves. Status, not the object-side tri-state, is the invariant.
      expect(result.outcome).toBe("escalated");
      expect(result.recordAccessBlocked).toBe("unknown");
      expect(result.objectUnavailable).toBe("true");
      expect(result.cleanupResolved).toBe("true");

      const stored = (await StorageServingIncident.findById(incident._id).lean()) as IncidentDoc;
      expect(stored.status).toBe("escalated");
    });

    // R1 (replaces the old A4d observation): the final transition is validated
    // against the DURABLE post-claim state ("retrying"), so a pending row that
    // is provably resolved must reach "resolved" in ONE pass.
    it("R1: pending + proven resolution → resolved, claim released, nextAttemptAt null", async () => {
      const file = await createFile({
        deleteMarkedAt: new Date(),
        deleteMarkActor: { id: ACTOR.id, role: "admin" },
      });
      const incident = await seedIncident("pending", {
        recordId: file._id,
        key: file.key,
      });
      mocks.getFileObject.mockResolvedValue({ success: false, notFound: true });

      const result = await reconcileIncident(incident._id, ACTOR);

      expect(result.originIncidentResolved).toBe("true");
      expect(result.outcome).toBe("marked_origin_resolved");
      const stored = (await StorageServingIncident.findById(incident._id).lean()) as IncidentDoc;
      expect(stored.status).toBe("resolved");
      expect(stored.nextAttemptAt).toBeNull();
      expect(stored.claimedAt).toBeNull();
      expect(stored.claimedBy).toBeNull();
      expect(stored.originIncidentResolved).toBe("true");
      expect(stored.attemptCount).toBe(1);
    });

    it("R2: outcome_unknown + proven resolution → resolved", async () => {
      const file = await createFile({
        deleteMarkedAt: new Date(),
        deleteMarkActor: { id: ACTOR.id, role: "admin" },
      });
      const incident = await seedIncident("outcome_unknown", {
        recordId: file._id,
        key: file.key,
      });
      mocks.getFileObject.mockResolvedValue({ success: false, notFound: true });

      const result = await reconcileIncident(incident._id, ACTOR);

      expect(result.originIncidentResolved).toBe("true");
      const stored = (await StorageServingIncident.findById(incident._id).lean()) as IncidentDoc;
      expect(stored.status).toBe("resolved");
      expect(stored.nextAttemptAt).toBeNull();
      expect(stored.claimedAt).toBeNull();
      expect(stored.claimedBy).toBeNull();
    });

    it("R3: insufficient evidence → outcome_unknown (never resolved), still recoverable", async () => {
      const file = await createFile(); // NOT marked
      const incident = await seedIncident("pending", {
        recordId: file._id,
        key: file.key,
      });
      mocks.getFileObject.mockResolvedValue({ success: true }); // object still EXISTS
      mocks.scanFileReferences.mockResolvedValue({ status: "clean", location: "none" });

      await reconcileIncident(incident._id, ACTOR);

      const stored = (await StorageServingIncident.findById(incident._id).lean()) as IncidentDoc;
      expect(stored.status).toBe("outcome_unknown");
      expect(stored.status).not.toBe("resolved");
      expect(stored.originIncidentResolved).not.toBe("true");
      expect(stored.nextAttemptAt).toBeInstanceOf(Date);
      expect(stored.claimedBy).toBeNull();

      // Recoverability preserved, but ONLY once the backoff window elapses:
      // discovery must not re-select a row whose nextAttemptAt is in the future.
      const tooEarly = (await findReconciliableIncidents(200)) as IncidentDoc[];
      expect(tooEarly.some((row) => String(row._id) === String(incident._id))).toBe(false);

      await StorageServingIncident.updateOne(
        { _id: incident._id },
        { $set: { nextAttemptAt: new Date(Date.now() - 1000) } }
      );
      const due = (await findReconciliableIncidents(200)) as IncidentDoc[];
      expect(due.some((row) => String(row._id) === String(incident._id))).toBe(true);
    });

    it("R4: an existing 'retrying' row still resolves (no regression)", async () => {
      const file = await createFile({
        deleteMarkedAt: new Date(),
        deleteMarkActor: { id: ACTOR.id, role: "admin" },
      });
      const incident = await seedIncident("retrying", {
        recordId: file._id,
        key: file.key,
        claimedAt: null,
        claimedBy: null,
      });
      mocks.getFileObject.mockResolvedValue({ success: false, notFound: true });

      const result = await reconcileIncident(incident._id, ACTOR);

      expect(result.outcome).toBe("marked_origin_resolved");
      const stored = (await StorageServingIncident.findById(incident._id).lean()) as IncidentDoc;
      expect(stored.status).toBe("resolved");
    });

    it("R5: a resolved incident is never claimed/processed again", async () => {
      const file = await createFile({
        deleteMarkedAt: new Date(),
        deleteMarkActor: { id: ACTOR.id, role: "admin" },
      });
      const incident = await seedIncident("pending", {
        recordId: file._id,
        key: file.key,
      });
      mocks.getFileObject.mockResolvedValue({ success: false, notFound: true });
      await reconcileIncident(incident._id, ACTOR);

      mocks.getFileObject.mockClear();
      const second = await reconcileIncident(incident._id, ACTOR);

      expect(second.outcome).toBe("skipped_not_claimable");
      expect(mocks.getFileObject).not.toHaveBeenCalled();
      const stored = (await StorageServingIncident.findById(incident._id).lean()) as IncidentDoc;
      expect(stored.status).toBe("resolved");
      expect(stored.attemptCount).toBe(1); // no second claim
      expect(stored.claimedBy).toBeNull();
    });
  });

  // ── Discovery backoff (real MongoDB query semantics) ─────────────────────
  describe("discovery backoff", () => {
    async function discoveredIds(): Promise<Set<string>> {
      const rows = (await findReconciliableIncidents(200)) as IncidentDoc[];
      return new Set(rows.map((row) => String(row._id)));
    }

    it("D1: a future nextAttemptAt hides the row; making it due reveals it", async () => {
      const incident = await seedIncident("pending", {
        nextAttemptAt: new Date(Date.now() + 10 * 60 * 1000),
      });

      expect((await discoveredIds()).has(String(incident._id))).toBe(false);

      await StorageServingIncident.updateOne(
        { _id: incident._id },
        { $set: { nextAttemptAt: new Date(Date.now() - 60_000) } }
      );
      expect((await discoveredIds()).has(String(incident._id))).toBe(true);
    });

    it("D2: nextAttemptAt null IS discoverable", async () => {
      const incident = await seedIncident("pending", { nextAttemptAt: null });
      expect((await discoveredIds()).has(String(incident._id))).toBe(true);
    });

    it("D3: a row with the nextAttemptAt field ABSENT (legacy shape) IS discoverable", async () => {
      // Raw driver insert bypasses Mongoose defaults → the field truly does not
      // exist, exactly like rows written before this field was introduced.
      const raw = await StorageServingIncident.collection.insertOne({
        correlationId: uniq("raw"),
        incidentKey: `serving-risk:${uniq("raw-key")}`,
        key: `public/images/2026/12/${uniq("raw")}.jpg`,
        purpose: "product-image",
        namespace: "public/images",
        provenance: { via: "probe_reject_path", at: new Date() },
        status: "pending",
        claimedAt: null,
        claimedBy: null,
        attemptCount: 0,
        recoveryOps: [],
      });

      const stored = (await StorageServingIncident.findById(raw.insertedId).lean()) as
        | (IncidentDoc & { nextAttemptAt?: unknown })
        | null;
      expect(Object.prototype.hasOwnProperty.call(stored, "nextAttemptAt")).toBe(false);
      expect((await discoveredIds()).has(String(raw.insertedId))).toBe(true);
    });

    it("D4: a row due exactly now IS discoverable", async () => {
      const incident = await seedIncident("pending", {
        // Equal to `now` at insert time; the query's own `now` is later, so the
        // `$lte` boundary must include it (not a strict `$lt`).
        nextAttemptAt: new Date(),
      });
      expect((await discoveredIds()).has(String(incident._id))).toBe(true);
    });

    it("D5: a due row with a FRESH claim stays hidden", async () => {
      const incident = await seedIncident("pending", {
        nextAttemptAt: new Date(Date.now() - 60_000),
        claimedAt: new Date(),
        claimedBy: "active-worker",
      });
      expect((await discoveredIds()).has(String(incident._id))).toBe(false);
    });

    it("D6: a STALE claim is discovered only when the next attempt is due", async () => {
      const stale = new Date(Date.now() - RECONCILE_CLAIM_TIMEOUT_MS - 60_000);
      const notDue = await seedIncident("retrying", {
        claimedAt: stale,
        claimedBy: "crashed-worker",
        nextAttemptAt: new Date(Date.now() + 10 * 60 * 1000),
      });
      const due = await seedIncident("retrying", {
        claimedAt: stale,
        claimedBy: "crashed-worker",
        nextAttemptAt: new Date(Date.now() - 60_000),
      });

      const ids = await discoveredIds();
      expect(ids.has(String(notDue._id))).toBe(false);
      expect(ids.has(String(due._id))).toBe(true);
    });

    it("D7: the sort still returns due rows oldest-attempt-first", async () => {
      const older = await seedIncident("pending", {
        nextAttemptAt: new Date(Date.now() - 120_000),
      });
      const newer = await seedIncident("pending", {
        nextAttemptAt: new Date(Date.now() - 60_000),
      });

      const rows = (await findReconciliableIncidents(200)) as IncidentDoc[];
      const ids = rows.map((row) => String(row._id));
      expect(ids.indexOf(String(older._id))).toBeLessThan(ids.indexOf(String(newer._id)));
    });
  });

  // ── A5 ────────────────────────────────────────────────────────────────────
  it("A5: an expired claim is reclaimable; a fresh claim is refused", async () => {
    const incident = await seedIncident("pending");

    expect(await claimIncident(incident._id, "worker-1")).toBe(true);
    const afterFirst = (await StorageServingIncident.findById(
      incident._id
    ).lean()) as IncidentDoc;
    expect(afterFirst.status).toBe("retrying");
    expect(afterFirst.claimedBy).toBe("worker-1");
    expect(afterFirst.attemptCount).toBe(1);
    expect(afterFirst.claimedAt).toBeInstanceOf(Date);

    // Fresh claim (younger than RECONCILE_CLAIM_TIMEOUT_MS) → refused.
    expect(await claimIncident(incident._id, "worker-2")).toBe(false);
    const afterRefusal = (await StorageServingIncident.findById(
      incident._id
    ).lean()) as IncidentDoc;
    expect(afterRefusal.claimedBy).toBe("worker-1");
    expect(afterRefusal.attemptCount).toBe(1);

    // Age the claim beyond the timeout → reclaimable by another worker.
    // Age the LEASE beyond its expiry → reclaimable by another worker. The
    // fenced claim authorizes writes by `leaseUntil`, not by `claimedAt`.
    await StorageServingIncident.updateOne(
      { _id: incident._id },
      {
        $set: {
          claimedAt: new Date(Date.now() - RECONCILE_CLAIM_TIMEOUT_MS - 60_000),
          leaseUntil: new Date(Date.now() - 60_000),
        },
      }
    );
    expect(await claimIncident(incident._id, "worker-2")).toBe(true);
    const afterReclaim = (await StorageServingIncident.findById(
      incident._id
    ).lean()) as IncidentDoc;
    expect(afterReclaim.claimedBy).toBe("worker-2");
    expect(afterReclaim.attemptCount).toBe(2);
    // The fencing authority moved: token swapped AND generation bumped
    // monotonically (a claim never reuses an older attempt's identity).
    expect(afterReclaim.claimGeneration).toBe(2);
    expect(afterReclaim.claimToken).not.toBe(afterFirst.claimToken);
    expect(afterReclaim.leaseUntil).toBeInstanceOf(Date);
    expect((afterReclaim.leaseUntil as Date).getTime()).toBeGreaterThan(Date.now());
  });

  // ── A6 ────────────────────────────────────────────────────────────────────
  it("A6: two concurrent reconcile passes — exactly one owns the claim", async () => {
    const file = await createFile({
      deleteMarkedAt: new Date(),
      deleteMarkActor: { id: ACTOR.id, role: "admin" },
    });
    const incident = await seedIncident("retrying", {
      recordId: file._id,
      key: file.key,
    });
    mocks.getFileObject.mockResolvedValue({ success: false, notFound: true });

    const results = await Promise.all([
      reconcileIncident(incident._id, ACTOR),
      reconcileIncident(incident._id, ACTOR),
    ]);

    const processed = results.filter((result) => result.outcome === "marked_origin_resolved");
    const skipped = results.filter(
      (result) =>
        result.outcome === "skipped_already_claimed" || result.outcome === "skipped_not_claimable"
    );
    expect(processed).toHaveLength(1);
    expect(skipped).toHaveLength(1);

    const stored = (await StorageServingIncident.findById(incident._id).lean()) as IncidentDoc;
    expect(stored.status).toBe("resolved");
    expect(stored.attemptCount).toBe(1);
    expect(stored.claimedAt).toBeNull();
  });

  it("A6b: two concurrent atomic claims on one incident — exactly one wins", async () => {
    const incident = await seedIncident("pending");
    const [first, second] = await Promise.all([
      claimIncident(incident._id, "worker-a"),
      claimIncident(incident._id, "worker-b"),
    ]);

    expect([first, second].filter(Boolean)).toHaveLength(1);

    const stored = (await StorageServingIncident.findById(incident._id).lean()) as IncidentDoc;
    expect(["worker-a", "worker-b"]).toContain(stored.claimedBy);
    expect(stored.attemptCount).toBe(1);
  });
});

