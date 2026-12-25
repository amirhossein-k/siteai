import { NextResponse, NextRequest } from "next/server";
import { randomUUID } from "crypto";
import { dbConnect } from "@/lib/dbConnect";
import { requireRoleOrError } from "@/lib/auth-utils";
import File from "@/models/File";
import {
  claimFileForNewCycle,
  reclaimExpiredLeaseForNewCycle,
  markFileWithOutbox,
  recordOutboxIncidentStatus,
  completeFileCycle,
  releaseFileClaim,
  unmarkFile,
} from "@/lib/file-ownership";
import {
  uploadFile,
  deleteFile,
  getKeyFromAppPublicUrl,
  getKeyFromUrl,
  verifyPublicUploadReadable,
  cleanupUploadedObject,
  type PublicReadCheckResult,
} from "@/lib/upload";
import {
  publicAccessErrorCode,
  publicAccessErrorMessage,
  uploadFailureStatus,
  type UploadFailureReason,
} from "@/lib/upload-public-access";
import { scanFileReferences } from "@/lib/file-reference-scan";
import {
  recordServingRiskIncident,
  type IncidentPersistenceResult,
  type TriState,
  type CleanupEvidenceType,
} from "@/lib/storage-incident";
import {
  purposeErrorCode,
  purposeFailureStatus,
  purposeErrorMessage,
  resolveUploadPurpose,
  buildPrivateFileDeliveryUrl,
  decodePrivateFileDeliveryUrl,
  isSafeStorageKey,
  classifyStorageKey,
  type StorageRole,
} from "@/lib/upload-purpose";
import {
  canDeleteFile,
  fileAccessErrorMessage,
} from "@/lib/file-access";

/**
 * POST /api/upload
 *
 * Uploads a file via multipart/form-data — field name: "file", plus a
 * REQUIRED "purpose".
 *
 * The `purpose` field selects the storage namespace and visibility:
 *   product-image    → public/images/       (admin, supplier)
 *   cms-image        → public/cms/          (admin only)
 *   private-document → private/documents/   (admin, supplier)
 *
 * A missing, unknown or unauthorized purpose is rejected — the namespace is
 * never inferred from the MIME type.
 *
 * C-8 remediation (owner-approved): the JSON URL-import mode was REMOVED —
 * it performed an unrestricted server-side fetch of any http/https URL
 * (SSRF). application/json requests receive a stable 410 response
 * (UPLOAD_URL_IMPORT_REMOVED) BEFORE authentication, so this mode never
 * performs auth, parsing, DB or storage work, and the response is identical
 * for admin, supplier and unauthenticated callers.
 *
 * Requires authentication (admin or supplier role).
 */
/**
 * Reject a successful-looking upload result whose contract is invalid, while
 * accounting for the object that uploadFile may already have written. Cleanup
 * is the SAME exact-key single-object path (never prefix/list/bulk), and a
 * cleanup failure is reported WITHOUT replacing the contract error.
 */
async function rejectInvalidUploadContract(key: unknown): Promise<NextResponse> {
  // `key` is the operation-owned key captured from uploadFile's
  // onObjectCreated hook — never the untrusted result.key field.
  const cleaned = await cleanupUploadedObject(key);
  return NextResponse.json(
    {
      success: false,
      error: "خطا در آپلود فایل",
      code: "UPLOAD_CONTRACT_INVALID",
      orphanedObject: !cleaned,
    },
    { status: 500 }
  );
}

