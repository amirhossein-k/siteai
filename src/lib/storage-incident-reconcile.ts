import File from "@/models/File";
import StorageServingIncident from "@/models/StorageServingIncident";
import { scanFileReferences } from "@/lib/file-reference-scan";
import { getFileObject } from "@/lib/upload";
import {
  claimFileForNewCycle,
  reclaimExpiredLeaseForNewCycle,
  reclaimFileLease,
  markFileWithOutbox,
  recordOutboxIncidentStatus,
  completeFileCycle,
  releaseFileClaim,
} from "@/lib/file-ownership";
import {
  type IncidentState,
  type TriState,
  type CleanupEvidenceType,
  canTransition,
  computeResolutionFields,
  newRecoveryOperationId,
  nextTransitionSafe,
} from "@/lib/storage-incident";

/**
 * Tier 1 — Incident reconciliation and recovery.
 *
 * SAFETY CONTRACT (V3–V6, owner-approved — nothing here weakens it):
 *   - ONE worker owns an incident at a time via an ATOMIC conditional claim
 *     (payment-cleanup pattern: src/lib/payment-cleanup.ts:33–55). A claim
 *     older than CLAIM_TIMEOUT_MS is reclaimable — a crashed worker cannot
 *     wedge the incident forever.
 *   - NO physical deletion and NO unmark path exists in this module. The
 *     ONLY storage-touching recovery is an exact-key READ probe
 *     (GetObjectCommand via getFileObject) and, under the SEVEN V3
 *     conditions, an atomic conditional MARK (tombstone).
 *   - cleanupResolved="true" requires exact-key `NoSuchKey/NotFound`
 *     evidence; an HTTP 2xx delete (`delete_2xx_unverified`) can never
 *     resolve cleanup.
 *   - Every unknown stops domain changes: no mark, no delete, no unmark —
 *     the incident moves to outcome_unknown/escalated (never to resolved).
 *   - Reference scan (fail-closed) MUST be "clean" before any re-mark; an
 *     active or unknown reference escalates instead.
 *   - Every operation is registered in `recoveryOps[]` with its own
 *     independent operation id.
 */

export const RECONCILE_CLAIM_TIMEOUT_MS = 5 * 60 * 1000;

interface ReconcileActor {
  id: string;
  role: "admin" | "supplier";
}

export type ReconcileOutcome =
  | "claimed_and_processed"
  | "skipped_already_claimed"
  | "skipped_not_claimable"
  | "skipped_missing_incident"
  | "marked_origin_resolved"
  | "marked_cleanup_unresolved"
  | "unknown_state_preserved"
  | "escalated"
  | "ownership_lost";

export interface ReconcileResult {
  outcome: ReconcileOutcome;
  operationId: string;
  /** Tri-state origin fields AFTER the reconciliation pass. */
  originIncidentResolved: TriState;
  cleanupResolved: TriState;
  recordAccessBlocked: TriState;
  objectUnavailable: TriState;
  reason?: string;
}

// "retrying" is included for STALE-CLAIM RECLAMATION: the atomic claim
// filter ($or: claimedAt null / older than the cutoff) alone decides whether
// a retrying row is actually reclaimable — a FRESH claim can never be taken
// away, a crashed worker's stale claim always can.
const CLAIMABLE_STATES: IncidentState[] = ["pending", "outcome_unknown", "retrying"];

/**
 * Atomic claim: a single worker wins; stale claims (crashed worker) are
 * reclaimable after RECONCILE_CLAIM_TIMEOUT_MS. Never claims `escalated`,
 * `permanently_failed` or `resolved` — those need human action.
 */
export async function claimIncident(
  incidentId: unknown,
  workerId: string
): Promise<boolean> {
  const cutoff = new Date(Date.now() - RECONCILE_CLAIM_TIMEOUT_MS);
  const claimed = await StorageServingIncident.findOneAndUpdate(
    {
      _id: incidentId,
      status: { $in: CLAIMABLE_STATES },
      $or: [{ claimedAt: null }, { claimedAt: { $lt: cutoff } }],
    },
    {
      $set: {
        status: "retrying",
        claimedAt: new Date(),
        claimedBy: workerId,
      },
      $inc: { attemptCount: 1 },
    },
    { new: true }
  ).lean();
  return Boolean(claimed);
}

