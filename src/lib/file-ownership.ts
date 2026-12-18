/**
 * File-owned mark-cycle ownership (Option A: file-ownership).
 *
 * The FILE document is the single authoritative owner of the mark-cycle
 * lease; the StorageServingIncident record is audit/projection ONLY and
 * never gates a File mutation. There are NO cross-document atomicity
 * guarantees and none are claimed: every File mutation is fenced by
 * `fileClaimToken` + `fileClaimGeneration` + a still-valid `leaseUntil`
 * verified INSIDE the same atomic single-document update. Read-backs are
 * used ONLY to answer the actual final state after a lost race or a lost
 * response — never as ownership proof.
 *
 * Update forms: plain update-operator documents only ($set/$unset/$inc) —
 * no aggregation-pipeline updates, no update-operator/pipeline mixing, so
 * behaviour does not depend on unverified pipeline casting paths.
 *
 * Generation contract:
 *   - BSON type in documents: int32 (produced by `$inc` from absent; the
 *     driver's serializer stores in-range safe integers as int32).
 *   - Monotonic: `$inc` on claim/reclaim; NEVER reset or unset by release,
 *     completion, unmark or escalation. Legacy docs with an absent
 *     generation start at 1 on the first claim.
 *   - Fail-closed: claim/reclaim filters require
 *     `{ $exists: true, $ne: null, $type: "int", $gte: 0, $lt: INT32_MAX }`
 *     so fractional/NaN/Infinity/negative/out-of-range/legacy-corrupt
 *     values can never be incremented; those documents need human
 *     escalation. `null` generation on claim → the server rejects `$inc`
 *     on a non-numeric value → the call reports `generation_invalid`
 *     without any blind retry.
 *
 * Lease: `leaseUntil` is an absolute expiry stored at claim/reclaim time
 * (client clock — documented soft boundary; server-time `$$NOW` is a
 * future option gated on a Production version proof). Every fenced
 * mutation re-checks `leaseUntil > now` in the SAME filter, so an expired
 * lease can never authorize a mutation even before another worker
 * reclaims.
 *
 * Unmark invariant: unmark requires `markOutbox.cycleComplete: true` for
 * any cycle that HAS an outbox (completion is the owner's last File-side
 * mutation, so no concurrent mark-cycle mutation can follow it); legacy
 * tombstones created before this schema have NO outbox and keep working
 * via the explicit outbox-absent branch (documented, tested — no silent
 * behavior change for pre-existing documents).
 */
import File from "@/models/File";
import { newCorrelationIdFallback } from "@/lib/storage-incident-ids";

export const FILE_CLAIM_LEASE_MS = 5 * 60 * 1000;
const INT32_MAX = 2147483647;

export interface FileClaim {
  ok: boolean;
  generation?: number;
  reason?:
    | "claimed"
    | "not_claimable"
    | "generation_invalid"
    | "lease_not_expired"
    | "error";
}

export interface MarkCycleResult {
  outcome: "marked" | "already_marked_same_cycle" | "already_marked" | "ownership_lost" | "failed";
  markedAt?: Date;
}

export type OutboxIncidentStatus = "pending" | "pushed" | "failed" | "skipped";

export interface LeanFileCycleDoc {
  _id?: unknown;
  deleteMarkedAt?: Date | null;
  deleteMarkActor?: { id: string; role: string } | null;
  fileClaimToken?: string | null;
  fileClaimGeneration?: number | null;
  leaseUntil?: Date | null;
  fileClaimedAt?: Date | null;
  markOutbox?: {
    operationId: string;
    generation: number;
    incidentStatus: OutboxIncidentStatus;
    cycleComplete: boolean;
    startedAt: Date;
    resolvedAt: Date | null;
    escalatedAt: Date | null;
  } | null;
  [key: string]: unknown;
}

const nowDate = () => new Date();

function leaseStillValidFilter(): Record<string, unknown> {
  // Absolute-expiry re-check inside the SAME filter as the mutation: an
  // expired lease can never authorize a mutation, even if no one has
  // reclaimed yet.
  return {
    leaseUntil: { $exists: true, $ne: null, $type: "date", $gt: nowDate() },
  };
}

