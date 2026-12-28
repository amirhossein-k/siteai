/**
 * Public-read contract for uploaded images (production 403 regression).
 *
 * Confirmed production failure: an authenticated PUT succeeded (201) and the
 * API returned an unsigned public URL, but an anonymous GET answered
 * `403 AccessDenied`, so the admin preview showed «خطا در نمایش تصویر».
 *
 * These tests pin the application-side contract WITHOUT any real storage:
 *   - URLs are built from trusted configuration only;
 *   - an upload is only successful after ONE anonymous GET proves readability;
 *   - 403 / 404 / timeout / unexpected body / wrong content-type all fail the
 *     upload, discard the object, and map to the documented HTTP status;
 *   - existing legacy-host URLs stay supported;
 *   - MIME/size validation and the DB-facing contract are unchanged.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The S3 SDK is fully mocked: no network, no credentials, no real storage.
const mocks = vi.hoisted(() => ({ send: vi.fn() }));

vi.mock("@aws-sdk/client-s3", () => {
  class PutObjectCommand {
    constructor(public input: Record<string, unknown>) {}
  }
  class DeleteObjectCommand {
    constructor(public input: Record<string, unknown>) {}
  }
  class S3Client {
    send = mocks.send;
  }
  return { S3Client, PutObjectCommand, DeleteObjectCommand };
});

import {
  DEFAULT_PUBLIC_VERIFY_TIMEOUT_MS,
  buildPublicObjectUrl,
  isTrustedStorageUrl,
  publicAccessErrorCode,
  publicAccessErrorMessage,
  uploadFailureStatus,
  verifyPublicImageAccess,
  type UploadFailureReason,
} from "@/lib/upload-public-access";
import { uploadFile, validateFile } from "@/lib/upload";
import { isAllowedImageSrc } from "@/lib/utils";

const ENDPOINT = "https://c986913.parspack.net";
const LEGACY_ENDPOINT = "https://c589564.parspack.net";
const BUCKET = "c986913";
const LEGACY_BUCKET = "c589564";
const KEY = "public/images/2026/11/10/abc-test.png";

const ENV_KEYS = [
  "LIARA_ENDPOINT",
  "LIARA_BUCKET_NAME",
  "LIARA_ACCESS_KEY",
  "LIARA_SECRET_KEY",
  "UPLOAD_PUBLIC_VERIFY",
  "UPLOAD_PUBLIC_VERIFY_TIMEOUT_MS",
  "NEXT_PUBLIC_APP_URL",
] as const;

const originalEnv: Record<string, string | undefined> = {};

function setUploadEnv() {
  process.env.LIARA_ENDPOINT = ENDPOINT;
  process.env.LIARA_BUCKET_NAME = BUCKET;
  process.env.LIARA_ACCESS_KEY = "test-access-key";
  process.env.LIARA_SECRET_KEY = "test-secret-key";
  // The app-delivery origin: public uploads persist URLs on THIS origin and
  // the readability probe hits the app's own delivery route.
  process.env.NEXT_PUBLIC_APP_URL = "https://marloo.test";
  delete process.env.UPLOAD_PUBLIC_VERIFY;
  delete process.env.UPLOAD_PUBLIC_VERIFY_TIMEOUT_MS;
}

/** Build a structurally valid PNG of an exact byte length for probe tests. */
function makeValidPng(size = 67): Uint8Array {
  const signature = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write("IHDR", 4);
  ihdr.writeUInt32BE(1, 8);
  ihdr.writeUInt32BE(1, 12);
  ihdr[16] = 8;
  ihdr[17] = 6;
  const idatLength = size - 57;
  const idat = Buffer.alloc(12 + idatLength);
  idat.writeUInt32BE(idatLength, 0);
  idat.write("IDAT", 4);
  const iend = Buffer.alloc(12);
  iend.writeUInt32BE(0, 0);
  iend.write("IEND", 4);
  return Buffer.concat([signature, ihdr, idat, iend]);
}

