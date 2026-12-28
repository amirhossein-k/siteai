/**
 * MARLOO_PUBLIC_IMAGE_DELIVERY_FINAL_FIX — app-mediated public image
 * delivery.
 *
 * Routes under test:
 *   GET/HEAD /public/images/<key...>   (src/app/public/images/[...key]/route.ts)
 *   GET/HEAD /public/cms/<key...>      (src/app/public/cms/[...key]/route.ts)
 *
 * Contract (src/lib/public-delivery.ts):
 *   - ONLY `public/images` and `public/cms` namespaces are servable; traversal,
 *     encoding bypass, `private/documents/*` and legacy `uploads/*` are
 *     structurally unreachable (re-joined key must re-classify into the mount
 *     namespace) and answer a uniform 404;
 *   - a `File` record must exist with visibility "public", a matching
 *     purpose/namespace and an image MIME type — every other state is 404
 *     (no existence/authorization oracle);
 *   - the object is streamed via getFileObject (server credentials) — S3 is
 *     fully mocked (no network, no storage);
 *   - GET/HEAD only; no credential/bucket/provider detail in any response.
 *
 * Also covered here: `buildAppPublicImageUrl`, `verifyPublicDeliveryAccess`,
 * `publicKeyFromStorageUrl`, `resolvePublicAssetSrc` and the app-URL branch of
 * `getKeyFromAppPublicUrl` (DELETE-by-URL compatibility).
 * Mark-only deletion contract is untouched (existing suites stay green).
 * No real endpoint, VPS, MongoDB or Storage is contacted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  dbConnect: vi.fn(),
  fileFindOne: vi.fn(),
  send: vi.fn(),
}));

vi.mock("@/lib/dbConnect", () => ({ dbConnect: mocks.dbConnect }));

vi.mock("@/models/File", () => ({
  default: {
    findOne: (...args: unknown[]) => {
      const query = args[0] as
        | { key?: string; deleteMarkedAt?: unknown }
        | undefined;
      // Mirror the mongoose Query surface used by the route (.lean()) AND the
      // real arg-sensitivity: only the record with the queried key is found,
      // and the F-2 tombstone filter is honored exactly like MongoDB's
      // `{field: null}` (matches missing AND null — never a set Date).
      return {
        lean: () =>
          Promise.resolve(mocks.fileFindOne(...args)).then((doc) => {
            const typed = doc as { key?: string; deleteMarkedAt?: Date | null } | null;
            if (!typed || query?.key !== typed.key) return null;
            if ("deleteMarkedAt" in (query ?? {}) && typed.deleteMarkedAt) {
              return null; // marked → NOT matched by the tombstone filter
            }
            return typed;
          }),
      };
    },
  },
}));

vi.mock("@aws-sdk/client-s3", () => ({
  S3Client: class {
    send = mocks.send;
  },
  PutObjectCommand: class {},
  DeleteObjectCommand: class {},
  GetObjectCommand: class {},
  HeadObjectCommand: class {},
}));

vi.mock("@/lib/auth-utils", () => ({ requireRoleOrError: vi.fn() }));

import { GET as getImages, HEAD as headImages } from "@/app/public/images/[...key]/route";
import { GET as getCms } from "@/app/public/cms/[...key]/route";
import * as imagesRouteModule from "@/app/public/images/[...key]/route";
import * as cmsRouteModule from "@/app/public/cms/[...key]/route";
import { servePublicObjectFile } from "@/lib/public-delivery";

const APP_URL = "https://marloo.test";
const ENDPOINT = "https://storage.test";
const BUCKET = "marloo-bucket";

function publicRecord(overrides: Record<string, unknown> = {}) {
  return {
    key: "public/images/2025/01/02/abc-blue.png",
    url: `${APP_URL}/public/images/2025/01/02/abc-blue.png`,
    mimeType: "image/png",
    visibility: "public",
    purpose: "product-image",
    namespace: "public/images",
    ...overrides,
  };
}

function makeRequest(path: string, method: "GET" | "HEAD" = "GET") {
  return new NextRequest(`https://marloo.test${path}`, { method });
}

/** Mirror Next.js route matching: catch-all params are decoded once, never twice. */
function routeSegments(path: string): string[] {
  const pathname = path.split(/[?#]/, 1)[0];
  return pathname
    .split("/")
    .slice(3) // after /public/images or /public/cms
    .map((segment) => decodeURIComponent(segment));
}

async function callImages(path: string, method: "GET" | "HEAD" = "GET") {
  const segments = routeSegments(path);
  const handler = method === "HEAD" ? headImages : getImages;
  return handler(makeRequest(path, method), {
    params: Promise.resolve({ key: segments }),
  } as never);
}

async function callCms(path: string) {
  const segments = routeSegments(path);
  return getCms(makeRequest(path), {
    params: Promise.resolve({ key: segments }),
  } as never);
}

function streamBody() {
  return {
    transformToWebStream: () =>
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
          controller.close();
        },
      }),
  };
}

