/**
 * M-1 + L-1 + L-2 repair tests:
 *   - DELETE/PATCH extract exact `/api/files/<encoded-key>` private URLs;
 *   - POST validates visibility and the private contract BEFORE File.create;
 *   - private delivery URL failure cleans up the exact object / reports orphan;
 *   - buildPrivateFileDeliveryUrl → GET /api/files/<key> decodes once.
 *
 * Real helpers and route handlers run; only auth, DB models, and the S3 SDK
 * transport are seams (no real Mongo/storage/network).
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
  getFileObject: vi.fn(),
  headFileObject: vi.fn(),
}));

const overrides = vi.hoisted(() => ({
  buildPrivateFileDeliveryUrl: undefined as undefined | ((key: unknown) => string | null),
  uploadFile: undefined as undefined | ((file: unknown, options?: unknown) => Promise<unknown>),
}));

vi.mock("@/lib/storage-incident", () => ({
  recordServingRiskIncident: mocks.recordServingRiskIncident,
}));

vi.mock("@/lib/dbConnect", () => ({ dbConnect: mocks.dbConnect }));

vi.mock("@/lib/auth-utils", () => ({
  requireRoleOrError: mocks.requireRoleOrError,
}));

vi.mock("@/lib/upload-purpose", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/upload-purpose")>();
  return {
    ...actual,
    buildPrivateFileDeliveryUrl: (key: unknown) =>
      overrides.buildPrivateFileDeliveryUrl
        ? overrides.buildPrivateFileDeliveryUrl(key)
        : actual.buildPrivateFileDeliveryUrl(key),
  };
});

vi.mock("@/lib/upload", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/upload")>();
  return {
    ...actual,
    uploadFile: (...args: Parameters<typeof actual.uploadFile>) =>
      (overrides.uploadFile
        ? overrides.uploadFile(args[0], args[1])
        : actual.uploadFile(...args)) as ReturnType<typeof actual.uploadFile>,
    getFileObject: (...args: unknown[]) => mocks.getFileObject(...args),
    headFileObject: (...args: unknown[]) => mocks.headFileObject(...args),
  };
});

vi.mock("@/models/File", () => ({
  default: {
    create: (...args: unknown[]) => mocks.fileCreate(...args),
    findOne: (...args: unknown[]) => mocks.fileFindOne(...args),
    findOneAndUpdate: (...args: unknown[]) => mocks.fileFindOneAndUpdate(...args),
  },
}));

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
  class HeadObjectCommand {
    constructor(public input: unknown) {}
  }
  class S3Client {
    send = mocks.send;
  }
  return {
    S3Client,
    PutObjectCommand,
    DeleteObjectCommand,
    GetObjectCommand,
    HeadObjectCommand,
  };
});

import { POST, DELETE, PATCH } from "@/app/api/upload/route";
import { GET as filesGET } from "@/app/api/files/[...key]/route";
import {
  buildPrivateFileDeliveryUrl,
  decodePrivateFileDeliveryUrl,
} from "@/lib/upload-purpose";
import { PutObjectCommand } from "@aws-sdk/client-s3";

const CONTRACT_KEY = "private/documents/2026/11/receipt.pdf";

function invalidPrivateResult(overridesResult: Record<string, unknown> = {}) {
  return {
    success: true,
    url: `${ENDPOINT}/${BUCKET}/${CONTRACT_KEY}`,
    key: CONTRACT_KEY,
    name: "receipt.pdf",
    size: 3,
    mimeType: "application/pdf",
    category: "document",
    purpose: "private-document",
    visibility: "private",
    namespace: "private/documents",
    ...overridesResult,
  };
}

function storageCalls() {
  return mocks.send.mock.calls.map((call) => call[0] as {
    constructor: { name: string };
    input: { Bucket?: string; Key?: string };
  });
}

// F-06: simulate uploadFile's internal onObjectCreated hook so route cleanup is
// bound to the generated/PutObject key, not the returned result.key.
function notifyCreated(options: unknown, key: string): void {
  (options as { onObjectCreated?: (createdKey: string) => void } | undefined)
    ?.onObjectCreated?.(key);
}

const ADMIN_ID = "a".repeat(24);
const SUPPLIER_ID = "b".repeat(24);
const OTHER_SUPPLIER_ID = "c".repeat(24);
const APP_URL = "http://localhost:3000";
const ENDPOINT = "https://storage.example.test";
const BUCKET = "test-bucket";
const PRIVATE_KEY = "private/documents/2026/11/receipt-a@b!.pdf";
const PRIVATE_URL = "/api/files/private/documents/2026/11/receipt-a%40b!.pdf";
const SAFE_PRIVATE_KEY = "private/documents/2026/11/receipt-abcd.pdf";
const SAFE_PRIVATE_URL = "/api/files/private/documents/2026/11/receipt-abcd.pdf";
const MARKED_AT = new Date("2025-01-01T10:00:00.000Z");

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

const originalEnv: Record<string, string | undefined> = {};

const lean = <T,>(value: T): { lean: () => Promise<T> } => ({ lean: async () => value });

function asRoute(req: Request): NextRequest {
  return req as unknown as NextRequest;
}

function authed(role: "admin" | "supplier", id = role === "admin" ? ADMIN_ID : SUPPLIER_ID) {
  mocks.requireRoleOrError.mockResolvedValue({
    token: { id, role, name: "کاربر تست", phone: "09120000000" },
    error: null,
  });
}

function unauthenticated() {
  mocks.requireRoleOrError.mockResolvedValue({
    token: null,
    error: new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }),
  });
}

function jsonRequest(method: "DELETE" | "PATCH", body: unknown): Request {
  return new Request("http://localhost:3000/api/upload", {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function multipartRequest(purpose = "private-document"): Request {
  const form = new FormData();
  form.append(
    "file",
    new Blob([new Uint8Array([1, 2, 3])], { type: "application/pdf" }),
    "receipt.pdf"
  );
  form.append("purpose", purpose);
  return new Request("http://localhost:3000/api/upload", {
    method: "POST",
    body: form,
  });
}

function privateRecord(overridesRecord: Record<string, unknown> = {}) {
  return {
    _id: "file-id-private",
    key: SAFE_PRIVATE_KEY,
    url: SAFE_PRIVATE_URL,
    uploadedBy: ADMIN_ID,
    product: null,
    deleteMarkedAt: null,
    deleteMarkActor: null,
    ...overridesRecord,
  };
}

function pdfStream() {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("PDFDATA"));
      controller.close();
    },
  });
}

async function runMark(handler: typeof DELETE | typeof PATCH, body: unknown) {
  const res = await handler(asRoute(jsonRequest(handler === DELETE ? "DELETE" : "PATCH", body)));
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  };
}

beforeEach(() => {
  for (const key of ENV_KEYS) originalEnv[key] = process.env[key];
  process.env.LIARA_ENDPOINT = ENDPOINT;
  process.env.LIARA_BUCKET_NAME = BUCKET;
  process.env.LIARA_ACCESS_KEY = "test-access-key";
  process.env.LIARA_SECRET_KEY = "test-secret-key";
  process.env.NEXT_PUBLIC_LIARA_BUCKET_NAME = BUCKET;
  process.env.NEXT_PUBLIC_APP_URL = APP_URL;
  delete process.env.UPLOAD_PUBLIC_VERIFY;
  delete process.env.UPLOAD_PUBLIC_VERIFY_TIMEOUT_MS;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 200 }))
  );

  for (const mock of [
    mocks.recordServingRiskIncident,
    mocks.dbConnect,
    mocks.requireRoleOrError,
    mocks.fileCreate,
    mocks.fileFindOne,
    mocks.fileFindOneAndUpdate,
    mocks.send,
    mocks.productFind,
    mocks.categoryFind,
    mocks.supplierFind,
    mocks.brandFind,
    mocks.heroSlideFind,
    mocks.campaignBannerFind,
    mocks.giftCollectionFind,
    mocks.getFileObject,
    mocks.headFileObject,
  ]) {
    mock.mockReset();
  }

  mocks.recordServingRiskIncident.mockResolvedValue({
    dbWriteStatus: "succeeded",
    logWriteStatus: "succeeded",
    incident: null,
    duplicate: false,
  });
  mocks.dbConnect.mockResolvedValue(undefined);
  mocks.fileCreate.mockResolvedValue({ _id: "file-id-created" });
  mocks.fileFindOne.mockReturnValue(lean(null));
  mocks.fileFindOneAndUpdate.mockReturnValue(lean({ deleteMarkedAt: MARKED_AT }));
  mocks.send.mockResolvedValue({});
  for (const find of [
    mocks.productFind,
    mocks.categoryFind,
    mocks.supplierFind,
    mocks.brandFind,
    mocks.heroSlideFind,
    mocks.campaignBannerFind,
    mocks.giftCollectionFind,
  ]) {
    find.mockReturnValue(lean([]));
  }
  mocks.getFileObject.mockResolvedValue({
    success: true,
    body: pdfStream(),
    contentType: "application/pdf",
    contentLength: 7,
  });
  mocks.headFileObject.mockResolvedValue({
    success: true,
    contentType: "application/pdf",
    contentLength: 7,
  });

  overrides.buildPrivateFileDeliveryUrl = undefined;
  overrides.uploadFile = undefined;
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("M-1: DELETE/PATCH extract exact internal private delivery URLs", () => {
  for (const method of ["DELETE", "PATCH"] as const) {
    const handler = method === "DELETE" ? DELETE : PATCH;

    it(`${method}: decodes %40 exactly once and looks up the original private key`, async () => {
      authed("admin");
      mocks.fileFindOne.mockReturnValue(
        lean(
          privateRecord({
            key: PRIVATE_KEY,
            url: PRIVATE_URL,
            ...(method === "PATCH"
              ? { deleteMarkedAt: MARKED_AT, deleteMarkActor: { id: ADMIN_ID, role: "admin" } }
              : {}),
          })
        )
      );
      if (method === "PATCH") {
        mocks.fileFindOneAndUpdate.mockReturnValue(lean({ _id: "file-id-private" }));
      }

      const result = await runMark(handler, { key: PRIVATE_URL });

      // DELETE's reference scan deliberately fails closed (409) for keys with
      // reserved chars such as `@`; extraction/lookup itself must still be
      // exact and single-decoded. PATCH has no reference scan → 200.
      expect(result.status).toBe(method === "DELETE" ? 409 : 200);
      if (method === "DELETE") {
        expect(result.body.code).toBe("FILE_REFERENCE_UNKNOWN");
      }
      expect(mocks.fileFindOne).toHaveBeenCalledWith({ key: PRIVATE_KEY });
      expect(mocks.fileFindOne.mock.calls[0][0].key).toContain("@");
      expect(mocks.fileFindOne.mock.calls[0][0].key).not.toContain("%40");
      expect(mocks.send).not.toHaveBeenCalled();
    });

    it(`${method}: accepts a raw private key and a legacy provider URL unchanged`, async () => {
      authed("admin");
      const providerUrl = `${ENDPOINT}/${BUCKET}/${SAFE_PRIVATE_KEY}`;
      for (const input of [SAFE_PRIVATE_KEY, providerUrl]) {
        mocks.fileFindOne.mockClear();
        mocks.fileFindOne.mockReturnValue(
          lean(
            privateRecord(
              method === "PATCH"
                ? { deleteMarkedAt: MARKED_AT, deleteMarkActor: { id: ADMIN_ID, role: "admin" } }
                : {}
            )
          )
        );
        if (method === "PATCH") {
          mocks.fileFindOneAndUpdate.mockReturnValue(lean({ _id: "file-id-private" }));
        }

        const result = await runMark(handler, { key: input });

        expect(result.status).toBe(200);
        expect(mocks.fileFindOne).toHaveBeenCalledWith({ key: SAFE_PRIVATE_KEY });
      }
      expect(mocks.send).not.toHaveBeenCalled();
    });

    it(`${method}: accepts an app-public URL for public keys via the previous contract`, async () => {
      authed("admin");
      const publicKey = "public/images/2024/01/01/abc12-photo.png";
      const appPublicUrl = `${APP_URL}/${publicKey}`;
      mocks.fileFindOne.mockReturnValue(
        lean({
          _id: "file-id-public",
          key: publicKey,
          url: appPublicUrl,
          uploadedBy: ADMIN_ID,
          product: null,
          deleteMarkedAt: method === "PATCH" ? MARKED_AT : null,
          deleteMarkActor:
            method === "PATCH" ? { id: ADMIN_ID, role: "admin" } : null,
        })
      );
      if (method === "PATCH") {
        mocks.fileFindOneAndUpdate.mockReturnValue(lean({ _id: "file-id-public" }));
      }
      if (method === "DELETE") {
        for (const find of [
          mocks.productFind,
          mocks.categoryFind,
          mocks.supplierFind,
          mocks.brandFind,
          mocks.heroSlideFind,
          mocks.campaignBannerFind,
          mocks.giftCollectionFind,
        ]) {
          find.mockReturnValue(lean([]));
        }
      }

      const result = await runMark(handler, { key: appPublicUrl });

      expect(result.status).toBe(200);
      expect(mocks.fileFindOne).toHaveBeenCalledWith({ key: publicKey });
      expect(mocks.send).not.toHaveBeenCalled();
    });

    it(`${method}: fails closed on malformed, encoded, external, similar or non-private URLs`, async () => {
      authed("admin");
      const invalid = [
        "/api/files/",
        "/api/files/private/documents/",
        "/api/files/private/documents//x.pdf",
        "/api/files//private/documents/x.pdf",
        "/api/files/private/documents/x.pdf/",
        "/api/files/private/documents/../x.pdf",
        "/api/files/private/documents/./x.pdf",
        "/api/files/private/documents/%2e%2e/x.pdf",
        "/api/files/private/documents/%2e/x.pdf",
        "/api/files/private/documents/%252e%252e/x.pdf",
        "/api/files/private/documents/%252e%252e%252fpublic/images/x.png",
        "/api/files/private/documents/%252540.pdf",
        "/api/files/private/documents/a%2fb.pdf",
        "/api/files/private/documents/a%5cb.pdf",
        "/api/files/private/documents/a%00b.pdf",
        "/api/files/private/documents/a%2540b.pdf",
        "/api/files/private/documents/%ZZ.pdf",
        "/api/files/private/documents/x.pdf?download=1",
        "/api/files/private/documents/x.pdf#frag",
        "/api/files/public/images/x.png",
        "/api/files/public/cms/x.png",
        "/api/files/%2570ublic/images/x.png",
        "/api/files/%2570ublic/cms/x.png",
        "/api/files/uploads/%2e%2e/public/images/x.png",
        "/api/files-other/private/documents/x.pdf",
        `${APP_URL}/api/files/private/documents/x.pdf`,
        "https://evil.example/api/files/private/documents/x.pdf",
      ];

      for (const input of invalid) {
        const result = await runMark(handler, { key: input });
        expect(result.status, input).toBe(400);
        expect(
          ["آدرس فایل نامعتبر است", "کلید فایل نامعتبر است"],
          input
        ).toContain(result.body.error);
      }
      expect(mocks.dbConnect).not.toHaveBeenCalled();
      expect(mocks.fileFindOne).not.toHaveBeenCalled();
      expect(mocks.fileFindOneAndUpdate).not.toHaveBeenCalled();
      expect(mocks.send).not.toHaveBeenCalled();
    });

    it(`${method}: accepts the legacy uploads/* internal delivery URL and provider URL under the same namespace rules`, async () => {
      const legacyKey = "uploads/legacy/2024/receipt-old.pdf";
      const legacyUrl = "/api/files/uploads/legacy/2024/receipt-old.pdf";
      const legacyProviderUrl = `${ENDPOINT}/${BUCKET}/${legacyKey}`;
      const legacyRecord = privateRecord({
        key: legacyKey,
        url: legacyUrl,
        uploadedBy: SUPPLIER_ID,
        ...(method === "PATCH"
          ? {
              deleteMarkedAt: MARKED_AT,
              deleteMarkActor: { id: SUPPLIER_ID, role: "supplier" },
            }
          : {}),
      });

      for (const input of [legacyUrl, legacyKey, legacyProviderUrl]) {
        authed("supplier", SUPPLIER_ID);
        mocks.fileFindOne.mockClear();
        mocks.fileFindOneAndUpdate.mockClear();
        mocks.fileFindOne.mockReturnValue(lean(legacyRecord));
        if (method === "PATCH") {
          mocks.fileFindOneAndUpdate.mockReturnValue(lean({ _id: "file-id-private" }));
        }

        const result = await runMark(handler, { key: input });

        expect(result.status, input).toBe(200);
        expect(mocks.fileFindOne).toHaveBeenCalledWith({ key: legacyKey });
        expect(mocks.fileFindOneAndUpdate).toHaveBeenCalled();
        expect(mocks.send).not.toHaveBeenCalled();
      }

      // Legacy ownership is unchanged: another supplier is denied before any
      // DB mutation, and a customer role cannot reach DELETE/PATCH at all.
      authed("supplier", OTHER_SUPPLIER_ID);
      mocks.fileFindOne.mockClear();
      mocks.fileFindOneAndUpdate.mockClear();
      mocks.fileFindOne.mockReturnValue(lean(legacyRecord));
      const denied = await runMark(handler, { key: legacyUrl });
      expect(denied.status).toBe(403);
      expect(denied.body.code).toBe("FILE_DELETE_DENIED");
      expect(mocks.fileFindOneAndUpdate).not.toHaveBeenCalled();
      expect(mocks.send).not.toHaveBeenCalled();

      mocks.requireRoleOrError.mockResolvedValue({
        token: null,
        error: new Response(JSON.stringify({ error: "forbidden" }), { status: 403 }),
      });
      mocks.fileFindOne.mockClear();
      mocks.fileFindOneAndUpdate.mockClear();
      const customer = await runMark(handler, { key: legacyUrl });
      expect(customer.status).toBe(403);
      expect(mocks.fileFindOne).not.toHaveBeenCalled();
      expect(mocks.fileFindOneAndUpdate).not.toHaveBeenCalled();
      expect(mocks.send).not.toHaveBeenCalled();
    });

    it(`${method}: preserves supplier ownership and admin authorization`, async () => {
      if (method === "DELETE") {
        authed("supplier", SUPPLIER_ID);
        mocks.fileFindOne.mockReturnValue(
          lean(privateRecord({ uploadedBy: OTHER_SUPPLIER_ID }))
        );
        const denied = await runMark(handler, { key: SAFE_PRIVATE_URL });
        expect(denied.status).toBe(403);
        expect(denied.body.code).toBe("FILE_DELETE_DENIED");

        mocks.fileFindOne.mockReturnValue(
          lean(privateRecord({ uploadedBy: SUPPLIER_ID }))
        );
        const allowed = await runMark(handler, { key: SAFE_PRIVATE_URL });
        expect(allowed.status).toBe(200);
        expect(mocks.fileFindOne).toHaveBeenCalledWith({ key: SAFE_PRIVATE_KEY });
      } else {
        authed("supplier", SUPPLIER_ID);
        mocks.fileFindOne.mockReturnValue(
          lean(
            privateRecord({
              uploadedBy: SUPPLIER_ID,
              deleteMarkedAt: MARKED_AT,
              deleteMarkActor: { id: ADMIN_ID, role: "admin" },
            })
          )
        );
        const denied = await runMark(handler, { key: SAFE_PRIVATE_URL });
        expect(denied.status).toBe(403);
        expect(denied.body.code).toBe("FILE_MARK_NOT_OWNED");

        mocks.fileFindOne.mockReturnValue(
          lean(
            privateRecord({
              uploadedBy: SUPPLIER_ID,
              deleteMarkedAt: MARKED_AT,
              deleteMarkActor: { id: SUPPLIER_ID, role: "supplier" },
            })
          )
        );
        mocks.fileFindOneAndUpdate.mockReturnValue(lean({ _id: "file-id-private" }));
        const allowed = await runMark(handler, { key: SAFE_PRIVATE_URL });
        expect(allowed.status).toBe(200);
      }
      expect(mocks.send).not.toHaveBeenCalled();
    });

    it(`${method}: unauthenticated callers remain 401 before parsing`, async () => {
      unauthenticated();
      const result = await runMark(handler, { key: SAFE_PRIVATE_URL });
      expect(result.status).toBe(401);
      expect(mocks.fileFindOne).not.toHaveBeenCalled();
      expect(mocks.send).not.toHaveBeenCalled();
    });
  }
});

describe("L-1/L-2: private upload failure cleanup and pre-persist validation", () => {
  it("buildPrivateFileDeliveryUrl null → exact-key cleanup, no File.create, orphanedObject false", async () => {
    authed("admin");
    overrides.buildPrivateFileDeliveryUrl = () => null;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await POST(asRoute(multipartRequest()));
      const body = (await res.json()) as { orphanedObject?: boolean };

      expect(res.status).toBe(500);
      expect(body.orphanedObject).toBe(false);
      expect(mocks.send).toHaveBeenCalledTimes(2);
      const put = mocks.send.mock.calls[0][0] as {
        constructor: { name: string };
        input: { Bucket?: string; Key?: string };
      };
      const del = mocks.send.mock.calls[1][0] as {
        constructor: { name: string };
        input: { Bucket?: string; Key?: string };
      };
      expect(put.constructor.name).toBe("PutObjectCommand");
      expect(del.constructor.name).toBe("DeleteObjectCommand");
      expect(del.input.Bucket).toBe(BUCKET);
      expect(del.input.Key).toBe(put.input.Key);
      expect(String(put.input.Key).startsWith("private/documents/")).toBe(true);
      expect(mocks.fileCreate).not.toHaveBeenCalled();
      expect(mocks.dbConnect).not.toHaveBeenCalled();
      expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("DeleteObject failure → orphanedObject true, still no File.create", async () => {
    authed("admin");
    overrides.buildPrivateFileDeliveryUrl = () => null;
    mocks.send
      .mockReset()
      .mockResolvedValueOnce({}) // PutObject
      .mockRejectedValueOnce(new Error("cleanup denied")); // DeleteObject
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await POST(asRoute(multipartRequest()));
      const body = (await res.json()) as {
        orphanedObject?: boolean;
        error?: string;
        code?: string;
      };

      expect(res.status).toBe(500);
      expect(body.orphanedObject).toBe(true);
      expect(JSON.stringify(body)).not.toContain(BUCKET);
      expect(JSON.stringify(body)).not.toContain(ENDPOINT);
      expect(mocks.send).toHaveBeenCalledTimes(2);
      const put = mocks.send.mock.calls[0][0] as { input: { Key?: string } };
      const del = mocks.send.mock.calls[1][0] as {
        constructor: { name: string };
        input: { Key?: string };
      };
      expect(del.constructor.name).toBe("DeleteObjectCommand");
      expect(del.input.Key).toBe(put.input.Key);
      expect(mocks.fileCreate).not.toHaveBeenCalled();
      expect(mocks.dbConnect).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("private namespace mismatch → exact-key cleanup, orphanedObject false, no DB/File.create", async () => {
    authed("admin");
    overrides.uploadFile = async (_file, options) => {
      await mocks.send(new PutObjectCommand({ Bucket: BUCKET, Key: CONTRACT_KEY }));
      notifyCreated(options, CONTRACT_KEY);
      return invalidPrivateResult({ namespace: "public/cms" });
    };

    const res = await POST(asRoute(multipartRequest()));
    const body = (await res.json()) as {
      code?: string;
      error?: string;
      orphanedObject?: boolean;
    };

    expect(res.status).toBe(500);
    expect(body.code).toBe("UPLOAD_CONTRACT_INVALID");
    expect(body.orphanedObject).toBe(false);
    expect(JSON.stringify(body)).not.toContain(ENDPOINT);
    expect(JSON.stringify(body)).not.toContain(BUCKET);
    expect(mocks.dbConnect).not.toHaveBeenCalled();
    expect(mocks.fileCreate).not.toHaveBeenCalled();
    const calls = storageCalls();
    expect(calls).toHaveLength(2);
    expect(calls[0].constructor.name).toBe("PutObjectCommand");
    expect(calls[1].constructor.name).toBe("DeleteObjectCommand");
    expect(calls[1].input).toMatchObject({ Bucket: BUCKET, Key: CONTRACT_KEY });
  });

  it("F-06: different valid returned key → cleanup targets the generated key, never the returned key", async () => {
    authed("admin");
    const OTHER_KEY = "private/documents/2026/11/other-object.pdf";
    const OTHER_URL = `/api/files/${OTHER_KEY.split("/")
      .map(encodeURIComponent)
      .join("/")}`;
    overrides.uploadFile = async (_file, options) => {
      await mocks.send(new PutObjectCommand({ Bucket: BUCKET, Key: CONTRACT_KEY }));
      notifyCreated(options, CONTRACT_KEY);
      return invalidPrivateResult({ key: OTHER_KEY, url: OTHER_URL });
    };

    const res = await POST(asRoute(multipartRequest()));
    const body = (await res.json()) as { code?: string; orphanedObject?: boolean };

    expect(res.status).toBe(500);
    expect(body.code).toBe("UPLOAD_CONTRACT_INVALID");
    expect(body.orphanedObject).toBe(false);
    expect(mocks.dbConnect).not.toHaveBeenCalled();
    expect(mocks.fileCreate).not.toHaveBeenCalled();
    const calls = storageCalls();
    expect(calls).toHaveLength(2);
    expect(calls[0].constructor.name).toBe("PutObjectCommand");
    expect(calls[1].constructor.name).toBe("DeleteObjectCommand");
    expect(calls[1].input).toMatchObject({ Bucket: BUCKET, Key: CONTRACT_KEY });
    expect(calls[1].input.Key).not.toBe(OTHER_KEY);
  });

  it("private purpose mismatch → exact-key cleanup, no DB/File.create", async () => {
    authed("admin");
    overrides.uploadFile = async (_file, options) => {
      await mocks.send(new PutObjectCommand({ Bucket: BUCKET, Key: CONTRACT_KEY }));
      notifyCreated(options, CONTRACT_KEY);
      return invalidPrivateResult({ purpose: "product-image" });
    };

    const res = await POST(asRoute(multipartRequest()));
    const body = (await res.json()) as { code?: string; orphanedObject?: boolean };

    expect(res.status).toBe(500);
    expect(body.code).toBe("UPLOAD_CONTRACT_INVALID");
    expect(body.orphanedObject).toBe(false);
    expect(mocks.dbConnect).not.toHaveBeenCalled();
    expect(mocks.fileCreate).not.toHaveBeenCalled();
    const calls = storageCalls();
    expect(calls).toHaveLength(2);
    expect(calls[1].constructor.name).toBe("DeleteObjectCommand");
    expect(calls[1].input).toMatchObject({ Bucket: BUCKET, Key: CONTRACT_KEY });
  });

  it("private key rejected by buildPrivateFileDeliveryUrl → exact-key cleanup, no File.create", async () => {
    authed("admin");
    const key = "private/documents/2026/11/a%b.pdf";
    overrides.uploadFile = async (_file, options) => {
      await mocks.send(new PutObjectCommand({ Bucket: BUCKET, Key: key }));
      notifyCreated(options, key);
      return invalidPrivateResult({ key, url: "/api/files/private/documents/2026/11/a%25b.pdf" });
    };

    const res = await POST(asRoute(multipartRequest()));
    const body = (await res.json()) as { code?: string; orphanedObject?: boolean };

    expect(res.status).toBe(500);
    expect(body.code).toBe("UPLOAD_CONTRACT_INVALID");
    expect(body.orphanedObject).toBe(false);
    expect(mocks.fileCreate).not.toHaveBeenCalled();
    expect(mocks.dbConnect).not.toHaveBeenCalled();
    const calls = storageCalls();
    expect(calls).toHaveLength(2);
    expect(calls[1].constructor.name).toBe("DeleteObjectCommand");
    expect(calls[1].input).toMatchObject({ Bucket: BUCKET, Key: key });
  });

  it("invalid/unknown key is never deleted blindly → orphanedObject true, no DB/File.create", async () => {
    authed("admin");
    const badKey = "private/documents/../evil.pdf";
    overrides.uploadFile = async (_file, options) => {
      await mocks.send(new PutObjectCommand({ Bucket: BUCKET, Key: badKey }));
      notifyCreated(options, badKey);
      return invalidPrivateResult({ key: badKey });
    };

    const res = await POST(asRoute(multipartRequest()));
    const body = (await res.json()) as { code?: string; orphanedObject?: boolean };

    expect(res.status).toBe(500);
    expect(body.code).toBe("UPLOAD_CONTRACT_INVALID");
    expect(body.orphanedObject).toBe(true);
    expect(mocks.dbConnect).not.toHaveBeenCalled();
    expect(mocks.fileCreate).not.toHaveBeenCalled();
    const calls = storageCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0].constructor.name).toBe("PutObjectCommand");
  });

  it("unknown visibility → exact-key cleanup, orphanedObject false, no DB/File.create", async () => {
    authed("admin");
    for (const visibility of ["legacy", "internal", undefined]) {
      mocks.send.mockClear();
      mocks.fileCreate.mockClear();
      mocks.dbConnect.mockClear();
      overrides.uploadFile = async (_file, options) => {
        await mocks.send(new PutObjectCommand({ Bucket: BUCKET, Key: CONTRACT_KEY }));
        notifyCreated(options, CONTRACT_KEY);
        return invalidPrivateResult({ visibility });
      };

      const res = await POST(asRoute(multipartRequest()));
      const body = (await res.json()) as {
        code?: string;
        error?: string;
        orphanedObject?: boolean;
      };

      expect(res.status, String(visibility)).toBe(500);
      expect(body.code, String(visibility)).toBe("UPLOAD_CONTRACT_INVALID");
      expect(body.orphanedObject, String(visibility)).toBe(false);
      expect(JSON.stringify(body)).not.toContain(ENDPOINT);
      expect(mocks.dbConnect).not.toHaveBeenCalled();
      expect(mocks.fileCreate).not.toHaveBeenCalled();
      const calls = storageCalls();
      expect(calls, String(visibility)).toHaveLength(2);
      expect(calls[1].constructor.name).toBe("DeleteObjectCommand");
      expect(calls[1].input).toMatchObject({ Bucket: BUCKET, Key: CONTRACT_KEY });
    }
  });

  it("cleanup failure keeps UPLOAD_CONTRACT_INVALID and reports orphanedObject true", async () => {
    authed("admin");
    mocks.send.mockReset();
    mocks.send
      .mockResolvedValueOnce({}) // PutObject from the simulated producer
      .mockRejectedValueOnce(new Error("cleanup denied")); // route DeleteObject
    overrides.uploadFile = async (_file, options) => {
      await mocks.send(new PutObjectCommand({ Bucket: BUCKET, Key: CONTRACT_KEY }));
      notifyCreated(options, CONTRACT_KEY);
      return invalidPrivateResult({ namespace: "public/cms" });
    };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await POST(asRoute(multipartRequest()));
      const body = (await res.json()) as {
        code?: string;
        error?: string;
        orphanedObject?: boolean;
      };

      expect(res.status).toBe(500);
      expect(body.code).toBe("UPLOAD_CONTRACT_INVALID");
      expect(body.error).toBe("خطا در آپلود فایل");
      expect(body.orphanedObject).toBe(true);
      expect(mocks.dbConnect).not.toHaveBeenCalled();
      expect(mocks.fileCreate).not.toHaveBeenCalled();
      const calls = storageCalls();
      expect(calls).toHaveLength(2);
      expect(calls[1].constructor.name).toBe("DeleteObjectCommand");
      expect(calls[1].input).toMatchObject({ Bucket: BUCKET, Key: CONTRACT_KEY });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("private result with valid key but provider URL → exact-key cleanup, no File.create", async () => {
    authed("admin");
    overrides.uploadFile = async (_file, options) => {
      await mocks.send(new PutObjectCommand({ Bucket: BUCKET, Key: CONTRACT_KEY }));
      notifyCreated(options, CONTRACT_KEY);
      return invalidPrivateResult({
        key: CONTRACT_KEY,
        url: `${ENDPOINT}/${BUCKET}/${CONTRACT_KEY}`,
      });
    };

    const res = await POST(asRoute(multipartRequest()));
    const body = (await res.json()) as {
      code?: string;
      error?: string;
      orphanedObject?: boolean;
    };

    expect(res.status).toBe(500);
    expect(body.code).toBe("UPLOAD_CONTRACT_INVALID");
    expect(body.orphanedObject).toBe(false);
    expect(JSON.stringify(body)).not.toContain(ENDPOINT);
    expect(JSON.stringify(body)).not.toContain(BUCKET);
    expect(JSON.stringify(body)).not.toContain(CONTRACT_KEY);
    expect(mocks.dbConnect).not.toHaveBeenCalled();
    expect(mocks.fileCreate).not.toHaveBeenCalled();
    const calls = storageCalls();
    expect(calls).toHaveLength(2);
    expect(calls[0].constructor.name).toBe("PutObjectCommand");
    expect(calls[1].constructor.name).toBe("DeleteObjectCommand");
    expect(calls[1].input).toMatchObject({ Bucket: BUCKET, Key: CONTRACT_KEY });
  });

  it("private result with valid key but wrong internal URL → exact-key cleanup, no File.create", async () => {
    authed("admin");
    overrides.uploadFile = async (_file, options) => {
      await mocks.send(new PutObjectCommand({ Bucket: BUCKET, Key: CONTRACT_KEY }));
      notifyCreated(options, CONTRACT_KEY);
      return invalidPrivateResult({
        key: CONTRACT_KEY,
        url: "/api/files/private/documents/2026/11/other.pdf",
      });
    };

    const res = await POST(asRoute(multipartRequest()));
    const body = (await res.json()) as {
      code?: string;
      orphanedObject?: boolean;
    };

    expect(res.status).toBe(500);
    expect(body.code).toBe("UPLOAD_CONTRACT_INVALID");
    expect(body.orphanedObject).toBe(false);
    expect(JSON.stringify(body)).not.toContain("other.pdf");
    expect(mocks.dbConnect).not.toHaveBeenCalled();
    expect(mocks.fileCreate).not.toHaveBeenCalled();
    const calls = storageCalls();
    expect(calls).toHaveLength(2);
    expect(calls[1].constructor.name).toBe("DeleteObjectCommand");
    expect(calls[1].input).toMatchObject({ Bucket: BUCKET, Key: CONTRACT_KEY });
  });

  it("private result URL mismatch with cleanup failure → orphanedObject true, no File.create", async () => {
    authed("admin");
    mocks.send.mockReset();
    mocks.send
      .mockResolvedValueOnce({}) // PutObject from the simulated producer
      .mockRejectedValueOnce(new Error("cleanup denied")); // route DeleteObject
    overrides.uploadFile = async (_file, options) => {
      await mocks.send(new PutObjectCommand({ Bucket: BUCKET, Key: CONTRACT_KEY }));
      notifyCreated(options, CONTRACT_KEY);
      return invalidPrivateResult({
        key: CONTRACT_KEY,
        url: `${ENDPOINT}/${BUCKET}/${CONTRACT_KEY}`,
      });
    };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await POST(asRoute(multipartRequest()));
      const body = (await res.json()) as {
        code?: string;
        error?: string;
        orphanedObject?: boolean;
      };

      expect(res.status).toBe(500);
      expect(body.code).toBe("UPLOAD_CONTRACT_INVALID");
      expect(body.error).toBe("خطا در آپلود فایل");
      expect(body.orphanedObject).toBe(true);
      expect(JSON.stringify(body)).not.toContain(ENDPOINT);
      expect(mocks.dbConnect).not.toHaveBeenCalled();
      expect(mocks.fileCreate).not.toHaveBeenCalled();
      const calls = storageCalls();
      expect(calls).toHaveLength(2);
      expect(calls[1].constructor.name).toBe("DeleteObjectCommand");
      expect(calls[1].input).toMatchObject({ Bucket: BUCKET, Key: CONTRACT_KEY });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("valid private upload persists the internal URL and never probes fetch", async () => {
    authed("supplier", SUPPLIER_ID);

    const res = await POST(asRoute(multipartRequest()));
    const body = (await res.json()) as {
      url?: string;
      key?: string;
      visibility?: string;
      purpose?: string;
    };

    expect(res.status).toBe(201);
    expect(body.visibility).toBe("private");
    expect(body.purpose).toBe("private-document");
    expect(body.url).toBe(
      `/api/files/${String(body.key)
        .split("/")
        .map(encodeURIComponent)
        .join("/")}`
    );
    expect(body.url?.startsWith("/api/files/private/documents/")).toBe(true);
    expect(JSON.stringify(body)).not.toContain(ENDPOINT);
    expect(JSON.stringify(body)).not.toContain(BUCKET);
    expect(mocks.fileCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        url: body.url,
        key: body.key,
        uploadedBy: SUPPLIER_ID,
        visibility: "private",
        purpose: "private-document",
        namespace: "private/documents",
      })
    );
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });
});

describe("Roundtrip: buildPrivateFileDeliveryUrl → GET route → exact key lookup", () => {
  it("encodes @ once; Next-decoded route params resolve to the exact key without a second decode", async () => {
    const key = "private/documents/2026/11/receipt-a@b!.pdf";
    const url = buildPrivateFileDeliveryUrl(key);
    expect(url).toBe("/api/files/private/documents/2026/11/receipt-a%40b!.pdf");
    expect(decodePrivateFileDeliveryUrl(url)).toBe(key);

    // Next.js decodes catch-all params once before the handler runs, so the
    // handler receives `@` (not `%40`) and must not decode again.
    const nextDecodedSegments = key.split("/");
    authed("admin");
    mocks.fileFindOne.mockReturnValue(
      lean({
        key,
        name: "receipt.pdf",
        mimeType: "application/pdf",
        uploadedBy: ADMIN_ID,
        product: null,
      })
    );

    const res = await filesGET(
      new NextRequest(`${APP_URL}${url}`),
      { params: Promise.resolve({ key: nextDecodedSegments }) }
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("PDFDATA");
    expect(mocks.fileFindOne).toHaveBeenCalledWith({ key, deleteMarkedAt: null });
    expect(mocks.getFileObject).toHaveBeenCalledWith(key);
  });

  it("single-decodes raw delivery URLs once and rejects repeated encoding for private and legacy keys", () => {
    expect(decodePrivateFileDeliveryUrl("/api/files/private/documents/a%40b.pdf")).toBe(
      "private/documents/a@b.pdf"
    );
    expect(decodePrivateFileDeliveryUrl("/api/files/uploads/legacy/a%40b.pdf")).toBe(
      "uploads/legacy/a@b.pdf"
    );
    for (const url of [
      "/api/files/private/documents/a%2540b.pdf",
      "/api/files/uploads/legacy/a%2540b.pdf",
      "/api/files/public/images/a.png",
      "/api/files/public/cms/a.png",
      "/api/files/%2570rivate/documents/a.pdf",
      "/api/files/uploads/%252e%252e/a.pdf",
    ]) {
      expect(decodePrivateFileDeliveryUrl(url), url).toBeNull();
    }
  });

  it("rejects a public namespace even when it is encoded as an internal delivery URL", async () => {
    authed("admin");
    const res = await filesGET(
      new NextRequest(`${APP_URL}/api/files/public/images/x.png`),
      { params: Promise.resolve({ key: ["public", "images", "x.png"] }) }
    );

    expect(res.status).toBe(404);
    expect(mocks.fileFindOne).not.toHaveBeenCalled();
    expect(mocks.getFileObject).not.toHaveBeenCalled();
  });
});
