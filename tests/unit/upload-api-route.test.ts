/**
 * Phase 2K-A (C-8) + Phase 2L-C (Mark-only) — POST / DELETE / PATCH
 * /api/upload route contracts.
 *
 * Phase 2K-A: the JSON URL-import mode was REMOVED (SSRF):
 *   - application/json requests → stable 410 (UPLOAD_URL_IMPORT_REMOVED),
 *     returned BEFORE authentication, identical for admin/supplier/anon;
 *   - multipart/form-data behavior is UNCHANGED (purpose gate, namespace,
 *     probe skip in tests, File record creation).
 *
 * Phase 2L-C (owner-approved Mark-only contract): DELETE /api/upload NEVER
 * touches storage — it records a reversible tombstone (deleteMarkedAt +
 * deleteMarkActor) on the File record after a seven-location reference scan
 * (early refusal ONLY, never orphan-proof). PATCH /api/upload unmarks.
 * The property tests assert ZERO S3 `send` calls from DELETE/PATCH in every
 * scenario (S1: no physical deletion path exists).
 *
 * Seams (mirroring tests/unit/admin-sms-status-route.test.ts):
 *   - @/lib/auth-utils.requireRoleOrError → mocked with real contract shapes;
 *   - @/lib/dbConnect, @/models/File and the seven scanned models → Mongoose
 *     seams (no real Mongo);
 *   - @aws-sdk/client-s3 → fully mocked (no network, no storage);
 *   - UPLOAD_PUBLIC_VERIFY=0 → the anonymous-read probe is skipped so these
 *     handler tests stay hermetic (the probe itself is covered by
 *     tests/unit/upload-public-access.test.ts and upload-namespace tests).
 * No real endpoint, VPS, MongoDB or Storage is contacted.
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
  productFind: vi.fn(),
  categoryFind: vi.fn(),
  supplierFind: vi.fn(),
  brandFind: vi.fn(),
  heroSlideFind: vi.fn(),
  campaignBannerFind: vi.fn(),
  giftCollectionFind: vi.fn(),
}));

vi.mock("@/lib/storage-incident", () => ({
  recordServingRiskIncident: mocks.recordServingRiskIncident,
}));

vi.mock("@/lib/dbConnect", () => ({ dbConnect: mocks.dbConnect }));

vi.mock("@/lib/auth-utils", () => ({
  requireRoleOrError: mocks.requireRoleOrError,
}));

// L-2: partial passthrough mock of upload-public-access. Every export keeps
// its REAL behavior by default; a single test can override
// `publicAccessErrorMessage` (via `upaOverrides`) to simulate an unexpected
// throw inside the reject path.
const upaOverrides = vi.hoisted(() => ({
  publicAccessErrorMessage: undefined as undefined | ((reason: string) => string),
}));

vi.mock("@/lib/upload-public-access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/upload-public-access")>();
  return {
    ...actual,
    publicAccessErrorMessage: (reason: Parameters<typeof actual.publicAccessErrorMessage>[0]) =>
      upaOverrides.publicAccessErrorMessage
        ? upaOverrides.publicAccessErrorMessage(reason)
        : actual.publicAccessErrorMessage(reason),
  };
});

// L-2: route imports randomUUID from the "crypto" node module — the test
// patches THAT binding (not globalThis.crypto) to simulate a generation
// failure exactly once; every other crypto export stays passthrough.
const cryptoOverrides = vi.hoisted(() => ({ throwOnce: false }));

vi.mock("crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("crypto")>();
  return {
    ...actual,
    randomUUID: () => {
      if (cryptoOverrides.throwOnce) {
        cryptoOverrides.throwOnce = false;
        throw new Error("simulated uuid failure");
      }
      return actual.randomUUID();
    },
  };
});

vi.mock("@/models/File", () => ({
  default: {
    create: mocks.fileCreate,
    findOne: mocks.fileFindOne,
    findOneAndUpdate: mocks.fileFindOneAndUpdate,
  },
}));

// The seven reference-scan targets (Phase 2L-C §4).
vi.mock("@/models/Product", () => ({ default: { find: mocks.productFind } }));
vi.mock("@/models/Category", () => ({ default: { find: mocks.categoryFind } }));
vi.mock("@/models/Supplier", () => ({ default: { find: mocks.supplierFind } }));
vi.mock("@/models/Brand", () => ({ default: { find: mocks.brandFind } }));
vi.mock("@/models/HomepageHeroSlide", () => ({
  default: { find: mocks.heroSlideFind },
}));
vi.mock("@/models/HomepageCampaignBanner", () => ({
  default: { find: mocks.campaignBannerFind },
}));
vi.mock("@/models/HomepageGiftCollection", () => ({
  default: { find: mocks.giftCollectionFind },
}));

vi.mock("@aws-sdk/client-s3", () => {
  class PutObjectCommand {
    constructor(public input: unknown) {}
  }
  class DeleteObjectCommand {
    constructor(public input: unknown) {}
  }
  class GetObjectCommand {
    constructor(public input: unknown) {}
  }
  class S3Client {
    send = mocks.send;
  }
  return { S3Client, PutObjectCommand, DeleteObjectCommand, GetObjectCommand };
});

import { POST, DELETE, PATCH } from "@/app/api/upload/route";

const ADMIN_ID = "a".repeat(24);
const SUPPLIER_ID = "b".repeat(24);
// Structurally valid 1x1 PNG used by the strict public-image probe.
const VALID_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+X2ND1wAAAABJRU5ErkJggg==",
  "base64"
);

const ENV_KEYS = [
  "LIARA_ENDPOINT",
  "LIARA_BUCKET_NAME",
  "LIARA_ACCESS_KEY",
  "LIARA_SECRET_KEY",
  "NEXT_PUBLIC_LIARA_BUCKET_NAME",
  "NEXT_PUBLIC_APP_URL",
  "UPLOAD_PUBLIC_VERIFY",
] as const;

const originalEnv: Record<string, string | undefined> = {};

function authed(role: "admin" | "supplier") {
  mocks.requireRoleOrError.mockResolvedValue({
    token: {
      id: role === "admin" ? ADMIN_ID : SUPPLIER_ID,
      role,
      name: "کاربر تست",
      phone: "09120000000",
    },
    error: null,
  });
}

function jsonRequest(body: unknown): Request {
  return new Request("http://localhost:3000/api/upload", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function multipartRequest(
  file: { name?: string; type: string; bytes: Uint8Array },
  purpose?: string
): Request {
  const form = new FormData();
  form.append(
    "file",
    new Blob([file.bytes as unknown as BlobPart], { type: file.type }),
    file.name ?? "photo.png"
  );
  if (purpose !== undefined) form.append("purpose", purpose);
  return new Request("http://localhost:3000/api/upload", {
    method: "POST",
    body: form,
  });
}

function asRoute(req: Request): NextRequest {
  return req as unknown as NextRequest;
}

beforeEach(() => {
  mocks.recordServingRiskIncident.mockReset().mockResolvedValue({
    dbWriteStatus: "succeeded",
    logWriteStatus: "succeeded",
    incident: null,
    duplicate: false,
  });
  for (const key of ENV_KEYS) originalEnv[key] = process.env[key];
  process.env.LIARA_ENDPOINT = "https://storage.example.test";
  process.env.LIARA_BUCKET_NAME = "test-bucket";
  process.env.LIARA_ACCESS_KEY = "test-access-key";
  process.env.LIARA_SECRET_KEY = "test-secret-key";
  process.env.NEXT_PUBLIC_LIARA_BUCKET_NAME = "test-bucket";
  // App-delivery origin for public uploads (contract: persisted public URLs
  // live on <NEXT_PUBLIC_APP_URL>/public/<namespace>/<key>).
  process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3000";
  // The post-persistence probe (F-1) uses the REAL global fetch seam — it is
  // stubbed hermetically here (200 image by default; individual tests may
  // override). UPLOAD_PUBLIC_VERIFY is NOT forced to 0: the orchestration
  // tests below must exercise the REAL probe ordering.
  delete process.env.UPLOAD_PUBLIC_VERIFY;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(VALID_PNG_BYTES as unknown as BodyInit, {
        status: 200,
        headers: { "content-type": "image/png" },
      })
    )
  );

  mocks.dbConnect.mockResolvedValue(undefined);
  mocks.fileCreate.mockReset();
  mocks.fileCreate.mockResolvedValue({});
  mocks.fileFindOne.mockReset();
  mocks.fileFindOne.mockReturnValue(lean(null));
  mocks.fileFindOneAndUpdate.mockReset();
  mocks.fileFindOneAndUpdate.mockReturnValue(lean(null));
  for (const find of [
    mocks.productFind,
    mocks.categoryFind,
    mocks.supplierFind,
    mocks.brandFind,
    mocks.heroSlideFind,
    mocks.campaignBannerFind,
    mocks.giftCollectionFind,
  ]) {
    find.mockReset();
    find.mockReturnValue(lean([]));
  }
  mocks.send.mockReset();
  mocks.send.mockResolvedValue({});
  mocks.requireRoleOrError.mockReset();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("POST /api/upload — JSON URL-import mode is REMOVED (C-8)", () => {
  it("410 for an unauthenticated caller (auth is never consulted)", async () => {
    mocks.requireRoleOrError.mockImplementation(async () => {
      throw new Error("auth must not run for the removed mode");
    });

    const res = await POST(asRoute(jsonRequest({ url: "https://example.com/x.png", purpose: "product-image" })));

    expect(res.status).toBe(410);
    const body = (await res.json()) as { error: string; code: string };
    expect(body.code).toBe("UPLOAD_URL_IMPORT_REMOVED");
    expect(body.error).toContain("URL");
    // The removed mode must not reach authentication, DB or storage.
    expect(mocks.requireRoleOrError).not.toHaveBeenCalled();
    expect(mocks.dbConnect).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.fileCreate).not.toHaveBeenCalled();
  });

  it("410 for a supplier — identical contract", async () => {
    authed("supplier");
    const res = await POST(asRoute(jsonRequest({ url: "https://example.com/x.png" })));
    expect(res.status).toBe(410);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("UPLOAD_URL_IMPORT_REMOVED");
  });

  it("410 for an admin — identical contract", async () => {
    authed("admin");
    const res = await POST(asRoute(jsonRequest({ url: "https://example.com/x.png" })));
    expect(res.status).toBe(410);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("UPLOAD_URL_IMPORT_REMOVED");
  });
});

describe("POST /api/upload — multipart behavior is UNCHANGED", () => {
  it("admin upload succeeds (201, previous contract shape)", async () => {
    authed("admin");
    const res = await POST(
      asRoute(multipartRequest({ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }, "product-image"))
    );

    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      success: boolean;
      url: string;
      key: string;
      purpose: string;
      visibility: string;
    };
    expect(body.success).toBe(true);
    expect(body.purpose).toBe("product-image");
    expect(body.visibility).toBe("public");
    expect(body.key.startsWith("public/images/")).toBe(true);
    expect(mocks.fileCreate).toHaveBeenCalledTimes(1);
  });

  it("public upload keeps the existing app-public delivery URL and records it", async () => {
    authed("admin");
    const res = await POST(
      asRoute(multipartRequest({ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }, "product-image"))
    );

    expect(res.status).toBe(201);
    const body = (await res.json()) as { url: string; key: string };
    expect(body.url).toBe(`http://localhost:3000/${body.key}`);
    expect(body.url.startsWith("http://localhost:3000/public/images/")).toBe(true);
    expect(mocks.fileCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        url: body.url,
        key: body.key,
        visibility: "public",
        purpose: "product-image",
        namespace: "public/images",
      })
    );
  });

  it("supplier upload succeeds for product-image (previous behavior)", async () => {
    authed("supplier");
    const res = await POST(
      asRoute(multipartRequest({ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }, "product-image"))
    );
    expect(res.status).toBe(201);
  });

  // ─── Phase C-7-C (Option B): File.create failure is a REAL failure ───
  describe("File.create failure → 500 FILE_RECORD_PERSIST_FAILED", () => {
    function persistenceFailureRequest(): Request {
      return multipartRequest(
        { type: "image/png", bytes: new Uint8Array([1, 2, 3]) },
        "product-image"
      );
    }

    it("ValidationError → 500, no retry, no reconciliation read, no storage call", async () => {
      authed("admin");
      const validationError = Object.assign(new Error("File validation failed"), {
        name: "ValidationError",
      });
      mocks.fileCreate.mockRejectedValue(validationError);

      const res = await POST(asRoute(persistenceFailureRequest()));
      const body = (await res.json()) as {
        success: boolean;
        code: string;
        orphanedObject: boolean;
        error: string;
      };

      expect(res.status).toBe(500);
      expect(body.success).toBe(false);
      expect(body.code).toBe("FILE_RECORD_PERSIST_FAILED");
      expect(body.orphanedObject).toBe(true);
      expect(body.error).toContain("ثبت اطلاعات");
      // Exactly ONE create attempt — no programmatic retry.
      expect(mocks.fileCreate).toHaveBeenCalledTimes(1);
      // No reconciliation / retry-support read.
      expect(mocks.fileFindOne).not.toHaveBeenCalled();
      // Option B: NO deletion, NO discardObject, ZERO storage send.
      POST_NO_DELETE_ASSERT();
    });

    it("generic MongoDB error → same 500 contract, internals NOT leaked", async () => {
      authed("admin");
      const mongoError = Object.assign(new Error("topology connection refused"), {
        name: "MongoServerError",
        code: 11000,
      });
      mocks.fileCreate.mockRejectedValue(mongoError);

      const res = await POST(asRoute(persistenceFailureRequest()));
      const raw = await res.text();

      expect(res.status).toBe(500);
      expect(raw).toContain("FILE_RECORD_PERSIST_FAILED");
      // Internal details must NOT reach the client.
      expect(raw).not.toContain("MongoServerError");
      expect(raw).not.toContain("topology");
      expect(raw).not.toContain("11000");
      expect(raw).not.toContain("mongodb://");
      expect(mocks.fileCreate).toHaveBeenCalledTimes(1);
      expect(mocks.fileFindOne).not.toHaveBeenCalled();
      POST_NO_DELETE_ASSERT();
    });

    it("structured failure log is secret-free and does NOT alter the response", async () => {
      authed("admin");
      const mongoError = Object.assign(new Error("secret-ish details"), {
        name: "MongoServerError",
        code: 11000,
      });
      mocks.fileCreate.mockRejectedValue(mongoError);
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const res = await POST(asRoute(persistenceFailureRequest()));

      expect(res.status).toBe(500);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const logged = String(errorSpy.mock.calls[0][0]);
      const parsed = JSON.parse(logged) as Record<string, unknown>;
      expect(parsed.event).toBe("file_record_persist_failed");
      expect(parsed.purpose).toBe("product-image");
      expect(parsed.phase).toBe("storage_completed_db_persist_failed");
      expect(parsed.errorName).toBe("MongoServerError");
      expect(parsed.errorCode).toBe("11000");
      // No secrets, no full message, no storage URL/key in the log.
      expect(logged).not.toContain("secret-ish");
      expect(logged).not.toContain("mongodb://");
      expect(logged).not.toContain("storage.example.test");
      errorSpy.mockRestore();
    });

    it("persistence failure NEVER becomes a 201 (C-7 regression guard)", async () => {
      authed("admin");
      mocks.fileCreate.mockRejectedValue(new Error("boom"));

      const res = await POST(asRoute(persistenceFailureRequest()));
      expect(res.status).not.toBe(201);
      expect(res.status).toBe(500);
      const body = (await res.json()) as { success: boolean };
      expect(body.success).toBe(false);
      POST_NO_DELETE_ASSERT();
    });
  });

  it("missing purpose → 400 UPLOAD_PURPOSE_REQUIRED (unchanged)", async () => {
    authed("admin");
    const res = await POST(
      asRoute(multipartRequest({ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }))
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("UPLOAD_PURPOSE_REQUIRED");
  });

  it("unknown purpose → 400 UPLOAD_PURPOSE_UNKNOWN (unchanged)", async () => {
    authed("admin");
    const res = await POST(
      asRoute(
        multipartRequest(
          { type: "image/png", bytes: new Uint8Array([1, 2, 3]) },
          "homepage-hero"
        )
      )
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("UPLOAD_PURPOSE_UNKNOWN");
  });

  it("supplier cannot request the admin-only CMS purpose (unchanged 403)", async () => {
    authed("supplier");
    const res = await POST(
      asRoute(multipartRequest({ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }, "cms-image"))
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("UPLOAD_PURPOSE_FORBIDDEN");
  });

  it("unsupported MIME for the purpose → 400 (unchanged)", async () => {
    authed("admin");
    const res = await POST(
      asRoute(
        multipartRequest(
          { name: "receipt.pdf", type: "application/pdf", bytes: new Uint8Array([1, 2, 3]) },
          "product-image"
        )
      )
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("UPLOAD_PURPOSE_NOT_SUPPORTED");
  });
});

// ═══════════════ Phase 2L-C: Mark-only DELETE + PATCH ═══════════════

const TARGET_KEY = "public/images/2024/01/01/abc12-photo.png";
const ACTIVE_URL = `https://storage.example.test/test-bucket/${TARGET_KEY}`;
const LEGACY_URL = `https://c589564.parspack.net/c589564/${TARGET_KEY}`;
const MARKED_AT = new Date("2025-01-01T10:00:00.000Z");

/** Mongoose Query shim: mock model methods return thenables with .lean(). */
const lean = <T,>(value: T): { lean: () => Promise<T> } => ({ lean: async () => value });