interface IncidentRow {
  _id?: unknown;
  key?: string;
  purpose?: string;
  namespace?: string;
  recordId?: unknown;
  provenance?: { via?: string; at?: Date } | null;
  recordAccessBlocked?: TriState;
  objectUnavailable?: TriState;
  cleanupResolved?: TriState;
  cleanupState?: "removed" | "failed" | "unknown";
  cleanupEvidence?: { type?: CleanupEvidenceType; exactKeyChecked?: string | null; at?: Date | null; operationId?: string | null } | null;
  endUserExposureResolved?: TriState;
  status?: IncidentState;
  recoveryOps?: Array<Record<string, unknown>>;
}

interface FileRecordShape {
  _id?: unknown;
  key?: string;
  purpose?: string;
  namespace?: string;
  deleteMarkedAt?: Date | null;
  markOutbox?: {
    operationId: string;
    generation: number;
    incidentStatus: "pending" | "pushed" | "failed" | "skipped";
    cycleComplete: boolean;
    startedAt: Date;
    resolvedAt: Date | null;
    escalatedAt: Date | null;
  } | null;
}

/** The seven V3 conditions for re-marking the File record. */
interface MarkEligibility {
  ok: boolean;
  failure?: string;
}

function evaluateMarkEligibility(params: {
  incident: IncidentRow;
  record: FileRecordShape | null;
  scanStatus: "clean" | "referenced" | "unknown";
}): MarkEligibility {
  const { incident, record, scanStatus } = params;
  // 1. Exact storage key present and matches the incident key.
  if (!incident.key) return { ok: false, failure: "missing_exact_key" };
  // 2. Provenance to THIS upload/reject operation proven at creation.
  if (incident.provenance?.via !== "probe_reject_path") {
    return { ok: false, failure: "provenance_not_proven" };
  }
  // 3+4. Exact File record exists and matches key/purpose/namespace.
  if (!record) return { ok: false, failure: "file_record_missing" };
  if (record.key !== incident.key) return { ok: false, failure: "record_key_mismatch" };
  if (incident.purpose && record.purpose !== incident.purpose) {
    return { ok: false, failure: "record_purpose_mismatch" };
  }
  if (incident.namespace && record.namespace !== incident.namespace) {
    return { ok: false, failure: "record_namespace_mismatch" };
  }
  // 5+6. Reference scan complete AND clean (fail-closed on unknown).
  if (scanStatus !== "clean") {
    return {
      ok: false,
      failure: scanStatus === "referenced" ? "active_reference_found" : "reference_scan_unknown",
    };
  }
  // NOTE: an UNKNOWN object state does NOT block the mark — the tombstone is
  // purely protective (it blocks serving via deleteMarkedAt: null filters)
  // and marking is the self-heal when the object state cannot be verified.
  return { ok: true };
}

/**
 * One reconciliation pass over a claimed incident:
 *   fresh File read → exact-key object probe → resolution evaluation →
 *   (only if eligible) atomic conditional re-mark → persisted result.
 */
