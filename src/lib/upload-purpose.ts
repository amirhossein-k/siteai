/**
 * Upload purpose ↔ storage namespace contract (single source of truth).
 *
 * Why PURPOSE, not MIME
 * ---------------------
 * `image/*` says nothing about who may read a file. A scanned bank receipt is
 * an image; a product photo is an image. Inferring "public" from the MIME type
 * (the previous `uploads/${category}` layout) is therefore unsafe by
 * construction: it publishes every image the moment the bucket policy allows
 * anonymous reads for the shared prefix.
 *
 * This module makes visibility EXPLICIT:
 *
 *   purpose            namespace              visibility  roles
 *   product-image      public/images/...      public      admin, supplier
 *   cms-image          public/cms/...         public      admin
 *   private-document   private/documents/...  private     admin, supplier
 *
 * Rules enforced here:
 *   - a missing/unknown purpose is a hard failure (never a silent default);
 *   - a purpose only accepts the storage categories it declares;
 *   - legacy `uploads/*` keys are classified `legacy` → PRIVATE, never public;
 *   - public asset validation requires the public namespace INSIDE the path,
 *     not merely a trusted hostname.
 *
 * Isomorphic (no Node-only imports, no mongoose) so route handlers, client
 * components, `src/lib/utils.ts` and unit tests can all share it.
 */

export type StorageRole = "customer" | "supplier" | "admin";

/** MIME-derived storage category — metadata only, never a visibility signal. */
export type StorageFileCategory = "image" | "video" | "document";

export const UPLOAD_PURPOSES = [
  "product-image",
  "cms-image",
  "private-document",
] as const;

export type UploadPurpose = (typeof UPLOAD_PURPOSES)[number];

export const STORAGE_NAMESPACES = [
  "public/images",
  "public/cms",
  "private/documents",
] as const;

export type StorageNamespace = (typeof STORAGE_NAMESPACES)[number];
export type StorageVisibility = "public" | "private";

/** Prefix of the pre-redesign layout. Read-only + private by default. */
export const LEGACY_STORAGE_PREFIX = "uploads/";

export const PUBLIC_NAMESPACE_PREFIXES = [
  "public/images/",
  "public/cms/",
] as const;

export const PRIVATE_NAMESPACE_PREFIXES = [
  "private/documents/",
] as const;

/** Every storage key shape the application knows about. */
export type StorageKeyClass = StorageNamespace | "legacy" | "unknown";

export interface UploadPurposeDefinition {
  purpose: UploadPurpose;
  namespace: StorageNamespace;
  visibility: StorageVisibility;
  /** Roles allowed to REQUEST this purpose (upload). */
  roles: readonly StorageRole[];
  /** Storage categories this purpose may carry. */
  categories: readonly StorageFileCategory[];
}

const DEFINITIONS: Record<UploadPurpose, UploadPurposeDefinition> = {
  "product-image": {
    purpose: "product-image",
    namespace: "public/images",
    visibility: "public",
    roles: ["admin", "supplier"],
    categories: ["image"],
  },
  "cms-image": {
    purpose: "cms-image",
    namespace: "public/cms",
    visibility: "public",
    // Homepage/CMS artwork is a storefront-wide asset: admin only.
    roles: ["admin"],
    categories: ["image"],
  },
  "private-document": {
    purpose: "private-document",
    namespace: "private/documents",
    visibility: "private",
    roles: ["admin", "supplier"],
    // A receipt scan is an image; invoices are PDFs; identity documents may be
    // either. Private retrieval is authorization-gated, so any allowed type is
    // acceptable here.
    categories: ["image", "document", "video"],
  },
};

// ─── Purpose failures ────────────────────────────────────
export type PurposeFailureReason =
  | "purpose_required"
  | "purpose_unknown"
  | "purpose_forbidden"
  | "purpose_not_supported";

