/**
 * Unified File Upload Service
 *
 * Strict public/private separation
 * --------------------------------
 * The storage namespace comes from an EXPLICIT, validated upload purpose
 * (`src/lib/upload-purpose.ts`) — never from the MIME type:
 *
 *   product-image    → public/images/...       (admin, supplier)
 *   cms-image        → public/cms/...          (admin only)
 *   private-document → private/documents/...   (admin, supplier)
 *
 * Legacy `uploads/*` objects stay private and are never written.
 *
 * Read contract
 * -------------
 * A successful `PutObject` proves the WRITE, not the READ. PUBLIC uploads
 * return the app public-delivery URL (the route proves anonymous readability
 * with ONE bounded GET after the File record exists); a PRIVATE object is
 * never probed and returns only the app-internal authenticated delivery URL
 * `/api/files/<encoded-key>` — never the provider URL — so a private upload
 * succeeds even when anonymous GET answers `403 AccessDenied` (a private
 * bucket must never block storing a receipt).
 *
 * No ACL is set, no bucket policy is changed, no signed URL is generated, and
 * nothing here moves or copies legacy objects.
 */

import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
} from "@aws-sdk/client-s3";
import {
  DEFAULT_PUBLIC_VERIFY_TIMEOUT_MS,
  buildAppPublicImageUrl,
  buildPublicObjectUrl,
  isTrustedAppDeliveryUrl,
  publicAccessErrorCode,
  publicAccessErrorMessage,
  uploadFailureStatus,
  validateAppPublicOrigin,
  verifyPublicDeliveryAccess,
  type UploadFailureReason,
} from "./upload-public-access";
import {
  buildPrivateFileDeliveryUrl,
  buildStorageKey,
  getPurposeDefinition,
  isKnownStorageKey,
  parseUploadPurpose,
  purposeErrorCode,
  purposeErrorMessage,
  purposeSupportsCategory,
  type StorageFileCategory,
  type StorageNamespace,
  type StorageVisibility,
  type UploadPurpose,
} from "./upload-purpose";
import { parseUploadVerificationSetting } from "./upload-verify-flag";
import {
  ALLOWED_IMAGE_MIME_TYPES,
  MAX_IMAGE_BYTES,
} from "./public-image-validation";

// ─── Allowed MIME types ─────────────────────────────────
export const ALLOWED_IMAGE_TYPES = ALLOWED_IMAGE_MIME_TYPES;

export const ALLOWED_VIDEO_TYPES = [
  "video/mp4",
  "video/webm",
  "video/ogg",
] as const;

export const ALLOWED_DOCUMENT_TYPES = [
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
] as const;

export const ALLOWED_TYPES = [
  ...ALLOWED_IMAGE_TYPES,
  ...ALLOWED_VIDEO_TYPES,
  ...ALLOWED_DOCUMENT_TYPES,
] as const;

export type AllowedMimeType = (typeof ALLOWED_TYPES)[number];

// ─── File size limits ────────────────────────────────────
export const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50 MB
export const MAX_IMAGE_SIZE = MAX_IMAGE_BYTES; // 10 MiB, shared with the public-image verifier
export const MAX_VIDEO_SIZE = 50 * 1024 * 1024; // 50 MB
export const MAX_DOCUMENT_SIZE = 20 * 1024 * 1024; // 20 MB

function getMaxSizeForType(mimeType: string): number {
  if (mimeType.startsWith("image/")) return MAX_IMAGE_SIZE;
  if (mimeType.startsWith("video/")) return MAX_VIDEO_SIZE;
  return MAX_DOCUMENT_SIZE;
}

// ─── Category helpers ────────────────────────────────────
/** MIME-derived metadata category. NEVER a visibility signal. */
export type FileCategory = StorageFileCategory;

export function getFileCategory(mimeType: string): FileCategory {
  if (mimeType.startsWith("image/")) return "image";
  if (mimeType.startsWith("video/")) return "video";
  return "document";
}

// ─── S3 Client ───────────────────────────────────────────
let s3ClientInstance: S3Client | null = null;

function getS3Client(): S3Client | null {
  const endpoint = process.env.LIARA_ENDPOINT;
  const accessKey = process.env.LIARA_ACCESS_KEY;
  const secretKey = process.env.LIARA_SECRET_KEY;

  if (!endpoint || !accessKey || !secretKey) {
    console.warn("[Upload] Liara S3 credentials not configured");
    return null;
  }

  if (!s3ClientInstance) {
    s3ClientInstance = new S3Client({
      region: process.env.LIARA_REGION || "us-west-2",
      endpoint,
      forcePathStyle: true,
      credentials: {
        accessKeyId: accessKey,
        secretAccessKey: secretKey,
      },
    });
  }

  return s3ClientInstance;
}