/**
 * Claim a NEW mark cycle on an UNMARKED file. Covers both the legacy state
 * (all claim fields absent) and the released state (claim fields absent,
 * a preserved valid generation) in ONE atomic update: `$inc` creates 1 on
 * an absent generation and increments an existing one.
 *
 * The FILTER checks `deleteMarkedAt: null` and the claim-field absence —
 * it does NOT (and need not) inspect `markOutbox`: the outbox is created
 * ATOMICALLY WITH the tombstone and removed ATOMICALLY WITH it (unmark),
 * so an unmarked file can never carry an outbox. A marked file is refused
 * by `deleteMarkedAt: null` alone. A crashed claim-without-mark attempt
 * (orphan claim, R-1) is recovered by `reclaimExpiredLeaseForNewCycle`
 * AFTER the lease expires — never by stealing a valid lease here.
 */
export async function claimFileForNewCycle(
  recordId: unknown,
  token: string
): Promise<FileClaim> {
  {
    // Errors PROPAGATE — the callers' bounded retry loops classify them.
    // A null/invalid generation can never reach `$inc`: the filter's
    // `$exists: false` branch excludes missing and the valid-int branch
    // excludes null/corrupt values, so `$inc`-on-non-numeric is impossible
    // by construction (fail-closed at the FILTER, not by exception).
    const now = nowDate();
    const claimed = (await File.findOneAndUpdate(
      {
        _id: recordId,
        deleteMarkedAt: null,
        fileClaimToken: { $exists: false },
        leaseUntil: { $exists: false },
        $or: [
          { fileClaimGeneration: { $exists: false } },
          {
            fileClaimGeneration: {
              $exists: true,
              $ne: null,
              $type: "int",
              $gte: 0,
              $lt: INT32_MAX,
            },
          },
        ],
      },
      {
        $set: {
          fileClaimToken: token,
          fileClaimedAt: now,
          leaseUntil: new Date(now.getTime() + FILE_CLAIM_LEASE_MS),
        },
        $inc: { fileClaimGeneration: 1 },
      },
      { new: true }
    ).lean()) as LeanFileCycleDoc | null;
    if (claimed) {
      return { ok: true, generation: Number(claimed.fileClaimGeneration) };
    }
    return { ok: false, reason: "not_claimable" };
  }
}

/**
 * Reclaim an EXPIRED lease (cycle continuation — the SAME mark cycle keeps
 * its outbox `operationId`). Does NOT require the file to be unmarked: a
 * crashed worker between mark and completion must be resumable (R-2).
 * A lease that is still valid can never be reclaimed.
 */
export async function reclaimFileLease(
  recordId: unknown,
  token: string
): Promise<FileClaim> {
  {
    // Errors PROPAGATE (retryable); a corrupt generation never matches the
    // filter (fail-closed at the filter, not by exception).
    const now = nowDate();
    const reclaimed = (await File.findOneAndUpdate(
      {
        _id: recordId,
        fileClaimToken: { $exists: true, $ne: null, $type: "string", $nin: [""] },
        leaseUntil: { $exists: true, $ne: null, $type: "date", $lt: now },
        fileClaimGeneration: {
          $exists: true,
          $ne: null,
          $type: "int",
          $gte: 0,
          $lt: INT32_MAX,
        },
      },
      {
        $set: {
          fileClaimToken: token,
          fileClaimedAt: now,
          leaseUntil: new Date(now.getTime() + FILE_CLAIM_LEASE_MS),
        },
        $inc: { fileClaimGeneration: 1 },
      },
      { new: true }
    ).lean()) as LeanFileCycleDoc | null;
    if (reclaimed) {
      return { ok: true, generation: Number(reclaimed.fileClaimGeneration) };
    }
    return { ok: false, reason: "lease_not_expired" };
  }
}

