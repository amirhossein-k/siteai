import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

/**
 * MARLOO — Completion Guard (P2-5) + BSON type fidelity, REAL MongoDB.
 *
 * These assertions are impossible with the unit-test in-memory store:
 *   - the REAL BSON type of `fileClaimGeneration` / `leaseUntil` / `fileClaimedAt`
 *     (server-side `$type`), because every claim/reclaim/complete/renew/release
 *     filter depends on `$type: "int"` / `$type: "date"` matching;
 *   - real single-document atomicity for the completion guard and concurrency.
 *
 * No Storage/S3 dependency exists in this module graph, so nothing external is
 * contacted. Isolation: own `it_...` database on 127.0.0.1:27018.
 */

import File from "@/models/File";
import {
  claimFileForNewCycle,
  completeFileCycle,
  markFileWithOutbox,
  reclaimFileLease,
  recordOutboxIncidentStatus,
} from "@/lib/file-ownership";
import {
  INTEGRATION_ENABLED,
  assertLoopbackOnly,
  bsonTypeOf,
  connectTestDb,
  countByBsonType,
  dropAndDisconnect,
  newTestDatabaseName,
  rawBsonCtorName,
  rawDoc,
} from "./mongo-harness";

const DB_NAME = newTestDatabaseName("completion_guard");
const FILE_COLLECTION = File.collection.name;
const ACTOR = { id: "admin-integration", role: "admin" as const };

type FileDoc = {
  fileClaimToken?: string | null;
  fileClaimGeneration?: number | null;
  leaseUntil?: Date | null;
  fileClaimedAt?: Date | null;
  deleteMarkedAt?: Date | null;
  markOutbox?: {
    operationId: string;
    generation: number;
    incidentStatus: string;
    cycleComplete: boolean;
    resolvedAt: Date | null;
  } | null;
};

let seq = 0;
function uniq(prefix: string): string {
  seq += 1;
  return `${prefix}-${Date.now().toString(36)}-${seq.toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

async function createFile() {
  return File.create({
    url: `https://example.invalid/${uniq("obj")}.jpg`,
    key: `public/images/2026/12/${uniq("file")}.jpg`,
    name: "integration.jpg",
    size: 1234,
    mimeType: "image/jpeg",
    category: "image",
    purpose: "product-image",
    namespace: "public/images",
  });
}

async function readFile(id: unknown): Promise<FileDoc> {
  return (await File.findById(id).lean()) as FileDoc;
}

/** Claim a new cycle, then mark it with an outbox (status starts "pending"). */
async function claimAndMark() {
  const file = await createFile();
  const token = `filecycle:${uniq("tok")}`;
  const claimed = await claimFileForNewCycle(file._id, token);
  expect(claimed.ok).toBe(true);
  const generation = claimed.generation as number;
  const operationId = uniq("op");
  const marked = await markFileWithOutbox(file._id, token, generation, ACTOR, operationId);
  expect(marked.outcome).toBe("marked");
  return { file, token, generation, operationId };
}

const describeDb = describe.skipIf(!INTEGRATION_ENABLED);

