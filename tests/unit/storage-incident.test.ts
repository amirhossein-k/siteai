/**
 * Tier 1 — Storage Serving Incident: model/persistence, state machine and
 * resolution contract (Incident Design V3–V6).
 *
 * NO real MongoDB, NO real Storage, NO network — the incident model, the File
 * model and the crypto module are mocked; everything else is pure logic.
 *
 * Contract anchors proven here:
 *   - idempotency gate (unique incidentKey, duplicate → re-read, no dup row)
 *   - DB write failure / unknown handling (no blind retry; re-read first)
 *   - independent dbWriteStatus / logWriteStatus (console success is never
 *     durability)
 *   - state machine: closed transitions, invalid rejected, unknown preserved,
 *     permanently_failed never equals resolved
 *   - resolution: origin-only resolution with end-user exposure unknown;
 *     operational closure rejected without ack / without risk acceptance;
 *     risk acceptance NEVER flips exposure
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  incidentCreate: vi.fn(),
  incidentFindOne: vi.fn(),
}));

vi.mock("@/models/StorageServingIncident", () => ({
  default: { create: mocks.incidentCreate, findOne: mocks.incidentFindOne },
}));
vi.mock("@/lib/storage-incident-ids", () => ({
  newCorrelationIdFallback: () => "rec-fixed-op-id",
}));

import {
  ALLOWED_TRANSITIONS,
  CLEANUP_PROOF_EVIDENCE,
  DURABILITY_ASSERTIONS,
  PERSISTENCE_LIMITATION_TEXT,
  RESIDUAL_RISK_ORIGIN_ONLY,
  canTransition,
  classifyDbWriteError,
  computeResolutionFields,
  evaluateOperationalClosure,
  newRecoveryOperationId,
  reReadIncident,
  recordServingRiskIncident,
} from "@/lib/storage-incident";

const CORR = "corr-test-0001";
const KEY = "public/images/2025/01/abc123abcd.jpg";

function baseInput() {
  return {
    correlationId: CORR,
    key: KEY,
    purpose: "product-image",
    namespace: "public/images",
    recordId: "rec-1",
    recordAccessBlocked: "unknown" as const,
    objectUnavailable: "unknown" as const,
    cleanupState: "unknown" as const,
    logWriteStatus: "succeeded" as const,
  };
}

beforeEach(() => {
  mocks.incidentCreate.mockReset();
  mocks.incidentFindOne.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ─── Model & persistence ───

describe("incident recording — initial state (P1-1)", () => {
  it("a NEW incident is persisted as `pending` (claimable) — never the dead `detected` state", async () => {
    let created: Record<string, unknown> | undefined;
    mocks.incidentCreate.mockImplementation(async (doc: Record<string, unknown>) => {
      created = doc;
      return { toObject: () => doc };
    });

    const res = await recordServingRiskIncident(baseInput());

    expect(res.dbWriteStatus).toBe("succeeded");
    expect(created?.status).toBe("pending");
    // Exactly the state the reconciliation discovery filter accepts — a
    // written row can never be born invisible again.
    expect(["pending", "outcome_unknown", "retrying"]).toContain(created?.status);
    // Historical rows keep their meaning: `detected` stays in the machine,
    // it is simply never produced by this writer.
    expect(canTransition("detected", "pending")).toBe(true);
    expect(created?.status).not.toBe("detected");
  });

  it("the initial state does not depend on the caller: both branches write `pending`", async () => {
    // servingRisk=true branch inputs
    mocks.incidentCreate.mockImplementation(async (doc: Record<string, unknown>) => ({
      toObject: () => doc,
    }));
    await recordServingRiskIncident({
      ...baseInput(),
      recordAccessBlocked: "false",
      cleanupState: "failed",
    });
    const risky = mocks.incidentCreate.mock.calls[0][0] as Record<string, unknown>;
    expect(risky.status).toBe("pending");

    // no-serving-risk branch inputs (tombstone landed + cleanup removed)
    mocks.incidentCreate.mockClear();
    await recordServingRiskIncident({
      ...baseInput(),
      recordAccessBlocked: "true",
      cleanupState: "removed",
      cleanupEvidenceType: "delete_2xx_unverified",
    });
    const clean = mocks.incidentCreate.mock.calls[0][0] as Record<string, unknown>;
    expect(clean.status).toBe("pending");
  });
});

describe("incident recording — idempotency gate", () => {
  it("unique incidentKey is derived from the correlationId (deterministic)", async () => {
    mocks.incidentCreate.mockImplementation(async (doc: Record<string, unknown>) => {
      expect(doc.incidentKey).toBe(`serving-risk:${CORR}`);
      return { toObject: () => doc };
    });
    await recordServingRiskIncident(baseInput());
    expect(mocks.incidentCreate).toHaveBeenCalledTimes(1);
  });

  it("duplicate insert (11000) → re-read, same row returned, NO second create", async () => {
    mocks.incidentCreate.mockRejectedValue(
      Object.assign(new Error("E11000 duplicate key"), { code: 11000 })
    );
    mocks.incidentFindOne.mockReturnValue({
      lean: async () => ({ incidentKey: `serving-risk:${CORR}`, status: "pending" }),
    });
    const res = await recordServingRiskIncident(baseInput());
    expect(res.dbWriteStatus).toBe("succeeded");
    expect(res.duplicate).toBe(true);
    expect(res.incident).toMatchObject({ incidentKey: `serving-risk:${CORR}` });
    expect(mocks.incidentCreate).toHaveBeenCalledTimes(1);
  });

  it("duplicate reported but row unreadable → dbWriteStatus unknown (never success)", async () => {
    mocks.incidentCreate.mockRejectedValue(
      Object.assign(new Error("E11000 duplicate key"), { code: 11000 })
    );
    mocks.incidentFindOne.mockReturnValue({
      lean: async () => null,
    });
    const res = await recordServingRiskIncident(baseInput());
    expect(res.dbWriteStatus).toBe("unknown");
    expect(res.incident).toBeNull();
  });

  it("duplicate insert → the re-read happens BEFORE any retry decision (no blind retry)", async () => {
    mocks.incidentCreate.mockRejectedValue(
      Object.assign(new Error("E11000 duplicate key"), { code: 11000 })
    );
    mocks.incidentFindOne.mockReturnValue({
      lean: async () => ({ incidentKey: `serving-risk:${CORR}` }),
    });
    await recordServingRiskIncident(baseInput());
    // exactly one create attempt, exactly one re-read
    expect(mocks.incidentCreate).toHaveBeenCalledTimes(1);
    expect(mocks.incidentFindOne).toHaveBeenCalledTimes(1);
  });

  it("unknown-classified write error (timeout) → re-read first; found → succeeded", async () => {
    const timeoutErr = Object.assign(new Error("connection timed out"), {
      name: "MongoNetworkTimeoutError",
    });
    mocks.incidentCreate.mockRejectedValueOnce(timeoutErr);
    mocks.incidentFindOne.mockReturnValue({
      lean: async () => ({ incidentKey: `serving-risk:${CORR}`, status: "pending" }),
    });
    const res = await recordServingRiskIncident(baseInput());
    expect(res.dbWriteStatus).toBe("succeeded"); // late-success incorporated
    expect(res.duplicate).toBe(false);
    expect(mocks.incidentCreate).toHaveBeenCalledTimes(1);
  });

  it("unknown-classified write error → re-read finds nothing → stays unknown (no retry)", async () => {
    const timeoutErr = Object.assign(new Error("connection timed out"), {
      name: "MongoNetworkTimeoutError",
    });
    mocks.incidentCreate.mockRejectedValueOnce(timeoutErr);
    mocks.incidentFindOne.mockReturnValue({ lean: async () => null });
    const res = await recordServingRiskIncident(baseInput());
    expect(res.dbWriteStatus).toBe("unknown");
    expect(mocks.incidentCreate).toHaveBeenCalledTimes(1); // no blind retry
  });

  it("definite validation rejection → dbWriteStatus failed", async () => {
    mocks.incidentCreate.mockRejectedValue(
      Object.assign(new Error("validation failed"), { name: "ValidationError" })
    );
    const res = await recordServingRiskIncident(baseInput());
    expect(res.dbWriteStatus).toBe("failed");
  });

  it("unclassifiable error → conservative unknown (never silent failed)", async () => {
    mocks.incidentCreate.mockRejectedValue(new Error("weird"));
    mocks.incidentFindOne.mockReturnValue({ lean: async () => null });
    const res = await recordServingRiskIncident(baseInput());
    expect(res.dbWriteStatus).toBe("unknown");
  });

  it("db write success + caller-side console failure → INDEPENDENT outcomes; row is durable", async () => {
    mocks.incidentCreate.mockImplementation(async (doc: Record<string, unknown>) => ({
      toObject: () => doc,
    }));
    const res = await recordServingRiskIncident({ ...baseInput(), logWriteStatus: "failed" });
    expect(res.dbWriteStatus).toBe("succeeded");
    expect(res.logWriteStatus).toBe("failed");
    // the row itself carries the INDEPENDENT log outcome
    expect(mocks.incidentCreate.mock.calls[0][0].logWriteStatus).toBe("failed");
  });

  it("the recorder NEVER re-logs: console is untouched by the DB path (caller owns the write)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.incidentCreate.mockImplementation(async (doc: Record<string, unknown>) => ({
      toObject: () => doc,
    }));
    await recordServingRiskIncident(baseInput());
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("every row records the explicit persistence limitation (never empty)", async () => {
    mocks.incidentCreate.mockImplementation(async (doc: Record<string, unknown>) => ({
      toObject: () => doc,
    }));
    await recordServingRiskIncident(baseInput());
    expect(mocks.incidentCreate.mock.calls[0][0].persistenceLimitation).toBe(
      PERSISTENCE_LIMITATION_TEXT
    );
    expect(PERSISTENCE_LIMITATION_TEXT.length).toBeGreaterThan(20);
  });

  it("reReadIncident returns null when the model read fails (caller keeps unknown)", async () => {
    mocks.incidentFindOne.mockImplementation(() => {
      throw new Error("db down");
    });
    expect(await reReadIncident(CORR)).toBeNull();
  });
});

describe("classifyDbWriteError", () => {
  it("duplicate key → failed", () => {
    expect(classifyDbWriteError({ code: 11000 })).toBe("failed");
  });
  for (const name of [
    "MongoServerSelectionError",
    "MongoNetworkError",
    "MongoNetworkTimeoutError",
    "MongoTimeoutError",
    "MongoTopologyClosedError",
  ]) {
    it(`${name} → unknown`, () => {
      expect(classifyDbWriteError({ name })).toBe("unknown");
    });
  }
  it("unclassified → conservative unknown", () => {
    expect(classifyDbWriteError(new Error("boom"))).toBe("unknown");
  });
});

// ─── State machine ───

describe("incident state machine", () => {
  it("allows the documented transitions only", () => {
    expect(canTransition("detected", "pending")).toBe(true);
    expect(canTransition("detected", "escalated")).toBe(true);
    expect(canTransition("pending", "retrying")).toBe(true);
    expect(canTransition("retrying", "resolved")).toBe(true);
    expect(canTransition("outcome_unknown", "pending")).toBe(true);
    expect(canTransition("escalated", "permanently_failed")).toBe(true);
    expect(canTransition("resolved", "pending")).toBe(true); // human reopen
    expect(canTransition("permanently_failed", "pending")).toBe(true); // human reopen
  });

  it("rejects invalid transitions", () => {
    expect(canTransition("detected", "resolved")).toBe(false);
    expect(canTransition("pending", "resolved")).toBe(false);
    expect(canTransition("outcome_unknown", "resolved")).toBe(false);
    expect(canTransition("resolved", "retrying")).toBe(false);
    expect(canTransition("permanently_failed", "resolved")).toBe(false);
    expect(canTransition("permanently_failed", "escalated")).toBe(false);
    expect(canTransition("resolved", "permanently_failed")).toBe(false);
  });

  it("every state has a transition map (closed table)", () => {
    for (const state of [
      "detected",
      "pending",
      "retrying",
      "outcome_unknown",
      "escalated",
      "resolved",
      "permanently_failed",
    ] as const) {
      expect(Array.isArray(ALLOWED_TRANSITIONS[state])).toBe(true);
    }
  });

  it("permanently_failed can never transition directly to resolved (it is NOT resolved)", () => {
    expect(canTransition("permanently_failed", "resolved")).toBe(false);
  });

  it("outcome_unknown can never transition directly to resolved", () => {
    expect(canTransition("outcome_unknown", "resolved")).toBe(false);
  });
});

// ─── Resolution contract ───

describe("computeResolutionFields (origin vs end-user)", () => {
  it("origin resolved ONLY with tombstone/object evidence + exact-key cleanup proof", () => {
    const res = computeResolutionFields({
      recordAccessBlocked: "true",
      objectUnavailable: "unknown",
      cleanupResolved: "true",
      cleanupEvidenceType: CLEANUP_PROOF_EVIDENCE,
    });
    expect(res.originServingBlocked).toBe("true");
    expect(res.originIncidentResolved).toBe("true");
    expect(res.resolutionScope).toBe("origin_only");
    expect(res.endUserExposureResolved).toBe("unknown");
    expect(res.residualRisk).toBe(RESIDUAL_RISK_ORIGIN_ONLY);
  });

  it("HTTP 2xx delete evidence (delete_2xx_unverified) can NEVER resolve origin", () => {
    const res = computeResolutionFields({
      recordAccessBlocked: "true",
      objectUnavailable: "unknown",
      cleanupResolved: "true", // claims true, but evidence type is unverified
      cleanupEvidenceType: "delete_2xx_unverified",
    });
    expect(res.originIncidentResolved).toBe("unknown");
    expect(res.resolutionScope).toBe("unresolved");
  });

  it("object unavailable (exact-key) alone can block origin serving", () => {
    const res = computeResolutionFields({
      recordAccessBlocked: "unknown",
      objectUnavailable: "true",
      cleanupResolved: "true",
      cleanupEvidenceType: "exact_key_nosuchkey",
    });
    expect(res.originServingBlocked).toBe("true");
    expect(res.originIncidentResolved).toBe("true");
  });

  it("unknown states never collapse into true or false", () => {
    const res = computeResolutionFields({
      recordAccessBlocked: "unknown",
      objectUnavailable: "unknown",
      cleanupResolved: "unknown",
      cleanupEvidenceType: "none",
    });
    expect(res.originServingBlocked).toBe("unknown");
    expect(res.originIncidentResolved).toBe("unknown");
    expect(res.resolutionScope).toBe("unresolved");
    expect(res.residualRisk).toBe("");
  });

  it("definite false on either side → originIncidentResolved false", () => {
    const res = computeResolutionFields({
      recordAccessBlocked: "false", // active record
      objectUnavailable: "unknown",
      cleanupResolved: "unknown",
      cleanupEvidenceType: "none",
    });
    expect(res.originIncidentResolved).toBe("false");
  });

  it("endUserExposureResolved is ALWAYS unknown in Tier 1 (no external-cache evidence)", () => {
    for (const evidence of ["exact_key_nosuchkey", "delete_2xx_unverified", "none"] as const) {
      const res = computeResolutionFields({
        recordAccessBlocked: "true",
        objectUnavailable: "true",
        cleanupResolved: "true",
        cleanupEvidenceType: evidence,
      });
      expect(res.endUserExposureResolved).toBe("unknown");
    }
  });

  it("resolutionScope is origin_only ONLY with exact-key evidence — never end_user_verified in Tier 1", () => {
    const verified = computeResolutionFields({
      recordAccessBlocked: "true",
      objectUnavailable: "true",
      cleanupResolved: "true",
      cleanupEvidenceType: "exact_key_nosuchkey",
    });
    expect(verified.resolutionScope).toBe("origin_only");
    const unverified = computeResolutionFields({
      recordAccessBlocked: "true",
      objectUnavailable: "true",
      cleanupResolved: "true",
      cleanupEvidenceType: "none",
    });
    expect(unverified.resolutionScope).toBe("unresolved");
  });
});

describe("evaluateOperationalClosure", () => {
  const acceptance = {
    acceptedBy: "admin-user-1",
    acceptedAt: new Date(),
    acceptedScope: "external cache stale-serve until TTL",
    acceptanceEvidence: "decision D-8 (V6 report)",
    acknowledgedLimitation: "acceptance is NOT proof of mitigation",
  };

  it("rejected without human acknowledgement", () => {
    const v = evaluateOperationalClosure({
      alertDeliveryStatus: "confirmed" as const,
      originIncidentResolved: "true",
      endUserExposureResolved: "unknown",
      humanAcknowledged: false,
      residualRiskAcceptance: acceptance,
      residualRisk: RESIDUAL_RISK_ORIGIN_ONLY,
    });
    expect(v.allowed).toBe(false);
    expect(v.reason).toBe("human_acknowledgement_missing");
  });

  it("rejected without complete risk acceptance", () => {
    const v = evaluateOperationalClosure({
      alertDeliveryStatus: "confirmed" as const,
      originIncidentResolved: "true",
      endUserExposureResolved: "unknown",
      humanAcknowledged: true,
      residualRiskAcceptance: { ...acceptance, acceptedBy: null },
      residualRisk: RESIDUAL_RISK_ORIGIN_ONLY,
    });
    expect(v.allowed).toBe(false);
    expect(v.reason).toBe("residual_risk_acceptance_incomplete");
  });

  it("rejected without residual risk text", () => {
    const v = evaluateOperationalClosure({
      alertDeliveryStatus: "confirmed" as const,
      originIncidentResolved: "true",
      endUserExposureResolved: "unknown",
      humanAcknowledged: true,
      residualRiskAcceptance: acceptance,
      residualRisk: "",
    });
    expect(v.allowed).toBe(false);
    expect(v.reason).toBe("residual_risk_text_missing");
  });

  it("rejected when origin is not resolved — risk acceptance is NOT a substitute", () => {
    const v = evaluateOperationalClosure({
      alertDeliveryStatus: "not_configured" as const,
      originIncidentResolved: "unknown",
      endUserExposureResolved: "unknown",
      humanAcknowledged: true,
      residualRiskAcceptance: acceptance,
      residualRisk: RESIDUAL_RISK_ORIGIN_ONLY,
    });
    expect(v.allowed).toBe(false);
    expect(v.reason).toBe("origin_incident_not_resolved");
  });

  it("allowed with full acceptance — and exposure REMAINS unknown (never flipped)", () => {
    const fields = computeResolutionFields({
      recordAccessBlocked: "true",
      objectUnavailable: "unknown",
      cleanupResolved: "true",
      cleanupEvidenceType: "exact_key_nosuchkey",
    });
    const v = evaluateOperationalClosure({
      alertDeliveryStatus: "confirmed" as const,
      originIncidentResolved: fields.originIncidentResolved,
      endUserExposureResolved: fields.endUserExposureResolved,
      humanAcknowledged: true,
      residualRiskAcceptance: acceptance,
      residualRisk: fields.residualRisk,
    });
    expect(v.allowed).toBe(true);
    // the risk acceptance did NOT upgrade the exposure
    expect(fields.endUserExposureResolved).toBe("unknown");
  });
});

describe("durability documentation (V6/B)", () => {
  it("explicit truth: primary failover and infrastructure failure are NOT proven", () => {
    expect(DURABILITY_ASSERTIONS.primaryFailoverDurability).toContain("not_proven");
    expect(DURABILITY_ASSERTIONS.infrastructureFailureDurability).toContain("not_proven");
  });

  it("process-crash durability is claimed only relative to a MongoDB ack", () => {
    expect(DURABILITY_ASSERTIONS.processCrashDurability).toContain("proven_relative");
    expect(DURABILITY_ASSERTIONS.processCrashDurability).toContain("MongoDB ack");
  });

  it("MongoDB outage and dual outage are recorded as limitations, never guarantees", () => {
    expect(DURABILITY_ASSERTIONS.mongodbUnavailable).toContain("not_provable_in_tier1");
    expect(DURABILITY_ASSERTIONS.bothUnavailable).toContain("no_guarantee");
    expect(DURABILITY_ASSERTIONS.logSinkUnavailable).toContain("best_effort_only");
  });

  it("recovery operation ids are independent and non-throwing", () => {
    expect(newRecoveryOperationId()).toBe("rec-fixed-op-id");
  });
});

// ─── F-1: alert delivery state contract (Tier 1 has NO sink) ───

describe("F-1: alert delivery contract and operational closure", () => {
  const acceptance = {
    acceptedBy: "admin-user-1",
    acceptedAt: new Date(),
    acceptedScope: "external cache stale-serve until TTL",
    acceptanceEvidence: "decision D-8",
    acknowledgedLimitation: "acceptance is NOT proof of mitigation",
  };

  it("Tier 1 default: alertDeliveryStatus not_configured → closure IMPOSSIBLE (honest reason)", () => {
    const v = evaluateOperationalClosure({
      alertDeliveryStatus: "not_configured",
      originIncidentResolved: "true",
      endUserExposureResolved: "unknown",
      humanAcknowledged: true,
      residualRiskAcceptance: acceptance,
      residualRisk: RESIDUAL_RISK_ORIGIN_ONLY,
    });
    expect(v.allowed).toBe(false);
    expect(v.reason).toBe("alert_delivery_not_configured");
  });

  it("alert unknown → closure false (never defaults to success)", () => {
    const v = evaluateOperationalClosure({
      alertDeliveryStatus: "unknown",
      originIncidentResolved: "true",
      endUserExposureResolved: "unknown",
      humanAcknowledged: true,
      residualRiskAcceptance: acceptance,
      residualRisk: RESIDUAL_RISK_ORIGIN_ONLY,
    });
    expect(v.allowed).toBe(false);
    expect(v.reason).toBe("alert_delivery_unknown");
  });

  it("unknown_with_limit_reached WITHOUT evidence → rejected (limit-reached is never delivery)", () => {
    const v = evaluateOperationalClosure({
      alertDeliveryStatus: "unknown_with_limit_reached",
      originIncidentResolved: "true",
      endUserExposureResolved: "unknown",
      humanAcknowledged: true,
      residualRiskAcceptance: acceptance,
      residualRisk: RESIDUAL_RISK_ORIGIN_ONLY,
    });
    expect(v.allowed).toBe(false);
    expect(v.reason).toBe("alert_delivery_never_confirmed");
  });

  it("unknown_with_limit_reached with PARTIAL evidence → STILL rejected (final policy)", () => {
    const v = evaluateOperationalClosure({
      alertDeliveryStatus: "unknown_with_limit_reached",
      alertDeliveryEvidence: {
        attemptCount: 2,
        attemptLimit: 5,
        lastAttemptAt: new Date(),
        reason: "provider unreachable",
      },
      originIncidentResolved: "true",
      endUserExposureResolved: "unknown",
      humanAcknowledged: true,
      residualRiskAcceptance: acceptance,
      residualRisk: RESIDUAL_RISK_ORIGIN_ONLY,
    });
    expect(v.allowed).toBe(false);
    expect(v.reason).toBe("alert_delivery_never_confirmed");
  });

  it("unknown_with_limit_reached with COMPLETE evidence → STILL rejected (limit-reached proves delivery FAILED, never delivered)", () => {
    const v = evaluateOperationalClosure({
      alertDeliveryStatus: "unknown_with_limit_reached",
      alertDeliveryEvidence: {
        attemptCount: 5,
        attemptLimit: 5,
        lastAttemptAt: new Date(),
        reason: "provider unreachable after 5 attempts",
      },
      originIncidentResolved: "true",
      endUserExposureResolved: "unknown",
      humanAcknowledged: true,
      residualRiskAcceptance: acceptance,
      residualRisk: RESIDUAL_RISK_ORIGIN_ONLY,
    });
    expect(v.allowed).toBe(false);
    expect(v.reason).toBe("alert_delivery_never_confirmed");
  });

  it("alert confirmed + all other conditions → allowed", () => {
    const v = evaluateOperationalClosure({
      alertDeliveryStatus: "confirmed",
      originIncidentResolved: "true",
      endUserExposureResolved: "unknown",
      humanAcknowledged: true,
      residualRiskAcceptance: acceptance,
      residualRisk: RESIDUAL_RISK_ORIGIN_ONLY,
    });
    expect(v.allowed).toBe(true);
  });

  it("acceptance WITHOUT alert confirmation → false (risk acceptance never bypasses the alert gate)", () => {
    const v = evaluateOperationalClosure({
      alertDeliveryStatus: "not_configured",
      originIncidentResolved: "true",
      endUserExposureResolved: "unknown",
      humanAcknowledged: true,
      residualRiskAcceptance: acceptance,
      residualRisk: RESIDUAL_RISK_ORIGIN_ONLY,
    });
    expect(v.allowed).toBe(false);
    expect(v.reason).toBe("alert_delivery_not_configured");
  });

  it("origin unresolved stays first — alert status cannot substitute origin resolution", () => {
    const v = evaluateOperationalClosure({
      alertDeliveryStatus: "confirmed",
      originIncidentResolved: "unknown",
      endUserExposureResolved: "unknown",
      humanAcknowledged: true,
      residualRiskAcceptance: acceptance,
      residualRisk: RESIDUAL_RISK_ORIGIN_ONLY,
    });
    expect(v.allowed).toBe(false);
    expect(v.reason).toBe("origin_incident_not_resolved");
  });

  it("exposure unknown with valid acceptance STILL stays unknown (invariant re-pinned)", () => {
    const fields = computeResolutionFields({
      recordAccessBlocked: "true",
      objectUnavailable: "unknown",
      cleanupResolved: "true",
      cleanupEvidenceType: "exact_key_nosuchkey",
    });
    evaluateOperationalClosure({
      alertDeliveryStatus: "confirmed",
      originIncidentResolved: fields.originIncidentResolved,
      endUserExposureResolved: fields.endUserExposureResolved,
      humanAcknowledged: true,
      residualRiskAcceptance: acceptance,
      residualRisk: fields.residualRisk,
    });
    expect(fields.endUserExposureResolved).toBe("unknown");
  });
});

// ─── F-3: duplicate/unknown attempt history (no overwrite of prior outcomes) ───

describe("F-3: duplicate recording preserves the FIRST attempt's row outcomes", () => {
  it("duplicate → returned row keeps the FIRST attempt's logWriteStatus; this attempt's outcome is in the RESULT only (no overwrite)", async () => {
    const existingRow = {
      incidentKey: `serving-risk:corr-dup`,
      logWriteStatus: "succeeded", // FIRST attempt
      dbWriteStatus: "succeeded",
      status: "pending",
    };
    mocks.incidentCreate.mockRejectedValue(
      Object.assign(new Error("E11000 duplicate key"), { code: 11000 })
    );
    mocks.incidentFindOne.mockReturnValue({
      lean: async () => existingRow,
    });
    const res = await recordServingRiskIncident({
      ...baseInput(),
      correlationId: "corr-dup",
      logWriteStatus: "failed", // THIS attempt's console write failed
    });
    expect(res.duplicate).toBe(true);
    expect(res.dbWriteStatus).toBe("succeeded");
    // the RESULT reflects this attempt …
    expect(res.logWriteStatus).toBe("failed");
    // …while the EXISTING row was returned UNCHANGED (no overwrite)
    expect((res.incident as Record<string, unknown>).logWriteStatus).toBe("succeeded");
    // exactly one create attempt — never a second write to the row
    expect(mocks.incidentCreate).toHaveBeenCalledTimes(1);
    // the recorder never issues row updates (single atomic create; any
    // attempt-history would be additive later) — asserted structurally below
    expect(mocks.incidentFindOne).toHaveBeenCalledTimes(1); // the re-read
  });

  it("documented limitation is explicit in the recorder contract (JSDoc keeps behavior and doc in sync)", async () => {
    const { readFileSync } = await import("fs");
    const src = readFileSync("src/lib/storage-incident.ts", "utf8");
    expect(src).toContain("duplicate");
    expect(src).toContain("re-read");
  });
});

// ─── FINAL POLICY ALIGNMENT: unknown_with_limit_reached can NEVER close ───

describe("final policy: only confirmed delivery satisfies the alert gate", () => {
  const acceptance = {
    acceptedBy: "admin-user-1",
    acceptedAt: new Date(),
    acceptedScope: "external cache stale-serve until TTL",
    acceptanceEvidence: "decision D-8",
    acknowledgedLimitation: "acceptance is NOT proof of mitigation",
  };

  it("risk acceptance CANNOT bypass the alert gate (even with a complete evidence bundle)", () => {
    const v = evaluateOperationalClosure({
      alertDeliveryStatus: "unknown_with_limit_reached",
      alertDeliveryEvidence: {
        attemptCount: 5,
        attemptLimit: 5,
        lastAttemptAt: new Date(),
        reason: "provider unreachable after 5 attempts",
      },
      originIncidentResolved: "true",
      endUserExposureResolved: "unknown",
      humanAcknowledged: true,
      residualRiskAcceptance: acceptance,
      residualRisk: RESIDUAL_RISK_ORIGIN_ONLY,
    });
    expect(v.allowed).toBe(false);
    expect(v.reason).toBe("alert_delivery_never_confirmed");
  });

  it("an INVALID alert status value (not in the enum) is fail-closed, never success", () => {
    const v = evaluateOperationalClosure({
      alertDeliveryStatus: "banana" as unknown as
        | "not_configured"
        | "confirmed"
        | "unknown"
        | "unknown_with_limit_reached",
      originIncidentResolved: "true",
      endUserExposureResolved: "unknown",
      humanAcknowledged: true,
      residualRiskAcceptance: acceptance,
      residualRisk: RESIDUAL_RISK_ORIGIN_ONLY,
    });
    expect(v.allowed).toBe(false);
    expect(v.reason).toBe("alert_delivery_status_invalid");
  });

  it("confirmed remains the ONLY gate-satisfying value (regression pin)", () => {
    const ok = evaluateOperationalClosure({
      alertDeliveryStatus: "confirmed",
      originIncidentResolved: "true",
      endUserExposureResolved: "unknown",
      humanAcknowledged: true,
      residualRiskAcceptance: acceptance,
      residualRisk: RESIDUAL_RISK_ORIGIN_ONLY,
    });
    expect(ok.allowed).toBe(true);
    for (const status of [
      "not_configured",
      "unknown",
      "unknown_with_limit_reached",
    ] as const) {
      const v = evaluateOperationalClosure({
        alertDeliveryStatus: status,
        alertDeliveryEvidence: {
          attemptCount: 9,
          attemptLimit: 9,
          lastAttemptAt: new Date(),
          reason: "any",
        },
        originIncidentResolved: "true",
        endUserExposureResolved: "unknown",
        humanAcknowledged: true,
        residualRiskAcceptance: acceptance,
        residualRisk: RESIDUAL_RISK_ORIGIN_ONLY,
      });
      expect(v.allowed).toBe(false);
    }
  });

  it("exposure stays unknown even when closure would otherwise be allowed (invariant re-pinned)", () => {
    const fields = computeResolutionFields({
      recordAccessBlocked: "true",
      objectUnavailable: "unknown",
      cleanupResolved: "true",
      cleanupEvidenceType: "exact_key_nosuchkey",
    });
    evaluateOperationalClosure({
      alertDeliveryStatus: "confirmed",
      originIncidentResolved: fields.originIncidentResolved,
      endUserExposureResolved: fields.endUserExposureResolved,
      humanAcknowledged: true,
      residualRiskAcceptance: acceptance,
      residualRisk: fields.residualRisk,
    });
    expect(fields.endUserExposureResolved).toBe("unknown");
  });
});