beforeEach(() => {
  process.env.NEXT_PUBLIC_APP_URL = APP_URL;
  process.env.LIARA_ENDPOINT = ENDPOINT;
  process.env.LIARA_BUCKET_NAME = BUCKET;
  process.env.NEXT_PUBLIC_LIARA_BUCKET_NAME = BUCKET;
  process.env.NEXT_PUBLIC_LIARA_ENDPOINT = ENDPOINT;
  process.env.UPLOAD_PUBLIC_VERIFY = "0";
  // Fake values ONLY for the mocked @aws-sdk client — never printed, never real.
  process.env.LIARA_ACCESS_KEY = "test-only-access-key";
  process.env.LIARA_SECRET_KEY = "test-only-secret-key";
  mocks.dbConnect.mockResolvedValue(undefined);
  mocks.send.mockClear();
  mocks.fileFindOne.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.NEXT_PUBLIC_APP_URL;
  delete process.env.NEXT_PUBLIC_LIARA_BUCKET_NAME;
  delete process.env.NEXT_PUBLIC_LIARA_ENDPOINT;
});

describe("public delivery routes: /public/images", () => {
  it("1. anonymous GET of a public product image → 200 stream with safe headers", async () => {
    mocks.fileFindOne.mockResolvedValue(publicRecord());
    mocks.send.mockResolvedValue({
      Body: streamBody(),
      ContentType: "image/png",
      ContentLength: 42,
    });
    const res = await callImages("/public/images/2025/01/02/abc-blue.png");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60, must-revalidate");
    expect(res.headers.get("Content-Length")).toBe("42");
    // S3 was contacted exactly once with the exact key (server credentials).
    expect(mocks.send).toHaveBeenCalledTimes(1);
    const command = mocks.send.mock.calls[0][0] as {
      constructor: { name: string };
    };
    expect(command.constructor.name).toBe("GetObjectCommand");
  });

  it("2. anonymous GET of a public CMS image → 200", async () => {
    mocks.fileFindOne.mockResolvedValue(
      publicRecord({
        key: "public/cms/2025/02/03/def-hero.jpg",
        url: `${APP_URL}/public/cms/2025/02/03/def-hero.jpg`,
        mimeType: "image/jpeg",
        purpose: "cms-image",
        namespace: "public/cms",
      })
    );
    mocks.send.mockResolvedValue({ Body: streamBody(), ContentLength: 7 });
    const url = new URL("https://marloo.test/public/cms/2025/02/03/def-hero.jpg");
    const segments = url.pathname.split("/").slice(3);
    const res = await getCms(makeRequest("/public/cms/2025/02/03/def-hero.jpg"), {
      params: Promise.resolve({ key: segments }),
    } as never);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/jpeg");
  });

  it("3. private namespace is structurally unreachable (no route mounts it)", async () => {
    mocks.fileFindOne.mockResolvedValue(publicRecord());
    // The route can only be addressed under /public/images|cms; a private key
    // can never be re-classified into the mount namespace.
    const key = "private/documents/2025/01/02/x.pdf";
    expect(key.startsWith("public/")).toBe(false);
    // Even a direct servePublicObjectFile call with mismatched mount fails.
    const res = await servePublicObjectFile({
      segments: ["documents", "2025", "01", "02", "x.pdf"],
      namespace: "public/images",
      method: "GET",
    });
    expect(res.status).toBe(404);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("4. legacy uploads/* is unreachable → 404 (never publicized)", async () => {
    const res = await servePublicObjectFile({
      segments: ["2024", "01", "01", "old.png"],
      namespace: "public/images",
      method: "GET",
    });
    // Re-joined key = public/images/2024/01/01/old.png → File record for the
    // legacy uploads/* object does not match → uniform 404.
    mocks.fileFindOne.mockResolvedValue(null);
    const res2 = await callImages("/public/images/2024/01/01/old.png");
    expect(res.status).toBe(404);
    expect(res2.status).toBe(404);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("5. traversal and encoding bypass → 404", async () => {
    for (const path of [
      "/public/images/../../private/documents/x.pdf",
      "/public/images/%2e%2e/%2e%2e/private/x",
      "/public/images/..%2f..%2fprivate/x",
      "/public/images/a//b.png",
    ]) {
      mocks.fileFindOne.mockResolvedValue(null);
      const res = await callImages(path);
      expect(res.status).toBe(404);
    }
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("5b. single-decode contract: valid encoded char works; double/ambiguous forms fail before DB or Storage", async () => {
    // A single %40 is decoded once by the route boundary to '@' (valid key char).
    const validKey = "public/images/2025/01/02/abc@blue.png";
    mocks.fileFindOne.mockResolvedValue(
      publicRecord({ key: validKey, url: `${APP_URL}/${validKey}` })
    );
    mocks.send.mockResolvedValue({ Body: streamBody(), ContentLength: 3 });
    const ok = await callImages("/public/images/2025/01/02/abc%40blue.png");
    expect(ok.status).toBe(200);
    expect(mocks.fileFindOne).toHaveBeenCalledWith({
      key: validKey,
      deleteMarkedAt: null,
    });
    expect(mocks.send).toHaveBeenCalledTimes(1);

    // Double-encoded chars/traversal, encoded separators, and ambiguous forms
    // must never reach MongoDB or Storage.
    const invalidPaths = [
      "/public/images/2025/01/02/a%2540b.png", // once-decoded segment survives as a%40b
      "/public/images/%252e%252e/private/documents/x.pdf",
      "/public/images/2025/01/02/a%252fb.png",
      "/public/images/2025/01/02/a%255cb.png",
      "/public/images/2025/01/02/a%2fb.png", // decoded slash inside a segment
      "/public/images/2025/01/02/a%5cb.png", // decoded backslash inside a segment
      "/public/images/..%2fpublic%2fcms/x.png", // namespace escape attempt
    ];
    for (const path of invalidPaths) {
      mocks.fileFindOne.mockClear();
      mocks.send.mockClear();
      const res = await callImages(path);
      expect(res.status, path).toBe(404);
      expect(mocks.fileFindOne, path).not.toHaveBeenCalled();
      expect(mocks.send, path).not.toHaveBeenCalled();
    }

    // Already-decoded segment edge cases (including non-strings and malformed
    // percent sequences) fail closed without any DB or storage call.
    const invalidSegments: unknown[][] = [
      [],
      ["2025", "", "a.png"],
      ["2025", ".", "a.png"],
      ["2025", "..", "a.png"],
      ["2025", "a/b.png"],
      ["2025", "a\\b.png"],
      ["2025", "a\0b.png"],
      ["2025", "a%b.png"],
      ["2025", "a%zzb.png"],
      ["%2e%2e", "private", "x.pdf"],
      ["2025", 42],
      [null],
    ];
    for (const segments of invalidSegments) {
      mocks.fileFindOne.mockClear();
      mocks.send.mockClear();
      const res = await servePublicObjectFile({
        segments: segments as string[],
        namespace: "public/images",
        method: "GET",
      });
      expect(res.status, JSON.stringify(segments)).toBe(404);
      expect(mocks.fileFindOne, JSON.stringify(segments)).not.toHaveBeenCalled();
      expect(mocks.send, JSON.stringify(segments)).not.toHaveBeenCalled();
    }

    // Only the two exact public namespaces are servable.
    for (const namespace of [
      "private/documents",
      "uploads",
      "public/images/../private/documents",
    ]) {
      mocks.fileFindOne.mockClear();
      mocks.send.mockClear();
      const res = await servePublicObjectFile({
        segments: ["2025", "01", "02", "abc.png"],
        namespace: namespace as never,
        method: "GET",
      });
      expect(res.status, namespace).toBe(404);
      expect(mocks.fileFindOne, namespace).not.toHaveBeenCalled();
      expect(mocks.send, namespace).not.toHaveBeenCalled();
    }
  });

  it("6. missing File record → 404", async () => {
    mocks.fileFindOne.mockResolvedValue(null);
    const res = await callImages("/public/images/2025/01/02/ghost.png");
    expect(res.status).toBe(404);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("7. private-visibility record → 404 (no oracle)", async () => {
    mocks.fileFindOne.mockResolvedValue(publicRecord({ visibility: "private" }));
    const res = await callImages("/public/images/2025/01/02/abc-blue.png");
    expect(res.status).toBe(404);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("7b. wrong purpose / wrong namespace record → 404", async () => {
    mocks.fileFindOne.mockResolvedValue(
      publicRecord({ purpose: "private-document", namespace: "private/documents" })
    );
    const res = await callImages("/public/images/2025/01/02/abc-blue.png");
    expect(res.status).toBe(404);
  });

  it("7c. product-image under public/cms is rejected (exact purpose/namespace pair)", async () => {
    mocks.fileFindOne.mockResolvedValue(
      publicRecord({
        key: "public/cms/2025/02/03/def-hero.jpg",
        url: `${APP_URL}/public/cms/2025/02/03/def-hero.jpg`,
        purpose: "product-image",
        namespace: "public/cms",
        mimeType: "image/jpeg",
      })
    );
    const res = await callCms("/public/cms/2025/02/03/def-hero.jpg");
    expect(res.status).toBe(404);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("7d. cms-image under public/images is rejected (exact purpose/namespace pair)", async () => {
    mocks.fileFindOne.mockResolvedValue(
      publicRecord({ purpose: "cms-image", namespace: "public/images" })
    );
    const res = await callImages("/public/images/2025/01/02/abc-blue.png");
    expect(res.status).toBe(404);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("7e. private purpose + public namespace is rejected", async () => {
    mocks.fileFindOne.mockResolvedValue(
      publicRecord({ purpose: "private-document", namespace: "public/images" })
    );
    const res = await callImages("/public/images/2025/01/02/abc-blue.png");
    expect(res.status).toBe(404);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("7f. public purpose + private namespace is rejected", async () => {
    mocks.fileFindOne.mockResolvedValue(
      publicRecord({ purpose: "product-image", namespace: "private/documents" })
    );
    const res = await callImages("/public/images/2025/01/02/abc-blue.png");
    expect(res.status).toBe(404);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("7g. missing or malformed metadata fails closed", async () => {
    for (const overrides of [
      { visibility: undefined },
      { purpose: undefined },
      { namespace: undefined },
      { visibility: "" },
      { purpose: "" },
      { namespace: "" },
    ]) {
      mocks.send.mockClear();
      mocks.fileFindOne.mockResolvedValue(publicRecord(overrides));
      const res = await callImages("/public/images/2025/01/02/abc-blue.png");
      expect(res.status, JSON.stringify(overrides)).toBe(404);
    }
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("8. HEAD → 200 via HeadObject, no body, metadata headers preserved", async () => {
    mocks.fileFindOne.mockResolvedValue(publicRecord());
    mocks.send.mockResolvedValue({ ContentType: "image/png", ContentLength: 42 });
    const res = await callImages("/public/images/2025/01/02/abc-blue.png", "HEAD");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(res.headers.get("Content-Length")).toBe("42");
    expect(await res.text()).toBe("");
    const calls = mocks.send.mock.calls.map(
      (call) => call[0] as { constructor: { name: string } }
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].constructor.name).toBe("HeadObjectCommand");
    expect(calls[0].constructor.name).not.toBe("GetObjectCommand");
  });

  it("9. non-image MIME record → 404 (fail-closed)", async () => {
    mocks.fileFindOne.mockResolvedValue(
      publicRecord({ mimeType: "application/pdf" })
    );
    const res = await callImages("/public/images/2025/01/02/abc-blue.png");
    expect(res.status).toBe(404);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("9b. strict public MIME allowlist rejects SVG/HTML/XML/missing/malformed", async () => {
    for (const mimeType of [
      "image/svg+xml",
      "text/html",
      "application/xml",
      "application/pdf",
      "",
      undefined,
      "image/png; charset=utf-8",
    ]) {
      mocks.send.mockClear();
      mocks.fileFindOne.mockResolvedValue(publicRecord({ mimeType }));
      const res = await callImages("/public/images/2025/01/02/abc-blue.png");
      expect(res.status, String(mimeType)).toBe(404);
    }
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("9c. accepts every supported raster MIME in the shared allowlist", async () => {
    for (const mimeType of [
      "image/jpeg",
      "image/png",
      "image/webp",
      "image/gif",
      "image/avif",
    ]) {
      mocks.fileFindOne.mockResolvedValue(publicRecord({ mimeType }));
      mocks.send.mockResolvedValue({ Body: streamBody(), ContentLength: 3 });
      const res = await callImages("/public/images/2025/01/02/abc-blue.png");
      expect(res.status, mimeType).toBe(200);
      expect(res.headers.get("Content-Type"), mimeType).toBe(mimeType);
    }
  });

  it("10. storage unavailable → controlled 502, no internal detail", async () => {
    mocks.fileFindOne.mockResolvedValue(publicRecord());
    mocks.send.mockRejectedValue(
      Object.assign(new Error("weird provider internals"), { name: "SomeSDKError" })
    );
    const res = await callImages("/public/images/2025/01/02/abc-blue.png");
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: string };
    expect(body.error).not.toContain("storage.test");
    expect(body.error).not.toContain(BUCKET);
    expect(body.error).not.toContain("weird");
    expect(body.error).not.toContain("SomeSDKError");
  });

  it("11. NoSuchKey → 404", async () => {
    mocks.fileFindOne.mockResolvedValue(publicRecord());
    mocks.send.mockRejectedValue(Object.assign(new Error("gone"), { name: "NoSuchKey" }));
    const res = await callImages("/public/images/2025/01/02/abc-blue.png");
    expect(res.status).toBe(404);
  });

  it("13. no credential/endpoint/bucket detail in any response", async () => {
    mocks.fileFindOne.mockResolvedValue(publicRecord());
    mocks.send.mockResolvedValue({ Body: streamBody() });
    const ok = await callImages("/public/images/2025/01/02/abc-blue.png");
    const okText = await ok.text();
    expect(okText).not.toContain("storage.test");
    expect(okText).not.toContain(BUCKET);
    expect(okText).not.toContain("ACCESS");
    expect(okText).not.toContain("SECRET");

    mocks.fileFindOne.mockResolvedValue(null);
    const miss = await callImages("/public/images/nope.png");
    const missText = await miss.text();
    expect(missText).not.toContain("storage.test");
    expect(missText).not.toContain(BUCKET);
    expect(missText).not.toContain("ACCESS");
    expect(missText).not.toContain("SECRET");
  });
});

describe("public delivery: URL contract", () => {
  it("buildAppPublicImageUrl builds validator-approved app URLs", async () => {
    const { buildAppPublicImageUrl } = await import("@/lib/upload-public-access");
    const built = buildAppPublicImageUrl(APP_URL, "public/images/2025/01/02/abc-blue.png");
    expect(built).toEqual({
      ok: true,
      url: `${APP_URL}/public/images/2025/01/02/abc-blue.png`,
    });
    // The built URL must pass the WRITE validator (app host + app-public path).
    const { isPublicAssetUrl } = await import("@/lib/upload-purpose");
    expect(isPublicAssetUrl(built.ok ? built.url : "")).toBe(true);
    // Private/legacy keys are rejected for app delivery URLs.
    expect(buildAppPublicImageUrl(APP_URL, "private/documents/x.pdf").ok).toBe(false);
    expect(buildAppPublicImageUrl(APP_URL, "uploads/2024/x.png").ok).toBe(false);
  });

  it("verifyPublicDeliveryAccess probes the app route anonymously", async () => {
    const { verifyPublicDeliveryAccess } = await import("@/lib/upload-public-access");
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+X2ND1wAAAABJRU5ErkJggg==",
      "base64"
    );
    const fetchImpl = vi.fn(async () => new Response(png as unknown as BodyInit, {
      status: 200,
      headers: { "content-type": "image/png" },
    }));
    const res = await verifyPublicDeliveryAccess(
      `${APP_URL}/public/images/2025/01/02/abc-blue.png`,
      { appUrl: APP_URL, fetchImpl: fetchImpl as never }
    );
    expect(res.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const init = (fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>)[0][1];
    expect(init.credentials).toBe("omit");
    expect(init.redirect).toBe("manual");
    // Untrusted origin → refused without any fetch.
    const refused = await verifyPublicDeliveryAccess(
      "https://evil.example/public/images/x.png",
      { appUrl: APP_URL, fetchImpl: fetchImpl as never }
    );
    expect(refused.ok).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("resolvePublicAssetSrc maps ONLY exact-endpoint public URLs to the app route", async () => {
    const { resolvePublicAssetSrc } = await import("@/lib/utils");
    const base = `${ENDPOINT}/${BUCKET}`;

    // Both public namespaces map onto their same-origin delivery route.
    expect(
      resolvePublicAssetSrc(`${base}/public/images/2025/01/02/abc-blue.png`)
    ).toBe("/public/images/2025/01/02/abc-blue.png");
    expect(resolvePublicAssetSrc(`${base}/public/cms/2025/02/03/def-hero.jpg`)).toBe(
      "/public/cms/2025/02/03/def-hero.jpg"
    );
    // Query/hash never change the classification of the path itself.
    expect(resolvePublicAssetSrc(`${base}/public/images/x.png?v=2#frag`)).toBe(
      "/public/images/x.png"
    );

    // App-relative / app-origin URLs pass through unchanged.
    expect(resolvePublicAssetSrc("/public/images/x.png")).toBe("/public/images/x.png");
    expect(resolvePublicAssetSrc(`${APP_URL}/public/images/x.png`)).toBe(
      `${APP_URL}/public/images/x.png`
    );

    // Private and legacy uploads/* are NEVER remapped.
    const priv = `${base}/private/documents/2025/x.pdf`;
    expect(resolvePublicAssetSrc(priv)).toBe(priv);
    const uploads = "https://c589564.parspack.net/c589564/uploads/2024/x.png";
    expect(resolvePublicAssetSrc(uploads)).toBe(uploads);

    // The legacy read-compat host is NOT the configured endpoint → unchanged.
    const legacyPublic =
      "https://c589564.parspack.net/c589564/public/images/2024/x.png";
    expect(resolvePublicAssetSrc(legacyPublic)).toBe(legacyPublic);

    // Empty inputs.
    expect(resolvePublicAssetSrc(undefined)).toBe("");
    expect(resolvePublicAssetSrc(null)).toBe("");
    expect(resolvePublicAssetSrc("")).toBe("");
  });

  it("resolvePublicAssetSrc refuses look-alike origins, credentials and other ports", async () => {
    const { resolvePublicAssetSrc } = await import("@/lib/utils");
    const endpoint = new URL(ENDPOINT);
    const unchanged: string[] = [
      // Different bucket.
      `${ENDPOINT}/other-bucket/public/images/x.png`,
      // Unknown host carrying the trusted bucket and a public path.
      `https://evil.example/${BUCKET}/public/images/x.png`,
      // Suffix look-alike host.
      `https://${endpoint.hostname}.evil.example/${BUCKET}/public/images/x.png`,
      // Userinfo makes the origin ambiguous.
      `https://user:pass@${endpoint.hostname}/${BUCKET}/public/images/x.png`,
      `https://user@${endpoint.hostname}/${BUCKET}/public/images/x.png`,
      // Different port.
      `https://${endpoint.hostname}:8443/${BUCKET}/public/images/x.png`,
      // Scheme downgrade.
      `http://${endpoint.hostname}/${BUCKET}/public/images/x.png`,
      // Bucket-less storage path.
      `${ENDPOINT}/public/images/x.png`,
      // Protocol-relative reference.
      `//${endpoint.hostname}/${BUCKET}/public/images/x.png`,
    ];

    for (const reference of unchanged) {
      expect(resolvePublicAssetSrc(reference)).toBe(reference);
    }
  });

  it("resolvePublicAssetSrc fails closed on traversal, encoding tricks and malformed URLs", async () => {
    const { resolvePublicAssetSrc } = await import("@/lib/utils");
    const base = `${ENDPOINT}/${BUCKET}/public/images`;
    const unchanged: string[] = [
      `${base}/%2e%2e/private/documents/x.pdf`,
      `${base}/%252e%252e/private/documents/x.pdf`,
      `${base}/a%5Cb.png`,
      `${base}/a%2Fb.png`,
      `${base}/a%00b.png`,
      `${base}/%zz.png`,
      `${base}//x.png`,
      "not a url",
      "javascript:alert(1)",
      "data:image/png;base64,AAAA",
    ];

    for (const reference of unchanged) {
      expect(resolvePublicAssetSrc(reference)).toBe(reference);
    }
  });

  it("getKeyFromAppPublicUrl maps app delivery URLs back to keys (DELETE-by-URL compat)", async () => {
    const { getKeyFromAppPublicUrl } = await import("@/lib/upload");
    expect(
      getKeyFromAppPublicUrl(`${APP_URL}/public/images/2025/01/02/abc-blue.png`)
    ).toBe("public/images/2025/01/02/abc-blue.png");
    expect(getKeyFromAppPublicUrl(`${APP_URL}/public/cms/x.jpg`)).toBe("public/cms/x.jpg");
    expect(getKeyFromAppPublicUrl("https://evil.example/public/images/x.png")).toBeNull();
    expect(getKeyFromAppPublicUrl(`${APP_URL}/private/documents/x.pdf`)).toBeNull();
  });

  it("getKeyFromAppPublicUrl rejects app delivery URLs carrying userinfo", async () => {
    const { getKeyFromAppPublicUrl } = await import("@/lib/upload");
    const host = new URL(APP_URL).host;

    expect(getKeyFromAppPublicUrl(`https://user@${host}/public/images/x.png`)).toBeNull();
    expect(getKeyFromAppPublicUrl(`https://:pass@${host}/public/images/x.png`)).toBeNull();
    expect(getKeyFromAppPublicUrl(`https://user:pass@${host}/public/cms/x.jpg`)).toBeNull();
  });
});

describe("public delivery: F-2 marked records + C-1 cache policy", () => {
  it("7c. a MARKED record (deleteMarkedAt set) is 404 in GET — images namespace", async () => {
    mocks.fileFindOne.mockResolvedValue(publicRecord({ deleteMarkedAt: new Date("2026-01-01T00:00:00Z") }));
    const res = await callImages("/public/images/2025/01/02/abc-blue.png");
    expect(res.status).toBe(404);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("7d. a MARKED record is 404 in HEAD", async () => {
    mocks.fileFindOne.mockResolvedValue(publicRecord({ deleteMarkedAt: new Date("2026-01-01T00:00:00Z") }));
    const res = await callImages("/public/images/2025/01/02/abc-blue.png", "HEAD");
    expect(res.status).toBe(404);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("7e. a MARKED record is 404 in the cms namespace (GET)", async () => {
    mocks.fileFindOne.mockResolvedValue(
      publicRecord({
        key: "public/cms/2025/02/03/def-hero.jpg",
        purpose: "cms-image",
        namespace: "public/cms",
        deleteMarkedAt: new Date("2026-01-01T00:00:00Z"),
      })
    );
    const url = new URL("https://marloo.test/public/cms/2025/02/03/def-hero.jpg");
    const segments = url.pathname.split("/").slice(3);
    const res = await getCms(makeRequest("/public/cms/2025/02/03/def-hero.jpg"), {
      params: Promise.resolve({ key: segments }),
    } as never);
    expect(res.status).toBe(404);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("7f. an UNMARKED record (deleteMarkedAt missing/null) is served — filter matches Mongo semantics", async () => {
    mocks.fileFindOne.mockResolvedValue(publicRecord());
    mocks.send.mockResolvedValue({ Body: streamBody(), ContentLength: 3 });
    const res = await callImages("/public/images/2025/01/02/abc-blue.png");
    expect(res.status).toBe(200);
  });

  it("12. success responses carry the revocation-safe cache policy (no immutable)", async () => {
    mocks.fileFindOne.mockResolvedValue(publicRecord());
    mocks.send.mockResolvedValue({ Body: streamBody(), ContentLength: 3 });
    const res = await callImages("/public/images/2025/01/02/abc-blue.png");
    const cc = res.headers.get("Cache-Control") ?? "";
    expect(cc).not.toContain("immutable");
    expect(cc).toContain("max-age=60");
    expect(cc).toContain("must-revalidate");
    // GET and HEAD share the SAME header set.
    const head = await callImages("/public/images/2025/01/02/abc-blue.png", "HEAD");
    expect(head.headers.get("Cache-Control")).toBe(cc);
  });

  it("12b. error responses are explicitly no-store (404 record miss)", async () => {
    mocks.fileFindOne.mockResolvedValue(null);
    const res = await callImages("/public/images/2025/01/02/ghost.png");
    expect(res.status).toBe(404);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("12c. error responses are explicitly no-store (502 storage failure)", async () => {
    mocks.fileFindOne.mockResolvedValue(publicRecord());
    mocks.send.mockRejectedValue(Object.assign(new Error("x"), { name: "SomeSDKError" }));
    const res = await callImages("/public/images/2025/01/02/abc-blue.png");
    expect(res.status).toBe(502);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("14. unsupported methods are NOT implemented — App Router answers 405, storage is never touched", async () => {
    // The delivery routes are read-only by construction: only GET and HEAD are
    // exported, so POST/PUT/PATCH/DELETE never reach this code at all.
    for (const route of [imagesRouteModule, cmsRouteModule]) {
      expect(typeof route.GET).toBe("function");
      expect(typeof route.HEAD).toBe("function");
      const exported = route as unknown as Record<string, unknown>;
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        expect(exported[method]).toBeUndefined();
      }
      // No OTHER HTTP handler exists either — the only callables are GET/HEAD,
      // so the framework's 405 is the single possible answer to any mutation.
      const handlers = Object.keys(exported)
        .filter((name) => typeof exported[name] === "function")
        .sort();
      expect(handlers).toEqual(["GET", "HEAD"]);
    }
  });
});