function getBucketName(): string {
  return process.env.LIARA_BUCKET_NAME || "";
}

// ─── Public-readability helpers ─────────────────────────
/**
 * F-A3: explicit boolean parsing for UPLOAD_PUBLIC_VERIFY. Unset/empty →
 * enabled (safe default); "1"/"true" → enabled; "0"/"false" → disabled
 * (escape hatch, local/test only); ANY other value → hard error (fail-closed
 * — an unknown string must never silently decide a security-relevant
 * behavior). Production additionally fail-fasts at startup
 * (src/lib/constants.ts).
 */
function getPublicVerificationMode(): "enabled" | "disabled" {
  const setting = parseUploadVerificationSetting(process.env.UPLOAD_PUBLIC_VERIFY);
  if (setting === "invalid") {
    // L-3: operator-facing internal message names the flag, the problem and
    // the offending VALUE (UPLOAD_PUBLIC_VERIFY is a non-secret boolean flag).
    // The HTTP response never carries this message/value (generic 500).
    throw new Error(
      `UPLOAD_PUBLIC_VERIFY has an invalid value (${JSON.stringify(
        process.env.UPLOAD_PUBLIC_VERIFY
      )}) — allowed: unset, 1, true, 0, false. Refusing to decide the readability probe silently.`
    );
  }
  return setting === "enabled" ? "enabled" : "disabled";
}

function isPublicVerificationEnabled(): boolean {
  return getPublicVerificationMode() === "enabled";
}

/**
 * B5: validate the public-upload verification configuration BEFORE any
 * storage write or File record persistence. Invalid UPLOAD_PUBLIC_VERIFY
 * values fail closed by throwing (generic 500 at the route, clear operator
 * log); an invalid/missing app origin becomes the existing rejectedUpload
 * "invalid_endpoint" contract, without creating an object first.
 */
function validatePublicUploadConfigurationBeforeWrite(): UploadResult | null {
  getPublicVerificationMode();
  if (!validateAppPublicOrigin(process.env.NEXT_PUBLIC_APP_URL).ok) {
    return rejectedUpload("invalid_endpoint");
  }
  return null;
}