export async function POST(req: NextRequest) {
  const contentType = req.headers.get("content-type") || "";

  if (contentType.includes("application/json")) {
    return NextResponse.json(
      {
        error:
          "قابلیت آپلود فایل از طریق URL حذف شده است. فایل را مستقیماً بارگذاری کنید.",
        code: "UPLOAD_URL_IMPORT_REMOVED",
      },
      { status: 410 }
    );
  }

  const { token, error } = await requireRoleOrError(req, [
    "admin",
    "supplier",
  ]);
  if (error) return error;

  const role = token!.role as StorageRole;

  // L-2: correlationId is generated at request scope (BEFORE any await in the
  // try) so the outer catch can preserve it; generation failure falls back to
  // a safe, non-secret id instead of throwing.
  let correlationId: string | undefined;
  try {
    correlationId = newCorrelationId();
    // ─── multipart/form-data (browser upload) ───
    if (contentType.includes("multipart/form-data")) {
      const formData = await req.formData();
      const fileField = formData.get("file");

      // Duck-type the file: `fileField instanceof File` is unreliable in
      // Next.js route handlers (the class produced by the body parser is not
      // necessarily the same as the route module's global `File`), which made
      // every upload fail with "فایلی ارسال نشده است" even when the multipart
      // body was well-formed. Check the File/Blob shape instead.
      const value = fileField as unknown;
      const isFileLike =
        fileField !== null &&
        typeof value === "object" &&
        typeof (value as { arrayBuffer?: unknown }).arrayBuffer ===
          "function" &&
        typeof (value as { size?: unknown }).size === "number";

      if (!isFileLike) {
        return NextResponse.json(
          { error: "فایلی ارسال نشده است" },
          { status: 400 }
        );
      }

      const file = fileField as File;

      if (file.size === 0) {
        return NextResponse.json(
          { error: "فایل ارسال شده خالی است" },
          { status: 400 }
        );
      }

      // Explicit purpose gate (REQUIRED + role-checked) BEFORE touching storage.
      const resolved = resolveUploadPurpose(formData.get("purpose"), role);
      if (!resolved.ok) {
        return NextResponse.json(
          {
            error: purposeErrorMessage(resolved.reason),
            code: purposeErrorCode(resolved.reason),
          },
          { status: purposeFailureStatus(resolved.reason) }
        );
      }

      let operationKey: string | null = null;
      const result = await uploadFile(file, {
        purpose: resolved.definition.purpose,
        onObjectCreated: (key) => {
          operationKey = key;
        },
      });

      if (!result.success) {
        return NextResponse.json(
          {
            error: result.error,
            code: result.code,
            reason: result.reason,
            orphanedObject: result.orphanedObject,
          },
          { status: result.reason ? uploadFailureStatus(result.reason) : 400 }
        );
      }

      // Validate the persisted delivery contract BEFORE creating the File
      // record. Unknown visibility and any private triple/key mismatch fail
      // closed here, so UPLOAD_CONTRACT_INVALID can never orphan a persisted
      // record. Public keeps its existing URL and post-persist probe contract.
      // F-06: cleanup is bound to the exact key generated/written by THIS
      // upload invocation (captured before any result contract check). A
      // result that reports another syntactically valid key is rejected and the
      // returned key is never deleted.
      let responseUrl = result.url;
      if (!operationKey || result.key !== operationKey) {
        return await rejectInvalidUploadContract(operationKey);
      }
      if (result.visibility === "private") {
        const deliveryUrl =
          result.purpose === "private-document" &&
          result.namespace === "private/documents"
            ? buildPrivateFileDeliveryUrl(result.key)
            : null;
        if (!deliveryUrl || result.url !== deliveryUrl) {
          return await rejectInvalidUploadContract(operationKey);
        }
        responseUrl = deliveryUrl;
      } else if (result.visibility !== "public") {
        return await rejectInvalidUploadContract(operationKey);
      }

      await dbConnect();
      // Phase C-7-C (Option B, owner-approved): persistence failure is a REAL
      // failure. The object exists in Storage but its management record is not
      // confirmed — the request must NOT report success (previously the error
      // was swallowed here and a 201 with url/key was returned). No retry, no
      // reconciliation read, NO deletion: the object stays in Storage and is
      // surfaced via the read-only orphan report (Phase 2J design).
      // NOTE: `orphanedObject` does NOT prove the object is recordless —
      // MongoDB may have committed the write while the client received an
      // error. It only states: storage upload completed, record persistence
      // unconfirmed.
      let fileCreated: { _id?: unknown } | undefined;
      try {
        fileCreated = await File.create({
          url: result.url,
          key: result.key,
          name: result.name,
          size: result.size,
          mimeType: result.mimeType,
          category: result.category,
          uploadedBy: token!.id,
          visibility: result.visibility,
          purpose: result.purpose,
          namespace: result.namespace,
        });
      } catch (err) {
        // Structured, secret-free log: event/purpose/phase + error name and
        // numeric code only. Never the URI, credentials, signed URL, cookies,
        // PII or full error message (may embed host details). Logging must
        // never alter the response.
        const logError = err as { name?: unknown; code?: unknown };
        console.error(
          JSON.stringify({
            event: "file_record_persist_failed",
            purpose: result.purpose,
            phase: "storage_completed_db_persist_failed",
            errorName: typeof logError?.name === "string" ? logError.name : "unknown",
            errorCode:
              typeof logError?.code === "number" || typeof logError?.code === "string"
                ? String(logError.code)
                : undefined,
          })
        );
        return NextResponse.json(
          {
            success: false,
            error:
              "فایل بارگذاری شد، اما ثبت اطلاعات آن کامل نشد. لطفاً با پشتیبانی تماس بگیرید.",
            code: "FILE_RECORD_PERSIST_FAILED",
            orphanedObject: true,
          },
          { status: 500 }
        );
      }

      // ─── F-1 (post-persistence readability probe) ───
      // PUBLIC uploads only: the File record now EXISTS, so the app delivery
      // route can answer the same request a browser will make. Only after
      // this anonymous probe succeeds is the upload reported as 201.
      // Deliberately NOT inside uploadFile: the record must be persisted
      // first (the audited ordering defect — probe-before-persist rejected
      // every healthy public upload with 404). The probe runs exactly ONCE
      // (never inside uploadFile). PRIVATE uploads are NEVER probed and never
      // expose the provider URL: the response URL was already validated as the
      // app-internal authenticated `/api/files/<encoded-key>` delivery path.
      if (result.visibility === "public") {
        const probe = await verifyPublicUploadReadable(result.url ?? "");
        if (!probe.ok) {
          // The public branch guarantees a key/purpose (finalizeObject built
          // the delivery URL from them); the fallbacks are unreachable nets.
          // NOTE: `return await` — the rejection of the helper's promise must
          // be caught by THIS handler's outer catch (L-2 correlationId), not
          // escape as an unhandled rejection.
          return await rejectPersistedPublicUpload({
            probe,
            key: result.key ?? "",
            purpose: result.purpose ?? "",
            namespace: result.namespace ?? "",
            recordId: fileCreated?._id,
            actor: markActorFromToken(token!),
            correlationId,
          });
        }
      }

      return NextResponse.json(
        {
          success: true,
          url: responseUrl,
          key: result.key,
          name: result.name,
          size: result.size,
          mimeType: result.mimeType,
          category: result.category,
          purpose: result.purpose,
          visibility: result.visibility,
        },
        { status: 201 }
      );
    }

    return NextResponse.json(
      {
        error:
          "فرمت درخواست نامعتبر است. فایل را با multipart/form-data ارسال کنید.",
      },
      { status: 415 }
    );
  } catch (error) {
    // L-2: the correlationId survives exceptions outside the normal flow —
    // searchable, secret-free structured log + same id in the response.
    console.error(
      JSON.stringify({ event: "upload_unhandled_error", correlationId })
    );
    console.error("[Upload API] Error:", error);
    return NextResponse.json(
      {
        error: "خطا در آپلود فایل",
        ...(correlationId ? { correlationId } : {}),
      },
      { status: 500 }
    );
  }
}

