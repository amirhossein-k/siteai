/**
 * Storage namespace contract — explicit PURPOSE, never MIME type.
 *
 * Proves:
 *   1. product-image uploads land in `public/images/`
 *   2. cms-image uploads land in `public/cms/`
 *   3. private-document uploads land in `private/documents/`
 *   4. a private upload SUCCEEDS while anonymous GET is denied (403)
 *   5. a missing/unknown/unauthorized purpose is rejected
 *   6. suppliers cannot request the admin-only CMS purpose
 *   7. public image validation rejects `private/documents/*`
 *   8. public image validation rejects legacy `uploads/*`
 *   9. public image validation rejects arbitrary keys on the trusted host
 *  13. legacy records are never classified public
 *  14. the product-image workflow stays compatible
 *
 * No storage provider is contacted: @aws-sdk/client-s3 is mocked and every
 * fetch is a stub.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildPrivateFileDeliveryUrl,
  buildStorageKey,
  classifyStorageKey,
  isPublicAppPath,
  isPublicAssetReference,
  isPublicAssetUrl,
  isPublicStoragePath,
  publicKeyFromStorageUrl,
  filterPublicImageUrls,
  parseUploadPurpose,
  purposeFailureStatus,
  resolveUploadPurpose,
  visibilityOfKey,
} from "@/lib/upload-purpose";
import { isAllowedImageSrc, resolvePublicAssetSrc } from "@/lib/utils";

const ENDPOINT = "https://storage.example.test";
const BUCKET = "test-bucket";

const mocks = vi.hoisted(() => ({ send: vi.fn() }));

vi.mock("@aws-sdk/client-s3", () => {
  class PutObjectCommand {
    input: unknown;
    constructor(input: unknown) {
      this.input = input;
    }
  }
  class DeleteObjectCommand {
    input: unknown;
    constructor(input: unknown) {
      this.input = input;
    }
  }
  class GetObjectCommand {
    input: unknown;
    constructor(input: unknown) {
      this.input = input;
    }
  }

  class HeadObjectCommand {
    input: unknown;
    constructor(input: unknown) {
      this.input = input;
    }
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

import { headFileObject, uploadFile } from "@/lib/upload";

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

function imageFile() {
  return {
    name: "photo.png",
    size: 3,
    type: "image/png",
    arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
  } as unknown as File;
}

function pdfFile() {
  return {
    name: "receipt.pdf",
    size: 3,
    type: "application/pdf",
    arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
  } as unknown as File;
}

function stubResponse(status: number, contentType: string | null = "image/png") {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(contentType ? { "content-type": contentType } : {}),
    body: { cancel: async () => {} },
  } as unknown as Response;
}

beforeEach(() => {
  for (const key of ENV_KEYS) originalEnv[key] = process.env[key];
  process.env.LIARA_ENDPOINT = ENDPOINT;
  process.env.LIARA_BUCKET_NAME = BUCKET;
  process.env.NEXT_PUBLIC_LIARA_BUCKET_NAME = BUCKET;
  process.env.NEXT_PUBLIC_APP_URL = "https://shop.example.test";
  process.env.LIARA_ACCESS_KEY = "test-access-key";
  process.env.LIARA_SECRET_KEY = "test-secret-key";
  delete process.env.UPLOAD_PUBLIC_VERIFY;
  mocks.send.mockReset();
  mocks.send.mockResolvedValue({});
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
  vi.restoreAllMocks();
});

describe("1-3. the purpose selects the namespace (never the MIME type)", () => {
  it("product-image → public/images/", async () => {
    const result = await uploadFile(imageFile(), {
      purpose: "product-image",
      fetchImpl: async () => stubResponse(200, "image/png"),
    });

    expect(result.success).toBe(true);
    expect(result.key).toMatch(/^public\/images\/\d{4}\/\d{2}\/\d{2}\//);
    // PUBLIC contract: the persisted URL is the app delivery route — the key
    // still maps 1:1 to `${ENDPOINT}/${BUCKET}/<key>` in storage.
    expect(result.url).toBe(`https://shop.example.test/${result.key}`);
    expect(result.visibility).toBe("public");
    expect(result.purpose).toBe("product-image");
    expect(result.namespace).toBe("public/images");
  });

  it("cms-image → public/cms/", async () => {
    const result = await uploadFile(imageFile(), {
      purpose: "cms-image",
      fetchImpl: async () => stubResponse(200, "image/png"),
    });

    expect(result.success).toBe(true);
    expect(result.key).toMatch(/^public\/cms\/\d{4}\/\d{2}\/\d{2}\//);
    expect(result.visibility).toBe("public");
  });

  it("private-document → private/documents/ (and is never public)", async () => {
    const result = await uploadFile(pdfFile(), {
      purpose: "private-document",
      fetchImpl: async () => stubResponse(403, "application/xml"),
    });

    expect(result.success).toBe(true);
    expect(result.key).toMatch(/^private\/documents\/\d{4}\/\d{2}\/\d{2}\//);
    expect(result.visibility).toBe("private");
    expect(result.namespace).toBe("private/documents");
    // The private delivery contract is the app-internal authenticated route;
    // the provider URL is never returned.
    const expectedUrl = `/api/files/${String(result.key)
      .split("/")
      .map(encodeURIComponent)
      .join("/")}`;
    expect(result.url).toBe(expectedUrl);
    expect((result.url ?? "").startsWith("/api/files/private/documents/")).toBe(true);
    expect(result.url).not.toContain(ENDPOINT);
    expect(result.url).not.toContain(BUCKET);
  });

  it("buildStorageKey is deterministic and namespace-scoped", () => {
    const date = new Date("2026-11-13T00:00:00.000Z");
    const base = {
      originalName: "a.png",
      mimeType: "image/png",
      random: "abcdef123456",
      date,
    };

    expect(buildStorageKey({ ...base, purpose: "product-image" })).toBe(
      "public/images/2026/11/13/abcdef123456-a.png.png"
    );
    expect(buildStorageKey({ ...base, purpose: "cms-image" })).toBe(
      "public/cms/2026/11/13/abcdef123456-a.png.png"
    );
    expect(buildStorageKey({ ...base, purpose: "private-document" })).toBe(
      "private/documents/2026/11/13/abcdef123456-a.png.png"
    );
  });

  it("F-10: retains the full generated UUID and preserves namespace/extension", async () => {
    const id = "123e4567-e89b-12d3-a456-426614174000";
    const spy = vi
      .spyOn(globalThis.crypto, "randomUUID")
      .mockReturnValue(id as `${string}-${string}-${string}-${string}-${string}`);
    try {
      const result = await uploadFile(imageFile(), { purpose: "product-image" });
      expect(result.success).toBe(true);
      expect(result.key).toMatch(
        /^public\/images\/\d{4}\/\d{2}\/\d{2}\/123e4567-e89b-12d3-a456-426614174000-photo\.png\.png$/
      );
    } finally {
      spy.mockRestore();
    }
  });

  it("F-10: two distinct generated UUIDs produce distinct keys", async () => {
    const idA = "123e4567-e89b-12d3-a456-426614174000";
    const idB = "123e4567-e89b-12d3-a456-426614174001";
    const spy = vi
      .spyOn(globalThis.crypto, "randomUUID")
      .mockReturnValueOnce(idA as `${string}-${string}-${string}-${string}-${string}`)
      .mockReturnValueOnce(idB as `${string}-${string}-${string}-${string}-${string}`);
    try {
      const first = await uploadFile(imageFile(), { purpose: "product-image" });
      const second = await uploadFile(imageFile(), { purpose: "product-image" });
      expect(first.success && second.success).toBe(true);
      expect(first.key).not.toBe(second.key);
      expect(first.key).toContain(idA);
      expect(second.key).toContain(idB);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("4. private uploads never depend on anonymous read access", () => {
  it("succeeds while the anonymous GET would be denied (no probe at all)", async () => {
    const fetchImpl = vi.fn(async () => stubResponse(403, "application/xml"));

    const result = await uploadFile(pdfFile(), {
      purpose: "private-document",
      fetchImpl,
    });

    expect(result.success).toBe(true);
    expect(result.url).toBe(
      `/api/files/${String(result.key)
        .split("/")
        .map(encodeURIComponent)
        .join("/")}`
    );
    expect(result.url).not.toContain(ENDPOINT);
    expect(result.url).not.toContain(BUCKET);
    expect(fetchImpl).not.toHaveBeenCalled();
    // Only the authenticated PUT happened — nothing else touched storage.
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });
});

describe("5-6. missing, unknown and unauthorized purposes are rejected", () => {
  it("rejects a missing purpose before touching storage", async () => {
    const result = await uploadFile(imageFile());

    expect(result.success).toBe(false);
    expect(result.code).toBe("UPLOAD_PURPOSE_REQUIRED");
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("rejects an unknown purpose", async () => {
    const result = await uploadFile(imageFile(), {
      purpose: "homepage-hero" as never,
    });

    expect(result.success).toBe(false);
    expect(result.code).toBe("UPLOAD_PURPOSE_UNKNOWN");
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("rejects a MIME type the purpose does not support", async () => {
    const result = await uploadFile(pdfFile(), { purpose: "product-image" });

    expect(result.success).toBe(false);
    expect(result.code).toBe("UPLOAD_PURPOSE_NOT_SUPPORTED");
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("suppliers cannot request the admin-only CMS purpose", () => {
    const supplier = resolveUploadPurpose("cms-image", "supplier");
    expect(supplier).toEqual({ ok: false, reason: "purpose_forbidden" });
    expect(purposeFailureStatus("purpose_forbidden")).toBe(403);

    expect(resolveUploadPurpose("cms-image", "admin").ok).toBe(true);
    expect(resolveUploadPurpose("product-image", "supplier").ok).toBe(true);
    expect(resolveUploadPurpose("private-document", "supplier").ok).toBe(true);
    expect(resolveUploadPurpose("product-image", "customer")).toEqual({
      ok: false,
      reason: "purpose_forbidden",
    });
  });

  it("never infers a purpose", () => {
    expect(parseUploadPurpose(undefined)).toBeNull();
    expect(parseUploadPurpose("")).toBeNull();
    expect(parseUploadPurpose("image")).toBeNull();
    expect(parseUploadPurpose(" public/cms ")).toBeNull();
    expect(parseUploadPurpose("product-image")).toBe("product-image");
  });
});

describe("7-9. public image validation requires the public namespace", () => {
  it("7. rejects private/documents/*", () => {
    expect(
      isAllowedImageSrc(`${ENDPOINT}/${BUCKET}/private/documents/2026/11/13/r.png`)
    ).toBe(false);
    expect(isAllowedImageSrc("/private/documents/receipt.png")).toBe(false);
    expect(
      isPublicStoragePath(`/${BUCKET}/private/documents/2026/11/13/r.png`)
    ).toBe(false);
  });

  it("8. rejects legacy uploads/*", () => {
    expect(isAllowedImageSrc(`${ENDPOINT}/${BUCKET}/uploads/image/a.jpg`)).toBe(
      false
    );
    // Legacy hosts are still allowlisted hosts — but only for public paths.
    expect(
      isAllowedImageSrc("https://c589564.parspack.net/c589564/uploads/a.jpg")
    ).toBe(false);
    expect(
      isAllowedImageSrc(
        "https://c986913.parspack.net/c986913/uploads/image/2026/01/a.png"
      )
    ).toBe(false);
    expect(isAllowedImageSrc("/uploads/a.jpg")).toBe(false);
  });

  it("9. rejects arbitrary keys on the trusted host", () => {
    expect(isAllowedImageSrc(`${ENDPOINT}/${BUCKET}/anything.png`)).toBe(false);
    expect(isAllowedImageSrc(`${ENDPOINT}/${BUCKET}/public/other/x.png`)).toBe(
      false
    );
    expect(isAllowedImageSrc("https://c589564.parspack.net/c589564/x.jpg")).toBe(
      false
    );
  });

  it("still accepts the two public namespaces when bucket matches", () => {
    expect(
      isAllowedImageSrc(`${ENDPOINT}/${BUCKET}/public/images/2026/11/13/a.png`)
    ).toBe(true);
    // Active bucket on the legacy host is a mixed pair -> REJECT.
    expect(
      isAllowedImageSrc(`https://c589564.parspack.net/${BUCKET}/public/cms/banner.png`)
    ).toBe(false);
    // The exact legacy pair stays readable.
    expect(
      isAllowedImageSrc(`https://c589564.parspack.net/c589564/public/cms/banner.png`)
    ).toBe(true);
    expect(isAllowedImageSrc("/public/images/a.png")).toBe(true);
    expect(isAllowedImageSrc("/public/cms/banner.png")).toBe(true);
    // Static app assets keep working; unrelated public files do not.
    expect(isAllowedImageSrc("/icon-192.png")).toBe(true);
    expect(isAllowedImageSrc("/icon-512.png")).toBe(true);
    expect(isAllowedImageSrc("/og-image.png")).toBe(true);
    expect(isAllowedImageSrc("/logo.svg")).toBe(false);
  });

  it("isPublicAssetUrl (write/persistence validator) enforces the write policy", () => {
    expect(
      isPublicAssetUrl(`${ENDPOINT}/${BUCKET}/public/images/2026/11/13/a.png`)
    ).toBe(true);
    expect(
      isPublicAssetUrl(`https://c986913.parspack.net/c986913/public/images/2026/11/13/a.png`)
    ).toBe(false);
    expect(isPublicAssetUrl(`${ENDPOINT}/${BUCKET}/private/documents/r.png`)).toBe(
      false
    );
    expect(isPublicAssetUrl(`${ENDPOINT}/${BUCKET}/uploads/image/a.jpg`)).toBe(
      false
    );
    expect(isPublicAssetUrl("/api/files/private/documents/r.png")).toBe(false);
    expect(isPublicAssetUrl("data:image/png;base64,AAAA")).toBe(false);
    expect(isPublicAssetUrl(null)).toBe(false);
  });

  it("rejects URL userinfo consistently across shared public-asset validators", () => {
    const host = new URL(ENDPOINT).host;
    const active = `${ENDPOINT}/${BUCKET}/public/images/2026/11/13/a.png`;

    // Valid active URL without userinfo stays accepted by all helpers.
    expect(isPublicAssetReference(active)).toBe(true);
    expect(isPublicAssetUrl(active)).toBe(true);
    expect(isAllowedImageSrc(active)).toBe(true);
    expect(publicKeyFromStorageUrl(active)).toBe(
      "public/images/2026/11/13/a.png"
    );

    const userinfoUrls = [
      // username-only
      `https://user@${host}/${BUCKET}/public/images/a.png`,
      // password-only
      `https://:pass@${host}/${BUCKET}/public/images/a.png`,
      // username + password
      `https://user:pass@${host}/${BUCKET}/public/images/a.png`,
      // misleading username with the trusted hostname as the real host
      `https://trusted.example@${host}/${BUCKET}/public/images/a.png`,
      // same for CMS and legacy read-compat URLs
      `https://user:pass@${host}/${BUCKET}/public/cms/banner.png`,
      `https://user:pass@c589564.parspack.net/c589564/public/images/a.png`,
      // app-origin public URLs with userinfo
      "https://user:pass@shop.example.test/public/images/a.png",
    ];

    for (const reference of userinfoUrls) {
      expect(isPublicAssetReference(reference), reference).toBe(false);
      expect(isPublicAssetUrl(reference), reference).toBe(false);
      expect(isAllowedImageSrc(reference), reference).toBe(false);
      expect(publicKeyFromStorageUrl(reference), reference).toBeNull();
    }
  });

  it("separates READ and WRITE validation for the legacy pair (owner contract)", () => {
    process.env.LIARA_ENDPOINT = "https://c986913.parspack.net";
    process.env.LIARA_BUCKET_NAME = "c986913";
    process.env.NEXT_PUBLIC_LIARA_BUCKET_NAME = "c986913";

    const legacyUrl =
      "https://c589564.parspack.net/c589564/public/images/2024/01/old.jpg";

    // READ/DISPLAY: the exact legacy pair stays renderable so historical
    // records keep working.
    expect(isPublicAssetReference(legacyUrl)).toBe(true);
    expect(isAllowedImageSrc(legacyUrl)).toBe(true);

    // PERSISTENCE: the very same URL must never be stored again.
    expect(isPublicAssetUrl(legacyUrl)).toBe(false);
  });

  it("accepts the ACTIVE pair for persistence and rejects legacy/mixed/unknown hosts for writes", () => {
    process.env.LIARA_ENDPOINT = "https://c986913.parspack.net";
    process.env.LIARA_BUCKET_NAME = "c986913";
    process.env.NEXT_PUBLIC_LIARA_BUCKET_NAME = "c986913";

    const active =
      "https://c986913.parspack.net/c986913/public/images/2026/11/13/new.png";
    expect(isPublicAssetUrl(active)).toBe(true);

    // The legacy pair is READ-ONLY: never valid for persistence.
    expect(
      isPublicAssetUrl(
        "https://c589564.parspack.net/c589564/public/images/2024/01/old.jpg"
      )
    ).toBe(false);

    // Mixed pairs fail closed for writes in BOTH directions.
    expect(
      isPublicAssetUrl("https://c589564.parspack.net/c986913/public/images/a.png")
    ).toBe(false);
    expect(
      isPublicAssetUrl("https://c986913.parspack.net/c589564/public/images/a.png")
    ).toBe(false);

    // Unknown hosts are never persistence-valid.
    expect(
      isPublicAssetUrl("https://c000000.parspack.net/c986913/public/images/a.png")
    ).toBe(false);
  });

  it("stops accepting the previous ACTIVE hostname once LIARA_ENDPOINT changes", () => {
    // beforeEach pins LIARA_ENDPOINT to `ENDPOINT` (storage.example.test);
    // c986913.parspack.net is therefore no longer the resolved active host
    // and must not be trusted merely for having been active before.
    expect(
      isPublicAssetReference(
        "https://c986913.parspack.net/c986913/public/images/a.png"
      )
    ).toBe(false);
    expect(
      isPublicAssetUrl(
        "https://c986913.parspack.net/c986913/public/images/a.png"
      )
    ).toBe(false);
  });

  it("filterPublicImageUrls persists only WRITE-valid references", () => {
    process.env.LIARA_ENDPOINT = "https://c986913.parspack.net";
    process.env.LIARA_BUCKET_NAME = "c986913";
    process.env.NEXT_PUBLIC_LIARA_BUCKET_NAME = "c986913";

    expect(
      filterPublicImageUrls([
        "https://c589564.parspack.net/c589564/public/images/2024/01/old.jpg",
        "https://c986913.parspack.net/c986913/public/images/2026/11/13/new.png",
        "/public/images/relative.png",
        "/uploads/legacy.png",
        "/private/documents/receipt.pdf",
      ])
    ).toEqual([
      "https://c986913.parspack.net/c986913/public/images/2026/11/13/new.png",
      "/public/images/relative.png",
    ]);
  });

  it("enforces Contract C across Server and Client environments", () => {
    const validActiveUrl = `${ENDPOINT}/${BUCKET}/public/images/2026/11/13/a.png`;
    const validLegacyReadUrl = `https://c589564.parspack.net/${BUCKET}/public/cms/banner.png`;

    // Server: public env missing, server bucket present -> allowed
    delete process.env.NEXT_PUBLIC_LIARA_BUCKET_NAME;
    expect(isPublicAssetReference(validActiveUrl)).toBe(true);
    // Legacy host + ACTIVE bucket is a mixed pair -> rejected.
    expect(isPublicAssetReference(validLegacyReadUrl)).toBe(false);

    // Server: public/server bucket mismatch -> absolute storage rejected, relative/static allowed
    process.env.NEXT_PUBLIC_LIARA_BUCKET_NAME = "different-bucket";
    expect(isPublicAssetReference(validActiveUrl)).toBe(false);
    expect(isPublicAssetReference("/public/images/a.png")).toBe(true);
    expect(isPublicAssetReference("/icon-192.png")).toBe(true);

    // Server: server bucket missing -> fail closed even if public bucket is set
    delete process.env.LIARA_BUCKET_NAME;
    process.env.NEXT_PUBLIC_LIARA_BUCKET_NAME = BUCKET;
    expect(isPublicAssetReference(validActiveUrl)).toBe(false);

    // Client simulation: only NEXT_PUBLIC_LIARA_BUCKET_NAME is read
    process.env.LIARA_ENDPOINT = "https://c986913.parspack.net";
    process.env.LIARA_BUCKET_NAME = "c986913";
    vi.stubGlobal("window", {});
    try {
      delete process.env.NEXT_PUBLIC_LIARA_BUCKET_NAME;
      expect(
        isPublicAssetReference(
          "https://c986913.parspack.net/c986913/public/images/a.png"
        )
      ).toBe(false);

      process.env.NEXT_PUBLIC_LIARA_BUCKET_NAME = "c986913";
      expect(
        isPublicAssetReference(
          "https://c986913.parspack.net/c986913/public/images/a.png"
        )
      ).toBe(true);
      expect(
        isPublicAssetReference(
          "https://c589564.parspack.net/c986913/public/cms/a.png"
        )
      ).toBe(false);
      expect(
        isPublicAssetReference(
          "https://c986913.parspack.net/wrong/public/images/a.png"
        )
      ).toBe(false);
      expect(isPublicAssetReference("/public/images/a.png")).toBe(true);
      expect(isPublicAssetReference("/og-image.png")).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("classifies app-relative paths by namespace, not by prefix luck", () => {
    expect(isPublicAppPath("/public/images/a.png")).toBe(true);
    expect(isPublicAppPath("/public/documents/a.pdf")).toBe(false);
    expect(isPublicAppPath("/uploads/a.png")).toBe(false);
    expect(isPublicAppPath("/private/a.png")).toBe(false);
    expect(isPublicAppPath("/")).toBe(false);
  });

  it("accepts ONLY the exact legacy host+bucket pair, and only for public reads", () => {
    process.env.LIARA_ENDPOINT = "https://c986913.parspack.net";
    process.env.LIARA_BUCKET_NAME = "c986913";
    process.env.NEXT_PUBLIC_LIARA_BUCKET_NAME = "c986913";

    const legacy = "https://c589564.parspack.net/c589564";
    const active = "https://c986913.parspack.net/c986913";

    // Exact legacy pair -> ACCEPT for read (both public namespaces)
    expect(isPublicAssetReference(`${legacy}/public/images/a.png`)).toBe(true);
    expect(isPublicAssetReference(`${legacy}/public/cms/b.png`)).toBe(true);
    // Active pair -> ACCEPT
    expect(isPublicAssetReference(`${active}/public/images/a.png`)).toBe(true);

    // Mixed pairs -> REJECT in both directions
    expect(
      isPublicAssetReference("https://c589564.parspack.net/c986913/public/images/a.png")
    ).toBe(false);
    expect(
      isPublicAssetReference("https://c986913.parspack.net/c589564/public/images/a.png")
    ).toBe(false);

    // The legacy pair never widens to private or uploads namespaces
    expect(isPublicAssetReference(`${legacy}/private/documents/a.pdf`)).toBe(false);
    expect(isPublicAssetReference(`${legacy}/uploads/image/a.png`)).toBe(false);

    // An unknown host is rejected even when its bucket looks legacy
    expect(
      isPublicAssetReference("https://c000000.parspack.net/c589564/public/images/a.png")
    ).toBe(false);

    // A legacy bucket is NOT a valid generic bucket for key-based validation
    // (this is the path uploads and the probe use).
    expect(isPublicStoragePath("/c589564/public/images/a.png")).toBe(false);
    expect(isPublicStoragePath("/c986913/public/images/a.png")).toBe(true);
  });
});

describe("13. legacy records and keys are never public", () => {
  it("classifies uploads/* as legacy, not as a public namespace", () => {
    const key = "uploads/image/2026/01/01/legacy.png";
    expect(classifyStorageKey(key)).toBe("legacy");
    expect(visibilityOfKey(key)).toBe("legacy");
    expect(visibilityOfKey(key)).not.toBe("public");
  });

  it("treats traversal / unknown keys as unknown", () => {
    expect(classifyStorageKey("public/images/../private/documents/x.pdf")).toBe(
      "unknown"
    );
    expect(classifyStorageKey("/public/images/x.png")).toBe("unknown");
    expect(classifyStorageKey("random/file.png")).toBe("unknown");
  });

  it("buildPrivateFileDeliveryUrl encodes each key segment separately and preserves slashes", () => {
    const key = "private/documents/2026/11/receipt-a@b!.pdf";
    expect(buildPrivateFileDeliveryUrl(key)).toBe(
      "/api/files/private/documents/2026/11/receipt-a%40b!.pdf"
    );
  });

  it("buildPrivateFileDeliveryUrl fails closed outside private/documents or for malformed/percent keys", () => {
    for (const key of [
      "public/images/a.png",
      "public/cms/a.png",
      "uploads/a.pdf",
      "private/documents/../x.pdf",
      "private/documents/a%20b.pdf",
      "",
      null,
      undefined,
      42,
    ]) {
      expect(buildPrivateFileDeliveryUrl(key)).toBeNull();
    }
  });

  it("the private delivery URL is not accepted as a public image source or converted to a provider URL", () => {
    const internal = "/api/files/private/documents/2026/11/receipt.pdf";
    expect(resolvePublicAssetSrc(internal)).toBe(internal);
    expect(isAllowedImageSrc(internal)).toBe(false);
    expect(isPublicAssetUrl(internal)).toBe(false);
  });

  it("the File schema defaults new/old records to a non-public visibility", async () => {
    const { default: File } = await import("@/models/File");
    const schema = (File as unknown as { schema: {
      path: (p: string) => { defaultValue?: unknown; enumValues?: string[] };
    } }).schema;

    expect(schema.path("visibility").defaultValue).toBe("legacy");
    expect(schema.path("purpose").defaultValue).toBe("legacy");
    expect(schema.path("namespace").defaultValue).toBe("legacy");
    // `public` is opt-in only because the default is NOT public.
    expect(schema.path("visibility").enumValues).toContain("public");
  });
});

describe("14. the existing product/CMS workflows stay compatible", () => {
  it("a supplier product image upload returns the unchanged response shape", async () => {
    const result = await uploadFile(imageFile(), {
      purpose: "product-image",
      fetchImpl: async () => stubResponse(200, "image/png"),
    });

    expect(result).toMatchObject({
      success: true,
      category: "image",
      mimeType: "image/png",
    });
    expect(typeof result.url).toBe("string");
    expect(typeof result.key).toBe("string");
    expect(typeof result.size).toBe("number");
  });

  it("the CMS (admin) workflow uploads into its own namespace", async () => {
    const result = await uploadFile(imageFile(), {
      purpose: "cms-image",
      fetchImpl: async () => stubResponse(200, "image/png"),
    });

    expect(result.success).toBe(true);
    expect(result.key?.startsWith("public/cms/")).toBe(true);
    // The PUT body never carries an ACL — provider config is external.
    const put = mocks.send.mock.calls[0]?.[0] as {
      input: Record<string, unknown>;
    };
    expect(put.input).not.toHaveProperty("ACL");
  });
});

describe("HEAD metadata — a missing object is not-found, never a storage failure", () => {
  const KEY = "private/documents/2026/11/receipt-abcd1234.pdf";

  it("maps the SDK NotFound name to notFound", async () => {
    mocks.send.mockRejectedValueOnce(
      Object.assign(new Error("missing"), { name: "NotFound" })
    );

    const result = await headFileObject(KEY);

    expect(result).toMatchObject({ success: false, notFound: true });
    expect(result.error).toBe("فایل یافت نشد");
  });

  it("maps NoSuchKey to notFound", async () => {
    mocks.send.mockRejectedValueOnce(
      Object.assign(new Error("missing"), { name: "NoSuchKey" })
    );

    const result = await headFileObject(KEY);

    expect(result).toMatchObject({ success: false, notFound: true });
  });

  it("maps a DIFFERENTLY-NAMED error carrying HTTP 404 to notFound (M1)", async () => {
    // Some S3-compatible providers answer a missing HEAD target with a bare
    // 404 status and a generic error name (typically when ListBucket is not
    // granted). That must stay a not-found verdict — the caller makes it the
    // uniform 404 — instead of degrading to a 502 storage failure.
    mocks.send.mockRejectedValueOnce(
      Object.assign(new Error("HeadObject failed"), {
        name: "UnknownError",
        $metadata: { httpStatusCode: 404 },
      })
    );

    const result = await headFileObject(KEY);

    expect(result).toMatchObject({ success: false, notFound: true });
    expect(result.error).toBe("فایل یافت نشد");
  });

  it("keeps any other failure generic and leaks no provider detail", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.send.mockRejectedValueOnce(
      Object.assign(new Error("AccessDenied"), {
        name: "AccessDenied",
        $metadata: { httpStatusCode: 403 },
      })
    );

    const result = await headFileObject(KEY);

    expect(result.success).toBe(false);
    expect(result.notFound).toBeFalsy();
    expect(result.error).toBe("خطا در خواندن فایل");
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("AccessDenied");
    expect(serialized).not.toContain(BUCKET);
    expect(serialized).not.toContain(ENDPOINT);
    spy.mockRestore();
  });

  it("uses HeadObjectCommand only and never downloads the body with GetObjectCommand", async () => {
    mocks.send.mockClear();
    mocks.send.mockResolvedValueOnce({ ContentType: "application/pdf", ContentLength: 7 });

    await headFileObject(KEY);

    expect(mocks.send).toHaveBeenCalledTimes(1);
    const command = mocks.send.mock.calls[0][0] as { constructor: { name: string } };
    expect(command.constructor.name).toBe("HeadObjectCommand");
    expect(command.constructor.name).not.toBe("GetObjectCommand");
  });
});
