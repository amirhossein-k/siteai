import mongoose from "mongoose";

/**
 * Tier 1 — Storage Serving Incident store (Incident Design contract V3–V6).
 *
 * One row per serving-risk event detected on the public-upload rejection
 * path (src/app/api/upload/route.ts → rejectPersistedPublicUpload). The row
 * is the DURABLE record for reconciliation and manual recovery — it does NOT
 * prove durability beyond what MongoDB itself provides (see the durability
 * truth table in docs/storage-incident-contract.md).
 *
 * CONTRACT anchors (owner-approved design, sessions V3–V6):
 *   - Idempotency: at most one incident per `incidentKey`
 *     (`serving-risk:<correlationId>`) via a unique partial index — the same
 *     pattern as SmsLog's dedupeKey (src/models/SmsLog.js:170–175).
 *   - NO TTL index: an incident is an audit record and is never auto-deleted
 *     (same policy as SmsLog.js:18–19).
 *   - Tri-state booleans are stored as String enums ("true"/"false"/
 *     "unknown") so that an unresolved state can never be silently coerced
 *     into a definite one. `unknown` NEVER auto-becomes true/false.
 *   - HTTP 2xx from DeleteObject is NEVER evidence of removal
 *     (`cleanupEvidence.type` must be `exact_key_nosuchkey` for
 *     `cleanupResolved = "true"`).
 *   - Risk acceptance (`residualRiskAcceptance`) is an audit event and NEVER
 *     implies mitigation or `endUserExposureResolved = "true"`.
 *   - No new physical-deletion or auto-unmark path is introduced by this
 *     model: reconciliation may only MARK (atomic conditional tombstone) and
 *     only under the seven V3 conditions.
 *
 * PRIVACY/SAFETY notes:
 *   - `key` and `recordId` are stored for exact recovery and are NEVER
 *     rendered into public logs, client responses or error messages without
 *     an operator need (admin-only reconciliation views may show the key —
 *     documented in docs/storage-incident-contract.md). `recordId` is DB-only.
 *   - `lastErrorCode` stores a short sanitized code only — never a raw error
 *     message (a driver error can embed the connection string).
 */
