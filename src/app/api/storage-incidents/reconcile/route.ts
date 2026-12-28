import { NextResponse, NextRequest } from "next/server";
import { dbConnect } from "@/lib/dbConnect";
import { requireRoleOrError } from "@/lib/auth-utils";
import {
  findReconciliableIncidents,
  reconcileIncident,
  resolveFileOutboxDelivery,
  resumeOpenMarkOutboxes,
  type OpenMarkOutboxResumeSummary,
  type ReconcileOutcome,
} from "@/lib/storage-incident-reconcile";
import type { IncidentState } from "@/lib/storage-incident";

/**
 * /api/storage-incidents/reconcile — MANUAL admin trigger for Tier-1 incident
 * reconciliation (Incident Design V3–V6). NO scheduler, NO cron and NO
 * external webhook is wired: the trigger is deliberately human/admin-only.
 *
 * Authorization: admin ONLY (`requireRoleOrError`) on BOTH methods. There is
 * intentionally NO CRON_SECRET bypass in Tier 1 — reconciliation performs
 * domain changes (atomic conditional MARK) that must never run
 * unauthenticated, and the discovery payload includes storage keys.
 *
 *   GET  → READ-ONLY preview: which rows would be processed right now.
 *          No claim, no probe, no mark, no write of any kind.
 *   POST → EXECUTION: claim (fenced) → fresh File read → exact-key READ probe
 *          (never a delete) → fail-closed reference scan → re-mark ONLY under
 *          the seven V3 conditions → resolution persistence + recoveryOps.
 *
 * Both are bounded: `?limit=` is validated to [1, MAX_LIMIT] (invalid → 400),
 * so one request can never sweep an unbounded set of incidents.
 *
 * States that require a human (`escalated`, `resolved`, `permanently_failed`)
 * are never discovered or processed automatically; the fenced claim enforces
 * the same boundary independently.
 *
 * Response: sanitized summaries. `key` is included ONLY for the authenticated
 * admin (needed for manual recovery); `recordId`, credentials, storage
 * endpoints and provider errors are NEVER rendered.
 */

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
/** Safety cap on the Incident-independent open-outbox sweep. */
const MAX_FILE_CYCLE_SWEEP = 20;

const LIMITATIONS = [
  "No scheduler/cron is wired: this endpoint is a manual admin trigger only.",
  "No external alert sink: delivery/acknowledgement is a future owner decision.",
  "Reconciliation never performs physical deletion and never unmarks a record.",
  "Open mark cycles without an incident are resumed File-side only here; their outbox incidentStatus stays honest (never a fabricated push).",
  "Only GET (read-only preview) and POST (execution) exist; any other method is rejected.",
];

function parseLimit(req: NextRequest): { limit: number } | { error: NextResponse } {
  const raw = req.nextUrl?.searchParams?.get("limit") ?? null;
  if (raw === null || raw === "") return { limit: DEFAULT_LIMIT };
  // Digits only: no "+5", "5.0", "1e2" or whitespace — explicit and testable.
  if (!/^[0-9]{1,3}$/.test(raw)) {
    return {
      error: NextResponse.json(
        { error: "مقدار limit نامعتبر است." },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      ),
    };
  }
  const parsed = Number(raw);
  if (parsed < 1 || parsed > MAX_LIMIT) {
    return {
      error: NextResponse.json(
        { error: `مقدار limit باید بین ۱ و ${MAX_LIMIT} باشد.` },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      ),
    };
  }
  return { limit: parsed };
}

interface IncidentRow {
  _id: unknown;
  correlationId?: string;
  key?: string;
  status?: IncidentState;
  nextAttemptAt?: Date | null;
  claimGeneration?: number;
}

/** Admin-only, read-only: what WOULD be processed, no state change. */
export async function GET(req: NextRequest) {
  const { error } = await requireRoleOrError(req, ["admin"]);
  if (error) return error;

  const limit = parseLimit(req);
  if ("error" in limit) return limit.error;

  try {
    await dbConnect();
    const incidents = (await findReconciliableIncidents(limit.limit)) as IncidentRow[];

    return NextResponse.json(
      {
        success: true,
        preview: true,
        examined: incidents.length,
        limit: limit.limit,
        incidents: incidents.map((incident) => ({
          correlationId: incident.correlationId ?? null,
          // Admin-only recovery surface (documented need).
          key: incident.key ?? null,
          status: incident.status ?? null,
          nextAttemptAt: incident.nextAttemptAt ?? null,
          claimGeneration: incident.claimGeneration ?? null,
        })),
        limitations: LIMITATIONS,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch {
    return NextResponse.json(
      { error: "خطا در خواندن رخدادهای قابل بازیابی" },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}

/** Admin-only execution (fenced claims; never touches human-owned states). */
export async function POST(req: NextRequest) {
  const { token, error } = await requireRoleOrError(req, ["admin"]);
  if (error) return error;

  const limit = parseLimit(req);
  if ("error" in limit) return limit.error;

  try {
    await dbConnect();
    const incidents = (await findReconciliableIncidents(limit.limit)) as IncidentRow[];

    const actor = { id: String(token!.id), role: "admin" as const };
    const results: Array<Record<string, unknown>> = [];
    let claimed = 0;
    let resolved = 0;
    let escalated = 0;
    let unknownPreserved = 0;

    for (const incident of incidents) {
      const result = await reconcileIncident(incident._id, actor);
      if (
        result.outcome === "claimed_and_processed" ||
        result.outcome === "marked_origin_resolved" ||
        result.outcome === "marked_cleanup_unresolved"
      ) {
        claimed++;
      }
      if (result.outcome === "marked_origin_resolved") resolved++;
      if (result.outcome === "escalated") escalated++;
      if (result.outcome === "unknown_state_preserved") unknownPreserved++;

      results.push({
        // Correlation handle for support lookup (non-sensitive).
        correlationId: incident.correlationId ?? null,
        // Exact key: admin-only recovery surface (documented need).
        key: incident.key ?? null,
        outcome: result.outcome as ReconcileOutcome,
        originIncidentResolved: result.originIncidentResolved,
        cleanupResolved: result.cleanupResolved,
        recordAccessBlocked: result.recordAccessBlocked,
        objectUnavailable: result.objectUnavailable,
        operationId: result.operationId,
        reason: result.reason ?? null,
      });
    }

    // R-2: bounded, Incident-INDEPENDENT sweep for files whose mark cycle is
    // open AND stale (expired/absent lease, not escalated). Every step stays
    // File-owned (reclaim expired lease → owner completion with the SAME
    // outbox operationId); failures leave the cycle open.
    let fileCycleResume: OpenMarkOutboxResumeSummary | null = null;
    let fileCycleResumeUnavailable = false;
    try {
      fileCycleResume = await resumeOpenMarkOutboxes(
        Math.min(limit.limit, MAX_FILE_CYCLE_SWEEP),
        resolveFileOutboxDelivery
      );
    } catch {
      // Discovery/resume failure never blocks the incident reconciliation
      // result; reported honestly as unavailable.
      fileCycleResumeUnavailable = true;
    }

    return NextResponse.json(
      {
        success: true,
        examined: incidents.length,
        limit: limit.limit,
        counts: { claimed, resolved, escalated, unknownPreserved },
        results,
        fileCycleResume,
        fileCycleResumeUnavailable,
        limitations: LIMITATIONS,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch {
    return NextResponse.json(
      { error: "خطا در پردازش بازیابی رخدادها" },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