/**
 * DELETE /api/upload
 *
 * Authorization contract (see src/lib/file-access.ts):
 *   - admin    → any object in a known namespace (legacy cleanup preserved)
 *   - supplier → only their OWN uploads, never public/cms, and never a file
 *                still referenced by a product
 *   - customer → never
 *
 * A raw key or a stored object URL is accepted; either way the key is
 * validated and the `File` record (owner/reference) is consulted BEFORE the
 * object is touched.
 */
/**
 * Shared request plumbing for DELETE/PATCH (Mark-only contract, Phase 2L-C).
 */
interface MarkActor {
  id: string;
  role: StorageRole;
}

/**
 * F-A1: bounded, observable retry budgets for the probe-rejection path.
 * Deliberately SMALL: this path is for a just-created orphan, not a general
 * retry engine. No unbounded loops, no prefix/list operations — cleanup is
 * always the single exact-key delete (`deleteFile`).
 *
 * M-1: timing is exported READ-ONLY-by-convention for test overrides only;
 * production always uses these defaults.
 */
export const REJECT_RETRY_TIMING = {
  attemptTimeoutMs: 2_000,
  settleGraceMs: 5_000,
  retryDelayMs: 100,
};

const REJECT_MARK_ATTEMPTS = 3;
const REJECT_CLEANUP_ATTEMPTS = 3;

/**
 * M-1 attempt states (explicit, testable — replaces the old dead `timedOut`
 * boolean, L-1):
 *   - `succeeded` / `failed`: the operation settled BEFORE the timeout — its
 *     outcome is fully known;
 *   - `timed_out`: the timeout fired while the operation was still running.
 *     TRANSIENT state only — the caller MUST resolve it via `waitSettled()`
 *     (bounded grace) before any retry;
 *   - `cancelled`: REAL request-level cancellation was requested AND the SDK
 *     observed it (AbortError). The server-side effect remains unknowable —
 *     treated as outcome-unknown for all state claims. NEVER claimed for
 *     non-cancellable operations (Mongoose queries do NOT support
 *     AbortSignal — documented, not faked);
 *   - `outcome_unknown`: terminal conservative state — the operation neither
 *     settled nor was cancelled within the budget. NO retry is started (the
 *     previous attempt's effect is undetermined); logs/responses must not
 *     claim the operation definitely failed or succeeded.
 */
type AttemptState =
  | "succeeded"
  | "failed"
  | "timed_out"
  | "outcome_unknown"
  | "cancelled";

interface AttemptResolution<T> {
  state: AttemptState;
  value?: T;
  requestCancelled?: boolean;
}

interface AttemptHandle<T> extends AttemptResolution<T> {
  /** Bounded wait for the underlying op after timed_out/cancelled. */
  waitSettled(): Promise<AttemptResolution<T>>;
}

function rejectRetryDelay(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, REJECT_RETRY_TIMING.retryDelayMs));
}

/**
 * M-1: bounded attempt with HONEST outcome tracking.
 *
 * - Cancellation is ONLY wired when the caller provides a `cancel` hook AND
 *   the operation actually honors it (S3 SDK v3 `abortSignal` — verified in
 *   @smithy/types HttpHandlerOptions). Mongoose queries are NOT cancellable;
 *   for them no `cancel` hook is passed and no cancellation is claimed.
 * - A timed-out non-cancellable operation is NEVER abandoned silently: the
 *   caller must call `waitSettled()` (bounded grace) BEFORE starting a retry,
 *   so overlapping attempts are structurally impossible; if the op never
 *   settles, the terminal state is `outcome_unknown` and the caller stops.
 * - A late-resolving operation is incorporated: timeout-then-success yields
 *   `succeeded` (e.g. a mark that landed late), timeout-then-failure yields
 *   `failed` (retry allowed — the outcome IS now known).
 */
async function attemptBounded<T>(opts: {
  op: () => Promise<T>;
  timeoutMs: number;
  settleGraceMs: number;
  cancel?: () => void;
}): Promise<AttemptHandle<T>> {
  const { op, timeoutMs, settleGraceMs, cancel } = opts;
  let requestCancelled = false;
  let firstResolved = false;
  let resolveFirst!: (r: AttemptResolution<T>) => void;
  let resolveSettled!: (r: AttemptResolution<T>) => void;
  const firstPhase = new Promise<AttemptResolution<T>>((r) => { resolveFirst = r; });
  const settled = new Promise<AttemptResolution<T>>((r) => { resolveSettled = r; });

  const finish = (state: AttemptState, value?: T) => {
    const res: AttemptResolution<T> = {
      state,
      ...(value !== undefined ? { value } : {}),
      ...(requestCancelled ? { requestCancelled: true } : {}),
    };
    if (!firstResolved) {
      firstResolved = true;
      resolveFirst(res);
    }
    resolveSettled(res);
  };

  const inner = op();
  const timer = setTimeout(() => {
    if (cancel) {
      // REAL cancellation is supported by this op's API: request it now.
      requestCancelled = true;
      cancel();
      if (!firstResolved) {
        firstResolved = true;
        // Provisional: confirmed as `cancelled` only when the SDK observes
        // the abort (AbortError) — otherwise waitSettled resolves to
        // outcome_unknown.
        resolveFirst({ state: "cancelled", requestCancelled: true });
      }
    } else if (!firstResolved) {
      firstResolved = true;
      resolveFirst({ state: "timed_out" });
    }
  }, timeoutMs);

  inner.then(
    (value) => {
      clearTimeout(timer);
      finish("succeeded", value);
    },
    (error: unknown) => {
      clearTimeout(timer);
      const name = (error as { name?: string } | null)?.name;
      finish(requestCancelled && name === "AbortError" ? "cancelled" : "failed");
    }
  );

  const resolution = await firstPhase;
  return {
    ...resolution,
    waitSettled: async (): Promise<AttemptResolution<T>> => {
      const grace = new Promise<AttemptResolution<T>>((r) =>
        setTimeout(
          () =>
            r({
              state: "outcome_unknown",
              ...(requestCancelled ? { requestCancelled: true } : {}),
            }),
          settleGraceMs
        )
      );
      return Promise.race([settled, grace]);
    },
  };
}

