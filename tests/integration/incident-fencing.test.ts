import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import mongoose from "mongoose";
import StorageServingIncident from "@/models/StorageServingIncident";
import {
  RECONCILE_LEASE_MS,
  buildIncidentFenceFilter,
  claimIncident,
  claimIncidentFenced,
  findReconciliableIncidents,
} from "@/lib/storage-incident-reconcile";
import {
  INTEGRATION_ENABLED,
  assertLoopbackOnly,
  bsonTypeOf,
  connectTestDb,
  dropAndDisconnect,
  newTestDatabaseName,
} from "./mongo-harness";

/**
 * MARLOO — Incident lease FENCING, REAL MongoDB (F1–F9).
 *
 * Proves on a real mongod (NOT mocks) that the claim is a write CAPABILITY and
 * not a label:
 *   - a claim stores `claimToken` (string), `claimGeneration` (BSON int) and
 *     `leaseUntil` (BSON date) atomically;
 *   - an ACTIVE lease can never be stolen, and an expired one only via a
 *     monotonic generation bump;
 *   - once the lease lapses, the previous worker is fenced out of EVERY write
 *     — measured with the project's REAL `buildIncidentFenceFilter`, whose
 *     lease comparison runs against `$$NOW` (the MongoDB server clock);
 *   - the final release clears token + lease ATOMICALLY and never resets the
 *     generation, so a resurrected stale worker still cannot write;
 *   - null / corrupt / out-of-range generations are unclaimable (fail-closed);
 *   - concurrent claims have exactly ONE winner.
 *
 * Isolation: own `it_...` database on 127.0.0.1:27018 started by the harness.
 * Without INTEGRATION_MONGO=1 the whole suite is skipped and nothing runs.
 */

const DB_NAME = newTestDatabaseName("incident_fencing");
const COLLECTION = StorageServingIncident.collection.name;

type IncidentDoc = {
  _id: mongoose.Types.ObjectId;
  status?: string;
  claimedAt?: Date | null;
  claimedBy?: string | null;
  claimToken?: string | null;
  claimGeneration?: number | null;
  leaseUntil?: Date | null;
  attemptCount?: number;
  lastErrorCode?: string;
};