function fileRecord(overrides: Record<string, unknown> = {}) {
  return {
    _id: "file-id-1",
    key: TARGET_KEY,
    url: ACTIVE_URL,
    uploadedBy: ADMIN_ID,
    product: null,
    deleteMarkedAt: null,
    deleteMarkActor: null,
    ...overrides,
  };
}

function methodRequest(method: "DELETE" | "PATCH", body: unknown): Request {
  return new Request("http://localhost:3000/api/upload", {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

interface MarkResponse {
  success: boolean;
  marked?: boolean;
  alreadyMarked?: boolean;
  code?: string;
  key?: string;
  markedAt?: string;
  error?: string;
}

async function run(handler: typeof DELETE | typeof PATCH, req: Request) {
  const res = await handler(asRoute(req));
  return { res, body: (await res.json()) as MarkResponse };
}

const STORAGE_SEND_ASSERT = () =>
  expect(mocks.send, "DELETE/PATCH must never touch storage").not.toHaveBeenCalled();

/** Phase C-7-C: in POST, the ONLY permitted send is this request's PutObject. */
function POST_NO_DELETE_ASSERT() {
  expect(mocks.send).toHaveBeenCalledTimes(1);
  const cmd = mocks.send.mock.calls[0][0] as { constructor: { name: string } };
  expect(cmd.constructor.name).toBe("PutObjectCommand");
}

/** Scanner model mocks must mimic the Query chain: find(...).lean(). */
function scanReturns(find: { mockReturnValue: (v: unknown) => unknown }, value: unknown) {
  find.mockReturnValue(lean(value));
}

describe("DELETE /api/upload — Mark-only (Phase 2L-C)", () => {
  it("records the tombstone and NEVER calls storage (S1 property)", async () => {
    authed("admin");
    mocks.fileFindOne.mockReturnValue(lean(fileRecord()));
    mocks.fileFindOneAndUpdate.mockReturnValue(lean({ deleteMarkedAt: MARKED_AT }));

    const { res, body } = await run(DELETE, methodRequest("DELETE", { key: TARGET_KEY }));

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.marked).toBe(true);
    expect(body.key).toBe(TARGET_KEY);
    expect(body.markedAt).toBeTruthy();
    STORAGE_SEND_ASSERT();
    // The mark is ONE of the file-owned cycle updates (claim → mark+outbox →
    // status → completion). The MARK call is the one whose $set carries the
    // tombstone + actor + outbox.
    const markCall = mocks.fileFindOneAndUpdate.mock.calls.find(
      ([, u]) =>
        !!((u as { $set?: Record<string, unknown> }).$set as
          | Record<string, unknown>
          | undefined)?.deleteMarkActor
    );
    expect(markCall).toBeTruthy();
    const [markFilter, markUpdate] = markCall as unknown as [
      Record<string, unknown>,
      { $set: Record<string, unknown> },
    ];
    expect(markFilter).toMatchObject({ _id: "file-id-1", deleteMarkedAt: null });
    // The mark is FENCED: only the CURRENT cycle claim can mark.
    expect(typeof markFilter.fileClaimToken).toBe("string");
    expect(markUpdate.$set.deleteMarkActor).toEqual({ id: ADMIN_ID, role: "admin" });
    // The outbox is created ATOMICALLY with the tombstone (never afterwards).
    expect(markUpdate.$set.markOutbox).toMatchObject({
      cycleComplete: false,
      incidentStatus: "pending",
    });
    expect(
      typeof (markUpdate.$set.markOutbox as Record<string, unknown>).operationId
    ).toBe("string");
    // The File record must SURVIVE (no $unset of the tombstone anywhere).
    expect(
      mocks.fileFindOneAndUpdate.mock.calls.filter(
        (c) =>
          "deleteMarkedAt" in
          (((c[1] as { $unset?: Record<string, unknown> }).$unset ??
            {}) as Record<string, unknown>)
      ).length
    ).toBe(0);
  });

  it("also accepts an active-pair URL as input (previous contract)", async () => {
    authed("admin");
    mocks.fileFindOne.mockReturnValue(lean(fileRecord()));
    mocks.fileFindOneAndUpdate.mockReturnValue(lean({ deleteMarkedAt: MARKED_AT }));

    const { res, body } = await run(DELETE, methodRequest("DELETE", { key: ACTIVE_URL }));
    expect(res.status).toBe(200);
    expect(body.marked).toBe(true);
    expect(mocks.fileFindOne).toHaveBeenCalledWith({ key: TARGET_KEY });
    STORAGE_SEND_ASSERT();
  });

  it("repeat DELETE is idempotent and preserves original timestamp/actor", async () => {
    authed("admin");
    mocks.fileFindOne.mockReturnValue(lean(
      fileRecord({ deleteMarkedAt: MARKED_AT, deleteMarkActor: { id: ADMIN_ID, role: "admin" } })
    ));

    const { res, body } = await run(DELETE, methodRequest("DELETE", { key: TARGET_KEY }));

    expect(res.status).toBe(200);
    expect(body.alreadyMarked).toBe(true);
    expect(body.markedAt).toBe(MARKED_AT.toISOString());
    expect(mocks.fileFindOneAndUpdate).not.toHaveBeenCalled();
    // No reference scan on the idempotent path.
    expect(mocks.productFind).not.toHaveBeenCalled();
    STORAGE_SEND_ASSERT();
  });

  it("404 FILE_RECORD_NOT_FOUND for a recordless key — even for admin — with NO storage op", async () => {
    authed("admin");
    mocks.fileFindOne.mockReturnValue(lean(null));

    const { res, body } = await run(DELETE, methodRequest("DELETE", { key: TARGET_KEY }));

    expect(res.status).toBe(404);
    expect(body.code).toBe("FILE_RECORD_NOT_FOUND");
    expect(mocks.fileFindOneAndUpdate).not.toHaveBeenCalled();
    STORAGE_SEND_ASSERT();
  });

  it("409 FILE_STILL_REFERENCED — each of the seven reference locations", async () => {
    const cases: Array<{ setup: () => void; label: string }> = [
      {
        label: "Product.images (active URL)",
        setup: () => scanReturns(mocks.productFind, [{ images: [ACTIVE_URL] }]),
      },
      {
        label: "Product.images (legacy read-pair URL)",
        setup: () => scanReturns(mocks.productFind, [{ images: [LEGACY_URL] }]),
      },
      {
        label: "Product.variants[].images",
        setup: () =>
          scanReturns(mocks.productFind, [{ variants: [{ images: [ACTIVE_URL] }] }]),
      },
      {
        label: "Product.descriptionRich (img node)",
        setup: () =>
          scanReturns(mocks.productFind, [
            { descriptionRich: { children: [{ type: "img", url: ACTIVE_URL }] } },
          ]),
      },
      {
        label: "HomepageHeroSlide.imageDesktop",
        setup: () => scanReturns(mocks.heroSlideFind, [{ imageDesktop: ACTIVE_URL }]),
      },
      {
        label: "HomepageCampaignBanner.imageMobile",
        setup: () => scanReturns(mocks.campaignBannerFind, [{ imageMobile: ACTIVE_URL }]),
      },
      {
        label: "HomepageGiftCollection.imageDesktop",
        setup: () => scanReturns(mocks.giftCollectionFind, [{ imageDesktop: ACTIVE_URL }]),
      },
      {
        label: "Category.image",
        setup: () => scanReturns(mocks.categoryFind, [{ image: ACTIVE_URL }]),
      },
      {
        label: "Supplier.logo",
        setup: () => scanReturns(mocks.supplierFind, [{ logo: ACTIVE_URL }]),
      },
      {
        label: "Brand.logo",
        setup: () => scanReturns(mocks.brandFind, [{ logo: ACTIVE_URL }]),
      },
    ];

    for (const { setup, label } of cases) {
      authed("admin");
      mocks.fileFindOne.mockReturnValue(lean(fileRecord()));
      setup();
      const { res, body } = await run(DELETE, methodRequest("DELETE", { key: TARGET_KEY }));
      expect(res.status, label).toBe(409);
      expect(body.code, label).toBe("FILE_STILL_REFERENCED");
      // No mark recorded on refusal.
      expect(mocks.fileFindOneAndUpdate, label).not.toHaveBeenCalled();
      STORAGE_SEND_ASSERT();
    }
  });

  it("409 FILE_REFERENCE_UNKNOWN — failed/ambiguous scan fails closed, no mark", async () => {
    authed("admin");
    mocks.fileFindOne.mockReturnValue(lean(fileRecord()));
    mocks.categoryFind.mockRejectedValue(new Error("db down"));

    const { res, body } = await run(DELETE, methodRequest("DELETE", { key: TARGET_KEY }));

    expect(res.status).toBe(409);
    expect(body.code).toBe("FILE_REFERENCE_UNKNOWN");
    expect(mocks.fileFindOneAndUpdate).not.toHaveBeenCalled();
    STORAGE_SEND_ASSERT();
  });

  it("supplier cannot mark someone else's file (unchanged ownership rules)", async () => {
    authed("supplier");
    mocks.fileFindOne.mockReturnValue(lean(fileRecord({ uploadedBy: "other-user" })));

    const { res, body } = await run(DELETE, methodRequest("DELETE", { key: TARGET_KEY }));

    expect(res.status).toBe(403);
    expect(body.code).toBe("FILE_DELETE_DENIED");
    expect(mocks.fileFindOneAndUpdate).not.toHaveBeenCalled();
    STORAGE_SEND_ASSERT();
  });

  it("supplier CAN mark their own upload", async () => {
    authed("supplier");
    mocks.fileFindOne.mockReturnValue(lean(fileRecord({ uploadedBy: SUPPLIER_ID })));
    mocks.fileFindOneAndUpdate.mockReturnValue(lean({ deleteMarkedAt: MARKED_AT }));

    const { res, body } = await run(DELETE, methodRequest("DELETE", { key: TARGET_KEY }));
    expect(res.status).toBe(200);
    expect(body.marked).toBe(true);
    const markCall = mocks.fileFindOneAndUpdate.mock.calls.find(
      ([, u]) =>
        !!((u as { $set?: Record<string, unknown> }).$set as
          | Record<string, unknown>
          | undefined)?.deleteMarkActor
    );
    expect(markCall).toBeTruthy();
    const [, update] = markCall as unknown as [unknown, { $set: Record<string, unknown> }];
    expect(update.$set.deleteMarkActor).toEqual({ id: SUPPLIER_ID, role: "supplier" });
    STORAGE_SEND_ASSERT();
  });

  it("race: concurrent DELETE won the mark → answers by the ACTUAL final state", async () => {
    authed("admin");
    mocks.fileFindOne
      .mockReturnValueOnce(lean(fileRecord())) // initial read: unmarked
      .mockReturnValueOnce(lean(fileRecord({ deleteMarkedAt: MARKED_AT }))) // cycle read-back (claim refused)
      .mockReturnValueOnce(lean(fileRecord({ deleteMarkedAt: MARKED_AT }))); // route re-read
    mocks.fileFindOneAndUpdate.mockReturnValue(lean(null)); // claim refused (lost race)

    const { res, body } = await run(DELETE, methodRequest("DELETE", { key: TARGET_KEY }));

    expect(res.status).toBe(200);
    expect(body.alreadyMarked).toBe(true);
    expect(body.markedAt).toBe(MARKED_AT.toISOString());
    STORAGE_SEND_ASSERT();
  });

  it("R-1: orphan claim (expired lease) on an UNMARKED file is ADOPTED by the next DELETE", async () => {
    authed("admin");
    // DELETE initial read: unmarked WITH an abandoned claim (worker crashed
    // between claim and mark).
    mocks.fileFindOne
      .mockReturnValueOnce(lean(fileRecord()))
      .mockReturnValueOnce(lean(fileRecord())); // post-refusal reread: still unmarked
    mocks.fileFindOneAndUpdate
      .mockImplementationOnce(() => lean(null)) // fresh claim refused (token present)
      .mockImplementationOnce(() => lean(
        fileRecord({ fileClaimToken: "filecycle:op-x", fileClaimGeneration: 2 }) // adoption (gen+1)
      ))
      .mockReturnValue(lean(
        fileRecord({
          deleteMarkedAt: MARKED_AT,
          deleteMarkActor: { id: ADMIN_ID, role: "admin" },
          fileClaimToken: "filecycle:op-x",
          fileClaimGeneration: 2,
          markOutbox: {
            operationId: "op-x",
            generation: 2,
            incidentStatus: "pending",
            cycleComplete: false,
            startedAt: MARKED_AT,
            resolvedAt: null,
            escalatedAt: null,
          },
        })
      ));

    const { res, body } = await run(DELETE, methodRequest("DELETE", { key: TARGET_KEY }));

    // Recovery succeeded: the cycle landed (2xx). No conflict, no loop.
    expect(res.status).toBe(200);
    expect(body.marked).toBe(true);
    // 5 update attempts: refused claim (1) → adoption (2) → mark+outbox (3)
    // → status (4) → completion (5).
    expect(mocks.fileFindOneAndUpdate).toHaveBeenCalledTimes(5);
    const adoptionCall = mocks.fileFindOneAndUpdate.mock.calls[1];
    expect(
      (adoptionCall[1] as { $inc?: Record<string, unknown> }).$inc?.fileClaimGeneration
    ).toBe(1);
    STORAGE_SEND_ASSERT();
  });

  it("R-1: adoption refused (valid lease, another worker alive) → FILE_MARK_CONFLICT, fail-closed", async () => {
    authed("admin");
    mocks.fileFindOne
      .mockReturnValueOnce(lean(fileRecord()))
      .mockReturnValueOnce(lean(fileRecord())); // still unmarked, lease valid
    mocks.fileFindOneAndUpdate
      .mockImplementationOnce(() => lean(null)) // fresh claim refused
      .mockReturnValue(lean(null)); // adoption refused (lease valid)

    const { res, body } = await run(DELETE, methodRequest("DELETE", { key: TARGET_KEY }));

    expect(res.status).toBe(409);
    expect((body as { code?: string }).code).toBe("FILE_MARK_CONFLICT");
    // NO blind retry: exactly 2 update attempts (claim + adoption).
    expect(mocks.fileFindOneAndUpdate).toHaveBeenCalledTimes(2);
    STORAGE_SEND_ASSERT();
  });

  it("deleteFile / physical deletion is unreachable from DELETE (invariant)", async () => {
    // The route module no longer imports deleteFile at all; storage send
    // stays zero across success, repeat, refusal and race scenarios.
    expect(mocks.send).not.toHaveBeenCalled();
    authed("admin");
    mocks.fileFindOne.mockReturnValue(lean(fileRecord()));
    mocks.fileFindOneAndUpdate.mockReturnValue(lean({ deleteMarkedAt: MARKED_AT }));
    await run(DELETE, methodRequest("DELETE", { key: TARGET_KEY }));
    mocks.fileFindOne.mockReturnValue(lean(
      fileRecord({ deleteMarkedAt: MARKED_AT, deleteMarkActor: { id: ADMIN_ID, role: "admin" } })
    ));
    await run(DELETE, methodRequest("DELETE", { key: TARGET_KEY }));
    STORAGE_SEND_ASSERT();
  });
});

describe("PATCH /api/upload — unmark (Phase 2L-C)", () => {
  it("admin unmarks ANY mark — both fields unset atomically in ONE update", async () => {
    authed("admin");
    mocks.fileFindOne.mockReturnValue(lean(
      fileRecord({ deleteMarkedAt: MARKED_AT, deleteMarkActor: { id: SUPPLIER_ID, role: "supplier" } })
    ));
    mocks.fileFindOneAndUpdate.mockReturnValue(lean({ _id: "file-id-1" }));

    const { res, body } = await run(PATCH, methodRequest("PATCH", { key: TARGET_KEY }));

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.marked).toBe(false);
    const [filter, update] = mocks.fileFindOneAndUpdate.mock.calls[0];
    expect(filter).toMatchObject({ _id: "file-id-1", deleteMarkedAt: { $ne: null } });
    // Cycle-completion guard era: the tombstone + actor + outbox are unset
    // together in ONE atomic update. Legacy tombstones (no outbox) keep
    // unmarking unchanged (the outbox-absent branch in the filter).
    expect(Object.keys(update.$unset).sort()).toEqual([
      "deleteMarkActor",
      "deleteMarkedAt",
      "markOutbox",
    ]);
    expect(mocks.fileFindOneAndUpdate).toHaveBeenCalledTimes(1);
    STORAGE_SEND_ASSERT();
  });

  it("supplier unmarks their OWN mark", async () => {
    authed("supplier");
    mocks.fileFindOne.mockReturnValue(lean(
      fileRecord({ uploadedBy: SUPPLIER_ID, deleteMarkedAt: MARKED_AT, deleteMarkActor: { id: SUPPLIER_ID, role: "supplier" } })
    ));
    mocks.fileFindOneAndUpdate.mockReturnValue(lean({ _id: "file-id-1" }));

    const { res, body } = await run(PATCH, methodRequest("PATCH", { key: TARGET_KEY }));
    expect(res.status).toBe(200);
    expect(body.marked).toBe(false);
    STORAGE_SEND_ASSERT();
  });

  it("supplier CANNOT unmark another actor's mark (403, no update)", async () => {
    authed("supplier");
    mocks.fileFindOne.mockReturnValue(lean(
      fileRecord({ uploadedBy: SUPPLIER_ID, deleteMarkedAt: MARKED_AT, deleteMarkActor: { id: ADMIN_ID, role: "admin" } })
    ));

    const { res, body } = await run(PATCH, methodRequest("PATCH", { key: TARGET_KEY }));

    expect(res.status).toBe(403);
    expect(body.code).toBe("FILE_MARK_NOT_OWNED");
    expect(mocks.fileFindOneAndUpdate).not.toHaveBeenCalled();
    STORAGE_SEND_ASSERT();
  });

  it("unmarking an UNMARKED file is idempotent (200, no update)", async () => {
    authed("admin");
    mocks.fileFindOne.mockReturnValue(lean(fileRecord()));

    const { res, body } = await run(PATCH, methodRequest("PATCH", { key: TARGET_KEY }));
    expect(res.status).toBe(200);
    expect(body.marked).toBe(false);
    expect(mocks.fileFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mocks.productFind).not.toHaveBeenCalled(); // no scan on unmark
    STORAGE_SEND_ASSERT();
  });

  it("404 FILE_RECORD_NOT_FOUND with no storage op", async () => {
    authed("admin");
    mocks.fileFindOne.mockReturnValue(lean(null));

    const { res, body } = await run(PATCH, methodRequest("PATCH", { key: TARGET_KEY }));
    expect(res.status).toBe(404);
    expect(body.code).toBe("FILE_RECORD_NOT_FOUND");
    expect(mocks.fileFindOneAndUpdate).not.toHaveBeenCalled();
    STORAGE_SEND_ASSERT();
  });

  it("race: a fresh OPEN-cycle mark landed → unmark is REFUSED (409 cycle guard)", async () => {
    // Option A contract: a mark that landed between read and unset is an
    // OPEN mark cycle (outbox created atomically with the tombstone) — the
    // unmark MUST NOT remove it underneath the cycle worker. The final
    // state decides, and the final state says: cycle not complete.
    authed("admin");
    mocks.fileFindOne
      .mockReturnValueOnce(lean(fileRecord({ deleteMarkedAt: MARKED_AT })))
      .mockReturnValueOnce(
        lean(fileRecord({
          deleteMarkedAt: new Date(),
          markOutbox: {
            operationId: "cycle-1",
            generation: 1,
            incidentStatus: "pending",
            cycleComplete: false,
            startedAt: new Date(),
            resolvedAt: null,
            escalatedAt: null,
          },
        }))
      );
    mocks.fileFindOneAndUpdate.mockReturnValue(lean(null)); // conditional lost

    const { res, body } = await run(PATCH, methodRequest("PATCH", { key: TARGET_KEY }));
    expect(res.status).toBe(409);
    expect((body as { code?: string }).code).toBe("FILE_CYCLE_NOT_COMPLETE");
    STORAGE_SEND_ASSERT();
  });

  it("race: supplier + mark by someone else landed → 403 by the ACTUAL final state", async () => {
    authed("supplier");
    mocks.fileFindOne
      .mockReturnValueOnce(
        lean(fileRecord({ uploadedBy: SUPPLIER_ID, deleteMarkedAt: MARKED_AT, deleteMarkActor: { id: SUPPLIER_ID, role: "supplier" } }))
      )
      .mockReturnValueOnce(
        lean(fileRecord({ uploadedBy: SUPPLIER_ID, deleteMarkedAt: new Date(), deleteMarkActor: { id: ADMIN_ID, role: "admin" } }))
      );
    mocks.fileFindOneAndUpdate.mockReturnValue(lean(null));

    const { res, body } = await run(PATCH, methodRequest("PATCH", { key: TARGET_KEY }));
    expect(res.status).toBe(403);
    expect(body.code).toBe("FILE_MARK_NOT_OWNED");
    STORAGE_SEND_ASSERT();
  });

  it("D-2: supplier's unset filter pins deleteMarkActor.id INSIDE the atomic update", async () => {
    authed("supplier");
    mocks.fileFindOne.mockReturnValue(
      lean(fileRecord({ uploadedBy: SUPPLIER_ID, deleteMarkedAt: MARKED_AT, deleteMarkActor: { id: SUPPLIER_ID, role: "supplier" } }))
    );
    mocks.fileFindOneAndUpdate.mockReturnValue(lean({ _id: "file-id-1" }));

    await run(PATCH, methodRequest("PATCH", { key: TARGET_KEY }));

    const [filter] = mocks.fileFindOneAndUpdate.mock.calls[0];
    expect((filter as Record<string, unknown>).deleteMarkedAt).toEqual({ $ne: null });
    expect((filter as Record<string, unknown>)["deleteMarkActor.id"]).toBe(SUPPLIER_ID);
  });

  it("D-2: admin's unset filter does NOT pin the actor (may unmark any mark)", async () => {
    authed("admin");
    mocks.fileFindOne.mockReturnValue(
      lean(fileRecord({ deleteMarkedAt: MARKED_AT, deleteMarkActor: { id: SUPPLIER_ID, role: "supplier" } }))
    );
    mocks.fileFindOneAndUpdate.mockReturnValue(lean({ _id: "file-id-1" }));

    await run(PATCH, methodRequest("PATCH", { key: TARGET_KEY }));

    const [filter] = mocks.fileFindOneAndUpdate.mock.calls[0];
    expect((filter as Record<string, unknown>)["deleteMarkActor.id"]).toBeUndefined();
    expect((filter as Record<string, unknown>).deleteMarkedAt).toEqual({ $ne: null });
  });

  it("D-2: actor changed between read and update → the NEW mark is NOT removed (403)", async () => {
    authed("supplier");
    // DB semantics simulation: unset honors its OWN condition. The racing
    // DELETE re-marked with admin's actor between read and update, so the
    // supplier's actor-pinned condition matches nothing → null.
    mocks.fileFindOne.mockReturnValueOnce(
      lean(fileRecord({ uploadedBy: SUPPLIER_ID, deleteMarkedAt: MARKED_AT, deleteMarkActor: { id: SUPPLIER_ID, role: "supplier" } }))
    );
    mocks.fileFindOneAndUpdate.mockImplementationOnce(
      (filter: Record<string, unknown>) =>
        // DB semantics simulation: at update time the mark belongs to the
        // ADMIN (racing DELETE). The supplier-pinned condition matches
        // nothing → null. If the route sent an UNPINNED filter (the old
        // D-2 bug), this mock would return a truthy doc and "remove" the
        // admin's mark — the 403 below proves the new behavior.
        filter["deleteMarkActor.id"] === SUPPLIER_ID ? lean(null) : lean({ _id: "file-id-1" })
    );
    mocks.fileFindOne.mockReturnValueOnce(
      lean(fileRecord({ uploadedBy: SUPPLIER_ID, deleteMarkedAt: new Date(), deleteMarkActor: { id: ADMIN_ID, role: "admin" } }))
    );

    const { res, body } = await run(PATCH, methodRequest("PATCH", { key: TARGET_KEY }));

    expect(res.status).toBe(403);
    expect(body.code).toBe("FILE_MARK_NOT_OWNED");
    // The $unset must have referenced tombstone + actor + outbox in that one
    // atomic update (the cycle identity ends with the unmark).
    const [, update] = mocks.fileFindOneAndUpdate.mock.calls[0];
    expect(Object.keys((update as { $unset: Record<string, unknown> }).$unset).sort()).toEqual([
      "deleteMarkActor",
      "deleteMarkedAt",
      "markOutbox",
    ]);
    STORAGE_SEND_ASSERT();
  });
});

// ═══════════════════════════════════════════════════════════════════
// F-1 fix (post-persistence readability probe) — REAL orchestration.
//
// These tests pin the EXECUTION ORDER, not just outcomes: the probe (global
// fetch) must run strictly AFTER File.create, and the failure path must mark
// the record BEFORE cleaning up the exact object. No fetch result mocking of
// the final outcome — the stubbed fetch is the probe seam itself.
// ═══════════════════════════════════════════════════════════════════
describe("POST /api/upload — probe runs AFTER File.create (F-1)", () => {
  it("probe fires AFTER File.create and a successful probe yields 201", async () => {
    authed("admin");
    mocks.fileCreate.mockResolvedValue({ _id: "rec-1" });

    const res = await POST(
      asRoute(multipartRequest({ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }, "product-image"))
    );

    expect(res.status).toBe(201);
    // EXACTLY ONE probe (no double-probe), and it came after persistence.
    const fetchMock = vi.mocked(globalThis.fetch);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mocks.fileCreate.mock.invocationCallOrder[0]).toBeLessThan(
      fetchMock.mock.invocationCallOrder[0]
    );
    // The record was created with the exact public contract fields.
    const created = mocks.fileCreate.mock.calls[0][0] as Record<string, unknown>;
    expect(created).toMatchObject({
      visibility: "public",
      purpose: "product-image",
      namespace: "public/images",
      mimeType: "image/png",
    });
  });

  it("probe NEVER runs before File.create — persistence failure means zero fetches", async () => {
    authed("admin");
    mocks.fileCreate.mockRejectedValue(new Error("mongo down"));

    const res = await POST(
      asRoute(multipartRequest({ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }, "product-image"))
    );

    expect(res.status).toBe(500);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("FILE_RECORD_PERSIST_FAILED");
    // C-7 fail-closed preserved AND the probe never fired.
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
    expect(mocks.send).toHaveBeenCalledTimes(1); // only the PUT, no cleanup
  });

  it("failed probe (403) → mark FIRST (F-A2-safe), then exact-object cleanup, generic 502", async () => {
    authed("admin");
    mocks.fileCreate.mockResolvedValue({ _id: "rec-9" });
    // Mark succeeds on the FIRST attempt (tombstone returned by the update).
    mocks.fileFindOneAndUpdate.mockReturnValue(lean({ deleteMarkedAt: new Date() }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(null, { status: 403, headers: { "content-type": "application/xml" } })
      )
    );

    const res = await POST(
      asRoute(multipartRequest({ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }, "product-image"))
    );

    expect(res.status).toBe(502);
    const body = (await res.json()) as {
      success?: boolean;
      code?: string;
      error?: string;
      reason?: string;
      orphanedObject?: boolean;
      correlationId?: string;
    };
    expect(body.success).toBe(false);
    expect(body.reason).toBe("forbidden");
    expect(body.code).toBe("UPLOAD_FORBIDDEN");
    expect(body.error).not.toContain("storage.example.test");
    expect(body.error).not.toContain("test-bucket");
    expect(body.error).not.toContain("test-secret-key");
    expect(body.orphanedObject).toBe(false);
    expect(typeof body.correlationId).toBe("string");
    expect(body.correlationId?.length).toBeGreaterThan(10);

    // ORDER: fetch (probe) < claim/mark < delete.
    const fetchMock = vi.mocked(globalThis.fetch);
    // File-owned cycle: claim → mark+outbox → status → completion (4 atomic
    // updates). The MARK is the SECOND update (index 1); the claim precedes
    // it and every update precedes the storage delete.
    expect(mocks.fileFindOneAndUpdate).toHaveBeenCalledTimes(4);
    const markOrder = mocks.fileFindOneAndUpdate.mock.invocationCallOrder[1];
    const claimOrder = mocks.fileFindOneAndUpdate.mock.invocationCallOrder[0];
    const deleteOrder = mocks.send.mock.invocationCallOrder[1]; // [0]=PUT, [1]=delete
    expect(mocks.fileCreate.mock.invocationCallOrder[0]).toBeLessThan(fetchMock.mock.invocationCallOrder[0]);
    expect(fetchMock.mock.invocationCallOrder[0]).toBeLessThan(claimOrder);
    expect(claimOrder).toBeLessThan(markOrder);
    expect(markOrder).toBeLessThan(deleteOrder);

    // F-A2: the MARK update is fenced and atomic — only an UNMARKED record
    // holding the CURRENT cycle claim can be marked.
    const [filterArg, updateArg] = mocks.fileFindOneAndUpdate.mock.calls[1];
    expect(filterArg).toMatchObject({ _id: "rec-9", deleteMarkedAt: null });
    expect(typeof (filterArg as Record<string, unknown>).fileClaimToken).toBe("string");
    const set = (updateArg as { $set: Record<string, unknown> }).$set;
    expect(set.deleteMarkedAt).toBeInstanceOf(Date);
    expect(set.deleteMarkActor).toMatchObject({ id: ADMIN_ID, role: "admin" });
    expect((set.markOutbox as Record<string, unknown>).cycleComplete).toBe(false);

    // Cleanup: EXACTLY the object this request created (single delete).
    expect(mocks.send).toHaveBeenCalledTimes(2);
    const put = mocks.send.mock.calls[0][0] as { input: { Bucket?: string; Key?: string } };
    const del = mocks.send.mock.calls[1][0] as { input: { Bucket?: string; Key?: string } };
    expect(del.input.Bucket).toBe("test-bucket");
    // Exact-key semantics: the deleted key is byte-identical to the key this
    // request PUT and persisted — never a prefix/bulk deletion.
    expect(del.input.Key).toBe(put.input?.Key);
    expect(del.input.Key).toBe((mocks.fileCreate.mock.calls[0][0] as { key?: string }).key);
  });

  it("F-A2: mark does NOT overwrite an existing tombstone (concurrent DELETE race)", async () => {
    authed("admin");
    mocks.fileCreate.mockResolvedValue({ _id: "rec-race" });
    // Lost race: the conditional update matches NOTHING (record already
    // marked by a concurrent DELETE with its OWN actor/timestamp).
    mocks.fileFindOneAndUpdate.mockReturnValue(lean(null));
    const originalMarkedAt = new Date("2026-01-01T00:00:00Z");
    mocks.fileFindOne.mockReturnValue(
      lean({ _id: "rec-race", deleteMarkedAt: originalMarkedAt, deleteMarkActor: { id: "someone-else", role: "admin" } })
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(null, { status: 403, headers: { "content-type": "application/xml" } })
      )
    );

    const res = await POST(
      asRoute(multipartRequest({ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }, "product-image"))
    );

    // Already-marked → de-publicized → cleanup proceeds; generic rejection.
    expect(res.status).toBe(502);
    const body = (await res.json()) as { success?: boolean; orphanedObject?: boolean };
    expect(body.success).toBe(false);
    expect(body.orphanedObject).toBe(false);
    // EXACTLY ONE update attempt — the CLAIM only. The claim was refused
    // (the record is already tombstoned by another cycle) so NO mark-shaped
    // update (deleteMarkedAt/deleteMarkActor writer) was EVER sent: the
    // existing tombstone's actor/timestamp are untouched.
    expect(mocks.fileFindOneAndUpdate).toHaveBeenCalledTimes(1);
    const [claimFilter, claimUpdate] = mocks.fileFindOneAndUpdate.mock.calls[0];
    expect(claimFilter).toMatchObject({ _id: "rec-race", deleteMarkedAt: null });
    expect((claimFilter as Record<string, unknown>).fileClaimToken).toMatchObject({
      $exists: false,
    });
    const claimSet = (claimUpdate as { $set: Record<string, unknown> }).$set;
    expect(claimSet.deleteMarkedAt).toBeUndefined();
    expect(claimSet.deleteMarkActor).toBeUndefined();
  });

  it("failed probe + failed cleanup → record stays marked, orphanedObject true", async () => {
    authed("admin");
    mocks.fileCreate.mockResolvedValue({ _id: "rec-10" });
    mocks.fileFindOneAndUpdate.mockReturnValue(lean({ deleteMarkedAt: new Date() }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(null, { status: 404, headers: { "content-type": "application/xml" } })
      )
    );
    mocks.send.mockReset();
    mocks.send
      .mockResolvedValueOnce({}) // PUT succeeds
      .mockRejectedValue(new Error("storage cleanup denied")); // cleanup ALWAYS fails

    const res = await POST(
      asRoute(multipartRequest({ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }, "product-image"))
    );

    expect(res.status).toBe(502);
    const body = (await res.json()) as { orphanedObject?: boolean; reason?: string };
    expect(body.reason).toBe("not_found");
    expect(body.orphanedObject).toBe(true);
    // The record was marked ONCE and NEVER re-activated. The cycle makes 4
    // atomic updates (claim → mark+outbox → status → completion); NONE of
    // them unsets the tombstone.
    expect(mocks.fileFindOneAndUpdate).toHaveBeenCalledTimes(4);
    for (const [, u] of mocks.fileFindOneAndUpdate.mock.calls) {
      expect(
        "deleteMarkedAt" in
          (((u as { $unset?: Record<string, unknown> }).$unset ?? {}) as Record<string, unknown>)
      ).toBe(false);
    }
    const markUpdate = mocks.fileFindOneAndUpdate.mock.calls[1][1] as {
      $set: Record<string, unknown>;
    };
    expect(markUpdate.$set.deleteMarkedAt).toBeInstanceOf(Date);
  });

  it("F-A1: mark retry — first attempt fails, retry succeeds (bounded, no loop)", async () => {
    authed("admin");
    mocks.fileCreate.mockResolvedValue({ _id: "rec-retry" });
    mocks.fileFindOneAndUpdate
      .mockImplementationOnce(() => { throw new Error("transient mongo error"); })
      .mockReturnValue(lean({ deleteMarkedAt: new Date() }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(null, { status: 403, headers: { "content-type": "application/xml" } })
      )
    );

    const res = await POST(
      asRoute(multipartRequest({ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }, "product-image"))
    );

    expect(res.status).toBe(502);
    const body = (await res.json()) as { orphanedObject?: boolean };
    expect(body.orphanedObject).toBe(false);
    // Bounded retries: attempt 1 = the refused claim only (1 update);
    // attempt 2 = the full cycle (claim → mark → status → completion, 4
    // updates). Exactly 2 LOGICAL mark attempts — no loop.
    expect(mocks.fileFindOneAndUpdate).toHaveBeenCalledTimes(5);
    // Cleanup ran once (single delete for the exact key).
    expect(mocks.send).toHaveBeenCalledTimes(2);
  });

  it("F-A1: mark AND cleanup both fail → UNRECOVERED state, searchable structured error, no fake success", async () => {
    authed("admin");
    mocks.fileCreate.mockResolvedValue({ _id: "rec-dead" });
    mocks.fileFindOneAndUpdate.mockImplementation(() => { throw new Error("mongo unreachable"); });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(null, { status: 403, headers: { "content-type": "application/xml" } })
      )
    );
    mocks.send.mockReset();
    mocks.send
      .mockResolvedValueOnce({}) // PUT succeeds
      .mockRejectedValue(new Error("storage unreachable")); // cleanup ALWAYS fails
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await POST(
      asRoute(multipartRequest({ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }, "product-image"))
    );

    // The response NEVER claims success/cleanup.
    expect(res.status).toBe(502);
    const body = (await res.json()) as {
      success?: boolean;
      orphanedObject?: boolean;
      correlationId?: string;
      error?: string;
    };
    expect(body.success).toBe(false);
    expect(body.orphanedObject).toBe(true);
    expect(typeof body.correlationId).toBe("string");
    expect(body.error).not.toContain("test-secret-key");
    expect(body.error).not.toContain("storage.example.test");

    // Bounded attempts: 3 mark + 3 cleanup retries — no infinite loop.
    expect(mocks.fileFindOneAndUpdate).toHaveBeenCalledTimes(3);
    expect(mocks.send).toHaveBeenCalledTimes(4); // 1 PUT + 3 delete attempts

    // The unrecovered state is logged as a searchable structured ERROR with
    // a correlation ID and the exact key (needed for manual recovery).
    const errorCalls = errorSpy.mock.calls.map((c) => String(c[0]));
    const unrecovered = errorCalls.filter((line) => line.includes("public_upload_reject_unrecovered"));
    expect(unrecovered).toHaveLength(1);
    const parsed = JSON.parse(unrecovered[0]) as Record<string, unknown>;
    expect(parsed.correlationId).toBe(body.correlationId);
    expect(parsed.recoverable).toBe(false);
    expect(parsed.recordStatus).toBe("unmarked");
    expect(parsed.objectRemoved).toBe(false);
    expect(parsed.manualRecovery).toBeTypeOf("string");
    expect(typeof parsed.key).toBe("string");
    // The log never leaks credentials or environment values.
    expect(unrecovered[0]).not.toContain("test-secret-key");
    expect(unrecovered[0]).not.toContain("test-access-key");
    expect(unrecovered[0]).not.toContain("storage.example.test");
    // No parallel success/warn log claiming a cleaned state.
    expect(warnSpy.mock.calls.map((c) => String(c[0])).join("\n")).not.toContain("public_upload_probe_rejected");
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("F-A1: mark fails but exact-key cleanup succeeds → recovery-honest log, no unrecovered error", async () => {
    authed("admin");
    mocks.fileCreate.mockResolvedValue({ _id: "rec-mf" });
    mocks.fileFindOneAndUpdate.mockImplementation(() => { throw new Error("mongo unreachable"); });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(null, { status: 403, headers: { "content-type": "application/xml" } })
      )
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await POST(
      asRoute(multipartRequest({ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }, "product-image"))
    );

    expect(res.status).toBe(502);
    const body = (await res.json()) as { orphanedObject?: boolean };
    expect(body.orphanedObject).toBe(false); // object IS removed
    // 3 bounded mark attempts (all failed); cleanup succeeded on first try.
    expect(mocks.fileFindOneAndUpdate).toHaveBeenCalledTimes(3);
    expect(mocks.send).toHaveBeenCalledTimes(2); // 1 PUT + 1 delete
    // Mark failure is logged (warn-level trace), NOT an unrecovered error
    // (the object IS gone → the public endpoint answers 404).
    const errorCalls = errorSpy.mock.calls.map((c) => String(c[0]));
    expect(errorCalls.join("\n")).not.toContain("public_upload_reject_unrecovered");
    errorSpy.mockRestore();
  });

  it("F-A1: cleanup retries use ONLY exact-key single-object deletes (no list/bulk/prefix)", async () => {
    authed("admin");
    mocks.fileCreate.mockResolvedValue({ _id: "rec-bulk" });
    mocks.fileFindOneAndUpdate.mockReturnValue(lean({ deleteMarkedAt: new Date() }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(null, { status: 403, headers: { "content-type": "application/xml" } })
      )
    );
    mocks.send.mockReset();
    mocks.send
      .mockResolvedValueOnce({}) // PUT
      .mockRejectedValueOnce(new Error("transient")) // cleanup attempt 1 fails
      .mockResolvedValue({}); // cleanup attempt 2 succeeds

    const res = await POST(
      asRoute(multipartRequest({ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }, "product-image"))
    );

    expect(res.status).toBe(502);
    const body = (await res.json()) as { orphanedObject?: boolean };
    expect(body.orphanedObject).toBe(false);
    expect(mocks.send).toHaveBeenCalledTimes(3); // PUT + 2 delete attempts
    // EVERY storage call is either the PUT or a single-object DeleteObjectCommand
    // with the exact key — never ListObjects/DeleteObjects/prefix delete.
    const putKey = ((mocks.send.mock.calls[0][0] as { input: { Key?: string } }).input ?? {}).Key;
    for (let i = 1; i < mocks.send.mock.calls.length; i++) {
      const cmd = mocks.send.mock.calls[i][0] as { constructor: { name: string }; input: { Key?: string } };
      expect(cmd.constructor.name).toBe("DeleteObjectCommand");
      expect(cmd.input.Key).toBe(putKey);
    }
  });

  it("PRIVATE uploads are never probed (no fetch) and return the internal app delivery URL", async () => {
    authed("admin");
    const res = await POST(
      asRoute(
        multipartRequest(
          { name: "receipt.pdf", type: "application/pdf", bytes: new Uint8Array([1, 2, 3]) },
          "private-document"
        )
      )
    );

    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      url?: string;
      key?: string;
      visibility?: string;
      purpose?: string;
      namespace?: string;
    };
    expect(body.visibility).toBe("private");
    expect(body.purpose).toBe("private-document");
    expect(String(body.key).startsWith("private/documents/")).toBe(true);
    const expectedUrl = `/api/files/${String(body.key)
      .split("/")
      .map(encodeURIComponent)
      .join("/")}`;
    expect(body.url).toBe(expectedUrl);
    expect(body.url).not.toContain("storage.example.test");
    expect(body.url).not.toContain("test-bucket");
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("storage.example.test");
    expect(serialized).not.toContain("test-bucket");
    expect(serialized).not.toContain("test-secret-key");
    expect(mocks.fileCreate).toHaveBeenCalledTimes(1);
    expect(mocks.fileCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        url: expectedUrl,
        key: body.key,
        name: "receipt.pdf",
        size: 3,
        mimeType: "application/pdf",
        category: "document",
        uploadedBy: ADMIN_ID,
        visibility: "private",
        purpose: "private-document",
        namespace: "private/documents",
      })
    );
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it("supplier private-document upload returns only the internal URL and records ownership", async () => {
    authed("supplier");
    const res = await POST(
      asRoute(
        multipartRequest(
          { name: "receipt.pdf", type: "application/pdf", bytes: new Uint8Array([1, 2, 3]) },
          "private-document"
        )
      )
    );

    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      url?: string;
      key?: string;
      visibility?: string;
      purpose?: string;
      namespace?: string;
    };
    expect(body.visibility).toBe("private");
    expect(body.purpose).toBe("private-document");
    expect(String(body.key).startsWith("private/documents/")).toBe(true);
    const expectedUrl = `/api/files/${String(body.key)
      .split("/")
      .map(encodeURIComponent)
      .join("/")}`;
    expect(body.url).toBe(expectedUrl);
    expect(body.url).not.toContain("storage.example.test");
    expect(body.url).not.toContain("test-bucket");
    expect(mocks.fileCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        url: expectedUrl,
        key: body.key,
        uploadedBy: SUPPLIER_ID,
        visibility: "private",
        purpose: "private-document",
        namespace: "private/documents",
      })
    );
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it("probe timeout → 504 with a leak-free message", async () => {
    authed("admin");
    mocks.fileCreate.mockResolvedValue({ _id: "rec-11" });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_input: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const error = new Error("aborted");
              error.name = "AbortError";
              reject(error);
            });
          })
      )
    );
    process.env.UPLOAD_PUBLIC_VERIFY_TIMEOUT_MS = "30";

    const res = await POST(
      asRoute(multipartRequest({ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }, "product-image"))
    );

    expect(res.status).toBe(504);
    const body = (await res.json()) as { error?: string; reason?: string };
    expect(body.reason).toBe("timeout");
    expect(body.error).not.toContain("localhost:3000");
    expect(body.error).not.toContain("test-secret-key");
  });
});