function newCorrelationId(): string {
  try {
    return randomUUID();
  } catch {
    // L-2: correlation-ID generation must never throw and never leak secrets;
    // a time+random fallback is sufficient for support correlation.
    return `cid-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`;
  }
}

/**
 * File-owned mark cycle (Option A): claim (atomic `$inc`) → fenced
 * mark+outbox (ONE atomic update) → owner completion (sets cycleComplete +
 * releases the claim atomically). Route-path cycles record their projection
 * as `skipped` — the audit trail for probe-rejected uploads is the
 * serving-risk incident recorded separately (recordServingRiskIncident);
 * a fake Incident push is never fabricated. Read-backs answer the ACTUAL
 * state after lost races/lost responses — never ownership proof.
 */
/**
 * OUTBOX cycle state — an axis INDEPENDENT of the tombstone `outcome`.
 *   - "completed":     owner completion committed (cycleComplete + claim
 *                      release in ONE atomic update);
 *   - "open":          the tombstone landed but the cycle is still open
 *                      (terminal status unrecorded, or completion lost) →
 *                      the mark stays sweep-recoverable, never self-healed;
 *   - "not_attempted": completion was never attempted (no tombstone written
 *                      by this cycle, or another cycle owns the file).
 */
type MarkCycleState = "completed" | "open" | "not_attempted";

async function markUploadRecordWithCycle(
  recordId: unknown,
  actor: MarkActor
): Promise<{
  outcome: "marked" | "already_marked" | "failed";
  markedAt?: Date;
  markCycleState: MarkCycleState;
}> {
  const cycleOperationId = newCorrelationId();
  const fileToken = `filecycle:${cycleOperationId}`;
  let claimResult = await claimFileForNewCycle(recordId, fileToken);
  if (!claimResult.ok) {
    // Not claimable: the ACTUAL state decides (already marked by another
    // cycle / another worker's open cycle / invalid legacy generation).
    const reread = (await File.findOne({ _id: recordId }).lean()) as
      | { deleteMarkedAt?: Date | null }
      | null;
    if (reread?.deleteMarkedAt) {
      return {
        outcome: "already_marked",
        markedAt: reread.deleteMarkedAt,
        markCycleState: "not_attempted",
      };
    }
    // R-1 orphan-claim recovery: the file is UNMARKED but carries a claim
    // (a worker crashed between claim and mark). Adopt ONLY an EXPIRED
    // lease atomically (unmarked + no outbox + expired lease + valid
    // generation; never a valid lease), then run THIS worker's full cycle.
    // A refusal (lease still valid — its owner may be alive) is fail-closed:
    // no blind retry, the caller reports a conflict.
    claimResult = await reclaimExpiredLeaseForNewCycle(recordId, fileToken);
    if (!claimResult.ok) {
      return { outcome: "failed", markCycleState: "not_attempted" };
    }
  }
  const generation = claimResult.generation as number;
  const markResult = await markFileWithOutbox(
    recordId,
    fileToken,
    generation,
    actor,
    cycleOperationId
  );
  if (markResult.outcome === "marked" || markResult.outcome === "already_marked_same_cycle") {
    // DEF-1: the terminal projection status (`skipped` — the audit trail
    // for probe-rejected uploads lives in the serving-risk incident; NO
    // fake Incident push is fabricated) MUST be recorded BEFORE completion:
    // a completed cycle may never read "pending". A lost status update
    // leaves the cycle OPEN (the tombstone already blocks serving) and it
    // is resolved/completed by the next reconcile sweep — never on an
    // unresolved status.
    const statusRecorded = await recordOutboxIncidentStatus(
      recordId,
      fileToken,
      generation,
      cycleOperationId,
      "skipped"
    );
    let markCycleState: MarkCycleState = "open";
    if (statusRecorded) {
      // Owner completion: sets cycleComplete + releases the claim atomically.
      // A lost completion leaves the cycle open and reclaimable — never a
      // stale mutation; the tombstone itself is already in place.
      const completed = await completeFileCycle(
        recordId,
        fileToken,
        generation,
        cycleOperationId
      );
      // The cycle state is the ACTUAL completion result — never inferred from
      // the successful tombstone write (that is `outcome`, not this).
      if (completed) markCycleState = "completed";
    }
    return {
      outcome: "marked",
      markedAt: markResult.markedAt,
      markCycleState,
    };
  }
  // already_marked (other cycle) / ownership_lost / failed: release OUR
  // unused claim — the outbox, if any, belongs to the cycle and is untouched.
  await releaseFileClaim(recordId, fileToken, generation);
  if (markResult.outcome === "already_marked") {
    return {
      outcome: "already_marked",
      markedAt: markResult.markedAt,
      markCycleState: "not_attempted",
    };
  }
  return { outcome: "failed", markCycleState: "not_attempted" };
}

async function markUploadRecordOnce(
  recordId: unknown,
  actor: MarkActor
): Promise<{
  outcome: "marked" | "already_marked" | "failed";
  markedAt?: Date;
  markCycleState: MarkCycleState;
}> {
  return markUploadRecordWithCycle(recordId, actor);
}