let seq = 0;
function uniq(prefix: string): string {
  seq += 1;
  return `${prefix}-${Date.now().toString(36)}-${seq.toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

async function seedIncident(
  status = "pending",
  overrides: Record<string, unknown> = {}
): Promise<IncidentDoc> {
  const tag = uniq(`fence-${status}`);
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

async function reload(id: unknown): Promise<IncidentDoc> {
  return (await StorageServingIncident.findById(id).lean()) as IncidentDoc;
}

/** A fenced worker write, exactly as the reconcile worker performs it. */
async function fencedWrite(
  id: unknown,
  claim: { token: string; generation: number },
  set: Record<string, unknown>
) {
  return StorageServingIncident.updateOne(buildIncidentFenceFilter(id, claim), {
    $set: set,
  });
}

const describeDb = describe.skipIf(!INTEGRATION_ENABLED);

describeDb("Incident lease fencing — real MongoDB", () => {
  beforeAll(async () => {
    await connectTestDb(DB_NAME);
    assertLoopbackOnly();
    await StorageServingIncident.init();
  }, 180_000);

  afterEach(async () => {
    await StorageServingIncident.deleteMany({});
  });

  afterAll(async () => {
    await dropAndDisconnect();
  });

  // ── F1 ───────────────────────────────────────────────────────────────────
  it("F1: a claim persists token/generation/lease with REAL BSON types", async () => {
    const incident = await seedIncident("pending");
    const claim = await claimIncidentFenced(incident._id, "worker-1", "tok-1");

    expect(claim.ok).toBe(true);
    expect(claim.generation).toBe(1);

    const stored = await reload(incident._id);
    expect(stored.status).toBe("retrying");
    expect(stored.claimToken).toBe("tok-1");
    expect(stored.claimGeneration).toBe(1);
    expect(stored.claimedBy).toBe("worker-1");
    expect(stored.attemptCount).toBe(1);
    expect(stored.leaseUntil).toBeInstanceOf(Date);
    expect((stored.leaseUntil as Date).getTime()).toBeGreaterThan(Date.now());

    // Server-side types: the generation MUST be an int32 (the `$inc` bound and
    // every generation filter depend on it), the lease a real date.
    const filter = { _id: incident._id };
    expect(await bsonTypeOf(COLLECTION, filter, "claimGeneration")).toBe("int");
    expect(await bsonTypeOf(COLLECTION, filter, "leaseUntil")).toBe("date");
    expect(await bsonTypeOf(COLLECTION, filter, "claimToken")).toBe("string");
  });

  // ── F2 ───────────────────────────────────────────────────────────────────
  it("F2: an ACTIVE lease can never be stolen (no token/generation change)", async () => {
    const incident = await seedIncident("pending");
    expect((await claimIncidentFenced(incident._id, "worker-1", "tok-1")).ok).toBe(true);

    const second = await claimIncidentFenced(incident._id, "worker-2", "tok-2");
    expect(second.ok).toBe(false);
    expect(second.reason).toBe("not_claimable");

    const stored = await reload(incident._id);
    expect(stored.claimToken).toBe("tok-1");
    expect(stored.claimGeneration).toBe(1);
    expect(stored.claimedBy).toBe("worker-1");
    expect(stored.attemptCount).toBe(1);
  });

  // ── F3 ───────────────────────────────────────────────────────────────────
  it("F3: after the lease expires the OLD worker is fenced out — BEFORE anyone reclaims", async () => {
    const incident = await seedIncident("pending");
    const first = await claimIncidentFenced(incident._id, "worker-1", "tok-1");
    expect(first.ok).toBe(true);
    const claim = { token: "tok-1", generation: first.generation as number };

    // While the lease is valid the same write is authorized.
    const whileValid = await fencedWrite(incident._id, claim, { lastErrorCode: "ok-1" });
    expect(whileValid.matchedCount).toBe(1);

    // Expire the lease (simulating elapsed time — no reclaim happens here).
    await StorageServingIncident.collection.updateOne(
      { _id: incident._id },
      { $set: { leaseUntil: new Date(Date.now() - 60_000) } }
    );

    // Same token, same generation, ACTIVE status — still refused: `$expr`
    // compares leaseUntil to the SERVER clock ($$NOW) inside the update.
    const refused = await fencedWrite(incident._id, claim, { lastErrorCode: "stale-write" });
    expect(refused.matchedCount).toBe(0);

    const after = await reload(incident._id);
    expect(after.status).toBe("retrying"); // untouched by the fenced-out worker
    expect(after.lastErrorCode).toBe("ok-1");
  });

  // ── F4 ───────────────────────────────────────────────────────────────────
  it("F4: reclaim bumps the generation; the previous worker stays fenced out", async () => {
    const incident = await seedIncident("pending");
    const first = await claimIncidentFenced(incident._id, "worker-1", "tok-1");
    await StorageServingIncident.collection.updateOne(
      { _id: incident._id },
      { $set: { leaseUntil: new Date(Date.now() - 60_000) } }
    );

    const second = await claimIncidentFenced(incident._id, "worker-2", "tok-2");
    expect(second.ok).toBe(true);
    expect(second.generation).toBe(2);

    const oldClaim = { token: "tok-1", generation: first.generation as number };
    const staleWrite = await fencedWrite(incident._id, oldClaim, { lastErrorCode: "old" });
    expect(staleWrite.matchedCount).toBe(0);

    const newClaim = { token: "tok-2", generation: second.generation as number };
    const freshWrite = await fencedWrite(incident._id, newClaim, { lastErrorCode: "new" });
    expect(freshWrite.matchedCount).toBe(1);
    expect((await reload(incident._id)).lastErrorCode).toBe("new");
  });

  // ── F5 ───────────────────────────────────────────────────────────────────
  it("F5: the final release clears token+lease atomically and NEVER resets the generation", async () => {
    const incident = await seedIncident("pending");
    const claim = await claimIncidentFenced(incident._id, "worker-1", "tok-1");

    const release = await fencedWrite(
      incident._id,
      { token: "tok-1", generation: claim.generation as number },
      { status: "outcome_unknown", claimToken: null, leaseUntil: null, claimedAt: null, claimedBy: null }
    );
    expect(release.matchedCount).toBe(1);

    const released = await reload(incident._id);
    expect(released.claimToken).toBeNull();
    expect(released.leaseUntil).toBeNull();
    expect(released.claimGeneration).toBe(1); // NEVER reset
    expect(released.status).toBe("outcome_unknown");

    // The released row is claimable again — with a FRESH generation.
    const reclaim = await claimIncidentFenced(incident._id, "worker-2", "tok-2");
    expect(reclaim.ok).toBe(true);
    expect(reclaim.generation).toBe(2);

    // A resurrected stale worker (old token, old generation) still cannot write.
    expect(
      (await fencedWrite(incident._id, { token: "tok-1", generation: 1 }, { lastErrorCode: "zombie" }))
        .matchedCount
    ).toBe(0);
  });

  // ── F6 ───────────────────────────────────────────────────────────────────
  it("F6: null / corrupt / out-of-range generations are unclaimable (fail-closed)", async () => {
    // Corrupt rows are written with the RAW driver so they bypass Mongoose
    // casting/validation — exactly what a bad migration or legacy write leaves
    // behind. The claim path must still refuse them.
    async function seedCorrupt(
      generation: unknown,
      lease: Date | null,
      token: string | null
    ): Promise<IncidentDoc> {
      const doc = await seedIncident("pending");
      await StorageServingIncident.collection.updateOne(
        { _id: doc._id },
        { $set: { claimGeneration: generation, leaseUntil: lease, claimToken: token } }
      );
      return doc;
    }

    // (a) explicit null generation
    const nullGen = await seedCorrupt(null, null, null);
    // (b) fractional double
    const fractional = await seedCorrupt(1.5, null, null);
    // (c) negative
    const negative = await seedCorrupt(-1, null, null);
    // (d) string-typed generation
    const stringy = await seedCorrupt("1", null, null);
    // (e) expired lease whose generation is corrupt
    const expiredCorrupt = await seedCorrupt(2.75, new Date(Date.now() - 60_000), "old-token");

    for (const doc of [nullGen, fractional, negative, stringy, expiredCorrupt]) {
      expect((await claimIncidentFenced(doc._id, "w", "tok")).ok).toBe(false);
    }

    // None of them were mutated by the refused claims.
    for (const id of [nullGen._id, fractional._id, negative._id, stringy._id, expiredCorrupt._id]) {
      const doc = await reload(id);
      expect(doc.status).toBe("pending");
      expect(doc.claimToken ?? null).not.toBe("tok");
      expect(doc.attemptCount).toBe(0);
    }
  });

  // ── F7 ───────────────────────────────────────────────────────────────────
  it("F7: two concurrent claims — exactly ONE winner, generation 1, attemptCount 1", async () => {
    const incident = await seedIncident("pending");
    const [a, b] = await Promise.all([
      claimIncidentFenced(incident._id, "worker-a", "tok-a"),
      claimIncidentFenced(incident._id, "worker-b", "tok-b"),
    ]);

    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    const stored = await reload(incident._id);
    expect(stored.claimGeneration).toBe(1);
    expect(stored.attemptCount).toBe(1);
    expect(["tok-a", "tok-b"]).toContain(stored.claimToken);
  });

  // ── F8 ───────────────────────────────────────────────────────────────────
  it("F8: a legacy row (no fencing fields) is claimable once and starts at generation 1", async () => {
    const incident = await seedIncident("pending");
    // Simulate a row written before fencing existed.
    await StorageServingIncident.collection.updateOne(
      { _id: incident._id },
      { $unset: { claimToken: "", claimGeneration: "", leaseUntil: "" } }
    );
    expect(await bsonTypeOf(COLLECTION, { _id: incident._id }, "claimGeneration")).toBe("missing");

    const claim = await claimIncidentFenced(incident._id, "worker-1", "tok-1");
    expect(claim.ok).toBe(true);
    expect(claim.generation).toBe(1);
    expect((await reload(incident._id)).claimGeneration).toBe(1);
  });

  // ── F9 ───────────────────────────────────────────────────────────────────
  it("F9: a FRESH legacy claimedAt window is honoured; a stale one is adoptable", async () => {
    const fresh = await seedIncident("pending", {
      claimedAt: new Date(),
      claimedBy: "legacy-worker",
    });
    await StorageServingIncident.collection.updateOne(
      { _id: fresh._id },
      { $unset: { claimToken: "", claimGeneration: "", leaseUntil: "" } }
    );
    expect((await claimIncidentFenced(fresh._id, "worker-new", "tok-n")).ok).toBe(false);
    expect((await reload(fresh._id)).claimedBy).toBe("legacy-worker");

    const stale = await seedIncident("pending", {
      claimedAt: new Date(Date.now() - 30 * 60 * 1000),
      claimedBy: "legacy-worker",
    });
    await StorageServingIncident.collection.updateOne(
      { _id: stale._id },
      { $unset: { claimToken: "", claimGeneration: "", leaseUntil: "" } }
    );
    const adopted = await claimIncidentFenced(stale._id, "worker-new", "tok-n");
    expect(adopted.ok).toBe(true);
    expect(adopted.generation).toBe(1);
  });

  // ── F10 ──────────────────────────────────────────────────────────────────
  it("F10: the boolean wrapper still works and its lease lasts RECONCILE_LEASE_MS", async () => {
    const incident = await seedIncident("pending");
    expect(await claimIncident(incident._id, "worker-1")).toBe(true);
    expect(await claimIncident(incident._id, "worker-2")).toBe(false);

    const stored = await reload(incident._id);
    const remaining = (stored.leaseUntil as Date).getTime() - Date.now();
    expect(remaining).toBeGreaterThan(RECONCILE_LEASE_MS - 60_000);
    expect(remaining).toBeLessThanOrEqual(RECONCILE_LEASE_MS);

    // Discovery keeps honouring the fresh claim (no double processing).
    const ids = new Set(
      ((await findReconciliableIncidents(200)) as IncidentDoc[]).map((row) => String(row._id))
    );
    expect(ids.has(String(incident._id))).toBe(false);
  });
});