function resolveVerifyTimeout(options?: UploadOptions): number {
  if (options?.verifyTimeoutMs && options.verifyTimeoutMs > 0) {
    return options.verifyTimeoutMs;
  }
  const configured = Number(process.env.UPLOAD_PUBLIC_VERIFY_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_PUBLIC_VERIFY_TIMEOUT_MS;
}

/** Result of the post-persistence public readability probe (F-1 contract). */
export interface PublicReadCheckResult {
  ok: boolean;
  reason?: UploadFailureReason;
  status?: number;
}

/**
 * Anonymous readability probe for a JUST-PERSISTED public upload (F-1).
 *
 * MUST be called only AFTER the File record exists in MongoDB — the app
 * delivery route answers 404 for a key without a public record, so probing
 * earlier would reject every healthy upload (the audited F-1 defect).
 *
 * Proves readability exactly as a browser will see it: one anonymous ranged
 * GET against the app delivery URL itself, credentials omitted, bounded by
 * timeout. The `UPLOAD_PUBLIC_VERIFY=0` escape hatch remains honored here
 * (route-level, not for production).
 */
export async function verifyPublicUploadReadable(
  url: string,
  options?: { fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>; verifyTimeoutMs?: number }
): Promise<PublicReadCheckResult> {
  const appUrl = process.env.NEXT_PUBLIC_APP_URL;
  if (!isTrustedAppDeliveryUrl(url, appUrl)) {
    return { ok: false, reason: "untrusted_host" };
  }

  if (!isPublicVerificationEnabled()) return { ok: true };

  const check = await verifyPublicDeliveryAccess(url, {
    appUrl: appUrl as string,
    timeoutMs: resolveVerifyTimeout(options),
    fetchImpl: options?.fetchImpl,
  });
  if (check.ok) return { ok: true };
  return { ok: false, reason: check.reason, status: check.status };
}

/**
 * Best-effort removal of an object whose contract check failed.
 * Only called AFTER the authenticated PUT resolved, so ownership and
 * completion are known. Never throws: a failed cleanup is reported instead of
 * masking the upload failure.
 */
async function discardObject(
  s3: S3Client,
  bucket: string,
  key: string
): Promise<boolean> {
  try {
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch (error) {
    console.error(
      "[Upload] Orphan cleanup failed after rejection:",
      error instanceof Error ? error.message : "unknown error"
    );
    return false;
  }
}

/**
 * Remove the exact object of a just-completed upload when the route rejects
 * an otherwise-successful result (pre-persist contract check). Reuses the
 * SAME discardObject single exact-key DeleteObjectCommand; never list/prefix/
 * bulk. Unknown or malformed keys are refused so an invalid result can never
 * target an arbitrary object. The key must come from uploadFile's trusted
 * result — never from a user-supplied URL.
 */
export async function cleanupUploadedObject(key: unknown): Promise<boolean> {
  if (typeof key !== "string" || !isKnownStorageKey(key)) return false;
  const s3 = getS3Client();
  if (!s3) return false;
  const bucket = getBucketName();
  if (!bucket) return false;
  return discardObject(s3, bucket, key);
}

function rejectedUpload(
  reason: UploadFailureReason,
  extra: { key?: string; orphanedObject?: boolean } = {}
): UploadResult {
  return {
    success: false,
    error: publicAccessErrorMessage(reason),
    code: publicAccessErrorCode(reason),
    reason,
    key: extra.key,
    orphanedObject: extra.orphanedObject,
  };
}

function rejectedPurpose(reason: "purpose_required" | "purpose_unknown" | "purpose_not_supported"): UploadResult {
  return {
    success: false,
    error: purposeErrorMessage(reason),
    code: purposeErrorCode(reason),
    reason,
  };
}

// ─── File naming ─────────────────────────────────────────
/**
 * Generate the object key for an explicit purpose.
 * Format: <namespace>/YYYY/MM/DD/<random>-<name>.<ext>
 *
 * The namespace is selected by `buildStorageKey` from the purpose only — this
 * function has no access to a MIME-derived shortcut.
 */
function generateFileKey(
  purpose: UploadPurpose,
  originalName: string,
  mimeType: string,
  randomId?: string
): string {
  const random =
    randomId && /^[A-Za-z0-9-]{6,40}$/.test(randomId)
      ? randomId
      : crypto.randomUUID();

  return buildStorageKey({ purpose, originalName, mimeType, random });
}

// ─── Validation ──────────────────────────────────────────
export interface FileValidationResult {
  valid: boolean;
  error?: string;
}

export function validateFile(
  file: { name: string; size: number; type: string },
  allowedTypes?: readonly string[]
): FileValidationResult {
  const types = allowedTypes || ALLOWED_TYPES;

  // Check MIME type
  if (!types.includes(file.type as AllowedMimeType)) {
    return {
      valid: false,
      error: `نوع فایل "${file.type}" مجاز نیست. فرمت‌های مجاز: ${types
        .map((t) => t.split("/")[1])
        .join(", ")}`,
    };
  }

  // Check size
  const maxSize = getMaxSizeForType(file.type);
  if (file.size > maxSize) {
    const sizeMB = Math.round(maxSize / (1024 * 1024));
    return {
      valid: false,
      error: `حجم فایل نباید بیشتر از ${sizeMB} مگابایت باشد`,
    };
  }

  return { valid: true };
}

// ─── Upload result ───────────────────────────────────────
export interface UploadResult {
  success: boolean;
  url?: string;
  key?: string;
  name?: string;
  size?: number;
  mimeType?: string;
  category?: FileCategory;
  /** Explicit purpose that chose the namespace. */
  purpose?: UploadPurpose;
  visibility?: StorageVisibility;
  namespace?: StorageNamespace;
  error?: string;
  /** Machine-readable failure code for clients/logs (no infrastructure detail). */
  code?: string;
  /** Which part of the storage/public-read contract rejected the upload. */
  reason?: UploadFailureReason;
  /** True when a rejected object could not be cleaned up. */
  orphanedObject?: boolean;
}

/** Test seam: inject the verifier's fetch (no real network in unit tests). */
export interface UploadOptions {
  /**
   * Explicit business purpose. REQUIRED at runtime — a missing purpose is a
   * hard failure, never a default (defaulting would silently publish files).
   */
  purpose?: UploadPurpose;
  /** Restrict accepted MIME types (defaults to ALLOWED_TYPES). */
  allowedTypes?: readonly string[];
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  verifyTimeoutMs?: number;
  /** Deterministic key suffix (tests only). */
  randomId?: string;
  /**
   * Internal operation-ownership hook: receives the EXACT key generated and
   * written by THIS upload invocation. The upload route binds post-PutObject
   * cleanup to this key (never to an untrusted returned result.key).
   */
  onObjectCreated?: (key: string) => void;
}

/**
 * Build the object URL, then (public purposes only) prove anonymous
 * readability. Private purposes return immediately: their success must not
 * depend on anonymous GET.
 */
async function finalizeObject(params: {
  s3: S3Client;
  endpoint: string;
  bucket: string;
  key: string;
  purpose: UploadPurpose;
}): Promise<{ url: string } | UploadResult> {
  const { s3, endpoint, bucket, key, purpose } = params;
  const definition = getPurposeDefinition(purpose);

  const built = buildPublicObjectUrl(endpoint, bucket, key);
  if (!built.ok) {
    const cleaned = await discardObject(s3, bucket, key);
    return rejectedUpload(built.reason, { key, orphanedObject: !cleaned });
  }

  // PRIVATE: never probe, never require anonymous read access, and never
  // return the provider URL. Retrieval goes through the app's authenticated
  // `/api/files/<encoded-key>` route, which is also the persisted URL.
  if (definition.visibility === "private") {
    // Fail closed if the purpose/namespace/visibility triple is inconsistent.
    if (
      definition.purpose !== "private-document" ||
      definition.namespace !== "private/documents"
    ) {
      const cleaned = await discardObject(s3, bucket, key);
      return rejectedUpload("invalid_key", { key, orphanedObject: !cleaned });
    }
    const deliveryUrl = buildPrivateFileDeliveryUrl(key);
    if (!deliveryUrl) {
      const cleaned = await discardObject(s3, bucket, key);
      return rejectedUpload("invalid_key", { key, orphanedObject: !cleaned });
    }
    return { url: deliveryUrl };
  }

  // PUBLIC: the persisted URL points at the app's own delivery routes
  // (/public/images|cms/<key>) instead of the storage host — the provider
  // answers anonymous GETs with 403 AccessDenied, and app-mediated delivery
  // keeps private/legacy objects non-public. Config comes from
  // NEXT_PUBLIC_APP_URL only (trusted configuration, never request input).
  const appUrl = process.env.NEXT_PUBLIC_APP_URL;
  const builtApp = buildAppPublicImageUrl(appUrl, key);
  if (!builtApp.ok) {
    const cleaned = await discardObject(s3, bucket, key);
    return rejectedUpload(builtApp.reason, { key, orphanedObject: !cleaned });
  }
  //
  // NO PROBE HERE (F-1 fix): the File record does not exist yet, so the app
  // delivery route would answer 404 and every public upload would fail. The
  // anonymous readability probe runs at the route level, AFTER the File
  // record has been persisted — see `verifyPublicUploadReadable` and the POST
  // handler in src/app/api/upload/route.ts.
  return { url: builtApp.url };
}

// ─── Upload file from browser (multipart/form-data) ─────
export async function uploadFile(
  file: File,
  options: UploadOptions = {}
): Promise<UploadResult> {
  // Validate
  const validation = validateFile(file, options.allowedTypes);
  if (!validation.valid) {
    return { success: false, error: validation.error };
  }

  const s3 = getS3Client();
  if (!s3) {
    return {
      success: false,
      error: "سیستم آپلود پیکربندی نشده است",
    };
  }

  const bucket = getBucketName();
  if (!bucket) {
    return {
      success: false,
      error: "مخزن آپلود پیکربندی نشده است",
    };
  }

  // Purpose gate AFTER the configuration gates: an unconfigured deployment
  // must keep reporting its configuration problem first, but a configured
  // deployment may never upload without an explicit, known purpose.
  const purpose = parseUploadPurpose(options.purpose);
  if (!purpose) {
    return rejectedPurpose(
      options.purpose === undefined || options.purpose === null
        ? "purpose_required"
        : "purpose_unknown"
    );
  }

  const definition = getPurposeDefinition(purpose);
  const category = getFileCategory(file.type);

  if (!purposeSupportsCategory(definition, category)) {
    return rejectedPurpose("purpose_not_supported");
  }

  // B5: public verification configuration is validated before PutObject so
  // invalid configuration never creates an object or persists a File record.
  if (definition.visibility === "public") {
    const configurationRejection = validatePublicUploadConfigurationBeforeWrite();
    if (configurationRejection) return configurationRejection;
  }

  const key = generateFileKey(purpose, file.name, file.type, options.randomId);

  try {
    const buffer = Buffer.from(await file.arrayBuffer());

    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: buffer,
        ContentType: file.type,
      })
    );
    // Record the exact operation-owned key immediately after a successful
    // PutObject. Cleanup for a later contract rejection must target this key,
    // never an arbitrary key that a result object might claim.
    options.onObjectCreated?.(key);

    const endpoint = process.env.LIARA_ENDPOINT!;
    const finalized = await finalizeObject({
      s3,
      endpoint,
      bucket,
      key,
      purpose,
    });
    if ("success" in finalized) return finalized;

    return {
      success: true,
      url: finalized.url,
      key,
      name: file.name,
      size: file.size,
      mimeType: file.type,
      category,
      purpose,
      visibility: definition.visibility,
      namespace: definition.namespace,
    };
  } catch (error) {
    console.error("[Upload] Error uploading file:", error);
    return {
      success: false,
      error: "خطا در آپلود فایل. لطفاً دقایقی دیگر تلاش کنید.",
    };
  }
}

