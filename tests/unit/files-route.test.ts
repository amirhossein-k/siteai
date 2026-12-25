/**
 * Private file delivery — route-level contract for
 * GET/HEAD /api/files/<key...> (src/app/api/files/[...key]/route.ts).
 *
 * The handler is invoked directly (not just the pure `canReadFile` matrix):
 * authentication, key decoding, the tombstone-aware File lookup, authorization,
 * MIME/disposition selection and the uniform denial contract are all exercised
 * through the real route module.
 *
 * Seams (same style as tests/unit/upload-api-route.test.ts):
 *   - @/lib/auth-utils.requireRoleOrError → mocked with the real contract shape;
 *   - @/lib/dbConnect and @/models/File → Mongoose seams (no real Mongo);
 *   - @/lib/upload.getFileObject / headFileObject → mocked Storage (no network,
 *     no credentials, no real bucket);
 *   - `canReadFile` is the REAL matrix (src/lib/file-access.ts) — ownership and
 *     role rules are not re-implemented in the test.
 * No real endpoint, VPS, MongoDB or Storage is contacted.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const mocks = vi.hoisted(() => ({
  dbConnect: vi.fn(),
  requireRoleOrError: vi.fn(),
  fileFindOne: vi.fn(),
  fileCreate: vi.fn(),
  fileDeleteOne: vi.fn(),
  fileDeleteMany: vi.fn(),
  fileFindOneAndUpdate: vi.fn(),
  fileUpdateOne: vi.fn(),
  fileUpdateMany: vi.fn(),
  fileFindOneAndDelete: vi.fn(),
  getFileObject: vi.fn(),
  headFileObject: vi.fn(),
}));

vi.mock("@/lib/dbConnect", () => ({ dbConnect: mocks.dbConnect }));

vi.mock("@/lib/auth-utils", () => ({
  requireRoleOrError: mocks.requireRoleOrError,
}));

vi.mock("@/models/File", () => ({
  default: {
    findOne: (...args: unknown[]) => mocks.fileFindOne(...args),
    create: (...args: unknown[]) => mocks.fileCreate(...args),
    deleteOne: (...args: unknown[]) => mocks.fileDeleteOne(...args),
    deleteMany: (...args: unknown[]) => mocks.fileDeleteMany(...args),
    findOneAndUpdate: (...args: unknown[]) => mocks.fileFindOneAndUpdate(...args),
    updateOne: (...args: unknown[]) => mocks.fileUpdateOne(...args),
    updateMany: (...args: unknown[]) => mocks.fileUpdateMany(...args),
    findOneAndDelete: (...args: unknown[]) => mocks.fileFindOneAndDelete(...args),
  },
}));

vi.mock("@/lib/upload", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/upload")>();
  return {
    ...actual,
    getFileObject: (...args: unknown[]) => mocks.getFileObject(...args),
    headFileObject: (...args: unknown[]) => mocks.headFileObject(...args),
  };
});

import { GET, HEAD } from "@/app/api/files/[...key]/route";

const OWNER_ID = "64b000000000000000000001";
const OTHER_ID = "64b000000000000000000002";
const PRIVATE_KEY = "private/documents/2026/11/receipt-abcd1234.pdf";
const PRIVATE_SEGMENTS = PRIVATE_KEY.split("/");
const LEGACY_KEY = "uploads/legacy/2024/receipt-old.pdf";

type Role = "admin" | "supplier" | "customer";

function request(segments: string[] = PRIVATE_SEGMENTS): NextRequest {
  return new NextRequest(`http://localhost/api/files/${segments.join("/")}`);
}

function context(segments: string[] = PRIVATE_SEGMENTS) {
  return { params: Promise.resolve({ key: segments }) };
}

function authenticatedAs(role: Role, id: string = OWNER_ID) {
  mocks.requireRoleOrError.mockResolvedValue({
    token: { id, role },
    error: null,
  });
}

function unauthenticated() {
  mocks.requireRoleOrError.mockResolvedValue({
    token: null,
    error: NextResponse.json(
      { error: "لطفاً ابتدا وارد حساب خود شوید" },
      { status: 401 }
    ),
  });
}

function fileRecord(overrides: Record<string, unknown> = {}) {
  return {
    key: PRIVATE_KEY,
    name: "رسید پرداخت.pdf",
    mimeType: "application/pdf",
    uploadedBy: OWNER_ID,
    product: null,
    ...overrides,
  };
}

function findOneReturns(record: unknown) {
  const lean = vi.fn().mockResolvedValue(record);
  mocks.fileFindOne.mockReturnValue({ lean });
  return lean;
}

function pdfStream() {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("PDFDATA"));
      controller.close();
    },
  });
}

function storageGetSuccess() {
  mocks.getFileObject.mockResolvedValue({
    success: true,
    body: pdfStream(),
    contentType: "application/pdf",
    contentLength: 7,
  });
}

function storageGetNotFound() {
  mocks.getFileObject.mockResolvedValue({
    success: false,
    notFound: true,
    error: "فایل یافت نشد",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  authenticatedAs("admin");
  findOneReturns(fileRecord());
  storageGetSuccess();
  mocks.headFileObject.mockResolvedValue({
    success: true,
    contentType: "application/pdf",
    contentLength: 7,
  });
});

describe("GET /api/files/<key> — authentication", () => {
  it("rejects an unauthenticated caller with 401 and touches no file state", async () => {
    unauthenticated();

    const response = await GET(request(), context());

    expect(response.status).toBe(401);
    expect(mocks.fileFindOne).not.toHaveBeenCalled();
    expect(mocks.getFileObject).not.toHaveBeenCalled();
  });
});

describe("GET /api/files/<key> — authorization matrix", () => {
  it("allows an admin to read any private object", async () => {
    authenticatedAs("admin", OTHER_ID);
    findOneReturns(fileRecord({ uploadedBy: OWNER_ID }));

    const response = await GET(request(), context());

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("PDFDATA");
  });

  it("allows a supplier to read their OWN upload", async () => {
    authenticatedAs("supplier", OWNER_ID);
    findOneReturns(fileRecord({ uploadedBy: OWNER_ID }));

    const response = await GET(request(), context());

    expect(response.status).toBe(200);
    expect(mocks.getFileObject).toHaveBeenCalledWith(PRIVATE_KEY);
  });

  it("denies a supplier reading someone else's object with the uniform 404", async () => {
    authenticatedAs("supplier", OTHER_ID);
    findOneReturns(fileRecord({ uploadedBy: OWNER_ID }));

    const response = await GET(request(), context());

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "فایل یافت نشد" });
    expect(mocks.getFileObject).not.toHaveBeenCalled();
  });

  it("denies a customer outright (no entitlement model exists)", async () => {
    authenticatedAs("customer", OWNER_ID);
    findOneReturns(fileRecord({ uploadedBy: OWNER_ID }));

    const response = await GET(request(), context());

    expect(response.status).toBe(404);
    expect(mocks.getFileObject).not.toHaveBeenCalled();
  });

  it("keeps the denial indistinguishable from a missing key (no oracle)", async () => {
    authenticatedAs("supplier", OTHER_ID);
    findOneReturns(fileRecord({ uploadedBy: OWNER_ID }));
    const denied = await GET(request(), context());
    const deniedBody = await denied.json();

    authenticatedAs("supplier", OTHER_ID);
    findOneReturns(null);
    const missing = await GET(request(), context());
    const missingBody = await missing.json();

    expect(denied.status).toBe(missing.status);
    expect(deniedBody).toEqual(missingBody);
    expect(JSON.stringify(deniedBody)).not.toContain("FILE_READ_DENIED");
  });
});

describe("GET /api/files/<key> — record state", () => {
  it("returns 404 when no File record exists", async () => {
    findOneReturns(null);

    const response = await GET(request(), context());

    expect(response.status).toBe(404);
    expect(mocks.getFileObject).not.toHaveBeenCalled();
  });

  it("queries by exact key and requires an unmarked record", async () => {
    const response = await GET(request(), context());

    expect(response.status).toBe(200);
    expect(mocks.fileFindOne).toHaveBeenCalledTimes(1);
    expect(mocks.fileFindOne).toHaveBeenCalledWith({
      key: PRIVATE_KEY,
      deleteMarkedAt: null,
    });
  });

  it("never serves a tombstoned (marked) record", async () => {
    // The tombstone filter excludes it, so Mongo answers null.
    findOneReturns(null);

    const response = await GET(request(), context());

    expect(response.status).toBe(404);
    expect(mocks.fileFindOne.mock.calls[0][0]).toMatchObject({
      deleteMarkedAt: null,
    });
    expect(mocks.getFileObject).not.toHaveBeenCalled();
  });
});

describe("GET /api/files/<key> — namespace and key validation", () => {
  it("rejects a PUBLIC namespace before any DB or storage call", async () => {
    const segments = ["public", "images", "a.png"];

    const response = await GET(request(segments), context(segments));

    expect(response.status).toBe(404);
    expect(mocks.fileFindOne).not.toHaveBeenCalled();
    expect(mocks.getFileObject).not.toHaveBeenCalled();
  });

  it("rejects an UNKNOWN namespace before any DB or storage call", async () => {
    const segments = ["secrets", "a.pdf"];

    const response = await GET(request(segments), context(segments));

    expect(response.status).toBe(404);
    expect(mocks.fileFindOne).not.toHaveBeenCalled();
  });

  it("accepts the supported legacy uploads/* namespace for an owner", async () => {
    const segments = LEGACY_KEY.split("/");
    authenticatedAs("supplier", OWNER_ID);
    findOneReturns(fileRecord({ key: LEGACY_KEY, name: "قدیمی.pdf" }));

    const response = await GET(request(segments), context(segments));

    expect(response.status).toBe(200);
    expect(mocks.fileFindOne).toHaveBeenCalledWith({
      key: LEGACY_KEY,
      deleteMarkedAt: null,
    });
  });

  it("accepts a Next-decoded percent-encoded segment as the exact key value", async () => {
    const key = "private/documents/2026/11/receipt-a@b!.pdf";
    const segments = key.split("/");
    authenticatedAs("supplier", OWNER_ID);
    findOneReturns(fileRecord({ key, uploadedBy: OWNER_ID }));

    const response = await GET(request(segments), context(segments));

    expect(response.status).toBe(200);
    expect(mocks.fileFindOne).toHaveBeenCalledWith({ key, deleteMarkedAt: null });
  });

  it("rejects malformed percent-encoding with the uniform 404", async () => {
    const segments = ["private", "documents", "%E0%A4%A"];

    const response = await GET(request(segments), context(segments));

    expect(response.status).toBe(404);
    expect(mocks.fileFindOne).not.toHaveBeenCalled();
  });

  it("rejects literal, encoded, double-encoded and separator traversal", async () => {
    const cases: string[][] = [
      ["private", "documents", "..", "x.pdf"],
      ["private", "documents", ".", "x.pdf"],
      ["private", "documents", "%2e%2e", "x.pdf"],
      ["private", "documents", "%252e%252e", "x.pdf"],
      ["private", "documents", "receipt-a%40b.pdf"],
      ["%70rivate", "documents", "x.pdf"],
      ["private", "documents", "a%2fb.pdf"],
      ["private", "documents", "a%5cb.pdf"],
      ["private", "documents", "a%00.pdf"],
    ];

    for (const segments of cases) {
      const response = await GET(request(segments), context(segments));
      expect(response.status, segments.join("/")).toBe(404);
    }
    expect(mocks.fileFindOne).not.toHaveBeenCalled();
  });

  it("rejects an empty key and leading/trailing separator confusion", async () => {
    for (const segments of [[], ["private", "documents"], ["", "private", "documents", "x.pdf"], ["private", "documents", "x.pdf", ""]]) {
      const response = await GET(
        new NextRequest(`http://localhost/api/files/${segments.join("/")}`),
        context(segments)
      );
      expect(response.status, JSON.stringify(segments)).toBe(404);
    }

    expect(mocks.fileFindOne).not.toHaveBeenCalled();
  });
});

describe("GET /api/files/<key> — content negotiation", () => {
  it("serves an allowlisted image inline with the hardened headers", async () => {
    findOneReturns(fileRecord({ name: "photo.png", mimeType: "image/png" }));
    mocks.getFileObject.mockResolvedValue({
      success: true,
      body: pdfStream(),
      contentType: "image/png",
      contentLength: 7,
    });

    const response = await GET(request(), context());

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(response.headers.get("Content-Disposition")).toMatch(/^inline;/);
    expect(response.headers.get("Cache-Control")).toBe(
      "private, no-store, max-age=0"
    );
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(response.headers.get("Vary")).toBe("Cookie, Authorization");
    expect(response.headers.get("Content-Length")).toBe("7");
  });

  it("sanitizes the filename and keeps the header ASCII-only (RFC 5987)", async () => {
    findOneReturns(fileRecord({ name: 're"port\r\nX-Injected: 1.pdf' }));

    const response = await GET(request(), context());
    const disposition = response.headers.get("Content-Disposition") ?? "";

    expect(response.status).toBe(200);
    expect(disposition).not.toMatch(/[\r\n]/);
    expect(disposition).toContain("filename*=UTF-8''");
    expect(disposition).toMatch(/^[\x20-\x7E]+$/);
  });

  it("serves an allowlisted document as an attachment", async () => {
    findOneReturns(
      fileRecord({ name: "contract.docx", mimeType: "application/msword" })
    );
    mocks.getFileObject.mockResolvedValue({
      success: true,
      body: pdfStream(),
      contentType: "application/msword",
      contentLength: 7,
    });

    const response = await GET(request(), context());

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/msword");
    expect(response.headers.get("Content-Disposition")).toMatch(/^attachment;/);
  });

  it("falls back to octet-stream + attachment when neither MIME is allowlisted", async () => {
    findOneReturns(fileRecord({ mimeType: "text/html" }));
    mocks.getFileObject.mockResolvedValue({
      success: true,
      body: pdfStream(),
      contentType: "application/x-msdownload",
      contentLength: 7,
    });

    const response = await GET(request(), context());

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe(
      "application/octet-stream"
    );
    expect(response.headers.get("Content-Disposition")).toMatch(/^attachment;/);
  });
});

describe("GET /api/files/<key> — storage failures", () => {
  it("maps a missing object (NoSuchKey) to the uniform 404", async () => {
    storageGetNotFound();

    const response = await GET(request(), context());

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "فایل یافت نشد" });
  });

  it("maps a generic storage failure to 502 without leaking provider detail", async () => {
    mocks.getFileObject.mockResolvedValue({
      success: false,
      error: "AccessDenied: bucket c986913 endpoint https://storage.internal",
    });

    const response = await GET(request(), context());
    const text = await response.text();

    expect(response.status).toBe(502);
    expect(text).not.toContain("AccessDenied");
    expect(text).not.toContain("c986913");
    expect(text).not.toContain("storage.internal");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("GET /api/files/<key> — read-only guarantees", () => {
  it("performs no File mutation and no storage delete", async () => {
    const response = await GET(request(), context());

    expect(response.status).toBe(200);
    expect(mocks.fileFindOne).toHaveBeenCalledTimes(1);
    expect(mocks.fileCreate).not.toHaveBeenCalled();
    expect(mocks.fileDeleteOne).not.toHaveBeenCalled();
    expect(mocks.fileDeleteMany).not.toHaveBeenCalled();
    expect(mocks.fileFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mocks.fileUpdateOne).not.toHaveBeenCalled();
    expect(mocks.fileUpdateMany).not.toHaveBeenCalled();
    expect(mocks.fileFindOneAndDelete).not.toHaveBeenCalled();
    expect(mocks.getFileObject).toHaveBeenCalledTimes(1);
  });
});

describe("HEAD /api/files/<key>", () => {
  it("accepts the legacy uploads/* namespace for an owner (same decoding/classification as GET)", async () => {
    const segments = LEGACY_KEY.split("/");
    authenticatedAs("supplier", OWNER_ID);
    findOneReturns(fileRecord({ key: LEGACY_KEY, uploadedBy: OWNER_ID }));

    const response = await HEAD(request(segments), context(segments));

    expect(response.status).toBe(200);
    expect(response.body).toBeNull();
    expect(mocks.headFileObject).toHaveBeenCalledWith(LEGACY_KEY);
    expect(mocks.getFileObject).not.toHaveBeenCalled();
  });

  it("rejects public namespaces and never serves a tombstoned legacy record", async () => {
    for (const segments of [["public", "images", "x.png"], ["public", "cms", "x.png"]]) {
      const response = await HEAD(request(segments), context(segments));
      expect(response.status, segments.join("/")).toBe(404);
    }
    expect(mocks.headFileObject).not.toHaveBeenCalled();

    const legacySegments = LEGACY_KEY.split("/");
    findOneReturns(null); // tombstone filter excludes marked records
    const marked = await HEAD(request(legacySegments), context(legacySegments));
    expect(marked.status).toBe(404);
    expect(marked.body).toBeNull();
    expect(mocks.headFileObject).not.toHaveBeenCalled();
  });

  it("returns metadata headers with no body and never downloads the object", async () => {
    const response = await HEAD(request(), context());

    expect(response.status).toBe(200);
    expect(response.body).toBeNull();
    expect(mocks.headFileObject).toHaveBeenCalledWith(PRIVATE_KEY);
    expect(mocks.getFileObject).not.toHaveBeenCalled();
    expect(response.headers.get("Content-Type")).toBe("application/pdf");
    expect(response.headers.get("Content-Disposition")).toMatch(/^inline;/);
    expect(response.headers.get("Content-Length")).toBe("7");
    expect(response.headers.get("Cache-Control")).toBe(
      "private, no-store, max-age=0"
    );
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("applies the same authorization (non-owner → 404, no body)", async () => {
    authenticatedAs("supplier", OTHER_ID);
    findOneReturns(fileRecord({ uploadedBy: OWNER_ID }));

    const response = await HEAD(request(), context());

    expect(response.status).toBe(404);
    expect(response.body).toBeNull();
    expect(mocks.headFileObject).not.toHaveBeenCalled();
  });

  it("keeps 401 for an unauthenticated HEAD before DB or storage", async () => {
    unauthenticated();

    const response = await HEAD(request(), context());

    expect(response.status).toBe(401);
    expect(response.body).toBeNull();
    expect(mocks.fileFindOne).not.toHaveBeenCalled();
    expect(mocks.headFileObject).not.toHaveBeenCalled();
  });

  it("maps a missing object metadata to 404 without a body", async () => {
    mocks.headFileObject.mockResolvedValue({
      success: false,
      notFound: true,
      error: "فایل یافت نشد",
    });

    const response = await HEAD(request(), context());

    expect(response.status).toBe(404);
    expect(response.body).toBeNull();
  });

  it("does not leak provider detail on a storage metadata failure", async () => {
    mocks.headFileObject.mockResolvedValue({
      success: false,
      error: "AccessDenied bucket c986913",
    });

    const response = await HEAD(request(), context());

    expect(response.status).toBe(502);
    expect(response.body).toBeNull();
  });
});