/**
 * F-A1/F-A2 probe-failure path for a JUST-PERSISTED public upload.
 *
 * Order (owner-approved audit fix):
 *   1. Mark the record FIRST (atomic conditional tombstone, F-A2) so the
 *      public delivery endpoints stop serving it immediately — bounded
 *      retries (REJECT_MARK_ATTEMPTS);
 *   2. THEN clean up the exact Storage object created by THIS request
 *      (single exact-key DeleteObjectCommand via deleteFile, bounded
 *      retries) — never prefix/list/bulk;
 *   3. If cleanup fails, the record stays MARKED (never re-activated) and
 *      the response reports `orphanedObject: true`;
 *   4. If BOTH fail, the state is reported HONESTLY as unrecovered: a
 *      searchable structured error with a correlation ID and the exact key
 *      for manual recovery — never masked as success.
 *
 * The final error is generic and leak-free (same message contract as the
 * pre-persist probe failures; no endpoint/bucket/credential details). The
 * correlation ID is also returned to the caller for support correlation.
 */
async function rejectPersistedPublicUpload(params: {
  probe: PublicReadCheckResult;
  key: string;
  purpose: string;
  namespace: string;
  recordId: unknown;
  actor: MarkActor;
  correlationId: string;
}): Promise<NextResponse> {
  const { probe, key, purpose, namespace, recordId, actor, correlationId } = params;
  const reason: UploadFailureReason = probe.reason ?? "unexpected_status";
  const timing = REJECT_RETRY_TIMING;

  // ── 1. Mark FIRST — bounded retries, F-A2-safe, NON-cancellable ──
  // (Mongoose queries do not support AbortSignal; cancellation is never
  // claimed. A timed-out attempt is resolved via waitSettled before any
  // retry; an unresolved attempt stops the loop with outcome_unknown.)
  let markState: "marked" | "already_marked" | "failed" | "outcome_unknown" = "failed";
  // SEPARATE axis from `markState`: the tombstone write and the outbox cycle
  // are reported independently. "not_attempted" until a mark attempt reports
  // its own (never inferred from a successful tombstone).
  let markCycleState: MarkCycleState = "not_attempted";
  let markAttempts = 0;
  for (
    markAttempts = 1;
    markAttempts <= REJECT_MARK_ATTEMPTS && markState === "failed";
    markAttempts++
  ) {
    const attempt = await attemptBounded({
      op: () => markUploadRecordOnce(recordId, actor),
      timeoutMs: timing.attemptTimeoutMs,
      settleGraceMs: timing.settleGraceMs,
      // NO cancel hook — Mongoose has no real cancellation (M-1).
    });
    if (attempt.state === "succeeded" && attempt.value) {
      markState = attempt.value.outcome;
      markCycleState = attempt.value.markCycleState;
      break;
    }
    if (attempt.state === "failed") {
      if (markAttempts < REJECT_MARK_ATTEMPTS) await rejectRetryDelay();
      continue;
    }
    // timed_out (or defensive cancelled): resolve the pending op FIRST —
    // never start a retry while the previous attempt is undetermined.
    const settled = await attempt.waitSettled();
    if (settled.state === "succeeded" && settled.value) {
      markState = settled.value.outcome;
      markCycleState = settled.value.markCycleState;
      break;
    }
    if (settled.state === "failed" && markAttempts < REJECT_MARK_ATTEMPTS) {
      markState = "failed";
      await rejectRetryDelay();
      continue;
    }
    if (settled.state === "failed") {
      markState = "failed";
      break;
    }
    // outcome_unknown (or cancelled): NO further retries — the previous
    // attempt's effect is undetermined.
    markState = "outcome_unknown";
    break;
  }

  // ── 2. THEN clean up the EXACT object of THIS request — bounded retries,
  // REAL cancellation via S3 SDK abortSignal (M-1). A cancelled/unknown
  // attempt stops the loop: the server-side effect of an aborted delete is
  // unknowable, so blind retries are not attempted.
  let cleanupState: "removed" | "failed" | "unknown" = "failed";
  let cleanupRequestCancelled = false;
  let cleanupAttempts = 0;
  for (
    cleanupAttempts = 1;
    cleanupAttempts <= REJECT_CLEANUP_ATTEMPTS && cleanupState === "failed";
    cleanupAttempts++
  ) {
    const controller = new AbortController();
    const attempt = await attemptBounded({
      op: () => deleteFile(key, { abortSignal: controller.signal }),
      timeoutMs: timing.attemptTimeoutMs,
      settleGraceMs: timing.settleGraceMs,
      cancel: () => controller.abort(),
    });
    if (attempt.state === "succeeded" && attempt.value?.success) {
      cleanupState = "removed";
      break;
    }
    if (attempt.state === "cancelled") {
      // Request-level cancellation fired at the timeout edge. Resolve the
      // pending op first (bounded grace): a late success/failure is
      // incorporated; only a truly undetermined attempt becomes unknown.
      const settled = await attempt.waitSettled();
      if (settled.state === "succeeded" && settled.value?.success) {
        cleanupState = "removed";
        break;
      }
      if (settled.state === "failed") {
        if (cleanupAttempts < REJECT_CLEANUP_ATTEMPTS) {
          await rejectRetryDelay();
          continue;
        }
        cleanupState = "failed";
        break;
      }
      // cancelled (AbortError observed) or outcome_unknown (never settled):
      // the server-side effect is unknowable → never retried blind.
      cleanupState = "unknown";
      cleanupRequestCancelled = settled.requestCancelled ?? true;
      break;
    }
    if (attempt.state === "timed_out") {
      const settled = await attempt.waitSettled();
      if (settled.state === "succeeded" && settled.value?.success) {
        cleanupState = "removed";
        break;
      }
      if (settled.state === "failed" && cleanupAttempts < REJECT_CLEANUP_ATTEMPTS) {
        await rejectRetryDelay();
        continue;
      }
      if (settled.state === "failed") {
        cleanupState = "failed";
        break;
      }
      cleanupState = "unknown";
      cleanupRequestCancelled = settled.requestCancelled ?? false;
      break;
    }
    // failed: retry if attempts remain.
    if (cleanupAttempts < REJECT_CLEANUP_ATTEMPTS) await rejectRetryDelay();
  }

  const recordStatus: "marked" | "unmarked" | "unknown" =
    markState === "marked" || markState === "already_marked"
      ? "marked"
      : markState === "outcome_unknown"
        ? "unknown"
        : "unmarked";
  const summary = {
    event: "public_upload_probe_rejected",
    correlationId,
    purpose,
    // The exact storage key is REQUIRED for manual recovery; it is not a
    // credential, not a signed URL and contains no secret material.
    key,
    phase:
      markState === "outcome_unknown"
        ? cleanupState === "removed"
          ? "mark_unknown_object_removed"
          : "mark_unknown_cleanup_unresolved"
        : markState === "failed"
          ? cleanupState === "removed"
            ? "mark_failed_object_removed"
            : "mark_failed_cleanup_failed_unrecovered"
          : markCycleState === "open"
            ? cleanupState === "removed"
              ? "marked_cycle_open_object_removed"
              : "marked_cycle_open_cleanup_unconfirmed"
            : cleanupState === "removed"
              ? markState === "already_marked"
                ? "already_marked_then_cleaned"
                : "marked_then_cleaned"
              : "marked_cleanup_unconfirmed",
    markState,
    markCycleState,
    markAttempts,
    cleanupState,
    cleanupAttempts,
    cleanupRequestCancelled: cleanupRequestCancelled || undefined,
    objectRemoved: cleanupState === "removed",
    recordStatus,
    // CURRENT MEANING (unchanged): `recoverable` answers ONLY "is the record
    // still publicly servable?" — true iff the tombstone landed. It does NOT
    // assert a completed outbox cycle: an OPEN cycle is sweep-recoverable,
    // not self-healed. The cycle axis is `markCycleState`; the two must never
    // be conflated (a future mission may rename this field).
    recoverable: recordStatus === "marked",
  } as Record<string, unknown>;

  // Serving risk exists ONLY when the record may still be publicly served
  // (not marked) AND the object may still exist (cleanup not removed).
  const servingRisk = recordStatus !== "marked" && cleanupState !== "removed";

  // ─── Tier 1: dual-write with INDEPENDENT outcomes (Incident Design V3–V6) ───
  // BOTH branches record: an unresolved mark is an uncertain state that
  // reconciliation must be able to find later, not just an active serving
  // risk. The console write below is best-effort and NEVER proof of
  // persistence; its captured outcome is stored on the incident row
  // (logWriteStatus) INDEPENDENTLY of the DB write (V3/B matrix). Recording
  // NEVER fails or alters the upload response — the upload outcome and the
  // incident-persistence outcome are reported SEPARATELY (mission §9).
  let logWriteStatus: IncidentPersistenceResult["logWriteStatus"];
  if (!servingRisk) {
    // No public-serving risk — structured trace at warn level. An unresolved
    // mark is still surfaced honestly (recordStatus/markState fields).
    try {
      console.warn(JSON.stringify(summary));
      logWriteStatus = "succeeded";
    } catch {
      logWriteStatus = "failed";
    }
  } else {
    // Unrecovered: record possibly ACTIVE + object possibly PRESENT.
    // Report as a searchable ERROR — never as success/cleaned.
    try {
      console.error(
        JSON.stringify({
          ...summary,
          event: "public_upload_reject_unrecovered",
          recoverable: false,
          manualRecovery:
            recordStatus === "unknown"
              ? "verify the File record state; if it is still unmarked, mark it manually (DELETE /api/upload), then remove the object with the exact key"
              : "verify the object, then mark the File record manually (DELETE /api/upload)",
        })
      );
      logWriteStatus = "succeeded";
    } catch {
      logWriteStatus = "failed";
    }
  }
  // Tri-state origin inputs for the incident record (V3/V6 truth tables).
  const recordAccessBlockedNow: TriState =
    recordStatus === "marked" ? "true" : recordStatus === "unknown" ? "unknown" : "false";
  const cleanupEvidenceNow: CleanupEvidenceType =
    cleanupState === "removed" ? "delete_2xx_unverified" : "none";
  let incidentPersistence: IncidentPersistenceResult;
  try {
    incidentPersistence = await recordServingRiskIncident({
      correlationId,
      key,
      purpose,
      namespace,
      recordId: recordId ?? null,
      recordAccessBlocked: recordAccessBlockedNow,
      // NOTE: no objectUnavailable evidence at detection time — the reject
      // path never proves object absence; only a reconcile probe can.
      objectUnavailable: "unknown",
      cleanupState,
      cleanupEvidenceType: cleanupEvidenceNow,
      logWriteStatus,
    });
  } catch {
    // Never let incident persistence alter the upload outcome.
    incidentPersistence = {
      dbWriteStatus: "unknown",
      logWriteStatus: "unknown",
      incident: null,
      duplicate: false,
    };
  }

  // Generic, leak-free rejection (same contract as pre-persist probes).
  // `orphanedObject` states: storage cleanup UNCONFIRMED — this is honest for
  // both a definite failure and an outcome_unknown cleanup.
  return NextResponse.json(
    {
      success: false,
      error: publicAccessErrorMessage(reason),
      code: publicAccessErrorCode(reason),
      reason,
      orphanedObject: cleanupState !== "removed",
      // Support correlation handle (non-sensitive).
      correlationId,
      // Independent incident-persistence outcome (V3/B matrix) — no key,
      // no recordId, no internals (privacy contract).
      incident: {
        dbWriteStatus: incidentPersistence.dbWriteStatus,
        logWriteStatus: incidentPersistence.logWriteStatus,
      },
    },
    { status: uploadFailureStatus(reason) }
  );
}