export async function reconcileIncident(
  incidentId: unknown,
  actor: ReconcileActor
): Promise<ReconcileResult> {
  const operationId = newRecoveryOperationId();
  // F-2: the claim token IS the ownership identity for this attempt — every
  // ownership-filtered write below MUST match it.
  const workerToken = `reconcile:${operationId}`;
  const now = () => new Date();

  const incidentRow = (await StorageServingIncident.findOne({ _id: incidentId }).lean()) as
    | IncidentRow
    | null;
  if (!incidentRow) {
    return {
      outcome: "skipped_missing_incident",
      operationId,
      originIncidentResolved: "unknown",
      cleanupResolved: "unknown",
      recordAccessBlocked: "unknown",
      objectUnavailable: "unknown",
    };
  }
  const currentState = incidentRow.status ?? "pending";
  if (!CLAIMABLE_STATES.includes(currentState)) {
    // escalated/permanently_failed/resolved require HUMAN action — never
    // claimed automatically (V6 §6 rule 5).
    return {
      outcome: "skipped_not_claimable",
      operationId,
      originIncidentResolved: "unknown",
      cleanupResolved: "unknown",
      recordAccessBlocked: "unknown",
      objectUnavailable: "unknown",
    };
  }

  const claimed = await claimIncident(incidentId, workerToken);
  if (!claimed) {
    return {
      outcome: "skipped_already_claimed",
      operationId,
      originIncidentResolved: "unknown",
      cleanupResolved: "unknown",
      recordAccessBlocked: "unknown",
      objectUnavailable: "unknown",
    };
  }

  const pushOp = async (
    opType: "claim" | "probe" | "scan" | "mark" | "evaluate" | "close",
    outcome: "succeeded" | "failed" | "unknown" | "skipped",
    detail: string,
    opts?: { operationId?: string }
  ): Promise<boolean> => {
    // The pushed entry's identity: by default the ATTEMPT operationId; the
    // file-cycle mark push uses the STABLE cycle operationId (from the File
    // outbox) so that reclaim/retry of the same cycle stays idempotent per
    // (operationId, opType) — enforced atomically inside this filter.
    const entryOperationId = opts?.operationId ?? operationId;
    try {
      // F-2: ownership-filtered — a STALE worker (its claim reclaimed by
      // another) can NEVER append ops or refresh lastAttemptAt.
      const pushed = await StorageServingIncident.updateOne(
        {
          _id: incidentId,
          claimedBy: workerToken,
          $nor: [
            {
              recoveryOps: {
                $elemMatch: { operationId: entryOperationId, opType },
              },
            },
          ],
        },
        {
          $push: {
            recoveryOps: {
              operationId: entryOperationId,
              opType,
              actor: actor.id,
              startedAt: now(),
              finishedAt: now(),
              outcome,
              detail: detail.slice(0, 400),
            },
          },
          $set: { lastAttemptAt: now() },
        }
      );
      return Boolean(pushed && (pushed as { matchedCount?: number }).matchedCount !== 0);
    } catch {
      // Audit-push failure never changes the domain outcome.
      return false;
    }
  };

  await pushOp("claim", "succeeded", "claimed");

  // ── 1. Fresh File record read ──
  let record: FileRecordShape | null = null;
  let recordReadFailed = false;
  try {
    record = (await File.findOne({ _id: incidentRow.recordId }).lean()) as FileRecordShape;
  } catch {
    record = null;
    recordReadFailed = true;
  }
  let recordAccessBlocked: TriState =
    record && (record as { deleteMarkedAt?: Date | null }).deleteMarkedAt
      ? "true"
      : record
        ? "false"
        : "unknown";

  // ── 2. Exact-key object probe (READ ONLY — never a delete) ──
  let objectUnavailable: TriState = "unknown";
  let cleanupEvidenceType: CleanupEvidenceType = incidentRow.cleanupEvidence?.type ?? "none";
  try {
    const object = await getFileObject(incidentRow.key ?? "");
    if (object.notFound) {
      objectUnavailable = "true";
      cleanupEvidenceType = "exact_key_nosuchkey";
      await pushOp("probe", "succeeded", "exact_key_nosuchkey");
    } else if (object.success) {
      objectUnavailable = "false";
      await pushOp("probe", "succeeded", "object_exists");
    } else {
      objectUnavailable = "unknown";
      await pushOp("probe", "unknown", "probe_error");
    }
  } catch {
    objectUnavailable = "unknown";
    await pushOp("probe", "unknown", "probe_exception");
  }
  const cleanupResolved: TriState =
    objectUnavailable === "true" ? "true" : objectUnavailable === "false" ? "false" : "unknown";

  // ── 3. Reference scan (fail-closed) — only if re-mark could be needed ──
  let scanStatus: "clean" | "referenced" | "unknown" = "unknown";
  const recordActive = recordAccessBlocked === "false";
  if (recordActive) {
    try {
      scanStatus = (await scanFileReferences(incidentRow.key ?? "")).status;
      await pushOp("scan", scanStatus === "unknown" ? "unknown" : "succeeded", `scan:${scanStatus}`);
    } catch {
      scanStatus = "unknown";
      await pushOp("scan", "unknown", "scan_exception");
    }
  }

  // ── 4. Decision under the seven conditions ──
  // Marking is purely protective: it is allowed whenever the record is
  // ACTIVE (regardless of object state) and the conditions hold; it is
  // FORBIDDEN whenever any condition is unknown/failed.
  let outcome: ReconcileOutcome = "unknown_state_preserved";
  let nextStatus: IncidentState | null = null;
  let marked = false;

  if (recordAccessBlocked === "unknown") {
    // Record state unverifiable → NO domain change. A DEFINITELY-MISSING
    // record needs a human (the incident references a record that no longer
    // resolves); a failed READ is kept as unknown (outcome_unknown).
    nextStatus = recordReadFailed ? "outcome_unknown" : "escalated";
    outcome = nextStatus === "escalated" ? "escalated" : "unknown_state_preserved";
  } else if (recordAccessBlocked === "false") {
    // Record ACTIVE (object exists OR unknown) → re-mark eligible?
    const eligibility = evaluateMarkEligibility({
      incident: incidentRow,
      record,
      scanStatus,
    });
    if (!eligibility.ok) {
      nextStatus = "escalated";
      outcome =
        eligibility.failure === "active_reference_found"
          ? "escalated"
          : "unknown_state_preserved";
      await pushOp("evaluate", "skipped", `mark_refused:${eligibility.failure}`);
    } else {
      // F-2: ownership re-check BEFORE any domain change — a stale worker
      // (claim reclaimed meanwhile) must not even probe/mark.
      const fresh = (await StorageServingIncident.findOne({ _id: incidentId }).lean()) as
        | { claimedBy?: string | null; status?: IncidentState }
        | null;
      if (!fresh || fresh.claimedBy !== workerToken) {
        outcome = "ownership_lost";
        nextStatus = null;
        await pushOp("close", "skipped", "ownership_lost_before_domain_ops");
        return {
          outcome,
          operationId,
          originIncidentResolved: "unknown",
          cleanupResolved: "unknown",
          recordAccessBlocked: "unknown",
          objectUnavailable: "unknown",
          reason: "ownership_lost: claim reclaimed before domain ops",
        };
      }
      // ── File-owned mark cycle (Option A) ──
      // The FILE document owns the cycle lease. Claim (atomic `$inc`) →
      // fenced mark+outbox (ONE atomic update) → projection push (audit
      // only) → owner completion (sets cycleComplete + releases the claim
      // atomically). A claim refusal is NOT an error: the ACTUAL file state
      // decides — read-backs are never ownership proof.
      const runFileMarkCycle = async (
        fileToken: string,
        fileGeneration: number
      ): Promise<void> => {
        const markResult = await markFileWithOutbox(
          incidentRow.recordId,
          fileToken,
          fileGeneration,
          actor,
          cycleOperationId
        );
        if (markResult.outcome === "marked") {
          marked = true;
          recordAccessBlocked = "true";
          // Cycle-identity audit push — idempotent per (operationId, opType).
          // R-3: the outbox status mirrors the PROVEN push outcome only.
          // pushOp true = the atomic $push landed → "pushed". pushOp false
          // is ambiguous (dedup-hit / ownership lost / persistence unknown)
          // → the SAME-operationId read-back decides; without proof the
          // outbox stays "pending" — a false "pushed" is never recorded.
          const markPushed = await pushOp(
            "mark",
            "succeeded",
            `file_cycle:${cycleOperationId}`,
            { operationId: cycleOperationId }
          );
          // DEF-1: resolve the delivery status BEFORE completion — the
          // cycle is NEVER completed while the outbox reads "pending".
          // `pushed` ONLY on proof (exact operationId + opType read-back);
          // an unproven delivery becomes the EXPLICIT `skipped`; an
          // unreadable read-back leaves the cycle OPEN (fail-closed).
          let deliveryProven: boolean | "unknown" = "unknown";
          if (markPushed) {
            deliveryProven = true;
          } else {
            try {
              const recorded = (await StorageServingIncident.findOne({
                _id: incidentId,
                recoveryOps: {
                  $elemMatch: { operationId: cycleOperationId, opType: "mark" },
                },
              }).lean()) as { _id?: unknown } | null;
              deliveryProven = Boolean(recorded);
            } catch {
              deliveryProven = "unknown";
            }
          }
          if (deliveryProven !== "unknown") {
            const statusRecorded = await recordOutboxIncidentStatus(
              incidentRow.recordId,
              fileToken,
              fileGeneration,
              cycleOperationId,
              deliveryProven ? "pushed" : "skipped"
            );
            if (!statusRecorded) {
              // Terminal status lost/unprovable: leave the cycle OPEN
              // (reclaimable, still "pending") — never complete on an
              // unresolved status.
              await pushOp("close", "unknown", "file_cycle_status_unknown_left_open");
            } else {
              // Owner completion: the LAST File-side mutation of this cycle.
              const completed = await completeFileCycle(
                incidentRow.recordId,
                fileToken,
                fileGeneration,
                cycleOperationId
              );
              if (!completed) {
                // Completion lost the claim (expired/reclaimed mid-flight):
                // the cycle stays open and reclaimable — no stale mutation.
                await pushOp("close", "unknown", "file_cycle_completion_lost");
              }
            }
          } else {
            await pushOp("close", "unknown", "file_cycle_status_unknown_left_open");
          }
        } else if (markResult.outcome === "already_marked_same_cycle") {
          marked = true;
          recordAccessBlocked = "true";
          // The audit entry (same operationId) is the DELIVERY PROOF: a
          // landed push means the Incident entry exists → `pushed`.
          const auditPushed = await pushOp("mark", "skipped", "already_marked_same_cycle", {
            operationId: cycleOperationId,
          });
          // DEF-1: terminal status BEFORE completion — `pending` may never
          // survive a completed cycle.
          let deliveryProven: boolean | "unknown" = "unknown";
          if (auditPushed) {
            deliveryProven = true;
          } else {
            try {
              const recorded = (await StorageServingIncident.findOne({
                _id: incidentId,
                recoveryOps: {
                  $elemMatch: { operationId: cycleOperationId, opType: "mark" },
                },
              }).lean()) as { _id?: unknown } | null;
              deliveryProven = Boolean(recorded);
            } catch {
              deliveryProven = "unknown";
            }
          }
          if (deliveryProven !== "unknown") {
            const statusRecorded = await recordOutboxIncidentStatus(
              incidentRow.recordId,
              fileToken,
              fileGeneration,
              cycleOperationId,
              deliveryProven ? "pushed" : "skipped"
            );
            if (!statusRecorded) {
              await pushOp("close", "unknown", "file_cycle_status_unknown_left_open");
            } else {
              const completed = await completeFileCycle(
                incidentRow.recordId,
                fileToken,
                fileGeneration,
                cycleOperationId
              );
              if (!completed) {
                await pushOp("close", "unknown", "file_cycle_completion_lost");
              }
            }
          } else {
            await pushOp("close", "unknown", "file_cycle_status_unknown_left_open");
          }
        } else if (markResult.outcome === "already_marked") {
          // A DIFFERENT cycle’s tombstone: our unused claim cannot be
          // released (M-7: release is refused on a MARKED file) — it stays
          // until lease expiry and is then reclaimable. Answer by the
          // actual state.
          await releaseFileClaim(incidentRow.recordId, fileToken, fileGeneration);
          marked = true;
          recordAccessBlocked = "true";
          await pushOp("mark", "skipped", "lost_race_already_marked");
        } else if (markResult.outcome === "ownership_lost") {
          await releaseFileClaim(incidentRow.recordId, fileToken, fileGeneration);
          await pushOp("mark", "skipped", "file_claim_lost_before_mark");
          // recordAccessBlocked stays "false" → honest unknown below.
        } else {
          await releaseFileClaim(incidentRow.recordId, fileToken, fileGeneration);
          await pushOp("mark", "failed", "file_mark_failed");
          nextStatus = "escalated";
          outcome = "unknown_state_preserved";
        }
      };
      const cycleOperationId = newRecoveryOperationId();
      const fileToken = `filecycle:${cycleOperationId}`;
      const claimResult = await claimFileForNewCycle(
        incidentRow.recordId,
        fileToken
      );
      if (claimResult.ok) {
        await runFileMarkCycle(fileToken, claimResult.generation as number);
      } else {
        // Claim refused (claimed elsewhere / not claimable / invalid legacy
        // generation): the ACTUAL file state decides.
        const reread = (await File.findOne({ _id: incidentRow.recordId }).lean()) as {
          deleteMarkedAt?: Date | null;
        } | null;
        if (reread?.deleteMarkedAt) {
          marked = true;
          recordAccessBlocked = "true";
          await pushOp("mark", "skipped", "lost_race_already_marked");
        } else {
          // Still unmarked WITH a claim → R-1 orphan claim (crash between
          // claim and mark). Recovery: adopt ONLY an EXPIRED lease in ONE
          // atomic filter (unmarked + no outbox + token present + lease
          // expired + valid generation; never a valid lease), then run the
          // SAME new-cycle flow.
          const adopted = await reclaimExpiredLeaseForNewCycle(
            incidentRow.recordId,
            fileToken
          );
          if (adopted.ok) {
            await runFileMarkCycle(fileToken, adopted.generation as number);
          } else {
            // Fail-closed: the lease is still valid (its owner may be
            // alive) or the adoption was refused — no blind retry; the
            // incident escalates for human visibility.
            await pushOp("mark", "failed", "lost_race_record_active");
            nextStatus = "escalated";
            outcome = "unknown_state_preserved";
          }
        }
      }
    }
  } else {
    // Record already tombstoned. If a previous worker crashed MID-CYCLE
    // (outbox open, claim expired), resume: reclaim the expired lease (never
    // a valid one) → push the cycle-identity audit entry idempotently →
    // owner completion. EVERY failure leaves the cycle open and reclaimable
    // — it never affects the incident resolution and never mutates without
    // the lease. Legacy tombstones (no outbox) are skipped — no synthetic
    // cycle is ever fabricated.
    const openOutbox =
      record?.markOutbox &&
      !record.markOutbox.cycleComplete &&
      !record.markOutbox.escalatedAt
        ? record.markOutbox
        : null;
    if (openOutbox) {
      const fileToken = `filecycle:${newRecoveryOperationId()}`;
      const reclaimed = await reclaimFileLease(incidentRow.recordId, fileToken);
      if (reclaimed.ok) {
        const fileGeneration = reclaimed.generation as number;
        if (openOutbox.incidentStatus !== "pushed") {
          // The push result alone is NEVER decisive (DEF-2): it is only
          // an optimization hint — the read-back below is the proof.
          await pushOp(
            "mark",
            "succeeded",
            `file_cycle_resume:${openOutbox.operationId}`,
            { operationId: openOutbox.operationId }
          );
          // DEF-2: `pushed=false` is NEVER treated as definite failure.
          // It is ambiguous (dedup-hit / ownership lost / persistence
          // unknown) — the read-back with the EXACT operationId + opType
          // decides FIRST; only an unreadable/unprovable state can leave
          // the cycle open.
          let deliveryProven: boolean;
          try {
            const recorded = (await StorageServingIncident.findOne({
              _id: incidentId,
              recoveryOps: {
                $elemMatch: { operationId: openOutbox.operationId, opType: "mark" },
              },
            }).lean()) as { _id?: unknown } | null;
            deliveryProven = Boolean(recorded);
          } catch {
            // The read-back itself failed — nothing is proven; the cycle
            // stays open and reclaimable (fail-closed, no blind retry).
            return {
              outcome: "unknown_state_preserved",
              operationId,
              originIncidentResolved: "unknown",
              cleanupResolved: "unknown",
              recordAccessBlocked: "unknown",
              objectUnavailable: "unknown",
              reason: "file_cycle_push_readback_unknown_left_open",
            };
          }
          // Terminal status BEFORE completion (DEF-1): `pushed` ONLY on
          // proof, `skipped` for the best-effort "delivery NOT confirmed"
          // verdict — never a fabricated success, never left `pending`.
          const statusRecorded = await recordOutboxIncidentStatus(
            incidentRow.recordId,
            fileToken,
            fileGeneration,
            openOutbox.operationId,
            deliveryProven ? "pushed" : "skipped"
          );
          if (!statusRecorded) {
            // The terminal status update was lost/failed (ownership or
            // persistence unknown): do NOT complete on an unresolved
            // status — the cycle stays open and reclaimable.
            await pushOp("close", "unknown", "file_cycle_status_unknown_left_open");
            return {
              outcome: "unknown_state_preserved",
              operationId,
              originIncidentResolved: "unknown",
              cleanupResolved: "unknown",
              recordAccessBlocked: "unknown",
              objectUnavailable: "unknown",
              reason: "file_cycle_status_unknown_left_open",
            };
          }
        }
        const completed = await completeFileCycle(
          incidentRow.recordId,
          fileToken,
          fileGeneration,
          openOutbox.operationId
        );
        if (!completed) {
          await pushOp("close", "unknown", "file_cycle_completion_lost");
        }
      }
    }
  }

  // ── 5. Compute + persist resolution fields ──
  const resolution = computeResolutionFields({
    recordAccessBlocked,
    objectUnavailable,
    cleanupResolved,
    cleanupEvidenceType,
  });

  if (!nextStatus) {
    if (resolution.originIncidentResolved === "true") {
      nextStatus = "resolved";
      outcome = cleanupResolved === "true" ? "marked_origin_resolved" : "marked_cleanup_unresolved";
    } else if (marked || recordAccessBlocked === "true") {
      nextStatus = "outcome_unknown";
      outcome = "marked_cleanup_unresolved";
    } else {
      nextStatus = canTransition(currentState, "outcome_unknown") ? "outcome_unknown" : "escalated";
      outcome = "unknown_state_preserved";
    }
  }
  if (nextStatus === "escalated" && outcome !== "escalated" && !marked) {
    outcome = "escalated";
  }

  // The transition source is the DURABLE post-claim state, not the
  // pre-claim snapshot: `claimIncident` already persisted "retrying" and the
  // final update below is filtered on `status: "retrying"`, so "retrying" is
  // the state the machine is actually in when it advances. Using the stale
  // `currentState` made "resolved" unreachable from "pending" /"outcome_unknown".
  const transitionSource: IncidentState = "retrying";
  const transitionSafe = nextTransitionSafe(transitionSource, nextStatus);

  // F-2: the FINAL update is ownership-filtered — a stale worker whose claim
  // was reclaimed can NEVER change status, clear claimedAt/claimedBy, or
  // overwrite the new worker's state. matchedCount 0 → ownership_lost.
  let finalPersisted = false;
  try {
    const updateResult = await StorageServingIncident.updateOne(
      { _id: incidentId, claimedBy: workerToken, status: "retrying" },
      {
        $set: {
          status: transitionSafe,
          recordAccessBlocked,
          objectUnavailable,
          originServingBlocked: resolution.originServingBlocked,
          originIncidentResolved: resolution.originIncidentResolved,
          endUserExposureResolved: resolution.endUserExposureResolved,
          resolutionScope: resolution.resolutionScope,
          residualRisk: resolution.residualRisk,
          cleanupResolved,
          cleanupEvidence: {
            type: cleanupEvidenceType,
            exactKeyChecked:
              cleanupEvidenceType === "exact_key_nosuchkey" ? incidentRow.key ?? null : null,
            at: cleanupEvidenceType === "exact_key_nosuchkey" ? now() : null,
            operationId,
          },
          alertDeliveryStatus: "not_configured", // Tier 1: NO sink — honest, never fabricated
          lastErrorCode: "",
          claimedAt: null,
          claimedBy: null,
          nextAttemptAt: transitionSafe === "resolved" ? null : new Date(Date.now() + 60000),
        },
      }
    );
    finalPersisted = Boolean(
      updateResult && (updateResult as { matchedCount?: number }).matchedCount !== 0
    );
    if (finalPersisted) {
      await pushOp("evaluate", "succeeded", `status:${transitionSafe}`);
    } else {
      // Ownership lost mid-flight: the current worker is the NEW claim owner;
      // do NOT touch state, do NOT retry blind. Independent read to report.
      const current = (await StorageServingIncident.findOne({ _id: incidentId }).lean()) as
        | { status?: IncidentState; claimedBy?: string | null }
        | null;
      outcome = "ownership_lost";
      await pushOp("close", "skipped", "ownership_lost_mid_flight");
      return {
        outcome,
        operationId,
        originIncidentResolved: "unknown",
        cleanupResolved: "unknown",
        recordAccessBlocked: "unknown",
        objectUnavailable: "unknown",
        reason: current
          ? `ownership_lost: current status=${current.status ?? "unknown"} claimedBy=${current.claimedBy ?? "none"}`
          : "ownership_lost: incident unreadable",
      };
    }
  } catch {
    // Persisting the evaluation result FAILED (unknown outcome — the write
    // may or may not have landed). NO blind retry; the claim will be
    // reclaimable after the timeout. Register what we know honestly.
    await pushOp("evaluate", "unknown", "persist_unknown");
  }

  return {
    outcome,
    operationId,
    originIncidentResolved: resolution.originIncidentResolved,
    cleanupResolved,
    recordAccessBlocked,
    objectUnavailable,
  };
}