const PURPOSE_MESSAGES: Record<PurposeFailureReason, string> = {
  purpose_required:
    "نوع کاربرد فایل (purpose) الزامی است و باید صریحاً ارسال شود.",
  purpose_unknown: "نوع کاربرد فایل (purpose) شناخته‌شده نیست.",
  purpose_forbidden: "شما مجاز به آپلود فایل با این کاربرد نیستید.",
  purpose_not_supported: "این نوع فایل برای کاربرد انتخاب‌شده مجاز نیست.",
};

export function purposeErrorMessage(reason: PurposeFailureReason): string {
  return PURPOSE_MESSAGES[reason];
}

/** Machine-readable code — stable contract for clients and logs. */
export function purposeErrorCode(reason: PurposeFailureReason): string {
  return `UPLOAD_${reason.toUpperCase()}`;
}

/** 400 for malformed/unsupported purpose, 403 for an unauthorized purpose. */
export function purposeFailureStatus(reason: PurposeFailureReason): number {
  return reason === "purpose_forbidden" ? 403 : 400;
}

export function isUploadPurpose(value: unknown): value is UploadPurpose {
  return (
    typeof value === "string" &&
    (UPLOAD_PURPOSES as readonly string[]).includes(value)
  );
}

export function getPurposeDefinition(
  purpose: UploadPurpose
): UploadPurposeDefinition {
  return DEFINITIONS[purpose];
}

export function canRoleUsePurpose(
  role: StorageRole | undefined | null,
  purpose: UploadPurpose
): boolean {
  if (!role) return false;
  return DEFINITIONS[purpose].roles.includes(role);
}

/** Parse a purpose WITHOUT any role check (role is enforced at the boundary). */
export function parseUploadPurpose(raw: unknown): UploadPurpose | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  return isUploadPurpose(value) ? value : null;
}

export type PurposeResolution =
  | { ok: true; definition: UploadPurposeDefinition }
  | { ok: false; reason: PurposeFailureReason };

/**
 * Full gate used by the upload API: the purpose must be present, known and
 * permitted for the caller's role. Anything else is a hard failure.
 */
export function resolveUploadPurpose(
  raw: unknown,
  role: StorageRole | undefined | null
): PurposeResolution {
  if (raw === undefined || raw === null) {
    return { ok: false, reason: "purpose_required" };
  }
  if (typeof raw !== "string") {
    return { ok: false, reason: "purpose_unknown" };
  }
  if (raw.trim() === "") {
    return { ok: false, reason: "purpose_required" };
  }
  const purpose = parseUploadPurpose(raw);
  if (!purpose) return { ok: false, reason: "purpose_unknown" };
  if (!canRoleUsePurpose(role, purpose)) {
    return { ok: false, reason: "purpose_forbidden" };
  }
  return { ok: true, definition: DEFINITIONS[purpose] };
}

export function purposeSupportsCategory(
  definition: UploadPurposeDefinition,
  category: StorageFileCategory
): boolean {
  return definition.categories.includes(category);
}

// ─── Key construction ────────────────────────────────────
const SAFE_RANDOM = /^[A-Za-z0-9-]{6,40}$/;
const SAFE_EXT = /^[a-z0-9]{1,10}$/;

function extensionFor(mimeType: string): string {
  const raw = (mimeType.split("/")[1] || "").toLowerCase();
  if (SAFE_EXT.test(raw)) return raw;
  return "bin";
}

function safeBaseName(originalName: string): string {
  const cleaned = originalName
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^\.+/, "_")
    .slice(0, 40);
  return cleaned || "file";
}

function dateSegments(date: Date): string {
  const iso = date.toISOString().slice(0, 10);
  return iso.replace(/-/g, "/");
}

export interface BuildStorageKeyParams {
  purpose: UploadPurpose;
  originalName: string;
  mimeType: string;
  /** Server-generated random id (crypto.randomUUID slice). */
  random: string;
  /** Injectable clock for deterministic tests. */
  date?: Date;
}

/**
 * Build the object key from the EXPLICIT purpose — the only place a namespace
 * is ever chosen. `public/images/YYYY/MM/DD/<random>-<name>.<ext>` etc.
 */