// ═══════════════════════════════════════════════════════════════════
// L-2 — correlationId survives exceptions outside the normal flow
// (partial passthrough mock of upload-public-access; all other tests
// keep the REAL message functions via the default branch).
// ═══════════════════════════════════════════════════════════════════
describe("POST /api/upload — L-2 correlationId in outer catch", () => {
  it("an unexpected throw inside the reject path preserves correlationId in log AND response", async () => {
    const original = upaOverrides.publicAccessErrorMessage;
    upaOverrides.publicAccessErrorMessage = () => {
      throw new Error("simulated unexpected failure in reject path");
    };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      authed("admin");
      mocks.fileCreate.mockResolvedValue({ _id: "rec-l2" });
      mocks.fileFindOneAndUpdate.mockReturnValue(lean({ deleteMarkedAt: new Date() }));
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          new Response(null, { status: 403, headers: { "content-type": "application/xml" } })
        )
      );

      const res = await POST(
        asRoute(multipartRequest({ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }, "product-image"))
      );

      expect(res.status).toBe(500);
      const body = (await res.json()) as { correlationId?: string; error?: string };
      expect(typeof body.correlationId).toBe("string");
      expect(body.correlationId?.length).toBeGreaterThan(10);
      expect(body.error).toBe("خطا در آپلود فایل");
      // Structured, secret-free log carries the SAME id.
      const logLines = errorSpy.mock.calls.map((c) => String(c[0]));
      const structured = logLines.filter((l) => l.includes("upload_unhandled_error"));
      expect(structured).toHaveLength(1);
      const parsed = JSON.parse(structured[0]) as Record<string, unknown>;
      expect(parsed.correlationId).toBe(body.correlationId);
      expect(structured[0]).not.toContain("test-secret-key");
    } finally {
      upaOverrides.publicAccessErrorMessage = original;
      errorSpy.mockRestore();
    }
  });

  it("correlationId generation failure falls back to a safe id (no secrets, no throw)", async () => {
    authed("admin");
    cryptoOverrides.throwOnce = true;
    try {
      const res = await POST(
        asRoute(multipartRequest({ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }, "product-image"))
      );
      // The upload itself still succeeds; the fallback id is a plain string.
      expect(res.status).toBe(201);
    } finally {
      cryptoOverrides.throwOnce = false;
    }
  });
});