/**
 * Discover claimable incidents (status pending/outcome_unknown, or a stale
 * claim) ordered by next attempt. Returns lean rows WITHOUT key/recordId
 * leaking to untrusted surfaces — callers are admin-only.
 */
/**
 * DEF-1 delivery resolver (wired into `resumeOpenMarkOutboxes` by the
 * reconcile endpoint): proves an Incident mark entry with the EXACT
 * operationId + `opType: "mark"` for the record — `recordId` is only the
 * lookup scope; the PROOF is the `recoveryOps.$elemMatch` on the exact
 * operationId + op type (never a generic file-id match).
 * `unknown` is returned when the lookup itself fails — never guessed.
 */
export async function resolveFileOutboxDelivery(
  recordId: unknown,
  operationId: string
): Promise<"pushed" | "skipped" | "unknown"> {
  try {
    const recorded = (await StorageServingIncident.findOne({
      recordId,
      recoveryOps: {
        $elemMatch: { operationId, opType: "mark" },
      },
    }).lean()) as { _id?: unknown } | null;
    return recorded ? "pushed" : "skipped";
  } catch {
    return "unknown";
  }
}

export async function findReconciliableIncidents(limit = 20): Promise<unknown[]> {
  // ONE time value for the whole query: claim expiry and the retry backoff
  // are evaluated against the same instant (never a per-row clock).
  const now = new Date();
  const cutoff = new Date(now.getTime() - RECONCILE_CLAIM_TIMEOUT_MS);
  const rows = await StorageServingIncident.find({
    status: { $in: CLAIMABLE_STATES },
    // Claim expiry and the backoff gate are INDEPENDENT conditions ($and):
    // a due row is still excluded while its claim is fresh, and a stale claim
    // is still excluded until its next attempt is due. `nextAttemptAt: null`
    // also matches a MISSING field, so rows written before the field existed
    // (and never-attempted rows) stay discoverable — no backfill required.
    $and: [
      { $or: [{ claimedAt: null }, { claimedAt: { $lt: cutoff } }] },
      { $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }] },
    ],
  })
    .sort({ nextAttemptAt: 1, createdAt: 1 })
    .limit(limit)
    .lean();
  return rows as unknown[];
}

// R-2: re-export the bounded open-outbox sweep for the admin reconcile endpoint.
export {
  findFilesWithOpenMarkOutbox,
  resumeOpenMarkOutboxes,
  type OpenMarkOutboxResumeSummary,
  type OpenMarkOutboxRow,
} from "@/lib/file-ownership";