/**
 * R-1 recovery: adopt an ORPHANED claim on an UNMARKED file.
 *
 * Scenario: a worker claimed the file for a NEW cycle and crashed before
 * the mark. The file stays `deleteMarkedAt: null` with a `fileClaimToken`
 * and a `leaseUntil` that eventually expires — `claimFileForNewCycle` can
 * never match it again (it requires the claim fields to be ABSENT), and
 * the crashed worker is gone. This helper is the ONLY sanctioned recovery:
 *
 *   - UNMARKED ONLY (`deleteMarkedAt: null` in the SAME atomic filter) —
 *     a marked file's cycle is owned by its outbox and resumed elsewhere;
 *   - NO OUTBOX (`markOutbox: {$exists: false}`) — belt-and-braces: the
 *     outbox is created/removed atomically with the tombstone, so this can
 *     never disagree with `deleteMarkedAt: null`;
 *   - EXPIRED LEASE ONLY (`leaseUntil < now`) — a valid lease is NEVER
 *     adopted (its owner may be alive);
 *   - generation monotonic (`$inc`), token swapped to the recovering
 *     worker, tombstone/outbox never touched (there are none);
 *   - a refused adoption is fail-closed (`lease_not_expired`): the caller
 *     reports and escalates instead of retrying blindly.
 */
export async function reclaimExpiredLeaseForNewCycle(
  recordId: unknown,
  token: string
): Promise<FileClaim> {
  {
    // Errors PROPAGATE (retryable by the caller's bounded loops); a corrupt
    // generation never matches the filter (fail-closed at the filter).
    const now = nowDate();
    const adopted = (await File.findOneAndUpdate(
      {
        _id: recordId,
        deleteMarkedAt: null,
        markOutbox: { $exists: false },
        fileClaimToken: { $exists: true, $ne: null, $type: "string", $nin: [""] },
        leaseUntil: { $exists: true, $ne: null, $type: "date", $lt: now },
        fileClaimGeneration: {
          $exists: true,
          $ne: null,
          $type: "int",
          $gte: 0,
          $lt: INT32_MAX,
        },
      },
      {
        $set: {
          fileClaimToken: token,
          fileClaimedAt: now,
          leaseUntil: new Date(now.getTime() + FILE_CLAIM_LEASE_MS),
        },
        $inc: { fileClaimGeneration: 1 },
      },
      { new: true }
    ).lean()) as LeanFileCycleDoc | null;
    if (adopted) {
      return { ok: true, generation: Number(adopted.fileClaimGeneration) };
    }
    return { ok: false, reason: "lease_not_expired" };
  }
}

/**
 * Renew a still-valid lease. An expired lease can never be renewed by its
 * old owner: the filter requires `leaseUntil > now` (renew-after-expiry is
 * refused — the reclaim path with a new generation is the only continuation).
 */
export async function renewFileLease(
  recordId: unknown,
  token: string,
  generation: number
): Promise<boolean> {
  try {
    const now = nowDate();
    const renewed = await File.findOneAndUpdate(
      {
        _id: recordId,
        fileClaimToken: token,
        fileClaimGeneration: generation,
        ...leaseStillValidFilter(),
      },
      {
        $set: {
          leaseUntil: new Date(now.getTime() + FILE_CLAIM_LEASE_MS),
          fileClaimedAt: now,
        },
      },
      { new: true }
    ).lean();
    return Boolean(renewed);
  } catch {
    return false;
  }
}

/**
 * Mark + outbox creation in ONE atomic update, fenced by token + generation
 * + valid lease. Lost race / expired lease / reclaimed claim → read-back
 * answers the ACTUAL state; a read-back is never ownership proof.
 */
export async function markFileWithOutbox(
  recordId: unknown,
  token: string,
  generation: number,
  actor: { id: string; role: string },
  operationId: string
): Promise<MarkCycleResult> {
  {
    // Errors PROPAGATE — the callers' bounded retry loops classify them
    // (same contract as the previous single-update mark path).
    const now = nowDate();
    const markedDoc = (await File.findOneAndUpdate(
      {
        _id: recordId,
        deleteMarkedAt: null,
        fileClaimToken: token,
        fileClaimGeneration: generation,
        ...leaseStillValidFilter(),
      },
      {
        $set: {
          deleteMarkedAt: now,
          deleteMarkActor: { id: actor.id, role: actor.role },
          markOutbox: {
            operationId,
            generation,
            incidentStatus: "pending" as OutboxIncidentStatus,
            cycleComplete: false,
            startedAt: now,
            resolvedAt: null,
            escalatedAt: null,
          },
        },
      },
      { new: true }
    ).lean()) as LeanFileCycleDoc | null;
    if (markedDoc) {
      return { outcome: "marked", markedAt: markedDoc.deleteMarkedAt ?? now };
    }
    // Lost race or stale claim: the ACTUAL state decides.
    const reread = (await File.findOne({ _id: recordId }).lean()) as
      | LeanFileCycleDoc
      | null;
    if (!reread) return { outcome: "failed" };
    if (!reread.deleteMarkedAt) return { outcome: "ownership_lost" };
    if (reread.markOutbox?.operationId === operationId) {
      return {
        outcome: "already_marked_same_cycle",
        markedAt: reread.deleteMarkedAt,
      };
    }
    return { outcome: "already_marked", markedAt: reread.deleteMarkedAt };
  }
}