// ═══════════════════════════════════════════════════════════════════
// L-3 — invalid UPLOAD_PUBLIC_VERIFY in dev/test: fail-closed BEFORE any
// storage write or File record persistence, generic 500 response (no flag
// value/stack), clear operator message in the server log with the request
// correlationId.
// ═══════════════════════════════════════════════════════════════════
describe("POST /api/upload — L-3 invalid verification flag is fail-closed", () => {
  it("invalid flag value → 500 (never success), leak-free body, clear server log", async () => {
    authed("admin");
    process.env.UPLOAD_PUBLIC_VERIFY = "banana";
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await POST(
        asRoute(multipartRequest({ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }, "product-image"))
      );

      expect(res.status).toBe(500);
      const body = (await res.json()) as { success?: boolean; error?: string; correlationId?: string };
      expect(body.success).not.toBe(true);
      // NO stack trace, NO env value, NO secrets in the response.
      expect(body.error).toBe("خطا در آپلود فایل");
      expect(JSON.stringify(body)).not.toContain("banana");
      expect(JSON.stringify(body)).not.toContain("UPLOAD_PUBLIC_VERIFY");
      expect(JSON.stringify(body)).not.toContain("test-secret-key");
      expect(typeof body.correlationId).toBe("string");
      // The internal log DOES name the flag clearly for the operator.
      // console.error("[Upload API] Error:", error) passes the error as the
      // SECOND argument — inspect ALL args.
      const logLines = errorSpy.mock.calls.map((c) => c.map((a) => String(a)).join(" "));
      const flagError = logLines.filter((l) => l.includes("UPLOAD_PUBLIC_VERIFY"));
      expect(flagError.length).toBeGreaterThan(0);
      expect(logLines.join("\n")).toContain("invalid value");
      // B5: invalid configuration is rejected BEFORE PutObject, File.create
      // and the post-persistence probe. No object or partial record exists.
      expect(mocks.send).not.toHaveBeenCalled();
      expect(mocks.fileCreate).not.toHaveBeenCalled();
      expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
    } finally {
      delete process.env.UPLOAD_PUBLIC_VERIFY;
      errorSpy.mockRestore();
    }
  });

  it("missing or invalid app origin with verification enabled → 500 before storage or File.create", async () => {
    authed("admin");
    process.env.NEXT_PUBLIC_APP_URL = "not-a-valid-origin";
    const res = await POST(
      asRoute(multipartRequest({ type: "image/png", bytes: VALID_PNG_BYTES }, "product-image"))
    );

    expect(res.status).toBe(500);
    const body = (await res.json()) as { success?: boolean; reason?: string };
    expect(body.success).not.toBe(true);
    expect(body.reason).toBe("invalid_endpoint");
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.fileCreate).not.toHaveBeenCalled();
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});