function markActorFromToken(token: { id: string; role: string }): MarkActor {
  // id/role ALWAYS come from the authenticated token — never from the body.
  return { id: String(token.id), role: token.role as StorageRole };
}

type KeyExtraction =
  | { ok: true; key: string }
  | { ok: false; response: NextResponse };

/** Identical input contract for DELETE and PATCH: `{ key }` or `{ url }`. */
async function extractAndValidateKey(req: NextRequest): Promise<KeyExtraction> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "بدنه درخواست نامعتبر است" },
        { status: 400 }
      ),
    };
  }
  let { key } = (body ?? {}) as { key?: unknown };

  if (!key || typeof key !== "string") {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "کلید فایل (key) الزامی است" },
        { status: 400 }
      ),
    };
  }

  if (key.startsWith("/api/files/")) {
    // App-internal private delivery URL (stored File.url for new private rows).
    // Exact path + single decode + private/documents namespace only.
    const extractedKey = decodePrivateFileDeliveryUrl(key);
    if (!extractedKey) {
      return {
        ok: false,
        response: NextResponse.json(
          { error: "آدرس فایل نامعتبر است" },
          { status: 400 }
        ),
      };
    }
    key = extractedKey;
  } else if (key.startsWith("http")) {
    // Storage-host URLs (legacy rows) AND the newer app-delivery public URLs
    // both map back to their S3 key.
    const extractedKey = getKeyFromUrl(key) ?? getKeyFromAppPublicUrl(key);
    if (!extractedKey) {
      return {
        ok: false,
        response: NextResponse.json(
          { error: "آدرس فایل نامعتبر است" },
          { status: 400 }
        ),
      };
    }
    key = extractedKey;
  }

  // Structural key validation (no traversal, no absolute path).
  if (!isSafeStorageKey(key) || classifyStorageKey(key) === "unknown") {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "کلید فایل نامعتبر است" },
        { status: 400 }
      ),
    };
  }

  return { ok: true, key };
}

