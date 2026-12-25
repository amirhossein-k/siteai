import StorageServingIncident from "@/models/StorageServingIncident";
import { newCorrelationIdFallback } from "@/lib/storage-incident-ids";

/**
 * Tier 1 — Storage Serving Incident: persistence + state machine + resolution
 * contract (Incident Design V3–V6, owner-approved).
 *
 * HARD TRUTHS (never weakened anywhere in this module):
 *   - `unknown` NEVER auto-becomes `true`/`false`/success.
 *   - HTTP 2xx from DeleteObject is NEVER evidence of removal; only an
 *     exact-key Storage probe (`NoSuchKey`/`NotFound`) proves absence.
 *   - console logging success is NEVER proof of durability; the DB write and
 *     the log write have INDEPENDENT outcomes (V3/B matrix).
 *   - No blind retry after an unknown DB write: re-read by `incidentKey`
 *     first (idempotency gate = unique partial index).
 *   - Durability: the incident store is durable ONLY against an application
 *     process crash WITH a MongoDB ack. Database process/node crash,
 *     primary failover and infrastructure failure are NOT proven by anything
 *     in this repository (no explicit writeConcern, no topology evidence in
 *     the source) — see DURABILITY_ASSERTIONS below and
 *     docs/storage-incident-contract.md.
 *   - This module NEVER throws into its caller: an incident-recording
 *     failure must never fail (or fail-closedly alter) the upload response —
 *     the upload outcome and the incident-persistence outcome are reported
 *     SEPARATELY (mission §9).
 */

export type TriState = "true" | "false" | "unknown";
export type WriteStatus = "succeeded" | "failed" | "unknown";
export type IncidentState =
  | "detected"
  | "pending"
  | "retrying"
  | "outcome_unknown"
  | "escalated"
  | "resolved"
  | "permanently_failed";

export type CleanupEvidenceType =
  | "none"
  | "delete_2xx_unverified"
  | "exact_key_nosuchkey";

export interface IncidentPersistenceResult {
  dbWriteStatus: WriteStatus;
  logWriteStatus: WriteStatus;
  /** Lean incident row when a write/re-read definitely succeeded. */
  incident: Record<string, unknown> | null;
  duplicate: boolean;
}

/**
 * Durability assertions for the incident store (V6/B). These are DOCUMENTED
 * facts, not per-incident dynamic values: the repository contains NO explicit
 * writeConcern (src/lib/dbConnect.js:49–54 only passes dbName +
 * bufferCommands), no topology/backup evidence — so only the first axis may
 * be claimed (conditionally), and unknowns are never upgraded.
 */
export const DURABILITY_ASSERTIONS = {
  processCrashDurability:
    "proven_relative: with a MongoDB ack, an application process crash alone does not remove the row; note the default (driver) write concern is used — no explicit writeConcern exists in the source",
  primaryFailoverDurability: "not_proven: no replica-set/topology evidence exists in the repository",
  infrastructureFailureDurability: "not_proven: no backup/infrastructure evidence exists in the repository",
  mongodbUnavailable:
    "not_provable_in_tier1: with MongoDB unavailable, incident persistence has NO durability guarantee — only console output remains",
  logSinkUnavailable:
    "best_effort_only: console logging is never durable and never proof of persistence",
  bothUnavailable:
    "no_guarantee: with MongoDB and the log both unavailable the event may be lost entirely — persistenceLimitation records this explicitly",
} as const;

/** Explicit, never-empty persistence limitation recorded on every row. */
export const PERSISTENCE_LIMITATION_TEXT =
  "Tier 1: durable only against application process crash with a MongoDB ack. " +
  "MongoDB outage / DB node crash / failover / infrastructure failure are NOT covered. " +
  "Console logging is best-effort and never proof of persistence.";

// ─── State machine (V6 §6) ──────────────────────────────────────────────────