// ─── Read object (private retrieval endpoint) ────────────
export interface FileObjectResult {
  success: boolean;
  body?: ReadableStream<Uint8Array> | null;
  contentType?: string;
  contentLength?: number;
  notFound?: boolean;
  error?: string;
}

/**
 * Stream one object with the SERVER credentials. Authorization is decided by
 * the caller BEFORE this function runs; it never lists, never searches and
 * accepts a single exact key.
 */
export async function getFileObject(key: string): Promise<FileObjectResult> {
  if (!key || !isKnownStorageKey(key)) {
    return { success: false, error: "کلید فایل نامعتبر است" };
  }

  const s3 = getS3Client();
  if (!s3) {
    return { success: false, error: "سیستم آپلود پیکربندی نشده است" };
  }

  const bucket = getBucketName();
  if (!bucket) {
    return { success: false, error: "مخزن آپلود پیکربندی نشده است" };
  }

  try {
    const response = await s3.send(
      new GetObjectCommand({ Bucket: bucket, Key: key })
    );
    const body = response.Body as
      | { transformToWebStream?: () => ReadableStream<Uint8Array> }
      | undefined;
    if (!body?.transformToWebStream) {
      return { success: false, error: "فایل قابل خواندن نیست" };
    }
    return {
      success: true,
      body: body.transformToWebStream(),
      contentType: response.ContentType,
      contentLength: response.ContentLength,
    };
  } catch (error) {
    const name = (error as { name?: string } | null)?.name;
    if (name === "NoSuchKey" || name === "NotFound") {
      return { success: false, notFound: true, error: "فایل یافت نشد" };
    }
    console.error("[Upload] Error reading file object:", error);
    return { success: false, error: "خطا در خواندن فایل" };
  }
}