describe("POST /api/upload — Tier 1 incident recording on the reject path", () => {
  beforeEach(() => {
    authed("admin");
    mocks.fileCreate.mockResolvedValue({ _id: "rec-1" });
    mocks.fileFindOne.mockReturnValue(lean(null));
    mocks.fileFindOneAndUpdate.mockReturnValue(lean({ deleteMarkedAt: new Date() }));
    // Same happy-path mocks as the F-1 suite: public upload whose probe fails.
    mocks.send
      .mockResolvedValueOnce({}) // PUT
      .mockResolvedValue({}); // cleanup deletes
  });

  function failProbe() {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(null, {
          status: 403,
          headers: { "content-type": "application/xml" },
        })
      )
    );
  }

  it("records the incident with the SAME correlationId + exact key + recordId, and adds the independent persistence outcome to the 502 body", async () => {
    failProbe();
    const res = await POST(
      asRoute(multipartRequest({ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }, "product-image"))
    );
    expect(res.status).toBe(502);
    const body = (await res.json()) as {
      correlationId?: string;
      incident?: { dbWriteStatus?: string; logWriteStatus?: string };
    };
    expect(mocks.recordServingRiskIncident).toHaveBeenCalledTimes(1);
    const call = mocks.recordServingRiskIncident.mock.calls[0][0] as {
      correlationId: string;
      key: string;
      recordId: unknown;
      recordAccessBlocked: string;
      cleanupEvidenceType: string;
    };
    expect(call.correlationId).toBe(body.correlationId);
    expect(call.key).toContain("public/images/");
    // in this flow the mark SUCCEEDED (tombstone set) → recordAccessBlocked true
    expect(call.recordAccessBlocked).toBe("true");
    expect(call.cleanupEvidenceType).toBe("delete_2xx_unverified");
    // recordId present (DB-only) — but NEVER in the response body
    expect(body.incident).toEqual({
      dbWriteStatus: "succeeded",
      logWriteStatus: "succeeded",
    });
    expect(JSON.stringify(body)).not.toContain("public/images/");
    // the log write still happened exactly once (structured summary)
    // and the DB write outcome is independent of it
  });

  it("incident-recording failure does NOT alter the upload outcome (still 502, same contract)", async () => {
    failProbe();
    mocks.recordServingRiskIncident.mockRejectedValue(new Error("incident store down"));
    const res = await POST(
      asRoute(multipartRequest({ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }, "product-image"))
    );
    expect(res.status).toBe(502);
    const body = (await res.json()) as { success?: boolean; incident?: { dbWriteStatus?: string } };
    expect(body.success).toBe(false);
    expect(body.incident).toEqual({ dbWriteStatus: "unknown", logWriteStatus: "unknown" });
  });

  it("a definitely-failed mark is recorded with recordAccessBlocked false — reconciliation must find it", async () => {
    failProbe();
    // mark UploadRecordOnce: update resolves NULL (no match) and the reread
    // shows an UNMARKED record → "failed" → recordStatus "unmarked".
    mocks.fileFindOneAndUpdate.mockReturnValue(lean(null));
    mocks.fileFindOne.mockReturnValue(lean({ deleteMarkedAt: null }));
    mocks.send
      .mockResolvedValueOnce({}) // PUT
      .mockResolvedValue({}); // cleanup removes object
    await POST(
      asRoute(multipartRequest({ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }, "product-image"))
    );
    const call = mocks.recordServingRiskIncident.mock.calls[0][0] as {
      recordAccessBlocked: string;
    };
    expect(call.recordAccessBlocked).toBe("false"); // definite failed mark → active record
  });
});