/**
 * Explicit, closed transition table. `permanently_failed` means ONLY "no
 * further automated attempts" — never "failure proven"; it can be reopened
 * ONLY by a human action with fresh evidence (see below).
 */
export const ALLOWED_TRANSITIONS: Record<IncidentState, IncidentState[]> = {
  detected: ["pending", "escalated"],
  pending: ["retrying", "outcome_unknown", "escalated"],
  retrying: ["pending", "outcome_unknown", "escalated", "resolved", "permanently_failed"],
  outcome_unknown: ["pending", "escalated"],
  escalated: ["pending", "permanently_failed", "resolved"],
  resolved: ["pending"], // human reopen with fresh evidence only
  permanently_failed: ["pending"], // human reopen with fresh evidence only
};

export function canTransition(from: IncidentState, to: IncidentState): boolean {
  return (ALLOWED_TRANSITIONS[from] ?? []).includes(to);
}

/**
 * Reconciliation uses this guard so transition enforcement has ONE source:
 * `nextTransitionSafe` falls back to the CURRENT state for an invalid
 * transition (fail-closed, no bypass — an invalid transition can never
 * advance the state machine).
 */
export function nextTransitionSafe(from: IncidentState, to: IncidentState): IncidentState {
  return canTransition(from, to) ? to : from;
}

/**
 * Terminal-ish states that a HUMAN may reopen. Note `permanently_failed` is
 * NOT equivalent to resolved/operationallyClosed — reopening requires fresh
 * evidence (registered by the caller as a new recoveryOp).
 */
export const HUMAN_REOPENABLE_STATES: IncidentState[] = ["escalated", "resolved", "permanently_failed"];

// ─── Resolution contract (V5/V6 §A) ─────────────────────────────────────────

export interface OriginStateInput {
  recordAccessBlocked: TriState;
  objectUnavailable: TriState;
  cleanupResolved: TriState;
  cleanupEvidenceType: CleanupEvidenceType;
}

export interface ResolutionFields {
  originServingBlocked: TriState;
  originIncidentResolved: TriState;
  endUserExposureResolved: TriState;
  resolutionScope: "origin_only" | "end_user_verified" | "unresolved";
  residualRisk: string;
}

/** The ONLY evidence type that may back cleanupResolved === "true". */
export const CLEANUP_PROOF_EVIDENCE: CleanupEvidenceType = "exact_key_nosuchkey";

/**
 * Explicit residual-risk text for the internal-cache window (60s,
 * public-delivery.ts "public, max-age=60, must-revalidate") — the internal
 * cache expiry NEVER proves anything about external caches.
 */
export const RESIDUAL_RISK_ORIGIN_ONLY =
  "Origin serving is blocked, but external caches (reverse proxy/CDN/browser) are " +
  "unverified: a previously cached copy may still be served by an external cache " +
  "until its own expiry. The 60s internal cache window (public, max-age=60, " +
  "must-revalidate) governs ONLY the app's own cache.";

/**
 * Pure computation of the origin-side resolution fields. Never upgrades an
 * unknown; cleanupResolved==="true" is only honored when backed by the exact
 * probe evidence type (HTTP 2xx delete alone is `delete_2xx_unverified` and
 * can never resolve cleanup).
 */
