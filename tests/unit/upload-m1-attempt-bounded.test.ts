/**
 * M-1 — attemptBounded outcome state machine for the probe-rejection path
 * (deferred promises + exact timing, NO random sleeps).
 *
 * States proven here (replacing the old dead `timedOut` boolean, L-1):
 *   succeeded / failed   — op settled before the timeout;
 *   timed_out → resolved via waitSettled (bounded grace): late SUCCESS and
 *   late FAILURE are incorporated, and a retry starts only AFTER the late
 *   settle (structurally no overlapping attempts);
 *   outcome_unknown      — op never settles: NO further retry, honest
 *   conservative reporting (never claimed as definite failure/success);
 *   cancelled            — REAL request-level cancellation via the S3 SDK
 *   `abortSignal` (Mongoose queries have NO AbortSignal support — no
 *   cancellation is claimed for mark).
 *
 * No real MongoDB/Storage/network is contacted; the S3 SDK abortSignal seam
 * is verified by asserting the signal reaches the mocked send call.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  recordServingRiskIncident: vi.fn(),
  dbConnect: vi.fn(),
  requireRoleOrError: vi.fn(),
  fileCreate: vi.fn(),
  fileFindOne: vi.fn(),
  fileFindOneAndUpdate: vi.fn(),
  send: vi.fn(),
}));

vi.mock("@/lib/storage-incident", () => ({
  recordServingRiskIncident: mocks.recordServingRiskIncident,
}));

vi.mock("@/lib/dbConnect", () => ({ dbConnect: mocks.dbConnect }));
vi.mock("@/lib/auth-utils", () => ({ requireRoleOrError: mocks.requireRoleOrError }));
vi.mock("@/models/File", () => ({
  default: {
    create: mocks.fileCreate,
    findOne: mocks.fileFindOne,
    findOneAndUpdate: mocks.fileFindOneAndUpdate,
  },
}));
vi.mock("@aws-sdk/client-s3", () => {
  class PutObjectCommand { input: unknown; constructor(i: unknown) { this.input = i; } }
  class DeleteObjectCommand { input: unknown; constructor(i: unknown) { this.input = i; } }
  class GetObjectCommand { input: unknown; constructor(i: unknown) { this.input = i; } }
  class S3Client { send = mocks.send; }
  return { S3Client, PutObjectCommand, DeleteObjectCommand, GetObjectCommand };
});

// Reference-scan models (POST requires them before touching storage).
vi.mock("@/models/Product", () => ({ default: { find: vi.fn() } }));
vi.mock("@/models/Category", () => ({ default: { find: vi.fn() } }));
vi.mock("@/models/Supplier", () => ({ default: { find: vi.fn() } }));
vi.mock("@/models/Brand", () => ({ default: { find: vi.fn() } }));
vi.mock("@/models/HomepageHeroSlide", () => ({ default: { find: vi.fn() } }));
vi.mock("@/models/HomepageCampaignBanner", () => ({ default: { find: vi.fn() } }));
vi.mock("@/models/HomepageGiftCollection", () => ({ default: { find: vi.fn() } }));

import { POST, REJECT_RETRY_TIMING } from "@/app/api/upload/route";

const ADMIN_ID = "a".repeat(24);

const FAST_TIMING = { attemptTimeoutMs: 40, settleGraceMs: 400, retryDelayMs: 5 };

const ENV_KEYS = [
  "LIARA_ENDPOINT",
  "LIARA_BUCKET_NAME",
  "LIARA_ACCESS_KEY",
  "LIARA_SECRET_KEY",
  "NEXT_PUBLIC_LIARA_BUCKET_NAME",
  "NEXT_PUBLIC_APP_URL",
  "UPLOAD_PUBLIC_VERIFY",
  "UPLOAD_PUBLIC_VERIFY_TIMEOUT_MS",
] as const;

function multipartRequest(file: { type: string; bytes: Uint8Array }, purpose: string): Request {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(file.bytes)], { type: file.type }), "photo.png");
  form.append("purpose", purpose);
  return new Request("http://localhost:3000/api/upload", { method: "POST", body: form });
}

function asRoute(req: Request): NextRequest {
  return Object.assign(req as NextRequest, { nextUrl: new URL(req.url) }) as NextRequest;
}

async function publicUpload(): Promise<Response> {
  return POST(
    asRoute(multipartRequest({ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }, "product-image"))
  );
}

function failProbe() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(null, { status: 403, headers: { "content-type": "application/xml" } })
    )
  );
}

const lean = <T,>(value: T): { lean: () => Promise<T> } => ({ lean: async () => value });

beforeEach(() => {
  for (const key of ENV_KEYS) process.env[key] = undefined;
  process.env.LIARA_ENDPOINT = "https://storage.example.test";
  process.env.LIARA_BUCKET_NAME = "test-bucket";
  process.env.LIARA_ACCESS_KEY = "test-access-key";
  process.env.LIARA_SECRET_KEY = "test-secret-key";
  process.env.NEXT_PUBLIC_LIARA_BUCKET_NAME = "test-bucket";
  process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3000";
  delete process.env.UPLOAD_PUBLIC_VERIFY;

  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 200, headers: { "content-type": "image/png" } }))
  );

  mocks.dbConnect.mockReset().mockResolvedValue(undefined);
  mocks.recordServingRiskIncident.mockReset().mockResolvedValue({
    dbWriteStatus: "succeeded",
    logWriteStatus: "succeeded",
    incident: null,
    duplicate: false,
  });
  mocks.requireRoleOrError.mockReset().mockResolvedValue({
    token: { id: ADMIN_ID, role: "admin", name: "تست", phone: "09120000000" },
    error: null,
  });
  mocks.fileCreate.mockReset().mockResolvedValue({ _id: "rec-m1" });
  mocks.fileFindOne.mockReset().mockReturnValue(lean(null));
  mocks.fileFindOneAndUpdate.mockReset().mockReturnValue(lean({ deleteMarkedAt: new Date() }));
  mocks.send.mockReset().mockResolvedValue({});
});

afterEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("M-1 attemptBounded state machine", () => {
  it("1. op settles BEFORE timeout → succeeded (single attempt, no retry)", async () => {
    const saved = { ...REJECT_RETRY_TIMING };
    Object.assign(REJECT_RETRY_TIMING, FAST_TIMING);
    try {
      failProbe();
      const res = await publicUpload();
      expect(res.status).toBe(502);
      const body = (await res.json()) as { orphanedObject?: boolean };
      expect(body.orphanedObject).toBe(false);
      // The whole file-owned cycle = 4 atomic updates (claim → mark+outbox
      // → status → completion) in ONE logical bounded attempt.
      expect(mocks.fileFindOneAndUpdate).toHaveBeenCalledTimes(4);
      expect(mocks.send).toHaveBeenCalledTimes(2); // PUT + single delete
    } finally {
      Object.assign(REJECT_RETRY_TIMING, saved);
    }
  });

  it("2. op fails BEFORE timeout → bounded retry (2 attempts)", async () => {
    const saved = { ...REJECT_RETRY_TIMING };
    Object.assign(REJECT_RETRY_TIMING, FAST_TIMING);
    try {
      failProbe();
      mocks.fileFindOneAndUpdate
        .mockImplementationOnce(() => Promise.reject(new Error("fast fail")))
        .mockReturnValue(lean({ deleteMarkedAt: new Date() }));
      const res = await publicUpload();
      expect(res.status).toBe(502);
      // Attempt 1 = the failed claim only; attempt 2 = the full cycle
      // (claim → mark → status → completion). 1 + 4 update calls.
      expect(mocks.fileFindOneAndUpdate).toHaveBeenCalledTimes(5);
    } finally {
      Object.assign(REJECT_RETRY_TIMING, saved);
    }
  });

  it("3. mark TIMES OUT then lands LATE → late success incorporated; NO overlapping retry; tombstone honored", async () => {
    const saved = { ...REJECT_RETRY_TIMING };
    Object.assign(REJECT_RETRY_TIMING, FAST_TIMING);
    try {
      failProbe();
      mocks.fileFindOneAndUpdate.mockImplementation(() => ({
        lean: () =>
          new Promise((resolve) =>
            setTimeout(() => resolve({ deleteMarkedAt: new Date() }), 90)
          ),
      }));
      const res = await publicUpload();
      expect(res.status).toBe(502);
      const body = (await res.json()) as { orphanedObject?: boolean };
      // Late mark incorporated → tombstone exists → cleanup proceeds.
      expect(body.orphanedObject).toBe(false);
      // ONE logical mark attempt (its 4 cycle updates: claim → mark →
      // status → completion, all part of the SAME late-settled op) — no
      // overlapping retry.
      expect(mocks.fileFindOneAndUpdate).toHaveBeenCalledTimes(4);
      expect(mocks.send).toHaveBeenCalledTimes(2); // PUT + single delete
    } finally {
      Object.assign(REJECT_RETRY_TIMING, saved);
    }
  });

  it("4. mark TIMES OUT then fails LATE → retry starts ONLY after the late settle (overlap-free)", async () => {
    const saved = { ...REJECT_RETRY_TIMING };
    Object.assign(REJECT_RETRY_TIMING, FAST_TIMING);
    try {
      failProbe();
      const startTimes: number[] = [];
      mocks.fileFindOneAndUpdate.mockImplementation(() => {
        startTimes.push(Date.now());
        if (startTimes.length === 1) {
          return {
            lean: () =>
              new Promise((_resolve, reject) =>
                setTimeout(() => reject(new Error("late failure")), 90)
              ),
          };
        }
        return { lean: () => Promise.resolve({ deleteMarkedAt: new Date() }) };
      });
      const res = await publicUpload();
      expect(res.status).toBe(502);
      // Attempt 1 = the late-failing claim only; attempt 2 = the full
      // cycle (claim → mark → status → completion). 1 + 4 update calls.
      expect(mocks.fileFindOneAndUpdate).toHaveBeenCalledTimes(5);
      // Attempt 2 started AFTER attempt 1 settled (≈ start[0] + 90ms).
      expect(startTimes[1]).toBeGreaterThanOrEqual(startTimes[0] + 80);
      const body = (await res.json()) as { orphanedObject?: boolean };
      expect(body.orphanedObject).toBe(false);
    } finally {
      Object.assign(REJECT_RETRY_TIMING, saved);
    }
  });

  it("5. mark NEVER settles → outcome_unknown, NO further retries, honest unrecovered log (recordStatus unknown)", async () => {
    const saved = { ...REJECT_RETRY_TIMING };
    Object.assign(REJECT_RETRY_TIMING, FAST_TIMING);
    try {
      failProbe();
      mocks.fileFindOneAndUpdate.mockImplementation(() => ({
        lean: () => new Promise(() => { /* never settles */ }),
      }));
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      const res = await publicUpload();

      expect(res.status).toBe(502);
      // ONE attempt only — never retry over an undetermined op.
      expect(mocks.fileFindOneAndUpdate).toHaveBeenCalledTimes(1);
      // Cleanup is an independent dependency → still attempted.
      expect(mocks.send).toHaveBeenCalledTimes(2);
      // mark unknown + object removed → NO public-serving risk → warn trace,
      // NOT an unrecovered error (honest: recordStatus stays "unknown").
      const errorCalls = errorSpy.mock.calls.map((c) => String(c[0]));
      expect(errorCalls.join("\n")).not.toContain("public_upload_reject_unrecovered");
      const warnCalls = warnSpy.mock.calls.map((c) => String(c[0]));
      const summaryLine = warnCalls.filter((l) => l.includes("public_upload_probe_rejected"));
      expect(summaryLine).toHaveLength(1);
      const parsed = JSON.parse(summaryLine[0]) as Record<string, unknown>;
      expect(parsed.markState).toBe("outcome_unknown");
      expect(parsed.recordStatus).toBe("unknown");
      expect(parsed.recoverable).toBe(false);
      expect(parsed.cleanupState).toBe("removed");
      expect(parsed.phase).toBe("mark_unknown_object_removed");
      // Secret-free.
      expect(summaryLine[0]).not.toContain("test-secret-key");
      expect(summaryLine[0]).not.toContain("test-access-key");
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    } finally {
      Object.assign(REJECT_RETRY_TIMING, saved);
    }
  });

  it("6. cleanup: real cancellation seam (S3 abortSignal forwarded+aborted) — no blind retry, honest unknown", async () => {
    const saved = { ...REJECT_RETRY_TIMING };
    Object.assign(REJECT_RETRY_TIMING, FAST_TIMING);
    try {
      failProbe();
      mocks.send
        .mockResolvedValueOnce({}) // PUT
        .mockImplementation(() => new Promise(() => { /* delete never settles */ }));
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      const res = await publicUpload();

      expect(res.status).toBe(502);
      const body = (await res.json()) as { orphanedObject?: boolean; success?: boolean };
      expect(body.success).toBe(false);
      // cleanup UNCONFIRMED — honest for unknown, too (never claimed failed-for-sure).
      expect(body.orphanedObject).toBe(true);
      // EXACTLY ONE delete attempt — no blind retry over unknown outcome.
      expect(mocks.send).toHaveBeenCalledTimes(2);
      // The abortSignal was FORWARDED to the SDK call and IS aborted.
      const deleteOptions = (mocks.send.mock.calls[1] as unknown[])[1] as
        | { abortSignal?: AbortSignal }
        | undefined;
      expect(deleteOptions?.abortSignal).toBeInstanceOf(AbortSignal);
      expect(deleteOptions?.abortSignal?.aborted).toBe(true);
      // Honest summary: cleanupState "unknown" + cancellation detail.
      const warnCalls = warnSpy.mock.calls.map((c) => String(c[0]));
      const summaryLine = warnCalls.filter((l) => l.includes("public_upload_probe_rejected"));
      expect(summaryLine).toHaveLength(1);
      const parsed = JSON.parse(summaryLine[0]) as Record<string, unknown>;
      expect(parsed.cleanupState).toBe("unknown");
      expect(parsed.cleanupRequestCancelled).toBe(true);
      expect(parsed.recordStatus).toBe("marked");
      expect(parsed.recoverable).toBe(true);
      // Mark succeeded → no unrecovered error.
      expect(errorSpy.mock.calls.map((c) => String(c[0])).join("\n")).not.toContain(
        "public_upload_reject_unrecovered"
      );
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    } finally {
      Object.assign(REJECT_RETRY_TIMING, saved);
    }
  });

  it("7. cleanup delete lands LATE after timeout → late success incorporated; exact-key preserved; no extra attempt", async () => {
    const saved = { ...REJECT_RETRY_TIMING };
    Object.assign(REJECT_RETRY_TIMING, FAST_TIMING);
    try {
      failProbe();
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- mock signature must accept the SDK's (command, options) shape
      mocks.send.mockImplementation((_cmd: unknown, _opts?: unknown) => {
        if (mocks.send.mock.calls.length === 1) return Promise.resolve({}); // PUT
        return new Promise((resolve) => setTimeout(() => resolve({}), 90)); // late delete
      });

      const res = await publicUpload();

      expect(res.status).toBe(502);
      const body = (await res.json()) as { orphanedObject?: boolean };
      expect(body.orphanedObject).toBe(false);
      expect(mocks.send).toHaveBeenCalledTimes(2); // no overlapping second delete
      const put = mocks.send.mock.calls[0][0] as { input: { Key?: string } };
      const del = mocks.send.mock.calls[1][0] as { input: { Key?: string } };
      expect(del.input.Key).toBe(put.input?.Key);
    } finally {
      Object.assign(REJECT_RETRY_TIMING, saved);
    }
  });

  it("8. mark never settles AND cleanup fails → unrecovered with cleanupState unknown; no success claims", async () => {
    const saved = { ...REJECT_RETRY_TIMING };
    Object.assign(REJECT_RETRY_TIMING, FAST_TIMING);
    try {
      failProbe();
      mocks.fileFindOneAndUpdate.mockImplementation(() => ({
        lean: () => new Promise(() => { /* never settles */ }),
      }));
      mocks.send
        .mockResolvedValueOnce({}) // PUT
        .mockRejectedValue(new Error("storage unreachable"));
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const res = await publicUpload();

      expect(res.status).toBe(502);
      const body = (await res.json()) as { orphanedObject?: boolean; success?: boolean; correlationId?: string };
      expect(body.success).toBe(false);
      expect(body.orphanedObject).toBe(true);
      expect(typeof body.correlationId).toBe("string");
      expect(mocks.fileFindOneAndUpdate).toHaveBeenCalledTimes(1); // no overlapping retry
      expect(mocks.send).toHaveBeenCalledTimes(4); // PUT + 3 bounded cleanup attempts
      const errorCalls = errorSpy.mock.calls.map((c) => String(c[0]));
      const unrecovered = errorCalls.filter((l) => l.includes("public_upload_reject_unrecovered"));
      expect(unrecovered).toHaveLength(1);
      const parsed = JSON.parse(unrecovered[0]) as Record<string, unknown>;
      expect(parsed.recordStatus).toBe("unknown");
      expect(parsed.cleanupState).toBe("failed");
      expect(parsed.recoverable).toBe(false);
      // Never claims success/cleanup.
      expect(unrecovered[0]).not.toContain('"objectRemoved":true');
      expect(unrecovered[0]).not.toContain("test-secret-key");
      errorSpy.mockRestore();
    } finally {
      Object.assign(REJECT_RETRY_TIMING, saved);
    }
  });
});