export function buildStorageKey(params: BuildStorageKeyParams): string {
  const { purpose, originalName, mimeType, random } = params;
  const definition = DEFINITIONS[purpose];
  const nonce = SAFE_RANDOM.test(random) ? random : "unavailable";
  const name = safeBaseName(originalName);
  const ext = extensionFor(mimeType);
  const date = dateSegments(params.date ?? new Date());
  return `${definition.namespace}/${date}/${nonce}-${name}.${ext}`;
}

// ─── Key classification ──────────────────────────────────
/**
 * Structural validation for an object key. Rejects traversal, absolute paths,
 * backslashes, empty segments and anything outside the generated charset.
 */
export function isSafeStorageKey(key: unknown): key is string {
  if (typeof key !== "string") return false;
  if (!key || key.length > 1024) return false;
  if (key.startsWith("/")) return false;
  if (key.includes("\\") || key.includes("//")) return false;
  const segments = key.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return false;
  return /^[A-Za-z0-9._~!$&'()*+,;=:@%/-]+$/.test(key);
}

/** Classify a key into its namespace (never guesses). */
export function classifyStorageKey(key: unknown): StorageKeyClass {
  if (!isSafeStorageKey(key)) return "unknown";
  for (const namespace of STORAGE_NAMESPACES) {
    if (key.startsWith(`${namespace}/`)) return namespace;
  }
  if (key.startsWith(LEGACY_STORAGE_PREFIX)) return "legacy";
  return "unknown";
}

export function isKnownStorageKey(key: unknown): boolean {
  return classifyStorageKey(key) !== "unknown";
}

/**
 * Visibility derived from the KEY (defence in depth for legacy records).
 * Legacy `uploads/*` and unknown keys are PRIVATE — never public.
 */
export function visibilityOfKey(
  key: unknown
): StorageVisibility | "legacy" | "unknown" {
  const cls = classifyStorageKey(key);
  if (cls === "public/images" || cls === "public/cms") return "public";
  if (cls === "private/documents") return "private";
  if (cls === "legacy") return "legacy";
  return "unknown";
}

export function isPublicStorageKey(key: unknown): boolean {
  return visibilityOfKey(key) === "public";
}

/** Keys this application may serve through its authenticated file endpoint. */
export function isPrivateServableKey(key: unknown): boolean {
  const cls = classifyStorageKey(key);
  return cls === "private/documents" || cls === "legacy";
}

/**
 * Build the app-internal authenticated delivery URL for a private-document key:
 * `/api/files/<segment>/<segment>...`. Each key segment is encoded separately
 * so the structural `/` separators stay intact while reserved characters in a
 * segment are escaped. Returns null for anything other than a safe
 * `private/documents/*` key (including a literal `%`, which the delivery
 * route's single-decode guard rejects), so callers fail closed.
 */
export function buildPrivateFileDeliveryUrl(key: unknown): string | null {
  if (!isSafeStorageKey(key) || classifyStorageKey(key) !== "private/documents") {
    return null;
  }
  if (key.includes("%")) return null;
  const encodedKey = key.split("/").map(encodeURIComponent).join("/");
  return `/api/files/${encodedKey}`;
}

/**
 * Authoritative validation/classification for ALREADY-DECODED path segments.
 *
 * Next.js route matching percent-decodes each catch-all segment exactly once
 * with `decodeURIComponent` before the route handler receives `params`
 * (next/dist/shared/lib/router/utils/route-matcher.js). GET/HEAD therefore
 * must NOT decode again: a second pass would let double-encoded input address
 * a different key/namespace than DELETE/PATCH (which decode the delivery URL
 * exactly once). Any `%` still present is ambiguous/double-encoded input and
 * is rejected fail-closed together with traversal, empty segments, smuggled
 * separators, NULs, unknown/public namespaces and unsafe keys.
 *
 * Shared by GET/HEAD route params and by the single-pass URL decoder below so
 * every private file surface applies the same namespace set (`private/documents`
 * plus legacy `uploads/*`, never public) and the same structural rules.
 */
export function validateDecodedStorageKeySegments(
  segments: readonly unknown[] | undefined
): string[] | null {
  if (!segments || segments.length === 0) return null;

  const decoded: string[] = [];
  for (const part of segments) {
    if (typeof part !== "string") return null;
    if (!part || part === "." || part === "..") return null;
    if (
      part.includes("/") ||
      part.includes("\\") ||
      part.includes("\0") ||
      part.includes("%")
    ) {
      return null;
    }
    decoded.push(part);
  }

  return decoded;
}

export function validatePrivateStorageKeySegments(
  segments: readonly unknown[] | undefined
): string | null {
  const decoded = validateDecodedStorageKeySegments(segments);
  if (!decoded) return null;

  const key = decoded.join("/");
  if (!isSafeStorageKey(key)) return null;
  if (!isPrivateServableKey(key)) return null;
  return key;
}

/**
 * Single-pass decode + structural validation for raw URL path segments.
 * Used for `/api/files/<encoded-key>` delivery URLs extracted from DELETE/PATCH
 * request bodies (no framework decoding has happened there). Each segment is
 * decoded exactly once, then the same validator used by GET/HEAD decides the
 * key, so GET/HEAD/DELETE/PATCH agree on decoding and classification.
 * Public and unknown namespaces are never accepted here.
 */
export function decodePrivateStorageKeySegments(
  segments: readonly string[] | undefined
): string | null {
  if (!segments || segments.length === 0) return null;

  const decoded: string[] = [];
  for (const raw of segments) {
    if (typeof raw !== "string") return null;
    let part: string;
    try {
      part = decodeURIComponent(raw);
    } catch {
      return null; // malformed escape
    }
    decoded.push(part);
  }

  return validatePrivateStorageKeySegments(decoded);
}

/**
 * Decode the app-internal private delivery URL (`/api/files/<encoded-key>`)
 * back to exactly one private storage key: `private/documents/*` or legacy
 * `uploads/*` — the same namespace set GET/HEAD serve (new private uploads
 * still produce `private/documents/*` URLs via buildPrivateFileDeliveryUrl).
 * Only the exact relative path is accepted: no origin, query, hash, similar
 * prefix or public namespace. Each segment is decoded exactly once by the same
 * helper used by the delivery route.
 */
export function decodePrivateFileDeliveryUrl(url: unknown): string | null {
  if (typeof url !== "string") return null;
  const prefix = "/api/files/";
  if (!url.startsWith(prefix)) return null;
  if (url.includes("?") || url.includes("#")) return null;
  const rest = url.slice(prefix.length);
  if (!rest) return null;
  return decodePrivateStorageKeySegments(rest.split("/"));
}

// ─── URL path validation ─────────────────────────────────

/** The only static app images accepted as public asset references. */
export const PUBLIC_STATIC_ASSETS = [
  "/icon-192.png",
  "/icon-512.png",
  "/og-image.png",
] as const;

/**
 * READ-ONLY legacy host→bucket pairs.
 *
 * A legacy bucket is NEVER accepted as a generic bucket: it is only valid
 * together with its own legacy hostname, and only for READ/DISPLAY validation
 * of records stored before the endpoint migration. It is never used to build
 * a new URL, to upload, or as a probe target.
 *
 * ⚠️ The ACTIVE hostname is deliberately NOT listed here. It is resolved from
 * `LIARA_ENDPOINT` (server) / `NEXT_PUBLIC_LIARA_ENDPOINT` (client) at runtime,
 * so rotating the endpoint cannot leave the previous hostname trusted merely
 * because it survived in a static allowlist.
 */
export const LEGACY_HOST_BUCKETS: Readonly<Record<string, string>> = {
  "c589564.parspack.net": "c589564",
};

/** Legacy hostnames — derived from the pair table, never duplicated. */
export const LEGACY_STORAGE_HOSTS: readonly string[] =
  Object.keys(LEGACY_HOST_BUCKETS);

/** True when `hostname` + `bucket` is the exact legacy read-compat pair. */
export function isLegacyReadPair(
  hostname: string | undefined,
  bucket: string | undefined
): boolean {
  if (!hostname || !bucket) return false;
  if (!Object.prototype.hasOwnProperty.call(LEGACY_HOST_BUCKETS, hostname)) {
    return false;
  }
  return LEGACY_HOST_BUCKETS[hostname] === bucket;
}

export interface PublicAssetReferenceOptions {
  /** @deprecated Retained for call compatibility; trusted values come from env. */
  bucket?: string;
}

export interface PublicAssetUrlOptions extends PublicAssetReferenceOptions {
  /** @deprecated Retained for call compatibility; trusted values come from env. */
  appHostname?: string;
  /** @deprecated Retained for call compatibility; trusted values come from env. */
  storageHostname?: string;
}

interface TrustedAssetConfiguration {
  bucket?: string;
  appHostname?: string;
  storageHostname?: string;
}

function hostnameFromUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:"
      ? parsed.hostname
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve configuration in the current realm. Options supplied by callers are
 * deliberately never consulted: request-controlled values must not be able to
 * turn an arbitrary bucket or host into a trusted public asset location.
 */
function trustedAssetConfiguration(): TrustedAssetConfiguration {
  const appHostname = hostnameFromUrl(process.env.NEXT_PUBLIC_APP_URL);

  if (typeof window !== "undefined") {
    return {
      // Client realm: ONLY the public bucket variable is consulted. The
      // server-only LIARA_BUCKET_NAME is never used as a fallback.
      bucket: process.env.NEXT_PUBLIC_LIARA_BUCKET_NAME || undefined,
      appHostname,
      // The ACTIVE hostname is never hard-coded. In a real browser bundle the
      // server-only LIARA_ENDPOINT is not inlined, so the deployment publishes
      // its public mirror via NEXT_PUBLIC_LIARA_ENDPOINT. The LIARA_ENDPOINT
      // fallback keeps Node/SSR-style realms (and tests) consistent with the
      // server resolver; in a browser without either value the guard fails
      // CLOSED for absolute ACTIVE storage URLs (legacy read-compat pairs and
      // approved relative paths are unaffected).
      storageHostname:
        hostnameFromUrl(process.env.NEXT_PUBLIC_LIARA_ENDPOINT) ??
        hostnameFromUrl(process.env.LIARA_ENDPOINT),
    };
  }

  const bucket = process.env.LIARA_BUCKET_NAME || undefined;
  const publicBucket = process.env.NEXT_PUBLIC_LIARA_BUCKET_NAME || undefined;
  return {
    bucket: bucket && (!publicBucket || publicBucket === bucket) ? bucket : undefined,
    appHostname,
    storageHostname: hostnameFromUrl(process.env.LIARA_ENDPOINT),
  };
}

function decodedPathSegments(pathname: string): string[] | null {
  const rawSegments = pathname.split("/").filter((s) => s.length > 0);
  const decoded: string[] = [];

  for (const raw of rawSegments) {
    let segment = raw;
    try {
      // Decode twice: a double-encoded traversal must not survive one pass.
      segment = decodeURIComponent(segment);
      segment = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      segment.includes("/") ||
      segment.includes("\\") ||
      segment.includes("\0")
    ) {
      return null;
    }
    decoded.push(segment);
  }

  return decoded;
}

/**
 * Same-origin (app-relative) image path. Only public storage namespaces and
 * three explicitly consumed static files are accepted; there is no catch-all.
 */
export function isPublicAppPath(pathname: string): boolean {
  const pathOnly = pathname.split(/[?#]/, 1)[0];
  if (PUBLIC_STATIC_ASSETS.includes(pathOnly as (typeof PUBLIC_STATIC_ASSETS)[number])) {
    return true;
  }

  const segments = decodedPathSegments(pathOnly);
  if (!segments || segments.length < 3) return false;
  const [first, second] = segments;
  return first === "public" && (second === "images" || second === "cms");
}

/**
 * Remote object path must be `/<trusted bucket>/public/(images|cms)/<...>`.
 * A missing bucket is a hard failure, including in browser render guards.
 *
 * The bucket parameter was removed: it was genuinely dead (no caller ever
 * passed it) and a caller-supplied bucket must never be able to widen this
 * check — the trusted bucket is resolved from the environment here, which is
 * also how the upload probe consumes this helper.
 */
export function isPublicStoragePath(pathname: string): boolean {
  const bucket = trustedAssetConfiguration().bucket;
  if (!bucket) return false;
  const segments = decodedPathSegments(pathname.split(/[?#]/, 1)[0]);
  if (!segments || segments.length < 4) return false;
  const [actualBucket, second, third] = segments;
  if (actualBucket !== bucket) return false;
  if (second !== "public") return false;
  return third === "images" || third === "cms";
}

/** True only for a path that points at private or legacy storage. */
export function isPrivateStoragePath(pathname: string): boolean {
  const segments = decodedPathSegments(pathname.split(/[?#]/, 1)[0]);
  if (!segments || segments.length < 2) return false;
  return segments[0] === "private" || segments[0] === "uploads";
}

/**
 * Extract the storage key from a persisted storage-host URL — the display-time
 * counterpart of `getKeyFromUrl` (isomorphic; no AWS imports).
 *
 * Accepts ONLY known hosts (the ACTIVE host from the endpoint env with the
 * ACTIVE bucket, or the exact legacy read-compat pair) AND a public namespace
 * (`public/images/*`, `public/cms/*`). Private and legacy `uploads/*` objects
 * return `null` — they must never be remapped to the app delivery routes.
 * Returns the key (e.g. `public/images/2025/01/02/abc-x.png`) or `null`.
 */
export function publicKeyFromStorageUrl(url: string | undefined | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    // Credentials never make a URL trusted: reject before host classification.
    if (parsed.username !== "" || parsed.password !== "") {
      return null;
    }

    const configuration = trustedAssetConfiguration();
    const isLegacyHost = Object.prototype.hasOwnProperty.call(
      LEGACY_HOST_BUCKETS,
      parsed.hostname
    );
    const isActiveHost =
      Boolean(configuration.storageHostname) &&
      parsed.hostname === configuration.storageHostname;
    if (!isLegacyHost && !isActiveHost) return null;

    const segments = decodedPathSegments(parsed.pathname.split(/[?#]/, 1)[0]);
    if (!segments || segments.length < 4) return null;
    const [segBucket, second, third, ...rest] = segments;
    if (second !== "public") return null;
    if (third !== "images" && third !== "cms") return null;

    if (isLegacyHost) {
      if (!isLegacyReadPair(parsed.hostname, segBucket)) return null;
    } else if (!configuration.bucket || segBucket !== configuration.bucket) {
      return null;
    }

    const key = `public/${third}/${rest.join("/")}`;
    if (!isSafeStorageKey(key)) return null;
    return key;
  } catch {
    return null;
  }
}

/**
 * READ/DISPLAY validator — the public-image reference contract for RENDERING
 * (`isAllowedImageSrc` delegates here). Absolute storage URLs require a known
 * storage host — the ACTIVE host resolved from the endpoint env, or the fixed
 * legacy host in its exact legacy pairing (read compatibility for records
 * stored before the endpoint migration) — plus the exact trusted bucket and a
 * public namespace. An app URL is not storage: its pathname follows the same
 * app-relative allowlist instead.
 *
 * Code that PERSISTS an image reference must use `isPublicAssetUrl` (the
 * WRITE validator), which additionally rejects the legacy pair.
 */
export function isPublicAssetReference(
  reference: string | undefined | null,
  _options: PublicAssetUrlOptions = {}
): boolean {
  if (!reference || reference.startsWith("//")) return false;
  if (reference.startsWith("/")) return isPublicAppPath(reference);

  try {
    const parsed = new URL(reference);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }
    // Userinfo makes the origin ambiguous: credentials are never accepted in
    // READ or WRITE public-asset references.
    if (parsed.username !== "" || parsed.password !== "") {
      return false;
    }

    const configuration = trustedAssetConfiguration();
    // Host classification is fully dynamic: the ACTIVE hostname comes ONLY
    // from the configured endpoint (LIARA_ENDPOINT on the server;
    // NEXT_PUBLIC_LIARA_ENDPOINT in the browser) and the LEGACY hostname only
    // from the read-only pair table above. There is deliberately NO static
    // active-host allowlist, so rotating the endpoint immediately un-trusts
    // the previous hostname.
    const isLegacyHost = Object.prototype.hasOwnProperty.call(
      LEGACY_HOST_BUCKETS,
      parsed.hostname
    );
    const isActiveHost =
      Boolean(configuration.storageHostname) &&
      parsed.hostname === configuration.storageHostname;
    if (isLegacyHost || isActiveHost) {
      const segments = decodedPathSegments(
        parsed.pathname.split(/[?#]/, 1)[0]
      );
      if (!segments || segments.length < 4) return false;
      const [segBucket, second, third] = segments;
      if (second !== "public") return false;
      if (third !== "images" && third !== "cms") return false;

      if (isLegacyHost) {
        // A host with a fixed legacy pairing accepts ONLY that exact pair:
        // legacy host + legacy bucket. A legacy host never accepts the active
        // bucket, and the active bucket is never accepted on a legacy host.
        return isLegacyReadPair(parsed.hostname, segBucket);
      }

      // The ACTIVE endpoint host uses the active bucket as its authoritative
      // reference. This branch is absolute-URL validation only — it is
      // unreachable from upload (key-based), the probe and new URL
      // generation, which all use the active endpoint/bucket directly.
      return Boolean(configuration.bucket) && segBucket === configuration.bucket;
    }

    return (
      Boolean(configuration.appHostname) &&
      parsed.hostname === configuration.appHostname &&
      isPublicAppPath(parsed.pathname)
    );
  } catch {
    return false;
  }
}

/**
 * WRITE/PERSISTENCE validator — the gate for every value saved into the
 * database (product images, variant images, CMS fields, import flows).
 *
 * Difference from the READ validator (`isPublicAssetReference`):
 *   - the legacy host+bucket pair is REJECTED. That pair exists only so
 *     already-stored historical records keep rendering; it is never accepted
 *     for new persistence, upload, probe or URL generation;
 *   - mixed pairs (legacy host + active bucket, active host + legacy bucket),
 *     unknown hosts, private/legacy namespaces and unapproved paths fail
 *     exactly as in the READ validator;
 *   - approved relative public paths (`/public/images/...`, `/public/cms/...`)
 *     and the approved static assets stay valid — they are same-origin app
 *     references, not legacy storage URLs.
 *
 * Caller contract: rendering code uses `isAllowedImageSrc` (which delegates
 * to `isPublicAssetReference`); code that SAVES an image reference uses this
 * function or `filterPublicImageUrls`, which is built on it. The optional
 * options argument is retained for call compatibility only and is NEVER
 * consulted — trusted configuration always comes from the environment.
 */
export function isPublicAssetUrl(
  url: string | undefined | null,
  options: PublicAssetUrlOptions = {}
): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      Object.prototype.hasOwnProperty.call(LEGACY_HOST_BUCKETS, parsed.hostname)
    ) {
      // The legacy pair is read-only: never valid for persistence.
      return false;
    }
  } catch {
    // Relative reference (or malformed) — classified by the shared policy.
  }
  return isPublicAssetReference(url, options);
}

/**
 * Persistence filter for PUBLIC image fields (built on the WRITE validator).
 * Private (`private/documents/*`), legacy `uploads/*` paths AND the legacy
 * host+bucket pair are dropped instead of being persisted into Product/CMS
 * media — only WRITE-valid references survive.
 */
export function filterPublicImageUrls(
  value: unknown,
  options: PublicAssetUrlOptions = {}
): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter(
    (item): item is string =>
      typeof item === "string" && isPublicAssetUrl(item, options)
  );
}