/**
 * DELETE /api/upload — Mark-only (Phase 2L-C, owner-approved).
 *
 * HARD CONTRACT (Phase 2L-B §S1): this handler NEVER touches storage —
 * no DeleteObjectCommand, no deleteFile, no findOneAndDelete. It records a
 * reversible tombstone (`deleteMarkedAt` + `deleteMarkActor`) on the File
 * record and nothing else. A "clean" reference scan is early-refusal gating
 * ONLY — it must never be read as orphan-proof or as a physical deletion
 * authorization (Phase 2L-B §S2).
 *
 * Physical deletion does not exist in this contract. Any future deletion
 * phase requires a separate owner approval and the Phase 2H operational
 * barrier as a hard precondition.
 */
export async function DELETE(req: NextRequest) {
  const { token, error } = await requireRoleOrError(req, [
    "admin",
    "supplier",
  ]);
  if (error) return error;

  try {
    const extracted = await extractAndValidateKey(req);
    if (!extracted.ok) return extracted.response;
    const key = extracted.key;

    const actor = markActorFromToken(token!);

    await dbConnect();
    const record = (await File.findOne({ key }).lean()) as
      | {
          _id?: unknown;
          key: string;
          uploadedBy?: unknown;
          product?: unknown;
          deleteMarkedAt?: Date | null;
          deleteMarkActor?: { id: string; role: string } | null;
        }
      | null;

    // No File record → no tombstone carrier → refuse for EVERYONE (even
    // admin) and perform NO storage operation (Phase 2L-C contract).
    if (!record) {
      return NextResponse.json(
        { success: false, code: "FILE_RECORD_NOT_FOUND" },
        { status: 404 }
      );
    }

    // Ownership/role rules unchanged (canDeleteFile, incl. the inert
    // record.product rule — behavior preserved).
    const decision = canDeleteFile(actor, {
      key: record.key,
      uploadedBy: record.uploadedBy ? String(record.uploadedBy) : null,
      product: record.product ?? null,
    });
    if (!decision.allowed) {
      return NextResponse.json(
        {
          error: fileAccessErrorMessage(decision.reason),
          code: "FILE_DELETE_DENIED",
        },
        { status: decision.reason === "unauthenticated" ? 401 : 403 }
      );
    }

    // Idempotent repeat: keep the ORIGINAL deleteMarkedAt/actor untouched.
    if (record.deleteMarkedAt) {
      return NextResponse.json({
        success: true,
        marked: true,
        alreadyMarked: true,
        key,
        markedAt: record.deleteMarkedAt,
      });
    }

    // Reference scan (seven locations) — early refusal / UX ONLY.
    const scan = await scanFileReferences(key);
    if (scan.status === "referenced") {
      return NextResponse.json(
        { success: false, code: "FILE_STILL_REFERENCED" },
        { status: 409 }
      );
    }
    if (scan.status === "unknown") {
      // Fail closed: incomplete/ambiguous scan → no mark (Phase 2L-C §4).
      return NextResponse.json(
        { success: false, code: "FILE_REFERENCE_UNKNOWN" },
        { status: 409 }
      );
    }

    // File-owned mark cycle (Option A): claim → fenced mark+outbox → owner
    // completion — every step an atomic single-document update on File,
    // fenced by token + generation + a still-valid lease.
    const markCycle = await markUploadRecordWithCycle(record._id, actor);

    if (markCycle.outcome === "marked") {
      return NextResponse.json({
        success: true,
        marked: true,
        key,
        markedAt: markCycle.markedAt,
      });
    }

    if (markCycle.outcome === "already_marked") {
      // Lost a race (a concurrent DELETE marked first): re-read and answer by
      // the ACTUAL final state — never assume the mark was recorded.
      const reread = (await File.findOne({ key }).lean()) as
        | { deleteMarkedAt?: Date | null }
        | null;
      if (reread?.deleteMarkedAt) {
        return NextResponse.json({
          success: true,
          marked: true,
          alreadyMarked: true,
          key,
          markedAt: reread.deleteMarkedAt,
        });
      }
    }
    // Defensive: mark failed AND final state unmarked (unreachable with the
    // current setters, kept fail-closed). No state change, no storage op.
    return NextResponse.json(
      { success: false, code: "FILE_MARK_CONFLICT" },
      { status: 409 }
    );
  } catch (error) {
    console.error("[Upload API] Mark (delete) error:", error);
    return NextResponse.json(
      { error: "خطا در ثبت درخواست حذف فایل" },
      { status: 500 }
    );
  }
}

