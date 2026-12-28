/**
 * App-mediated PUBLIC image delivery (MARLOO_PUBLIC_IMAGE_DELIVERY_FINAL_FIX).
 *
 * WHY
 * ---
 * Public objects (`public/images/*`, `public/cms/*`) are stored with the
 * SERVER credentials and the provider answers anonymous GETs with
 * `403 AccessDenied` (bucket policy does not allow public reads). Instead of
 * making objects public at the provider (which needs an owner-approved,
 * provider-side change and cannot be scoped to namespaces there), the app
 * serves the two PUBLIC namespaces itself:
 *
 *   GET/HEAD /public/images/<key...>   → streams `public/images/<key...>`
 *   GET/HEAD /public/cms/<key...>      → streams `public/cms/<key...>`
 *
 * The route paths intentionally match the long-standing app-public allowlist
 * contract (`isPublicAppPath` in src/lib/upload-purpose.ts), so persisted
 * app-origin URLs validate with ZERO validator changes.
 *
 * Security contract:
 *   - ONLY the two public namespaces are servable; `private/documents/*` and
 *     legacy `uploads/*` are structurally unreachable (routes are mounted
 *     under `/public/images` and `/public/cms` and the re-joined key is
 *     re-classified, so encoded traversal cannot escape the namespace);
 *   - a `File` record must exist, with visibility === "public", a matching
 *     purpose/namespace and an image MIME type — every other state is a
 *     uniform 404 (no existence/authorization oracle);
 *   - the object is streamed from storage with the SERVER credentials — no
 *     bucket policy/ACL change, no signed URL, no anonymous provider access;
 *   - no key import, no URL fetch, no SSRF surface — the key never leaves the
 *     allowlisted namespaces and storage config comes from env only;
 *   - GET and HEAD are the only methods (route files export exactly these);
 *   - storage/credential/internal errors are converted to generic responses;
 *     nothing about the bucket, endpoint or provider leaks.
 */

import { NextResponse } from "next/server";
import { dbConnect } from "@/lib/dbConnect";
import File from "@/models/File";
import {
  classifyStorageKey,
  isSafeStorageKey,
  validateDecodedStorageKeySegments,
} from "@/lib/upload-purpose";
import {
  ALLOWED_IMAGE_TYPES,
  getFileObject,
  headFileObject,
} from "@/lib/upload";

export type PublicDeliveryNamespace = "public/images" | "public/cms";

/** Exact public purpose → namespace mapping (never accepts a valid purpose alone). */
const PUBLIC_PURPOSE_NAMESPACE: Record<"product-image" | "cms-image", PublicDeliveryNamespace> = {
  "product-image": "public/images",
  "cms-image": "public/cms",
};

/** Strict raster-image MIME allowlist shared with the upload contract. */
const PUBLIC_IMAGE_MIME_TYPES = new Set<string>(ALLOWED_IMAGE_TYPES);

/** Namespaces whose records may be served through this route. */
const SERVABLE_NAMESPACES = new Set<PublicDeliveryNamespace>([
  "public/images",
  "public/cms",
]);

/**
 * Serve one PUBLIC object through the app.
 *
 * `segments` are the ALREADY-DECODED path segments produced by Next.js route
 * matching (Next decodes each catch-all segment exactly once with
 * `decodeURIComponent` before the handler; see route-matcher.js). They must
 * never be decoded again here. `namespace` is the mount prefix
 * (`public/images` or `public/cms`).
 */