// ─── Head file (metadata only) ──────────────────────────
export interface FileMetadataResult {
  success: boolean;
  contentType?: string;
  contentLength?: number;
  notFound?: boolean;
  error?: string;
}

/**
 * HEAD-side metadata read: one `HeadObject` request (no body, no download). The caller
 * decides authorization BEFORE this runs; it accepts a single exact key and
 * never lists, searches or mutates. Existence is reported as `notFound` so the
 * caller can keep a uniform denial contract.
 */
export async function headFileObject(key: string): Promise<FileMetadataResult> {
  if (!key || !isKnownStorageKey(key)) {
    return { success: false, error: "کلید فایل نامعتبر است" };
  }

  const s3 = getS3Client();
  if (!s3) {
    return { success: false, error: "سیستم آپلود پیکربندی نشده است" };
  }

  const bucket = getBucketName();
  if (!bucket) {
    return { success: false, error: "مخزن آپلود پیکربندی نشده است" };
  }

  try {
    const response = await s3.send(
      new HeadObjectCommand({ Bucket: bucket, Key: key })
    );
    return {
      success: true,
      contentType: response.ContentType,
      contentLength: response.ContentLength,
    };
  } catch (error) {
    // Fail-safe not-found detection. Providers report a missing HEAD target
    // under different shapes: an SDK error named "NotFound" or "NoSuchKey", or
    // a bare HTTP 404 in the SDK metadata (common when the credentials may read
    // objects but may not ListBucket). ALL of them mean "the object is not
    // there" and must reach the caller as `notFound` — never as a storage
    // failure. Only the boolean verdict escapes; no provider, endpoint, bucket
    // or credential detail is propagated.
    const typed = error as
      | { name?: string; $metadata?: { httpStatusCode?: number } }
      | null;
    const name = typed?.name;
    const httpStatus = typed?.$metadata?.httpStatusCode;
    if (name === "NotFound" || name === "NoSuchKey" || httpStatus === 404) {
      return { success: false, notFound: true, error: "فایل یافت نشد" };
    }
    console.error("[Upload] Error reading file metadata:", error);
    return { success: false, error: "خطا در خواندن فایل" };
  }
}