describe("POST /api/upload — markCycleState (outbox cycle observability)", () => {
  function parseSummary(
    calls: unknown[][],
    event: string
  ): Record<string, unknown> {
    const lines = calls.map((c) => String(c[0])).filter((l) => l.includes(event));
    expect(lines).toHaveLength(1);
    return JSON.parse(lines[0]) as Record<string, unknown>;
  }

  function failProbe(): void {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(null, {
          status: 403,
          headers: { "content-type": "application/xml" },
        })
      )
    );
  }

  it("completed cycle → markCycleState \"completed\" keeps the existing successful phase (tombstone + cycle)", async () => {
    authed("admin");
    mocks.fileCreate.mockResolvedValue({ _id: "rec-done" });
    // Every fenced update lands: claim → mark+outbox → status → completion.
    mocks.fileFindOneAndUpdate.mockReturnValue(lean({ deleteMarkedAt: new Date() }));
    failProbe();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await POST(
      asRoute(multipartRequest({ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }, "product-image"))
    );

    expect(res.status).toBe(502);
    const parsed = parseSummary(warnSpy.mock.calls as unknown[][], "public_upload_probe_rejected");
    expect(parsed.markState).toBe("marked");
    expect(parsed.markCycleState).toBe("completed");
    expect(parsed.phase).toBe("marked_then_cleaned");
    // `recoverable` semantics are UNCHANGED by this mission.
    expect(parsed.recoverable).toBe(true);
    expect(mocks.fileFindOneAndUpdate).toHaveBeenCalledTimes(4);
    warnSpy.mockRestore();
  });

  it("status update fails + cleanup unconfirmed → markCycleState \"open\" + marked_cycle_open_cleanup_unconfirmed", async () => {
    authed("admin");
    mocks.fileCreate.mockResolvedValue({ _id: "rec-open-unconfirmed" });
    mocks.fileFindOneAndUpdate.mockImplementation((_filter, update) => {
      const set = ((update as { $set?: Record<string, unknown> }).$set ?? {}) as Record<
        string,
        unknown
      >;
      // The TERMINAL STATUS projection fails; every other fenced update lands.
      if (set["markOutbox.incidentStatus"] !== undefined) return lean(null);
      return lean({ deleteMarkedAt: new Date() });
    });
    failProbe();
    mocks.send.mockReset();
    mocks.send
      .mockResolvedValueOnce({}) // PUT succeeds
      .mockRejectedValue(new Error("storage cleanup denied")); // cleanup always fails
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await POST(
      asRoute(multipartRequest({ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }, "product-image"))
    );

    expect(res.status).toBe(502);
    const body = (await res.json()) as { orphanedObject?: boolean };
    expect(body.orphanedObject).toBe(true);
    const parsed = parseSummary(warnSpy.mock.calls as unknown[][], "public_upload_probe_rejected");
    expect(parsed.markState).toBe("marked");
    expect(parsed.markCycleState).toBe("open");
    expect(parsed.cleanupState).toBe("failed");
    expect(parsed.phase).toBe("marked_cycle_open_cleanup_unconfirmed");
    expect(parsed.recoverable).toBe(true); // unchanged: the tombstone landed
    // No completion may follow an unresolved terminal status.
    expect(
      mocks.fileFindOneAndUpdate.mock.calls.some(
        ([, u]) =>
          ((u as { $set?: Record<string, unknown> }).$set ?? {})["markOutbox.cycleComplete"] ===
          true
      )
    ).toBe(false);
    warnSpy.mockRestore();
  });

  it("mark failure → markCycleState \"not_attempted\" (a failed tombstone is NEVER reported as a completed cycle)", async () => {
    authed("admin");
    mocks.fileCreate.mockResolvedValue({ _id: "rec-mark-failed" });
    // Claim refused AND adoption refused → no tombstone was ever written.
    mocks.fileFindOneAndUpdate.mockReturnValue(lean(null));
    mocks.fileFindOne.mockReturnValue(lean(null));
    failProbe();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await POST(
      asRoute(multipartRequest({ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }, "product-image"))
    );

    expect(res.status).toBe(502);
    // Mark failed BUT the exact object was removed → no remaining serving risk,
    // so this stays the warn-level summary (unchanged branch selection).
    const parsed = parseSummary(warnSpy.mock.calls as unknown[][], "public_upload_probe_rejected");
    expect(parsed.markState).toBe("failed");
    expect(parsed.markCycleState).toBe("not_attempted");
    expect(parsed.recordStatus).toBe("unmarked");
    expect(parsed.phase).toBe("mark_failed_object_removed");
    // No completion update was ever sent (no tombstone → no cycle).
    expect(
      mocks.fileFindOneAndUpdate.mock.calls.some(
        ([, u]) =>
          ((u as { $set?: Record<string, unknown> }).$set ?? {})["markOutbox.cycleComplete"] ===
          true
      )
    ).toBe(false);
    warnSpy.mockRestore();
  });

  it("already-marked by ANOTHER cycle → \"not_attempted\" (completion was never attempted here)", async () => {
    authed("admin");
    mocks.fileCreate.mockResolvedValue({ _id: "rec-other-cycle" });
    mocks.fileFindOneAndUpdate.mockReturnValue(lean(null)); // claim refused
    mocks.fileFindOne.mockReturnValue(
      lean({ _id: "rec-other-cycle", deleteMarkedAt: new Date("2026-01-01T00:00:00Z") })
    );
    failProbe();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await POST(
      asRoute(multipartRequest({ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }, "product-image"))
    );

    expect(res.status).toBe(502);
    const parsed = parseSummary(warnSpy.mock.calls as unknown[][], "public_upload_probe_rejected");
    expect(parsed.markState).toBe("already_marked");
    expect(parsed.markCycleState).toBe("not_attempted");
    // The other cycle's phase semantics are untouched.
    expect(parsed.phase).toBe("already_marked_then_cleaned");
    // Only the refused claim — the foreign tombstone is never rewritten.
    expect(mocks.fileFindOneAndUpdate).toHaveBeenCalledTimes(1);
    warnSpy.mockRestore();
  });
});