/**
 * PATCH /api/upload — unmark (Phase 2L-C).
 *
 * Reverses the Mark-only tombstone. No storage operation, no reference scan.
 * Authorization: admin may unmark any mark; a supplier only a mark that THEY
 * recorded (`deleteMarkActor.id === token.id`). Unmarking an unmarked file is
 * idempotent (200 `{ marked: false }`).
 */
export async function PATCH(req: NextRequest) {
  const { token, error } = await requireRoleOrError(req, [
    "admin",
    "supplier",
  ]);
  if (error) return error;

  try {
    const extracted = await extractAndValidateKey(req);
    if (!extracted.ok) return extracted.response;
    const key = extracted.key;

    const actor = markActorFromToken(token!);

    await dbConnect();
    const record = (await File.findOne({ key }).lean()) as
      | {
          _id?: unknown;
          key: string;
          uploadedBy?: unknown;
          product?: unknown;
          deleteMarkedAt?: Date | null;
          deleteMarkActor?: { id: string; role: string } | null;
        }
      | null;

    if (!record) {
      return NextResponse.json(
        { success: false, code: "FILE_RECORD_NOT_FOUND" },
        { status: 404 }
      );
    }

    // Base gate mirrors DELETE (same ownership/role rules).
    const decision = canDeleteFile(actor, {
      key: record.key,
      uploadedBy: record.uploadedBy ? String(record.uploadedBy) : null,
      product: record.product ?? null,
    });
    if (!decision.allowed) {
      return NextResponse.json(
        {
          error: fileAccessErrorMessage(decision.reason),
          code: "FILE_DELETE_DENIED",
        },
        { status: decision.reason === "unauthenticated" ? 401 : 403 }
      );
    }

    const markedBySomeoneElse =
      !!record.deleteMarkedAt &&
      !!record.deleteMarkActor &&
      String(record.deleteMarkActor.id) !== actor.id;
    if (actor.role !== "admin" && markedBySomeoneElse) {
      return NextResponse.json(
        {
          error: "این علامت‌گذاری حذف توسط شما ثبت نشده است.",
          code: "FILE_MARK_NOT_OWNED",
        },
        { status: 403 }
      );
    }

    // Unmarking an unmarked file: idempotent no-op.
    if (!record.deleteMarkedAt) {
      return NextResponse.json({ success: true, marked: false, key });
    }

    // File-owned cycle guard (Option A): the unset is fenced by cycle
    // completion — an OPEN mark cycle can never be unmarked underneath its
    // worker; D-2 supplier authorization is preserved INSIDE the same atomic
    // update (unmarkFile pins deleteMarkActor.id for suppliers).
    const unmarkResult = await unmarkFile(record._id, actor);
    if (unmarkResult.outcome === "unmarked") {
      return NextResponse.json({ success: true, marked: false, key });
    }
    if (unmarkResult.outcome === "cycle_not_complete") {
      return NextResponse.json(
        {
          error: "چرخهٔ حذف این فایل هنوز تکمیل نشده است.",
          code: "FILE_CYCLE_NOT_COMPLETE",
        },
        { status: 409 }
      );
    }
    if (unmarkResult.outcome === "not_authorized") {
      // The raced mark belongs to another actor — authority re-checked
      // against the ACTUAL final state inside the helper (D-2).
      return NextResponse.json(
        {
          error: "این علامت‌گذاری حذف توسط شما ثبت نشده است.",
          code: "FILE_MARK_NOT_OWNED",
        },
        { status: 403 }
      );
    }

    // Lost a race (a concurrent DELETE marked between read and unset) or the
    // cycle guard refused: answer by the ACTUAL final state, re-checking
    // authority against it.
    const reread = (await File.findOne({ key }).lean()) as
      | { deleteMarkedAt?: Date | null; deleteMarkActor?: { id: string } | null }
      | null;
    if (reread?.deleteMarkedAt) {
      const racedMarkNotOwned =
        actor.role !== "admin" &&
        !!reread.deleteMarkActor &&
        String(reread.deleteMarkActor.id) !== actor.id;
      if (racedMarkNotOwned) {
        return NextResponse.json(
          {
            error: "این علامت‌گذاری حذف توسط شما ثبت نشده است.",
            code: "FILE_MARK_NOT_OWNED",
          },
          { status: 403 }
        );
      }
      return NextResponse.json({ success: true, marked: true, key });
    }
    return NextResponse.json({ success: true, marked: false, key });
  } catch (error) {
    console.error("[Upload API] Unmark error:", error);
    return NextResponse.json(
      { error: "خطا در لغو علامت‌گذاری حذف فایل" },
      { status: 500 }
    );
  }
}