// ─── Delete file ─────────────────────────────────────────
/**
 * Exact-key single-object delete. NEVER list/prefix/bulk.
 *
 * M-1 (cancellation): `options.abortSignal` is forwarded to the S3 SDK v3
 * `send` (real request-level cancellation — supported by the SDK's
 * HttpHandlerOptions). Aborting stops the HTTP attempt, but the SERVER-side
 * effect of an aborted DeleteObject is unknowable — callers must treat an
 * aborted attempt as `outcome_unknown`, never as a definite failure/success.
 */
export async function deleteFile(
  key: string,
  options?: { abortSignal?: AbortSignal }
): Promise<{ success: boolean; error?: string }> {
  if (!key) {
    return { success: false, error: "کلید فایل نامعتبر است" };
  }

  const s3 = getS3Client();
  if (!s3) {
    return { success: false, error: "سیستم آپلود پیکربندی نشده است" };
  }

  const bucket = getBucketName();
  if (!bucket) {
    return { success: false, error: "مخزن آپلود پیکربندی نشده است" };
  }

  try {
    await s3.send(
      new DeleteObjectCommand({
        Bucket: bucket,
        Key: key,
      }),
      options?.abortSignal ? { abortSignal: options.abortSignal } : undefined
    );
    return { success: true };
  } catch (error) {
    console.error("[Upload] Error deleting file:", error);
    return { success: false, error: "خطا در حذف فایل" };
  }
}

/**
 * Extract the S3 key from a stored object URL.
 * Example: https://endpoint/bucket/public/images/2025/01/abc.jpg
 * → public/images/2025/01/abc.jpg
 *
 * Only the configured origin/bucket is accepted; parsing (instead of string
 * prefixing) keeps the round-trip stable when the endpoint carries a trailing
 * slash or the key is percent-encoded.
 */
export function getKeyFromUrl(url: string): string | null {
  try {
    const endpoint = process.env.LIARA_ENDPOINT || "";
    const bucket = getBucketName();
    if (!endpoint || !bucket) return null;

    const base = new URL(endpoint);
    const target = new URL(url);
    // Credentials make the origin ambiguous and never make a URL trusted.
    if (target.username !== "" || target.password !== "") return null;
    if (target.origin !== base.origin) return null;

    const prefix = `/${bucket}/`;
    if (!target.pathname.startsWith(prefix)) return null;

    const encodedKey = target.pathname.slice(prefix.length);
    const key = decodeURIComponent(encodedKey);
    return key ? key : null;
  } catch {
    return null;
  }
}

/**
 * Extract the S3 key from an APP-delivery public URL
 * (`<app origin>/public/images/<key…>` or `/public/cms/<key…>`).
 * Complements `getKeyFromUrl` so DELETE-by-URL and any URL-based cleanup keep
 * working after the persisted public-URL contract moved to the app origin.
 * Only the configured app origin and the two public namespaces are accepted.
 */
export function getKeyFromAppPublicUrl(url: string): string | null {
  try {
    const appUrl = process.env.NEXT_PUBLIC_APP_URL || "";
    if (!appUrl) return null;
    const base = new URL(appUrl);
    const target = new URL(url);
    // Credentials make the origin ambiguous and never make a URL trusted.
    if (target.username !== "" || target.password !== "") return null;
    if (target.origin !== base.origin) return null;

    const path = target.pathname.split(/[?#]/, 1)[0];
    const match = /^\/public\/(images|cms)\/(.+)$/.exec(path);
    if (!match) return null;
    const key = `public/${match[1]}/${decodeURIComponent(match[2])}`;
    return key ? key : null;
  } catch {
    return null;
  }
}

/** Re-export so route handlers/tests can map failures without a second import. */
export { uploadFailureStatus };