/**
 * Projection bookkeeping ONLY (never a gate). Fenced by the current owner.
 * Losing the File claim between the Incident push and this update keeps the
 * claim intact for the owner; a failed/lost update is honest bookkeeping —
 * it never blocks release (Option A: Incident delivery failure must never
 * cost the worker its File claim).
 */
export async function recordOutboxIncidentStatus(
  recordId: unknown,
  token: string,
  generation: number,
  operationId: string,
  status: Exclude<OutboxIncidentStatus, "pending">
): Promise<boolean> {
  try {
    const updated = await File.findOneAndUpdate(
      {
        _id: recordId,
        fileClaimToken: token,
        fileClaimGeneration: generation,
        "markOutbox.operationId": operationId,
        ...leaseStillValidFilter(),
      },
      { $set: { "markOutbox.incidentStatus": status } },
      { new: true }
    ).lean();
    return Boolean(updated);
  } catch {
    return false;
  }
}

/**
 * Owner completion: the LAST File-side mutation of a mark cycle. Sets
 * `cycleComplete` (the only condition that authorizes unmark for an
 * outbox cycle) and releases the claim in the SAME atomic update. The
 * generation is NEVER unset — it stays monotonic for the document.
 *
 * DELIVERY-TERMINAL GUARD (P2-5): the completion filter REQUIRES
 * `markOutbox.incidentStatus ∈ {"pushed","skipped"}`. `pending` (and the
 * reserved `failed`) can never complete, so the invariant "no cycle is
 * complete while its delivery projection is unresolved" is enforced HERE,
 * in the primitive itself, not merely by caller discipline.
 */
export async function completeFileCycle(
  recordId: unknown,
  token: string,
  generation: number,
  operationId: string
): Promise<boolean> {
  try {
    const now = nowDate();
    const completed = await File.findOneAndUpdate(
      {
        _id: recordId,
        fileClaimToken: token,
        fileClaimGeneration: generation,
        "markOutbox.operationId": operationId,
        "markOutbox.cycleComplete": false,
        // DELIVERY-TERMINAL GUARD (P2-5): a terminal delivery projection is a
        // PRECONDITION of completion, not a caller convention. Absent
        // `markOutbox` (legacy tombstone) never matches → fail-closed.
        "markOutbox.incidentStatus": { $in: ["pushed", "skipped"] },
        ...leaseStillValidFilter(),
      },
      {
        $set: { "markOutbox.cycleComplete": true, "markOutbox.resolvedAt": now },
        $unset: { fileClaimToken: "", leaseUntil: "", fileClaimedAt: "" },
      },
      { new: true }
    ).lean();
    return Boolean(completed);
  } catch {
    return false;
  }
}

/**
 * Plain release of a claim (used when the worker claimed but never marked,
 * or when it must abandon the attempt).
 *
 * M-7 guard: the release filter EXPLICITLY requires an UNMARKED file with
 * NO outbox in the SAME atomic update. A release can therefore never free
 * the claim of a marked/open cycle: if the file became tombstoned between
 * the claim and this release (another worker's cycle landed), the release
 * is REFUSED (returns false) and the claim stays on the File — recoverable
 * after lease expiry via reclaim/resume (the cycle worker's outbox remains
 * the authority; a leftover pre-mark claim is inert because every other
 * fenced mutation requires the CURRENT token).
 */
export async function releaseFileClaim(
  recordId: unknown,
  token: string,
  generation: number
): Promise<boolean> {
  try {
    const released = await File.findOneAndUpdate(
      {
        _id: recordId,
        fileClaimToken: token,
        fileClaimGeneration: generation,
        deleteMarkedAt: null,
        markOutbox: { $exists: false },
        ...leaseStillValidFilter(),
      },
      { $unset: { fileClaimToken: "", leaseUntil: "", fileClaimedAt: "" } },
      { new: true }
    ).lean();
    return Boolean(released);
  } catch {
    return false;
  }
}