export function computeResolutionFields(input: OriginStateInput): ResolutionFields {
  const { recordAccessBlocked, objectUnavailable, cleanupResolved, cleanupEvidenceType } = input;

  // originServingBlocked: true if EITHER origin blocker holds with valid
  // evidence; false only if both are definite false; else unknown.
  let originServingBlocked: TriState;
  if (recordAccessBlocked === "true" || objectUnavailable === "true") {
    originServingBlocked = "true";
  } else if (recordAccessBlocked === "false" && objectUnavailable === "false") {
    originServingBlocked = "false";
  } else {
    originServingBlocked = "unknown";
  }

  // cleanupResolved: "true" ONLY with the exact-key probe evidence.
  const cleanupResolvedEffective: TriState =
    cleanupResolved === "true" && cleanupEvidenceType === CLEANUP_PROOF_EVIDENCE
      ? "true"
      : cleanupResolved === "false"
        ? "false"
        : "unknown";

  let originIncidentResolved: TriState;
  if (originServingBlocked === "true" && cleanupResolvedEffective === "true") {
    originIncidentResolved = "true";
  } else if (
    // A DEFINITELY-ACTIVE record means the origin problem is NOT resolved
    // (serving remains possible), regardless of the object state.
    recordAccessBlocked === "false" ||
    originServingBlocked === "false" ||
    cleanupResolvedEffective === "false"
  ) {
    originIncidentResolved = "false";
  } else {
    originIncidentResolved = "unknown";
  }

  // End-user exposure: Tier 1 NEVER sets "true" — external cache evidence
  // does not exist in this architecture (V5/A, V6/A). Unknown stays unknown;
  // risk acceptance can NEVER flip it.
  const endUserExposureResolved: TriState = "unknown" as TriState;

  const resolutionScope: ResolutionFields["resolutionScope"] =
    originIncidentResolved === "true"
      ? "origin_only"
      : "unresolved";

  const residualRisk =
    originIncidentResolved === "true" ? RESIDUAL_RISK_ORIGIN_ONLY : "";

  return {
    originServingBlocked,
    originIncidentResolved,
    endUserExposureResolved,
    resolutionScope,
    residualRisk,
  };
}

export interface OperationalClosureCheck {
  originIncidentResolved: TriState;
  endUserExposureResolved: TriState;
  humanAcknowledged: boolean;
  residualRiskAcceptance: {
    acceptedBy?: string | null;
    acceptedAt?: Date | null;
    acceptedScope?: string | null;
    acceptanceEvidence?: string | null;
    acknowledgedLimitation?: string | null;
  } | null;
  residualRisk: string;
  /**
   * Alert delivery state (V6 condition 4 — F-1 hardening + FINAL POLICY
   * ALIGNMENT): in Tier 1 there is NO alert sink, so the honest value is
   * `not_configured` and closure is IMPOSSIBLE. ONLY `confirmed` (a REAL
   * delivery confirmation from a future sink) can satisfy the gate —
   * `unknown_with_limit_reached` NEVER does (limit-reached proves delivery
   * FAILED, not delivered). No Tier 1 code path produces any non-default
   * value.
   */
  alertDeliveryStatus: "not_configured" | "confirmed" | "unknown" | "unknown_with_limit_reached";
  /**
   * Reserved for a future REAL sink (F-1/F-B1). NOTE (final policy): this
   * bundle can NEVER satisfy the closure gate — only `confirmed` delivery
   * can. It exists so a future sink integration can record real attempt
   * evidence on the row; the closure evaluator does NOT read it.
   */
  alertDeliveryEvidence?: {
    attemptCount: number;
    attemptLimit: number;
    lastAttemptAt: Date;
    reason: string;
  } | null;
}

export interface OperationalClosureVerdict {
  allowed: boolean;
  reason: string;
}

/**
 * Operational closure requires a HUMAN decision on top of a resolved origin —
 * and, when end-user exposure is unknown, a complete risk-acceptance record.
 * Acceptance NEVER implies mitigation and NEVER flips exposure to "true".
 */
