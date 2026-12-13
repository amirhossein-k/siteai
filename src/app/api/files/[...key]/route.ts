import { NextRequest, NextResponse } from "next/server";
import { requireRoleOrError } from "@/lib/auth-utils";
import { dbConnect } from "@/lib/dbConnect";
import File from "@/models/File";
import { canReadFile } from "@/lib/file-access";
import {
  isPrivateServableKey,
  isSafeStorageKey,
  type StorageRole,
} from "@/lib/upload-purpose";
import {
  ALLOWED_DOCUMENT_TYPES,
  ALLOWED_IMAGE_TYPES,
  ALLOWED_VIDEO_TYPES,
  getFileObject,
  headFileObject,
} from "@/lib/upload";

/**
 * GET / HEAD /api/files/<key...>
 *
 * Authenticated retrieval for PRIVATE objects (`private/documents/*`) and
 * legacy `uploads/*` objects (which stay private). Public namespaces are
 * deliberately NOT served here: they are delivered by the app-public routes,
 * so this endpoint can never become a general-purpose proxy or a publicization
 * path for someone else's file.
 *
 * Authorization (src/lib/file-access.ts — the authenticated server-side actor
 * plus the PERSISTED File record only; nothing from the body/query is trusted):
 *   - admin                       → any private/legacy object
 *   - supplier                    → only objects they uploaded
 *   - customer / unauthenticated  → denied
 *
 * Denial contract
 * ---------------
 *   - no session → 401 (the established login-prompt contract);
 *   - EVERY authenticated denial (not owner, customer, missing record,
 *     tombstoned record, malformed/traversal key, wrong namespace) is the SAME
 *     404 body, so the endpoint is not a file-existence oracle. No consumer in
 *     the repository reads `FILE_READ_DENIED` / the ownership message (checked
 *     by grep), so the uniform answer breaks nothing.
 *
 * Hardening:
 *   - one-time decode; `.`/`..`, smuggled separators, NULs, malformed escapes
 *     and double-encoded segments are rejected before any DB or storage call;
 *   - the key must classify as a private namespace — arbitrary object retrieval
 *     is impossible;
 *   - responses are `private, no-store` with `nosniff`, `no-referrer` and
 *     `Vary: Cookie, Authorization`;
 *   - MIME is chosen ONLY from the explicit allowlist; unknown types degrade to
 *     `application/octet-stream` as an attachment;
 *   - file names are sanitized and served as an RFC 5987 `filename*` with an
 *     ASCII fallback (no header injection, no non-ASCII header value);
 *   - HEAD answers from storage METADATA (`HeadObject`) — it never downloads
 *     the object body; Range is intentionally NOT implemented in this phase;
 *   - bytes are streamed with the SERVER credentials only: no redirect to the
 *     provider, no signed URL, no bucket/credential/provider detail in any
 *     response;
 *   - GET is read-only: no DB mutation, no tombstone change, no storage delete.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const AUTHENTICATED_ROLES = ["admin", "supplier", "customer"] as const;

const INLINE_TYPES = new Set<string>([...ALLOWED_IMAGE_TYPES, "application/pdf"]);

const SERVABLE_TYPES = new Set<string>([
  ...ALLOWED_IMAGE_TYPES,
  ...ALLOWED_DOCUMENT_TYPES,
  ...ALLOWED_VIDEO_TYPES,
]);

const FALLBACK_CONTENT_TYPE = "application/octet-stream";
const NOT_FOUND_MESSAGE = "فایل یافت نشد";
const READ_ERROR_MESSAGE = "خطا در خواندن فایل";

/** Uniform authenticated denial (never reveals whether the key exists). */
function denial(status: 401 | 404 = 404): NextResponse {
  return NextResponse.json(
    { error: NOT_FOUND_MESSAGE },
    { status, headers: { "Cache-Control": "no-store" } }
  );
}

/** Generic storage failure — no provider name, bucket, key or raw error. */
function storageFailure(): NextResponse {
  return NextResponse.json(
    { error: READ_ERROR_MESSAGE },
    { status: 502, headers: { "Cache-Control": "no-store" } }
  );
}

/** HEAD responses must carry headers only, never the error body. */
function bodyless(response: NextResponse): NextResponse {
  const headers = new Headers(response.headers);
  headers.delete("Content-Length");
  return new NextResponse(null, { status: response.status, headers });
}

/**
 * Single-pass decode + structural validation.
 * Returns null for anything that is not a well-formed private/legacy key, so
 * every malformed shape shares the same denial instead of a distinct 400.
 */
function decodePrivateKey(segments: string[] | undefined): string | null {
  if (!segments || segments.length === 0) return null;

  const decoded: string[] = [];
  for (const raw of segments) {
    let part: string;
    try {
      part = decodeURIComponent(raw);
    } catch {
      return null; // malformed escape
    }
    if (!part || part === "." || part === "..") return null;
    if (part.includes("/") || part.includes("\\") || part.includes("\0")) {
      return null; // separator smuggled inside one segment
    }
    if (part.includes("%")) return null; // survived one decode → double encoding
    decoded.push(part);
  }

  const key = decoded.join("/");
  if (!isSafeStorageKey(key)) return null;
  // Public and unknown namespaces are structurally unreachable from here.
  if (!isPrivateServableKey(key)) return null;
  return key;
}