export async function servePublicObjectFile(params: {
  segments: string[] | undefined;
  namespace: PublicDeliveryNamespace;
  method: "GET" | "HEAD";
}): Promise<NextResponse> {
  const { segments, namespace, method } = params;
  if (!SERVABLE_NAMESPACES.has(namespace)) {
    return notFound();
  }

  // Validate the framework-decoded segments WITHOUT decoding again. Any
  // surviving `%` is ambiguous/double-encoded input; traversal, empty/dot
  // segments, smuggled separators and NULs fail closed before any DB or
  // storage call. Rebuild the key under the mounted namespace and re-classify
  // so only the exact public namespace can ever be served.
  const decoded = validateDecodedStorageKeySegments(segments);
  if (!decoded) return notFound();

  const key = `${namespace}/${decoded.join("/")}`;
  if (!isSafeStorageKey(key) || classifyStorageKey(key) !== namespace) {
    return notFound();
  }

  await dbConnect();
  // F-2: Marked records (reversible tombstone, deleteMarkedAt set by the
  // Mark-only DELETE contract) are NEVER served — neither GET nor HEAD. The
  // filter is part of the SAME query as the key lookup (race-safe: a mark
  // committed before this read is honored; "missing" and "null" both match).
  const record = (await File.findOne({ key, deleteMarkedAt: null }).lean()) as
    | {
        mimeType?: string;
        visibility?: string;
        purpose?: string;
        namespace?: string;
      }
    | null;

  // Uniform 404 for "missing", "not public", "wrong purpose", "wrong
  // namespace", contradictory metadata and non-allowlisted MIME — the route
  // is never an oracle for record state or for object existence beyond the
  // public namespaces.
  if (!record) return notFound();
  const expectedNamespace =
    typeof record.purpose === "string"
      ? PUBLIC_PURPOSE_NAMESPACE[
          record.purpose as keyof typeof PUBLIC_PURPOSE_NAMESPACE
        ]
      : undefined;
  if (
    record.visibility !== "public" ||
    !expectedNamespace ||
    expectedNamespace !== namespace ||
    record.namespace !== namespace
  ) {
    return notFound();
  }
  const mimeType = record.mimeType;
  if (typeof mimeType !== "string" || !PUBLIC_IMAGE_MIME_TYPES.has(mimeType)) {
    return notFound();
  }

  // F-04: HEAD is metadata-only (HeadObject, never GetObject) and carries no
  // object body; GET streams through GetObject as before.
  if (method === "HEAD") {
    const metadata = await headFileObject(key);
    if (!metadata.success) {
      return metadata.notFound ? notFound() : storageFailure();
    }
    return new NextResponse(null, {
      status: 200,
      headers: objectHeaders(mimeType, metadata.contentLength),
    });
  }

  const object = await getFileObject(key);
  if (!object.success) {
    return object.notFound ? notFound() : storageFailure();
  }

  return new NextResponse(object.body as unknown as BodyInit, {
    status: 200,
    headers: objectHeaders(mimeType, object.contentLength),
  });
}

function storageFailure(): NextResponse {
  // Storage unavailable / misconfigured → controlled generic response.
  // NoSuchKey surfaces as 404; anything else is a 502 with NO provider,
  // bucket or credential detail.
  return NextResponse.json(
    { error: "خطا در ارائه فایل" },
    {
      status: 502,
      headers: { "Cache-Control": "no-store" },
    }
  );
}

function objectHeaders(mimeType: string, contentLength?: number): Headers {
  const headers = new Headers({
    "Content-Type": mimeType,
    // C-1 (cache policy): NO `immutable` and NO year-long TTL. Until a real
    // purge/revocation mechanism exists, access revocation must not depend on
    // a long-lived cache: mark/private/visibility changes must take effect
    // for subsequent requests quickly. 60s keeps ordinary repeat views cheap
    // while bounding stale-serve latency; `must-revalidate` forbids
    // off-path staleness after expiry.
    "Cache-Control": "public, max-age=60, must-revalidate",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  if (contentLength && contentLength > 0) {
    headers.set("Content-Length", String(contentLength));
  }
  return headers;
}

function notFound(): NextResponse {
  // Errors are NEVER cacheable: a 404 that is later fixed (record created,
  // unmark, visibility flip) must take effect on the next request, and the
  // post-persist probe must never read a cached failure.
  return NextResponse.json({ error: "فایل یافت نشد" }, {
    status: 404,
    headers: { "Cache-Control": "no-store" },
  });
}