const StorageServingIncidentSchema = new mongoose.Schema(
  {
    // ─── Identity & deduplication ───
    // Correlation id of the rejected upload request (generated at request
    // scope in the POST handler — never a secret).
    correlationId: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    // Deterministic idempotency identity: `serving-risk:<correlationId>`.
    // Backed by a unique partial index — the atomic insertion gate.
    incidentKey: {
      type: String,
      required: true,
      trim: true,
      maxlength: 180,
    },
    // EXACT File document id (from File.create of the SAME request) — DB-only,
    // never rendered into logs/responses without operator need.
    recordId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "File",
      default: null,
    },
    // Exact storage object key (required for exact-key recovery). DB-only.
    key: {
      type: String,
      required: true,
      trim: true,
      maxlength: 512,
    },
    purpose: {
      type: String,
      default: "",
      trim: true,
      maxlength: 64,
    },
    namespace: {
      type: String,
      default: "",
      trim: true,
      maxlength: 64,
    },
    // Provenance: how this object relates to the upload/reject path. Re-mark
    // (§7 of the contract) REQUIRES this to be present — never mark an object
    // whose link to this request is not proven.
    provenance: {
      type: new mongoose.Schema(
        {
          // "probe_reject_path" — detected in rejectPersistedPublicUpload of
          // the same request that created the object and the record.
          via: { type: String, enum: ["probe_reject_path"], required: true },
          at: { type: Date, required: true },
        },
        { _id: false }
      ),
      required: true,
    },

    // ─── Origin state (tri-state, "true" | "false" | "unknown") ───
    // recordAccessBlocked is "true" ONLY with a valid tombstone observation in
    // MongoDB (deleteMarkedAt set on the exact record).
    recordAccessBlocked: {
      type: String,
      enum: ["true", "false", "unknown"],
      default: "unknown",
    },
    // objectUnavailable is "true" ONLY with valid exact-key Storage evidence
    // (NoSuchKey/NotFound) — never from HTTP 2xx of a delete, never from a
    // non-Storage source.
    objectUnavailable: {
      type: String,
      enum: ["true", "false", "unknown"],
      default: "unknown",
    },
    objectUnavailableEvidence: {
      type: new mongoose.Schema(
        {
          source: {
            type: String,
            enum: ["none", "storage_exact_key_probe"],
            default: "none",
          },
          at: { type: Date, default: null },
          operationId: { type: String, default: null },
        },
        { _id: false }
      ),
      default: null,
    },
    // Derived (V6/A): "true" iff recordAccessBlocked==="true" OR
    // objectUnavailable==="true"; "false" iff both "false"; else "unknown".
    originServingBlocked: {
      type: String,
      enum: ["true", "false", "unknown"],
      default: "unknown",
    },
    // Derived (V6/A): "true" iff originServingBlocked==="true" AND
    // cleanupResolved==="true" — no unknown may auto-collapse into true.
    originIncidentResolved: {
      type: String,
      enum: ["true", "false", "unknown"],
      default: "unknown",
    },

    // ─── Cleanup ───
    cleanupResolved: {
      type: String,
      enum: ["true", "false", "unknown"],
      default: "unknown",
    },
    // Evidence type for cleanupResolved: ONLY `exact_key_nosuchkey` may back
    // "true". `delete_2xx_unverified` (an HTTP 2xx delete without a confirming
    // probe) can NEVER set cleanupResolved to "true".
    cleanupEvidence: {
      type: new mongoose.Schema(
        {
          type: {
            type: String,
            enum: [
              "none",
              "delete_2xx_unverified",
              "exact_key_nosuchkey",
            ],
            default: "none",
          },
          exactKeyChecked: { type: String, default: null, maxlength: 512 },
          at: { type: Date, default: null },
          operationId: { type: String, default: null },
        },
        { _id: false }
      ),
      default: null,
    },
    // coarse cleanup state at detection time (from the reject path)
    cleanupState: {
      type: String,
      enum: ["removed", "failed", "unknown"],
      default: "unknown",
    },

    // ─── End-user exposure (V5/V6) ───
    // "true" requires evidence for EVERY delivery path (app origin, external
    // proxy cache, CDN, browser cache). In the current architecture external
    // cache evidence is UNKNOWN — this stays "unknown" unless that evidence
    // exists. Risk acceptance NEVER sets this to "true".
    endUserExposureResolved: {
      type: String,
      enum: ["true", "false", "unknown"],
      default: "unknown",
    },
    // Dashboard-facing scope guard (V6/A): `incidentResolved` must never be
    // displayed without this field. "origin_only" while external-cache
    // evidence is unknown.
    resolutionScope: {
      type: String,
      enum: ["origin_only", "end_user_verified", "unresolved"],
      default: "unresolved",
    },
    // Explicit residual-risk text (e.g. external cache may serve a stale
    // copy until its own TTL — the 60s internal window from
    // public-delivery.ts governs ONLY the internal cache).
    residualRisk: {
      type: String,
      default: "",
      maxlength: 2000,
    },

    // ─── Persistence (independent per-path outcomes — V3/B) ───
    // Outcome of THIS row's own DB write: "succeeded" (row exists), "failed"
    // (definite rejection) or "unknown" (timeout/connection — re-read before
    // any retry; no blind retry).
    dbWriteStatus: {
      type: String,
      enum: ["succeeded", "failed", "unknown"],
      default: "succeeded",
    },
    // Independent outcome of the console-log write for this incident. Success
    // of console logging is NEVER proof of durability.
    logWriteStatus: {
      type: String,
      enum: ["succeeded", "failed", "unknown"],
      default: "unknown",
    },
    // Explicit durability limitation text (never empty in Tier 1).
    persistenceLimitation: {
      type: String,
      default: "",
      maxlength: 2000,
    },

    // ─── Recovery / reconciliation ───
    // State machine (see src/lib/storage-incident.ts ALLOWED_TRANSITIONS):
    // detected → pending → retrying → outcome_unknown/escalated/resolved;
    // escalated → permanently_failed|pending (human only) ...
    status: {
      type: String,
      enum: [
        "detected",
        "pending",
        "retrying",
        "outcome_unknown",
        "escalated",
        "resolved",
        "permanently_failed",
      ],
      default: "pending",
      required: true,
      index: true,
    },
    attemptCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    lastAttemptAt: {
      type: Date,
      default: null,
    },
    nextAttemptAt: {
      type: Date,
      default: null,
    },
    // Short sanitized error code only — never a raw message/stack.
    lastErrorCode: {
      type: String,
      default: "",
      maxlength: 80,
    },
    // Atomic-claim fields (payment-cleanup pattern). `claimedAt` older than
    // the claim timeout makes the claim reclaimable — a crashed worker cannot
    // wedge the incident forever.
    claimedAt: {
      type: Date,
      default: null,
    },
    claimedBy: {
      type: String,
      default: null,
      maxlength: 120,
    },
    // ─── Fenced claim (lease generation — MARLOO incident fencing) ───
    // `claimedAt`/`claimedBy` answer "who claims to own this row"; they are
    // NOT a write capability. Authority is the triple below, re-checked in
    // the SAME atomic filter as every worker mutation:
    //   claimToken + claimGeneration + leaseUntil > server-now ($$NOW)
    //
    //   - claimToken: attempt identity written at claim/reclaim time. A stale
    //     worker's token can never match after a successful reclaim.
    //   - claimGeneration: MONOTONIC counter (`$inc` on every claim/reclaim,
    //     including the reclaim of a released row). It is NEVER reset — not
    //     by the final release, not by a human action. A released row keeps
    //     its generation so a resurrected stale worker (same token, older
    //     generation) still cannot write.
    //   - leaseUntil: absolute expiry. An EXPIRED lease cannot authorize a
    //     write even before anyone reclaims: the filter compares it to the
    //     MongoDB server clock ($$NOW) inside the same operation.
    //
    // Field absence ↔ never fenced (legacy rows): the first claim creates
    // generation 1. A null/corrupt generation (non-int, negative, >= int32
    // max, null) can never be claimed or written to — fail-closed.
    claimToken: {
      type: String,
      default: null,
      maxlength: 160,
    },
    claimGeneration: {
      type: Number,
      default: undefined,
      min: 0,
    },
    leaseUntil: {
      type: Date,
      default: null,
    },
    // Audit trail of recovery operations — each with its OWN operation id
    // (independent of the request correlationId).
    recoveryOps: {
      type: [
        new mongoose.Schema(
          {
            operationId: { type: String, required: true, maxlength: 120 },
            opType: {
              type: String,
              enum: ["claim", "probe", "scan", "mark", "evaluate", "close"],
              required: true,
            },
            actor: { type: String, required: true, maxlength: 120 },
            startedAt: { type: Date, required: true },
            finishedAt: { type: Date, default: null },
            outcome: {
              type: String,
              enum: ["succeeded", "failed", "unknown", "skipped"],
              default: "unknown",
            },
            // Short sanitized detail — no secrets, no provider errors.
            detail: { type: String, default: "", maxlength: 400 },
          },
          { _id: false }
        ),
      ],
      default: [],
    },

    // ─── Alert delivery (Tier 1: NOT configured — no sink exists) ───
    // Tier 1 has NO external alert provider. `not_configured` is the honest
    // initial state: console logging is NEVER alert delivery and no fake
    // attempt counts are ever recorded. FINAL POLICY: ONLY `confirmed` (a
    // real delivery confirmation from a future sink) can ever satisfy the
    // operational-closure gate — `unknown_with_limit_reached` NEVER does
    // (hitting the attempt limit proves delivery FAILED, not delivered).
    // No code path in Tier 1 produces any non-default value.
    alertDeliveryStatus: {
      type: String,
      enum: ["not_configured", "confirmed", "unknown", "unknown_with_limit_reached"],
      default: "not_configured",
    },
    // The fields below stay null in Tier 1 (no provider exists): they are
    // reserved for a future sink integration and must only ever hold REAL
    // delivery evidence — never fabricated values.
    alertAttemptCount: {
      type: Number,
      default: null,
      min: 0,
    },
    alertAttemptLimit: {
      type: Number,
      default: null,
      min: 0,
    },
    alertLastAttemptAt: {
      type: Date,
      default: null,
    },
    alertLastErrorCode: {
      type: String,
      default: null,
      maxlength: 80,
    },
    alertDeliveryEvidence: {
      type: String,
      default: null,
      maxlength: 500,
    },

    // ─── Human decision (audit events — never plain overwritable booleans) ───
    humanAcknowledged: {
      type: Boolean,
      default: false,
    },
    acknowledgedBy: {
      type: String,
      default: null,
      maxlength: 120,
    },
    acknowledgedAt: {
      type: Date,
      default: null,
    },
    // Full acceptance record — risk acceptance is NEVER mitigation and NEVER
    // flips endUserExposureResolved to "true".
    residualRiskAcceptance: {
      type: new mongoose.Schema(
        {
          acceptedBy: { type: String, required: true, maxlength: 120 },
          acceptedAt: { type: Date, required: true },
          acceptedScope: { type: String, required: true, maxlength: 500 },
          acceptanceEvidence: { type: String, required: true, maxlength: 500 },
          expiryOrReviewDate: { type: Date, default: null },
          // Explicit statement that acceptance is NOT proof of mitigation.
          acknowledgedLimitation: {
            type: String,
            required: true,
            maxlength: 500,
          },
        },
        { _id: false }
      ),
      default: null,
    },
  },
  { timestamps: true }
);

// Idempotency gate: at most one incident per logical event.
StorageServingIncidentSchema.index(
  { incidentKey: 1 },
  { unique: true, partialFilterExpression: { incidentKey: { $type: "string" } } }
);
// Reconciliation discovery: claimable rows by state, then by next attempt.
StorageServingIncidentSchema.index({ status: 1, nextAttemptAt: 1 });
// Fenced-claim discovery: claimable rows by state, then lease expiry.
StorageServingIncidentSchema.index({ status: 1, leaseUntil: 1 });
StorageServingIncidentSchema.index({ createdAt: -1 });
// NO TTL index — audit retention policy (see SmsLog.js:18–19).

export default mongoose.models.StorageServingIncident ||
  mongoose.model("StorageServingIncident", StorageServingIncidentSchema);