export function evaluateOperationalClosure(incident: OperationalClosureCheck): OperationalClosureVerdict {
  if (incident.originIncidentResolved !== "true") {
    return { allowed: false, reason: "origin_incident_not_resolved" };
  }
  // V6 condition 4 (F-1 hardening, FINAL POLICY ALIGNMENT): alert delivery
  // must be EXPLICITLY determined and ONLY a REAL delivery confirmation
  // satisfies the gate. Tier 1 has NO sink → `not_configured` blocks closure
  // with an honest reason; a plain `unknown` also blocks closure (never
  // defaults to success).
  if (incident.alertDeliveryStatus === "not_configured") {
    return { allowed: false, reason: "alert_delivery_not_configured" };
  }
  if (incident.alertDeliveryStatus === "unknown") {
    return { allowed: false, reason: "alert_delivery_unknown" };
  }
  if (incident.alertDeliveryStatus === "unknown_with_limit_reached") {
    // FINAL POLICY: hitting the attempt limit proves that delivery FAILED —
    // it is NEVER a substitute for a real delivery confirmation. Even a
    // complete attempt-evidence bundle cannot back an operational closure.
    // (Risk acceptance cannot bypass this gate — it is evaluated later.)
    return { allowed: false, reason: "alert_delivery_never_confirmed" };
  }
  if (incident.alertDeliveryStatus !== "confirmed") {
    return { allowed: false, reason: "alert_delivery_status_invalid" };
  }
  if (!incident.humanAcknowledged) {
    return { allowed: false, reason: "human_acknowledgement_missing" };
  }
  const a = incident.residualRiskAcceptance;
  if (!a || !a.acceptedBy || !a.acceptedAt || !a.acceptedScope || !a.acceptanceEvidence || !a.acknowledgedLimitation) {
    return { allowed: false, reason: "residual_risk_acceptance_incomplete" };
  }
  if (!incident.residualRisk) {
    return { allowed: false, reason: "residual_risk_text_missing" };
  }
  // endUserExposureResolved stays whatever it is — "unknown" is acceptable
  // ONLY because the human decision record exists. Acceptance never upgrades
  // it (that invariant is enforced by computeResolutionFields).
  return { allowed: true, reason: "ok_with_residual_risk_accepted" };
}

// ─── Recording (dual-write with independent outcomes) ──────────────────────

function incidentKeyFor(correlationId: string): string {
  return `serving-risk:${correlationId}`;
}

/**
 * Classify a failed DB write: "failed" for definite rejections (validation,
 * duplicate handled separately), "unknown" for timeouts/connection issues
 * where the server-side outcome is undetermined. Never guesses success.
 */
export function classifyDbWriteError(error: unknown): WriteStatus {
  const name = (error as { name?: string } | null)?.name ?? "";
  const code = (error as { code?: number | string } | null)?.code;
  if (code === 11000) return "failed"; // duplicate key — definite rejection
  if (name === "ValidationError" || name === "CastError" || name === "StrictModeError") {
    return "failed"; // definite schema/validation rejection — retrying cannot help
  }
  if (
    name === "MongoServerSelectionError" ||
    name === "MongoNetworkError" ||
    name === "MongoNetworkTimeoutError" ||
    name === "MongoTimeoutError" ||
    name === "MongoTopologyClosedError"
  ) {
    return "unknown";
  }
  // Unknown classification → conservatively "unknown" (never silently
  // "failed"; a write that may have landed must be re-read, not retried).
  return "unknown";
}

/** Run a console write with an independent, captured outcome (caller-side helper). */
export function writeLog(kind: "warn" | "error", payload: string): WriteStatus {
  try {
    if (kind === "warn") console.warn(payload);
    else console.error(payload);
    return "succeeded";
  } catch {
    return "failed";
  }
}

export interface RecordServingRiskIncidentInput {
  correlationId: string;
  key: string;
  purpose?: string;
  namespace?: string;
  /** Exact File._id of the same request (DB-only, never logged). */
  recordId?: unknown;
  recordAccessBlocked: TriState;
  objectUnavailable: TriState;
  cleanupState: "removed" | "failed" | "unknown";
  cleanupEvidenceType?: CleanupEvidenceType;
  /**
   * Independent outcome of the caller's OWN console write for this incident
   * (the caller performs the dual-write log itself and passes the captured
   * outcome; this module never re-logs). Never derived from the DB result.
   */
  logWriteStatus: WriteStatus;
}