/** Real fetch Response with a valid image body by default. */
function stubResponse(
  status: number,
  contentType: string | null = "image/png",
  body: Uint8Array = makeValidPng()
) {
  return new Response(body as unknown as BodyInit, {
    status,
    headers: contentType ? { "content-type": contentType } : {},
  });
}

function imageFile(overrides: Partial<{ name: string; size: number; type: string }> = {}) {
  return {
    name: "photo.png",
    size: 3,
    type: "image/png",
    arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    ...overrides,
  } as unknown as File;
}

beforeEach(() => {
  for (const key of ENV_KEYS) originalEnv[key] = process.env[key];
  setUploadEnv();
  mocks.send.mockReset();
  mocks.send.mockResolvedValue({});
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("buildPublicObjectUrl — trusted configuration only", () => {
  it("builds the unchanged public URL shape from endpoint + bucket + server key", () => {
    const built = buildPublicObjectUrl(ENDPOINT, BUCKET, KEY);
    expect(built).toEqual({ ok: true, url: `${ENDPOINT}/${BUCKET}/${KEY}` });
  });

  it("normalizes a trailing slash instead of emitting a double slash", () => {
    const built = buildPublicObjectUrl(`${ENDPOINT}/`, BUCKET, KEY);
    expect(built).toEqual({ ok: true, url: `${ENDPOINT}/${BUCKET}/${KEY}` });
  });

  it("keeps the legacy storage host working (compatibility)", () => {
    const built = buildPublicObjectUrl(LEGACY_ENDPOINT, LEGACY_BUCKET, KEY);
    expect(built).toEqual({
      ok: true,
      url: `${LEGACY_ENDPOINT}/${LEGACY_BUCKET}/${KEY}`,
    });
  });

  it("rejects a malformed or non-http(s) endpoint", () => {
    for (const bad of [undefined, "", "not-a-url", "ftp://storage.example.com"]) {
      expect(buildPublicObjectUrl(bad, BUCKET, KEY)).toEqual({
        ok: false,
        reason: "invalid_endpoint",
      });
    }
  });

  it("rejects an endpoint that smuggles credentials", () => {
    expect(
      buildPublicObjectUrl("https://user:pass@c986913.parspack.net", BUCKET, KEY)
    ).toEqual({ ok: false, reason: "invalid_endpoint" });
  });

  it("rejects traversal / absolute / empty-segment keys (never from request input)", () => {
    const badKeys = [
      "",
      "/uploads/a.png",
      "uploads/../../etc/passwd",
      "uploads//a.png",
      "uploads\\a.png",
      "https://evil.example.com/a.png",
    ];
    for (const key of badKeys) {
      expect(buildPublicObjectUrl(ENDPOINT, BUCKET, key)).toEqual({
        ok: false,
        reason: "invalid_key",
      });
    }
  });

  it("rejects a bucket that is not a single safe path segment", () => {
    for (const bucket of ["", "a/b", "../x", "has space"]) {
      expect(buildPublicObjectUrl(ENDPOINT, bucket, KEY)).toEqual({
        ok: false,
        reason: "invalid_key",
      });
    }
  });
});

describe("isTrustedStorageUrl", () => {
  it("accepts only the configured origin", () => {
    expect(isTrustedStorageUrl(`${ENDPOINT}/${BUCKET}/${KEY}`, ENDPOINT)).toBe(true);
    expect(isTrustedStorageUrl(`https://evil.example.com/a.png`, ENDPOINT)).toBe(false);
    expect(isTrustedStorageUrl(`http://c986913.parspack.net/a.png`, ENDPOINT)).toBe(false);
    expect(isTrustedStorageUrl(undefined, ENDPOINT)).toBe(false);
  });
});

describe("verifyPublicImageAccess — bounded anonymous probe", () => {
  it("passes on HTTP 200 with a valid supported image (one full GET, no auth header)", async () => {
    const fetchImpl = vi.fn(async () => stubResponse(200, "image/png"));
    const result = await verifyPublicImageAccess(`${ENDPOINT}/${BUCKET}/${KEY}`, {
      endpoint: ENDPOINT,
      fetchImpl,
    });

    expect(result.ok).toBe(true);
    expect(result.contentType).toBe("image/png");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const init = (fetchImpl.mock.calls[0] as unknown[])[1] as RequestInit;
    expect(init.method).toBe("GET");
    expect(init.credentials).toBe("omit");
    expect(init.redirect).toBe("manual");
    expect((init.headers as Record<string, string>).Range).toBeUndefined();
    expect(JSON.stringify(init.headers)).not.toContain("Authorization");
  });

  it("rejects 206 partial content (expected HTTP 200)", async () => {
    const result = await verifyPublicImageAccess(`${ENDPOINT}/${BUCKET}/${KEY}`, {
      endpoint: ENDPOINT,
      fetchImpl: async () => stubResponse(206, "image/webp"),
    });
    expect(result).toMatchObject({
      ok: false,
      reason: "http_partial_content_not_allowed",
      status: 206,
    });
  });

  it("maps 403 to forbidden (the production failure)", async () => {
    const result = await verifyPublicImageAccess(`${ENDPOINT}/${BUCKET}/${KEY}`, {
      endpoint: ENDPOINT,
      fetchImpl: async () => stubResponse(403, "application/xml"),
    });
    expect(result).toMatchObject({ ok: false, reason: "forbidden", status: 403 });
  });

  it("maps 401 to forbidden", async () => {
    const result = await verifyPublicImageAccess(`${ENDPOINT}/${BUCKET}/${KEY}`, {
      endpoint: ENDPOINT,
      fetchImpl: async () => stubResponse(401),
    });
    expect(result.reason).toBe("forbidden");
  });

  it("maps 404 and 410 to not_found", async () => {
    for (const status of [404, 410]) {
      const result = await verifyPublicImageAccess(`${ENDPOINT}/${BUCKET}/${KEY}`, {
        endpoint: ENDPOINT,
        fetchImpl: async () => stubResponse(status, "application/xml"),
      });
      expect(result).toMatchObject({ ok: false, reason: "not_found", status });
    }
  });

  it("maps unexpected statuses (5xx) to unexpected_status", async () => {
    const result = await verifyPublicImageAccess(`${ENDPOINT}/${BUCKET}/${KEY}`, {
      endpoint: ENDPOINT,
      fetchImpl: async () => stubResponse(500, "text/html"),
    });
    expect(result).toMatchObject({
      ok: false,
      reason: "unexpected_status",
      status: 500,
    });
  });

  it("rejects a successful status that is not served as an image", async () => {
    for (const contentType of ["text/html", "application/xml", null]) {
      const result = await verifyPublicImageAccess(`${ENDPOINT}/${BUCKET}/${KEY}`, {
        endpoint: ENDPOINT,
        fetchImpl: async () => stubResponse(200, contentType),
      });
      expect(result).toMatchObject({
        ok: false,
        reason: "invalid_content_type",
        status: 200,
      });
    }
  });

  it("times out within the configured bound instead of hanging the upload", async () => {
    const hanging = vi.fn(
      (_input: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        })
    );

    const started = Date.now();
    const result = await verifyPublicImageAccess(`${ENDPOINT}/${BUCKET}/${KEY}`, {
      endpoint: ENDPOINT,
      timeoutMs: 25,
      fetchImpl: hanging,
    });

    expect(result.reason).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("maps network failures to network_error", async () => {
    const result = await verifyPublicImageAccess(`${ENDPOINT}/${BUCKET}/${KEY}`, {
      endpoint: ENDPOINT,
      fetchImpl: async () => {
        throw new TypeError("fetch failed");
      },
    });
    expect(result.reason).toBe("network_error");
  });

  it("refuses to probe a host that is not the configured endpoint", async () => {
    const fetchImpl = vi.fn(async () => stubResponse(200));
    const result = await verifyPublicImageAccess("https://evil.example.com/a.png", {
      endpoint: ENDPOINT,
      fetchImpl,
    });
    expect(result.reason).toBe("untrusted_host");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("uses a bounded default timeout constant", () => {
    expect(DEFAULT_PUBLIC_VERIFY_TIMEOUT_MS).toBe(5000);
  });
});

describe("uploadFile — public uploads persist the app URL and NEVER probe (F-1)", () => {
  it("returns the app delivery URL WITHOUT any anonymous probe", async () => {
    // F-1 contract: the probe lives at the ROUTE level, after File.create —
    // here the record does not exist yet, so uploadFile must not fetch.
    const fetchImpl = vi.fn(async () => stubResponse(200, "image/png"));
    const result = await uploadFile(imageFile(), { purpose: "product-image", fetchImpl });

    expect(result.success).toBe(true);
    // PUBLIC contract: the persisted URL is the APP delivery route — never
    // the storage host (the provider answers anonymous GETs with 403).
    expect(result.url).toBe(`https://marloo.test/${result.key}`);
    expect(result.key?.startsWith("public/images/")).toBe(true);
    // NO probe inside uploadFile — zero anonymous fetches at this stage.
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(mocks.send).toHaveBeenCalledTimes(1); // only the PUT
  });

  it("never adds an ACL to the authenticated PUT (public bucket config is external)", async () => {
    await uploadFile(imageFile(), { purpose: "product-image" });
    const put = mocks.send.mock.calls[0][0] as { input: Record<string, unknown> };
    expect(put.input).toMatchObject({
      Bucket: BUCKET,
      ContentType: "image/png",
    });
    expect(put.input).not.toHaveProperty("ACL");
  });

  it("rejects an invalid UPLOAD_PUBLIC_VERIFY before any storage write", async () => {
    process.env.UPLOAD_PUBLIC_VERIFY = "banana";
    await expect(
      uploadFile(imageFile(), { purpose: "product-image" })
    ).rejects.toThrow(/UPLOAD_PUBLIC_VERIFY/);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("rejects a missing app origin before any storage write", async () => {
    delete process.env.NEXT_PUBLIC_APP_URL;
    const result = await uploadFile(imageFile(), { purpose: "product-image" });
    expect(result.success).toBe(false);
    expect(result.reason).toBe("invalid_endpoint");
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("skips any fetch for non-image (private) uploads — never becomes public", async () => {
    const fetchImpl = vi.fn(async () => stubResponse(200, "application/pdf"));
    const result = await uploadFile(
      {
        name: "doc.pdf",
        size: 3,
        type: "application/pdf",
        arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
      } as unknown as File,
      { purpose: "private-document", fetchImpl }
    );

    expect(result.success).toBe(true);
    expect(result.visibility).toBe("private");
    expect(fetchImpl).not.toHaveBeenCalled();
    const expectedUrl = `/api/files/${String(result.key)
      .split("/")
      .map(encodeURIComponent)
      .join("/")}`;
    expect(result.url).toBe(expectedUrl);
    expect(result.url).not.toContain(ENDPOINT);
    expect(result.url).not.toContain(BUCKET);
  });

  it("still rejects invalid MIME types before touching storage", async () => {
    const result = await uploadFile(imageFile({ name: "x.exe", type: "application/x-msdownload" }));
    expect(result.success).toBe(false);
    expect(result.error).toContain("مجاز نیست");
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("still enforces the 10 MB image size limit", async () => {
    const result = await uploadFile(imageFile({ size: 11 * 1024 * 1024 }));
    expect(result.success).toBe(false);
    expect(result.error).toContain("مگابایت");
    expect(mocks.send).not.toHaveBeenCalled();
  });
});

// Phase 2K-A (C-8): the uploadFileFromUrl contract suite was REMOVED by
// owner-approved decision — the JSON URL-import mode no longer exists
// (SSRF surface). Its replacement (the POST /api/upload 410 contract for
// application/json requests) lives in tests/unit/upload-api-route.test.ts.

describe("API error semantics", () => {
  it("maps probe failures to 502 and transport failures to 504", () => {
    const cases: Array<[UploadFailureReason | undefined, number]> = [
      [undefined, 400], // legacy validation contract
      ["forbidden", 502],
      ["not_found", 502],
      ["unexpected_status", 502],
      ["invalid_content_type", 502],
      ["timeout", 504],
      ["network_error", 504],
      ["untrusted_host", 500],
      ["invalid_endpoint", 500],
      ["invalid_key", 500],
    ];
    for (const [reason, status] of cases) {
      expect(uploadFailureStatus(reason)).toBe(status);
    }
  });

  it("emits stable machine-readable codes and Persian, leak-free messages", () => {
    const reasons: UploadFailureReason[] = [
      "forbidden",
      "not_found",
      "timeout",
      "network_error",
      "unexpected_status",
      "invalid_content_type",
      "untrusted_host",
      "invalid_endpoint",
      "invalid_key",
      "unconfigured",
    ];
    for (const reason of reasons) {
      const message = publicAccessErrorMessage(reason);
      expect(publicAccessErrorCode(reason)).toBe(`UPLOAD_${reason.toUpperCase()}`);
      expect(message.length).toBeGreaterThan(10);
      expect(message).not.toContain("parspack");
      expect(message).not.toContain(BUCKET);
      expect(message).not.toContain("test-access-key");
    }
  });
});

describe("legacy storage host compatibility", () => {
  it("keeps old-host URLs renderable and verifiable", async () => {
    // READ/DISPLAY compatibility: the exact legacy host+bucket pair stays
    // renderable so pre-migration records do not degrade to a placeholder.
    expect(isAllowedImageSrc(`${LEGACY_ENDPOINT}/${LEGACY_BUCKET}/${KEY}`)).toBe(true);
    expect(isAllowedImageSrc(`${ENDPOINT}/${BUCKET}/${KEY}`)).toBe(true);

    // The legacy bucket is NEVER accepted outside its own host, and the active
    // bucket is NEVER accepted on the legacy host — mismatched pairs fail closed.
    expect(isAllowedImageSrc(`${LEGACY_ENDPOINT}/${BUCKET}/${KEY}`)).toBe(false);
    expect(isAllowedImageSrc(`${ENDPOINT}/${LEGACY_BUCKET}/${KEY}`)).toBe(false);
    // Public namespaces only — legacy buckets do not widen private/uploads.
    expect(
      isAllowedImageSrc(`${LEGACY_ENDPOINT}/${LEGACY_BUCKET}/private/documents/a.pdf`)
    ).toBe(false);
    expect(
      isAllowedImageSrc(`${LEGACY_ENDPOINT}/${LEGACY_BUCKET}/uploads/a.png`)
    ).toBe(false);

    const result = await verifyPublicImageAccess(
      `${LEGACY_ENDPOINT}/${LEGACY_BUCKET}/${KEY}`,
      {
        endpoint: LEGACY_ENDPOINT,
        fetchImpl: async () => stubResponse(200, "image/jpeg"),
      }
    );
    // Read compatibility never extends to the probe: the probe target must be
    // the ACTIVE endpoint/bucket, so a legacy-bucket URL is not trusted.
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("untrusted_host");
  });

  it("does not loosen the client allowlist for foreign hosts", () => {
    expect(isAllowedImageSrc("https://c000000.parspack.net/a.png")).toBe(false);
    expect(isAllowedImageSrc("https://example.com/a.png")).toBe(false);
  });

  it("never generates a new URL on the legacy host (active endpoint only)", async () => {
    const result = await uploadFile(imageFile(), {
      purpose: "product-image",
      fetchImpl: async () => stubResponse(200, "image/png"),
    });

    expect(result.success).toBe(true);
    // PUBLIC contract: new URLs live on the app delivery origin — never the
    // storage host, and never a legacy host/bucket.
    expect(result.url?.startsWith("https://marloo.test/public/images/")).toBe(true);
    expect(result.url).not.toContain(LEGACY_ENDPOINT);
    expect(result.url).not.toContain(`/${LEGACY_BUCKET}/`);
    expect(result.url).not.toContain(ENDPOINT);
  });
});

describe("no anonymous write/list capability is introduced", () => {
  it("uploadFile performs ZERO anonymous fetches for every purpose (probe is route-level, F-1)", async () => {
    const fetchImpl = vi.fn(async () => stubResponse(200, "image/png"));
    await uploadFile(imageFile(), { purpose: "product-image", fetchImpl });
    await uploadFile(imageFile(), { purpose: "cms-image", fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(mocks.send).toHaveBeenCalledTimes(2); // two PUTs, nothing else
  });
});

describe("validateFile — unchanged validation contract", () => {
  it("accepts supported image formats", () => {
    for (const type of ["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"]) {
      expect(validateFile({ name: "a", size: 10, type }).valid).toBe(true);
    }
  });

  it("rejects unsupported types and oversized images", () => {
    expect(validateFile({ name: "a.exe", size: 10, type: "application/x-msdownload" }).valid).toBe(false);
    expect(validateFile({ name: "a.png", size: 11 * 1024 * 1024, type: "image/png" }).valid).toBe(false);
  });
});

describe("verifyPublicUploadReadable — route-level post-persistence probe (F-1)", () => {
  it.each([
    ["forbidden", 403],
    ["not_found", 404],
  ] as const)("maps %s to a failed check (status %i)", async (reason, status) => {
    const { verifyPublicUploadReadable } = await import("@/lib/upload");
    const fetchImpl = vi.fn(async () => stubResponse(status, "application/xml"));
    const res = await verifyPublicUploadReadable(
      `https://marloo.test/${KEY}`,
      { fetchImpl: fetchImpl as never }
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toBe(reason);
    expect(res.status).toBe(status);
  });

  it("passes on 200 image responses against the trusted app origin", async () => {
    const { verifyPublicUploadReadable } = await import("@/lib/upload");
    const fetchImpl = vi.fn(async () => stubResponse(200, "image/png"));
    const res = await verifyPublicUploadReadable(
      `https://marloo.test/${KEY}`,
      { fetchImpl: fetchImpl as never }
    );
    expect(res.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("keeps verification enabled by default when UPLOAD_PUBLIC_VERIFY is unset", async () => {
    const { verifyPublicUploadReadable } = await import("@/lib/upload");
    delete process.env.UPLOAD_PUBLIC_VERIFY;
    const fetchImpl = vi.fn(async () => stubResponse(200, "image/png"));
    const res = await verifyPublicUploadReadable(
      `https://marloo.test/${KEY}`,
      { fetchImpl: fetchImpl as never }
    );
    expect(res.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("refuses URLs outside the trusted app delivery origin without any fetch", async () => {
    const { verifyPublicUploadReadable } = await import("@/lib/upload");
    const fetchImpl = vi.fn(async () => stubResponse(200, "image/png"));
    for (const url of [
      `${ENDPOINT}/${BUCKET}/${KEY}`, // storage host is NOT the delivery origin
      `https://evil.example/${KEY}`,
    ]) {
      const res = await verifyPublicUploadReadable(url, { fetchImpl: fetchImpl as never });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe("untrusted_host");
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("honors the UPLOAD_PUBLIC_VERIFY=0 escape hatch (fail-open for tests only)", async () => {
    const { verifyPublicUploadReadable } = await import("@/lib/upload");
    process.env.UPLOAD_PUBLIC_VERIFY = "0";
    const fetchImpl = vi.fn(async () => stubResponse(403, "application/xml"));
    const res = await verifyPublicUploadReadable(
      `https://marloo.test/${KEY}`,
      { fetchImpl: fetchImpl as never }
    );
    expect(res.ok).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
    delete process.env.UPLOAD_PUBLIC_VERIFY;
  });
});