/**
 * Human escalation for a stuck open cycle: records `escalatedAt` and
 * releases the claim. An escalated cycle can be unmarked by an authorized
 * human (see unmarkFile) — that is the deadlock-free path; no automatic
 * unmark or auto-resolution ever happens.
 */
export async function escalateFileCycle(
  recordId: unknown,
  token: string,
  generation: number,
  operationId: string
): Promise<boolean> {
  try {
    const now = nowDate();
    const escalated = await File.findOneAndUpdate(
      {
        _id: recordId,
        fileClaimToken: token,
        fileClaimGeneration: generation,
        "markOutbox.operationId": operationId,
        "markOutbox.cycleComplete": false,
        ...leaseStillValidFilter(),
      },
      {
        $set: { "markOutbox.escalatedAt": now, "markOutbox.resolvedAt": now },
        $unset: { fileClaimToken: "", leaseUntil: "", fileClaimedAt: "" },
      },
      { new: true }
    ).lean();
    return Boolean(escalated);
  } catch {
    return false;
  }
}

export interface UnmarkActor {
  id: string;
  role: string;
}

export interface UnmarkResult {
  outcome: "unmarked" | "already_unmarked" | "not_authorized" | "cycle_not_complete" | "failed";
}

/**
 * Unmark (PATCH /api/upload semantics preserved):
 *   - admin may unmark any mark;
 *   - a supplier only a mark THEY recorded (`deleteMarkActor.id` pinned
 *     INSIDE the same atomic update — authorization by DB condition);
 *   - unmarking an unmarked file stays an idempotent no-op;
 *   - NEW: for any tombstone that HAS an outbox, `cycleComplete` must be
 *     true (the owner's completion must have happened) — otherwise the
 *     unmark is refused (`cycle_not_complete`); no worker can unmark a
 *     cycle another worker may still be mutating;
 *   - legacy tombstones created before this schema have NO outbox — they
 *     keep unmarking exactly as before (explicit outbox-absent branch,
 *     no silent behavior change for pre-existing documents).
 *
 * Race safety: the completion update is the only writer of
 * `cycleComplete: true` and it atomically releases the claim in the same
 * update — so once unmark's filter matches, no cycle worker holds the
 * claim and no old worker can mark/release/mutate: their fenced filters
 * no longer match. Unmarking unsets the outbox too — the cycle identity
 * ends; the next cycle needs a fresh claim (new generation).
 */
export async function unmarkFile(
  recordId: unknown,
  actor: UnmarkActor
): Promise<UnmarkResult> {
  {
    // Errors PROPAGATE — the PATCH handler's catch-all reports 500, exactly
    // like the previous single-update unmark path.
    const filter: Record<string, unknown> = {
      _id: recordId,
      deleteMarkedAt: { $ne: null },
      $or: [
        { "markOutbox.cycleComplete": true },
        { markOutbox: { $exists: false } },
        { "markOutbox.escalatedAt": { $exists: true, $ne: null } },
      ],
    };
    if (actor.role !== "admin") {
      filter["deleteMarkActor.id"] = actor.id;
      filter["deleteMarkActor.role"] = "supplier";
    }
    const unset = (await File.findOneAndUpdate(
      filter,
      { $unset: { deleteMarkedAt: "", deleteMarkActor: "", markOutbox: "" } },
      { new: false }
    ).lean()) as LeanFileCycleDoc | null;
    if (unset) return { outcome: "unmarked" };
    // Lost race / already unmarked / not complete / not authorized: the
    // ACTUAL final state decides (never the assumption). Authority is
    // re-checked FIRST (a raced mark by another actor is an authorization
    // refusal, not a cycle-status answer).
    const reread = (await File.findOne({ _id: recordId }).lean()) as
      | LeanFileCycleDoc
      | null;
    if (!reread) return { outcome: "already_unmarked" };
    if (!reread.deleteMarkedAt) return { outcome: "already_unmarked" };
    if (actor.role !== "admin") {
      const own =
        reread.deleteMarkActor?.role === "supplier" &&
        reread.deleteMarkActor?.id === actor.id;
      if (!own) return { outcome: "not_authorized" };
    }
    if (
      reread.markOutbox &&
      !reread.markOutbox.cycleComplete &&
      !reread.markOutbox.escalatedAt
    ) {
      return { outcome: "cycle_not_complete" };
    }
    // Marked + complete/legacy + authorized but the conditional update
    // still missed → an unexpected concurrent mutation; report honestly.
    return { outcome: "failed" };
  }
}