function safeFileName(name: unknown): string {
  const raw = typeof name === "string" && name.trim() !== "" ? name : "file";
  return raw.slice(0, 120) || "file";
}

/**
 * RFC 5987 Content-Disposition: an ASCII `filename` fallback plus the UTF-8
 * `filename*` form, so Persian names survive without an invalid header value.
 */
function contentDisposition(
  type: "inline" | "attachment",
  name: unknown
): string {
  const base = safeFileName(name);
  const ascii =
    base.replace(/[^\x20-\x7E]/g, "_").replace(/["\/\r\n]/g, "_") || "file";
  const encoded = encodeURIComponent(base).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** MIME comes from the explicit allowlist ONLY; anything else is binary. */
function servableContentType(
  recordMime: unknown,
  storageMime: unknown
): string {
  for (const candidate of [recordMime, storageMime]) {
    if (typeof candidate === "string" && SERVABLE_TYPES.has(candidate)) {
      return candidate;
    }
  }
  return FALLBACK_CONTENT_TYPE;
}

function fileHeaders(params: {
  contentType: string;
  name: unknown;
  contentLength?: number;
}): Headers {
  const headers = new Headers({
    "Content-Type": params.contentType,
    "Content-Disposition": contentDisposition(
      INLINE_TYPES.has(params.contentType) ? "inline" : "attachment",
      params.name
    ),
    "Cache-Control": "private, no-store, max-age=0",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    Vary: "Cookie, Authorization",
  });
  if (params.contentLength && params.contentLength > 0) {
    headers.set("Content-Length", String(params.contentLength));
  }
  return headers;
}

interface AuthorizedRecord {
  key: string;
  name?: string;
  mimeType?: string;
}

interface StoredFileRecord {
  key: string;
  name?: string;
  mimeType?: string;
  uploadedBy?: unknown;
  product?: unknown;
}

type LoadOutcome =
  | { ok: true; record: AuthorizedRecord }
  | { ok: false; response: NextResponse };

async function loadAuthorizedKey(
  req: NextRequest,
  segments: string[] | undefined
): Promise<LoadOutcome> {
  const { token, error } = await requireRoleOrError(req, [
    ...AUTHENTICATED_ROLES,
  ]);
  if (error || !token) {
    // Unauthenticated keeps the established 401 (login prompt). A role outside
    // the authenticated set is denied without any file-existence signal.
    return { ok: false, response: error ?? denial(401) };
  }

  const key = decodePrivateKey(segments);
  if (!key) return { ok: false, response: denial() };

  await dbConnect();
  // F-2: a Marked record (reversible tombstone) is NEVER served, even to its
  // owner/admin — deletion intent takes precedence. `deleteMarkedAt: null`
  // matches both "missing" and "null" in MongoDB, so the filter is race-safe
  // within a single query.
  const stored = (await File.findOne({
    key,
    deleteMarkedAt: null,
  }).lean()) as StoredFileRecord | null;

  if (!stored) return { ok: false, response: denial() };

  const decision = canReadFile(
    { id: token.id, role: token.role as StorageRole },
    {
      key: stored.key,
      uploadedBy: stored.uploadedBy ? String(stored.uploadedBy) : null,
      product: stored.product ?? null,
    }
  );
  // Uniform denial: ownership, role and existence are indistinguishable.
  if (!decision.allowed) return { ok: false, response: denial() };

  return {
    ok: true,
    record: { key, name: stored.name, mimeType: stored.mimeType },
  };
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ key?: string[] }> }
) {
  try {
    const { key: segments } = await context.params;
    const loaded = await loadAuthorizedKey(req, segments);
    if (!loaded.ok) return loaded.response;

    const object = await getFileObject(loaded.record.key);
    if (!object.success) {
      return object.notFound ? denial() : storageFailure();
    }

    const contentType = servableContentType(
      loaded.record.mimeType,
      object.contentType
    );

    return new NextResponse(object.body as unknown as BodyInit, {
      status: 200,
      headers: fileHeaders({
        contentType,
        name: loaded.record.name,
        contentLength: object.contentLength,
      }),
    });
  } catch (error) {
    console.error("[Files API] Error:", error);
    return NextResponse.json(
      { error: READ_ERROR_MESSAGE },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}

export async function HEAD(
  req: NextRequest,
  context: { params: Promise<{ key?: string[] }> }
) {
  try {
    const { key: segments } = await context.params;
    const loaded = await loadAuthorizedKey(req, segments);
    if (!loaded.ok) return bodyless(loaded.response);

    // Metadata only: HEAD never downloads the object body.
    const metadata = await headFileObject(loaded.record.key);
    if (!metadata.success) {
      return bodyless(metadata.notFound ? denial() : storageFailure());
    }

    const contentType = servableContentType(
      loaded.record.mimeType,
      metadata.contentType
    );

    return new NextResponse(null, {
      status: 200,
      headers: fileHeaders({
        contentType,
        name: loaded.record.name,
        contentLength: metadata.contentLength,
      }),
    });
  } catch (error) {
    console.error("[Files API] Error:", error);
    return bodyless(
      NextResponse.json(
        { error: READ_ERROR_MESSAGE },
        { status: 500, headers: { "Cache-Control": "no-store" } }
      )
    );
  }
}