describeDb("Completion Guard — real MongoDB", () => {
  beforeAll(async () => {
    await connectTestDb(DB_NAME);
    assertLoopbackOnly();
    await File.init();
  }, 180_000);

  afterEach(async () => {
    await File.deleteMany({});
  });

  afterAll(async () => {
    await dropAndDisconnect();
  });

  // ── B6 (highest priority): REAL BSON types ────────────────────────────────
  describe("B6: BSON type fidelity for the ownership filters", () => {
    it("B6a: a fresh claim stores generation as BSON int, leaseUntil/claimedAt as BSON date", async () => {
      const file = await createFile();
      const claimed = await claimFileForNewCycle(file._id, "tok-b6a");
      expect(claimed.ok).toBe(true);
      expect(claimed.generation).toBe(1);

      const filter = { _id: file._id };
      expect(await bsonTypeOf(FILE_COLLECTION, filter, "fileClaimGeneration")).toBe("int");
      expect(await bsonTypeOf(FILE_COLLECTION, filter, "leaseUntil")).toBe("date");
      expect(await bsonTypeOf(FILE_COLLECTION, filter, "fileClaimedAt")).toBe("date");

      // Raw (non-promoted) BSON constructors straight from the driver.
      const raw = await rawDoc(FILE_COLLECTION, filter);
      expect(rawBsonCtorName(raw?.fileClaimGeneration)).toBe("Int32");
      expect(rawBsonCtorName(raw?.leaseUntil)).toBe("Date");

      // The EXACT production predicate shape must match on the real server.
      expect(
        await File.countDocuments({ _id: file._id, fileClaimGeneration: { $type: "int" } })
      ).toBe(1);
      expect(
        await File.countDocuments({
          _id: file._id,
          leaseUntil: { $exists: true, $ne: null, $type: "date", $gt: new Date() },
        })
      ).toBe(1);
      expect(await countByBsonType(FILE_COLLECTION, filter, "fileClaimGeneration", "int")).toBe(1);
      expect(await countByBsonType(FILE_COLLECTION, filter, "fileClaimGeneration", "double")).toBe(
        0
      );
    });

    it("B6b: '$inc' keeps generation BSON int and stays monotonic across a reclaim", async () => {
      const file = await createFile();
      const first = await claimFileForNewCycle(file._id, "tok-b6b-1");
      expect(first.generation).toBe(1);

      // Expire the lease, then reclaim (another $inc).
      await File.updateOne(
        { _id: file._id },
        { $set: { leaseUntil: new Date(Date.now() - 60_000) } }
      );
      const reclaimed = await reclaimFileLease(file._id, "tok-b6b-2");
      expect(reclaimed.ok).toBe(true);
      expect(reclaimed.generation).toBe(2);

      expect(await bsonTypeOf(FILE_COLLECTION, { _id: file._id }, "fileClaimGeneration")).toBe(
        "int"
      );
      const raw = await rawDoc(FILE_COLLECTION, { _id: file._id });
      expect(rawBsonCtorName(raw?.fileClaimGeneration)).toBe("Int32");
      // The production reclaim filter itself matched (this line would be the
      // failure point if the driver had stored a double).
      expect(
        await File.countDocuments({
          _id: file._id,
          fileClaimGeneration: {
            $exists: true,
            $ne: null,
            $type: "int",
            $gte: 0,
            $lt: 2147483647,
          },
        })
      ).toBe(1);
    });
  });

  // ── B1: pending must not complete ─────────────────────────────────────────
  it("B1: completion with 'pending' is refused and claim/lease/generation are preserved", async () => {
    const { file, token, generation, operationId } = await claimAndMark();
    const before = await readFile(file._id);
    expect(before.markOutbox?.incidentStatus).toBe("pending");
    expect(before.markOutbox?.cycleComplete).toBe(false);

    const completed = await completeFileCycle(file._id, token, generation, operationId);
    expect(completed).toBe(false);

    const after = await readFile(file._id);
    expect(after.fileClaimToken).toBe(token);
    expect(after.fileClaimGeneration).toBe(generation);
    expect(after.leaseUntil?.getTime()).toBe(before.leaseUntil?.getTime());
    expect(after.fileClaimedAt?.getTime()).toBe(before.fileClaimedAt?.getTime());
    expect(after.markOutbox?.cycleComplete).toBe(false);
    expect(after.markOutbox?.resolvedAt).toBeNull();
    expect(after.deleteMarkedAt).toBeInstanceOf(Date);
  });

  // ── B2: pushed completes ──────────────────────────────────────────────────
  it("B2: completion with 'pushed' succeeds and releases the claim (generation preserved)", async () => {
    const { file, token, generation, operationId } = await claimAndMark();
    expect(await recordOutboxIncidentStatus(file._id, token, generation, operationId, "pushed")).toBe(
      true
    );

    const completed = await completeFileCycle(file._id, token, generation, operationId);
    expect(completed).toBe(true);

    const after = await readFile(file._id);
    expect(after.markOutbox?.incidentStatus).toBe("pushed");
    expect(after.markOutbox?.cycleComplete).toBe(true);
    expect(after.markOutbox?.resolvedAt).toBeInstanceOf(Date);
    expect(after.fileClaimToken ?? null).toBeNull();
    expect(after.leaseUntil ?? null).toBeNull();
    expect(after.fileClaimedAt ?? null).toBeNull();
    expect(after.fileClaimGeneration).toBe(generation);
    expect(await bsonTypeOf(FILE_COLLECTION, { _id: file._id }, "fileClaimGeneration")).toBe("int");
  });

  // ── B3: skipped completes ─────────────────────────────────────────────────
  it("B3: completion with 'skipped' succeeds (delivery not confirmed is still terminal)", async () => {
    const { file, token, generation, operationId } = await claimAndMark();
    expect(
      await recordOutboxIncidentStatus(file._id, token, generation, operationId, "skipped")
    ).toBe(true);

    expect(await completeFileCycle(file._id, token, generation, operationId)).toBe(true);

    const after = await readFile(file._id);
    expect(after.markOutbox?.incidentStatus).toBe("skipped");
    expect(after.markOutbox?.cycleComplete).toBe(true);
    expect(after.fileClaimToken ?? null).toBeNull();
    expect(after.fileClaimGeneration).toBe(generation);
  });

  // ── B4: failed must not complete ──────────────────────────────────────────
  it("B4: completion with 'failed' is refused and the claim is preserved", async () => {
    const { file, token, generation, operationId } = await claimAndMark();
    expect(
      await recordOutboxIncidentStatus(file._id, token, generation, operationId, "failed")
    ).toBe(true);

    expect(await completeFileCycle(file._id, token, generation, operationId)).toBe(false);

    const after = await readFile(file._id);
    expect(after.markOutbox?.incidentStatus).toBe("failed");
    expect(after.markOutbox?.cycleComplete).toBe(false);
    expect(after.fileClaimToken).toBe(token);
    expect(after.fileClaimGeneration).toBe(generation);
    expect(after.leaseUntil).toBeInstanceOf(Date);
  });

  // ── B5: fencing ───────────────────────────────────────────────────────────
  it("B5: wrong token, wrong generation, wrong operationId or an expired lease refuse completion", async () => {
    const { file, token, generation, operationId } = await claimAndMark();
    expect(
      await recordOutboxIncidentStatus(file._id, token, generation, operationId, "pushed")
    ).toBe(true);

    expect(await completeFileCycle(file._id, "wrong-token", generation, operationId)).toBe(false);
    expect(await completeFileCycle(file._id, token, generation + 1, operationId)).toBe(false);
    expect(await completeFileCycle(file._id, token, generation, "wrong-op")).toBe(false);

    // Expired lease: a still-valid lease is required by the SAME filter.
    await File.updateOne(
      { _id: file._id },
      { $set: { leaseUntil: new Date(Date.now() - 1_000) } }
    );
    expect(await completeFileCycle(file._id, token, generation, operationId)).toBe(false);

    const after = await readFile(file._id);
    expect(after.markOutbox?.cycleComplete).toBe(false);
    expect(after.fileClaimToken).toBe(token);
    expect(after.fileClaimGeneration).toBe(generation);
  });

  // ── B8: concurrency ───────────────────────────────────────────────────────
  it("B8a: two concurrent completions — exactly one succeeds", async () => {
    const { file, token, generation, operationId } = await claimAndMark();
    expect(
      await recordOutboxIncidentStatus(file._id, token, generation, operationId, "pushed")
    ).toBe(true);

    const results = await Promise.all([
      completeFileCycle(file._id, token, generation, operationId),
      completeFileCycle(file._id, token, generation, operationId),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);

    const after = await readFile(file._id);
    expect(after.markOutbox?.cycleComplete).toBe(true);
    expect(after.fileClaimGeneration).toBe(generation);
  });

  it("B8b: completion racing a reclaim — only the reclaim (expired lease) succeeds", async () => {
    const { file, token, generation, operationId } = await claimAndMark();
    expect(
      await recordOutboxIncidentStatus(file._id, token, generation, operationId, "pushed")
    ).toBe(true);

    // Expire the lease so reclaim is eligible while completion is not.
    await File.updateOne(
      { _id: file._id },
      { $set: { leaseUntil: new Date(Date.now() - 5_000) } }
    );

    const [completed, reclaimed] = await Promise.all([
      completeFileCycle(file._id, token, generation, operationId),
      reclaimFileLease(file._id, "tok-racer"),
    ]);

    expect(completed).toBe(false);
    expect(reclaimed.ok).toBe(true);
    expect(reclaimed.generation).toBe(generation + 1);

    const after = await readFile(file._id);
    expect(after.fileClaimToken).toBe("tok-racer");
    expect(after.fileClaimGeneration).toBe(generation + 1);
    expect(after.markOutbox?.cycleComplete).toBe(false);
    expect(after.markOutbox?.incidentStatus).toBe("pushed");
    expect(await bsonTypeOf(FILE_COLLECTION, { _id: file._id }, "fileClaimGeneration")).toBe("int");
  });
});