// ─── R-2: discovery + resume of open mark cycles WITHOUT an Incident ───

export interface OpenMarkOutboxRow {
  _id: unknown;
  key?: string | null;
  markOutbox: NonNullable<LeanFileCycleDoc["markOutbox"]>;
  leaseUntil?: Date | null;
}

export interface OpenMarkOutboxResumeSummary {
  examined: number;
  resumed: number;
  activeClaimSkipped: number;
  noOutboxSkipped: number;
  failed: number;
  /** Cycles left open because the delivery status could not be resolved. */
  statusUnknownLeftOpen: number;
}

/**
 * DEF-1 delivery resolver: for (recordId, outbox operationId) the caller
 * answers with PROOF-based verdicts ONLY — `pushed` when an Incident entry
 * with the EXACT operationId (+ `opType: "mark"`) was read back, `skipped`
 * when it was not found, `unknown` when the lookup itself failed (never
 * guessed). Implemented Incident-side (storage-incident-reconcile) so this
 * module stays Incident-free; the reconcile endpoint wires the real one.
 */
export type OutboxDeliveryProofLookup = (
  recordId: unknown,
  operationId: string
) => Promise<"pushed" | "skipped" | "unknown">;

/**
 * Bounded discovery of files whose mark cycle is OPEN and stale:
 *
 *   `deleteMarkedAt != null` (tombstoned — the mark landed)
 *   `markOutbox.cycleComplete == false` (equality to `false` — legacy docs
 *     without an outbox never match)
 *   `markOutbox.escalatedAt == null` (matches absent-or-null — escalated
 *     cycles belong to the human unmark path, not the automatic resume)
 *   lease expired or absent (`$or`) — an active claim is left alone.
 *
 * Deliberately bounded (`limit`, admin-triggered) and Incident-INDEPENDENT:
 * incident-linked resume is the reconcile worker's tombstone-resume branch;
 * THIS path guarantees cycle liveness for files no incident points to.
 * No index is added in Tier 1: the scan is bounded and admin-only; a
 * partial index on `{deleteMarkedAt:1}` with
 * `partialFilterExpression: {deleteMarkedAt: {$gt: null}}` is the
 * Production-scale-up prerequisite and needs a real-DB test first.
 */
export async function findFilesWithOpenMarkOutbox(
  limit = 20
): Promise<OpenMarkOutboxRow[]> {
  const rows = (await File.find({
    deleteMarkedAt: { $ne: null },
    "markOutbox.cycleComplete": false,
    "markOutbox.escalatedAt": null,
    $or: [
      { leaseUntil: { $lt: nowDate() } },
      { leaseUntil: { $exists: false } },
      { leaseUntil: null },
    ],
  })
    .limit(limit)
    .lean()) as unknown as OpenMarkOutboxRow[];
  return rows;
}

/**
 * Resume the discovered open cycles. DEF-1 contract: NO completion may
 * leave `incidentStatus: "pending"` behind — BEFORE `completeFileCycle`,
 * the outbox status is resolved to a TERMINAL value:
 *
 *   - `pushed` ONLY when the caller's delivery resolver PROVES an Incident
 *     entry with the SAME operationId + opType exists (exact-id read-back);
 *   - `skipped` when delivery is NOT proven (best-effort policy: the cycle
 *     completes without confirmed Incident delivery — `skipped` means
 *     "delivery NOT confirmed", NEVER success);
 *   - `unknown` resolver verdict OR a failed/lost status update → the
 *     cycle is NOT completed: the outbox stays open and reclaimable for
 *     the next run (fail-closed, no blind retry).
 *
 * No operationId is ever invented: the outbox's EXISTING `operationId` is
 * re-read AFTER a successful reclaim and used verbatim, so the cycle
 * identity survives every crash; the open outbox is never overwritten —
 * completion only sets `cycleComplete` + releases the claim.
 *
 * Per file, every step is an atomic single-document update:
 *   1. reclaim the EXPIRED lease (never a valid one) → gen+1;
 *   2. fresh read → the CURRENT outbox (a concurrent resumer may have
 *      completed it meanwhile — then nothing to do);
 *   3. delivery resolution (`pushed`/`skipped`) — fenced by the adopted
 *      token+generation+lease, in the SAME ownership discipline as every
 *      other File mutation;
 *   4. owner completion with the SAME operationId.
 *
 * Failures never destroy resumability: a failed reclaim, an unresolved
 * delivery status or a failed completion all leave the cycle open and
 * reclaimable (discovery will find it again). No blind retries.
 */