describe("POST /api/upload — T4 probe-reject status-update failure", () => {

  // ── T4: probe-reject with a FAILED terminal-status update ──

  it("T4: probe-reject + terminal-status update FAILS → completion skipped, outbox open+pending, sweep-discoverable, honest 502 with exact-key cleanup", async () => {
    authed("admin");
    mocks.fileCreate.mockResolvedValue({ _id: "rec-t4" });
    // Stateful store: claim → mark+outbox → status FAILS (no commit) →
    // completion must never run.
    const file: Record<string, unknown> = { _id: "rec-t4", deleteMarkedAt: null };
    mocks.fileFindOneAndUpdate.mockImplementation(
      (filter: Record<string, unknown>, update: Record<string, unknown>) => {
        const $set = (update.$set ?? {}) as Record<string, unknown>;
        if ($set.fileClaimToken !== undefined) {
          // CLAIM: unmarked-only fence emulated.
          if (file.deleteMarkedAt !== null) return { lean: async () => null };
          file.fileClaimToken = $set.fileClaimToken;
          file.fileClaimedAt = new Date();
          file.leaseUntil = new Date(Date.now() + 300000);
          file.fileClaimGeneration = 1;
          return { lean: async () => JSON.parse(JSON.stringify(file)) };
        }
        if ($set.deleteMarkedAt !== undefined) {
          // MARK+OUTBOX (one atomic update).
          file.deleteMarkedAt = $set.deleteMarkedAt;
          file.deleteMarkActor = $set.deleteMarkActor;
          file.markOutbox = JSON.parse(JSON.stringify($set.markOutbox));
          return { lean: async () => JSON.parse(JSON.stringify(file)) };
        }
        if ($set["markOutbox.incidentStatus"] !== undefined) {
          // TERMINAL STATUS: outright FAILURE — nothing is committed.
          return { lean: async () => null };
        }
        if ($set["markOutbox.cycleComplete"] !== undefined) {
          throw new Error("T4 invariant violated: completion ran after a failed status update");
        }
        return { lean: async () => null };
      }
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(null, { status: 403, headers: { "content-type": "application/xml" } })
      )
    );
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await POST(
      asRoute(multipartRequest({ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }, "product-image"))
    );

    expect(res.status).toBe(502);
    const body = (await res.json()) as { orphanedObject?: boolean; success?: boolean };
    expect(body.success).toBe(false);
    expect(body.orphanedObject).toBe(false); // exact-key cleanup REMOVED the object

    // STORAGE state (not call counts): tombstone in place, outbox OPEN and
    // still "pending", claim held — sweep-discoverable once the lease expires.
    expect(file.deleteMarkedAt).toBeTruthy();
    const outbox = file.markOutbox as Record<string, unknown>;
    expect(outbox.cycleComplete).toBe(false);
    expect(outbox.incidentStatus).toBe("pending");
    expect(outbox.escalatedAt).toBeNull();
    expect(file.fileClaimToken).not.toBeUndefined();
    // The failed-status cycle makes exactly 3 attempts: claim, mark, status.
    expect(mocks.fileFindOneAndUpdate).toHaveBeenCalledTimes(3);

    // Exact-key cleanup: exactly ONE delete for the PUT's key (no list/bulk).
    expect(mocks.send).toHaveBeenCalledTimes(2);
    const put = mocks.send.mock.calls[0][0] as { input: { Key?: string } };
    const del = mocks.send.mock.calls[1][0] as { input: { Key?: string } };
    expect(del.input.Key).toBe(put.input?.Key);

    // The structured log is honest: recordStatus "marked" (tombstone IS in
    // place), cleanup removed, but the OUTBOX cycle is still OPEN (the
    // terminal-status projection failed) → the cycle-specific phase.
    const warnCalls = warnSpy.mock.calls.map((c) => String(c[0]));
    const summaryLine = warnCalls.filter((l) => l.includes("public_upload_probe_rejected"));
    expect(summaryLine).toHaveLength(1);
    const parsed = JSON.parse(summaryLine[0]) as Record<string, unknown>;
    expect(parsed.recordStatus).toBe("marked");
    expect(parsed.markState).toBe("marked"); // tombstone scope
    expect(parsed.markCycleState).toBe("open"); // outbox cycle scope
    expect(parsed.cleanupState).toBe("removed");
    expect(parsed.phase).toBe("marked_cycle_open_object_removed");
    warnSpy.mockRestore();
  });
});