/**
 * Record one serving-risk incident. Dual-write with INDEPENDENT outcomes:
 *   1. DB insert (idempotent via unique incidentKey); unknown → re-read once,
 *      NO blind retry.
 *   2. console log (performed CALLER-SIDE in the upload route with a
 *      captured independent outcome; this module never re-logs). The
 *      captured outcome is written into the row WITHIN the same atomic
 *      create() — there is no second update, so a crash between the log
 *      write and the DB write means the row (and both outcomes) never
 *      exists; the console line remains the only trace (Tier-1 window).
 *
 * Never throws. The caller must keep the upload outcome independent.
 */
export async function recordServingRiskIncident(
  input: RecordServingRiskIncidentInput
): Promise<IncidentPersistenceResult> {
  const logWriteStatus = input.logWriteStatus;
  const result: IncidentPersistenceResult = {
    dbWriteStatus: "unknown",
    logWriteStatus,
    incident: null,
    duplicate: false,
  };

  try {
    const doc = await StorageServingIncident.create({
      correlationId: input.correlationId,
      incidentKey: incidentKeyFor(input.correlationId),
      recordId: input.recordId ?? null,
      key: input.key,
      purpose: input.purpose ?? "",
      namespace: input.namespace ?? "",
      provenance: { via: "probe_reject_path", at: new Date() },
      recordAccessBlocked: input.recordAccessBlocked,
      objectUnavailable: input.objectUnavailable,
      cleanupState: input.cleanupState,
      cleanupEvidence: {
        type: input.cleanupEvidenceType ?? "none",
        exactKeyChecked: null,
        at: null,
        operationId: null,
      },
      // P1-1: a NEW incident must be CLAIMABLE immediately. `detected` is not
      // in the reconciliation worker's CLAIMABLE_STATES and nothing ever
      // transitioned it out, so such rows were never processed (write-only
      // dead state). `pending` is the schema default and the documented entry
      // point (detected → pending → retrying). `detected` remains in the enum
      // and the transition table for HISTORICAL rows only — never written
      // again by this code path.
      status: "pending" as IncidentState,
      persistenceLimitation: PERSISTENCE_LIMITATION_TEXT,
      dbWriteStatus: "succeeded",
      logWriteStatus,
    });

    result.dbWriteStatus = "succeeded";
    const lean = doc.toObject ? doc.toObject() : doc;
    result.incident = lean as Record<string, unknown>;
    return result;
  } catch (error) {
    const code = (error as { code?: number | string } | null)?.code;
    if (code === 11000) {
      // Duplicate: the incident already exists (idempotency gate). Re-read to
      // return the REAL row — never fabricate a new one.
      const existing = await reReadIncident(input.correlationId);
      if (existing) {
        result.dbWriteStatus = "succeeded";
        result.duplicate = true;
        result.incident = existing;
        return result;
      }
      // Duplicate reported but row unreadable → unknown (do NOT retry blind).
      result.dbWriteStatus = "unknown";
      return result;
    }

    const classified = classifyDbWriteError(error);
    if (classified === "unknown") {
      // The write may or may not have landed. NO blind retry: re-read once.
      const existing = await reReadIncident(input.correlationId);
      result.dbWriteStatus = existing ? "succeeded" : "unknown";
      result.incident = existing;
      return result;
    }
    // Definite rejection (validation etc.) → failed; still no throw.
    result.dbWriteStatus = "failed";
    return result;
  }
}

/** One idempotency re-read by incidentKey. Returns null when not found. */
export async function reReadIncident(
  correlationId: string
): Promise<Record<string, unknown> | null> {
  try {
    const row = await StorageServingIncident.findOne({
      incidentKey: incidentKeyFor(correlationId),
    }).lean();
    return (row as unknown as Record<string, unknown>) ?? null;
  } catch {
    return null; // re-read itself failed → caller keeps "unknown"
  }
}

/** New correlation-style id for recovery operations (independent trail). */
export function newRecoveryOperationId(): string {
  return newCorrelationIdFallback(`rec-`);
}