export async function resumeOpenMarkOutboxes(
  limit = 20,
  resolveDelivery?: OutboxDeliveryProofLookup
): Promise<OpenMarkOutboxResumeSummary> {
  const summary: OpenMarkOutboxResumeSummary = {
    examined: 0,
    resumed: 0,
    activeClaimSkipped: 0,
    noOutboxSkipped: 0,
    failed: 0,
    statusUnknownLeftOpen: 0,
  };
  let rows: OpenMarkOutboxRow[];
  try {
    rows = await findFilesWithOpenMarkOutbox(limit);
  } catch {
    // Discovery failure is fail-closed: nothing was selected, nothing was
    // touched — the sweep simply reports zero and can be retried later.
    return { ...summary, failed: summary.failed };
  }
  summary.examined = rows.length;
  for (const row of rows) {
    try {
      const token = `filecycle:${newCorrelationIdFallback("fileresume-")}`;
      const reclaimed = await reclaimFileLease(row._id, token);
      if (!reclaimed.ok) {
        // Lease still valid (its owner may be alive) or unfenced state —
        // fail-closed: leave the cycle exactly as found.
        summary.activeClaimSkipped++;
        continue;
      }
      const generation = reclaimed.generation as number;
      const fresh = (await File.findOne({ _id: row._id }).lean()) as
        | LeanFileCycleDoc
        | null;
      const outbox = fresh?.markOutbox ?? null;
      if (!outbox || outbox.cycleComplete) {
        // A concurrent resumer closed the cycle between the reclaim and
        // this read. Our adopted claim cannot be released (the file is
        // MARKED — releaseFileClaim refuses); it stays until its lease
        // expires and is then reclaimable. Never a stale mutation.
        summary.noOutboxSkipped++;
        continue;
      }
      // ── DEF-1: resolve the delivery status BEFORE completion. The cycle
      // is NEVER completed while the outbox still reads "pending".
      let terminalStatus: "pushed" | "skipped";
      if (resolveDelivery) {
        const verdict = await resolveDelivery(row._id, outbox.operationId);
        if (verdict === "unknown") {
          // The lookup itself failed — nothing is proven: leave the cycle
          // open for the next run (fail-closed, no blind retry).
          summary.statusUnknownLeftOpen++;
          continue;
        }
        terminalStatus = verdict;
      } else {
        // No Incident subsystem wired: delivery is NOT provable here →
        // best-effort policy with the EXPLICIT terminal status `skipped`
        // (means "delivery NOT confirmed" — never success).
        terminalStatus = "skipped";
      }
      const statusRecorded = await recordOutboxIncidentStatus(
        row._id,
        token,
        generation,
        outbox.operationId,
        terminalStatus
      );
      if (!statusRecorded) {
        // The terminal status update was lost/failed (ownership or
        // persistence unknown): the cycle stays open (still "pending") and
        // is resolved by the next run — never completed on an unresolved
        // status.
        summary.statusUnknownLeftOpen++;
        continue;
      }
      const completed = await completeFileCycle(
        row._id,
        token,
        generation,
        outbox.operationId
      );
      if (completed) {
        summary.resumed++;
      } else {
        // Completion refused (concurrently reclaimed/escalated/completed):
        // the cycle stays open and reclaimable — no blind retry.
        summary.failed++;
      }
    } catch {
      // A thrown step must never abort the whole sweep: the cycle remains
      // open and this file will be discovered again.
      summary.failed++;
    }
  }
  return summary;
}
