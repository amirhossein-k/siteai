/**
 * Public-readability contract for uploaded objects (S3-compatible storage).
 *
 * Why this module exists
 * ----------------------
 * A successful authenticated `PutObject` only proves the WRITE happened. It
 * says nothing about whether an anonymous browser can read the object back:
 * when the bucket/object policy is private, the stored public URL answers
 * `403 AccessDenied`, the storefront `<img>` fires `onError`, and admins see
 * «خطا در نمایش تصویر» on an image that "uploaded successfully".
 *
 * So the upload service must:
 *   1. build the public URL from trusted configuration only (endpoint + bucket
 *      from env, key generated server-side) — never from request input;
 *   2. prove readability with ONE bounded anonymous GET before returning the
 *      URL to the client;
 *   3. fail the upload (and safely discard the object) when it cannot.
 *
 * Security boundaries kept intact:
 *   - No ACL is added by this module; write/delete still require the
 *     authenticated server credentials.
 *   - No signed URL is generated — the persisted URL contract is unchanged.
 *   - No listing or anonymous write capability is introduced here: the probe
 *     is a plain GET for a single object key.
 */

import {
  isPublicAppPath,
  isPublicStoragePath,
  purposeErrorMessage,
  type PurposeFailureReason,
} from "./upload-purpose";
import {
  MAX_IMAGE_BYTES,
  cancelResponseBody,
  isAllowedImageMimeType,
  normalizeContentType,
  readBoundedBody,
  validateImageBuffer,
} from "./public-image-validation";

/** Upper bound for the anonymous readability probe (one request per image). */
export const DEFAULT_PUBLIC_VERIFY_TIMEOUT_MS = 5000;

export type PublicAccessFailureReason =
  | "unconfigured"
  | "untrusted_host"
  | "forbidden"
  | "not_found"
  | "timeout"
  | "network_error"
  | "unexpected_status"
  | "invalid_content_type"
  | "redirect_not_allowed"
  | "http_partial_content_not_allowed"
  | "invalid_content_length"
  | "size_limit_exceeded"
  | "empty_body"
  | "incomplete_body"
  | "stream_error"
  | "malformed_image"
  | "mime_signature_mismatch";

export type PublicUrlBuildFailure = "invalid_endpoint" | "invalid_key";

export type PublicUrlBuildResult =
  | { ok: true; url: string }
  | { ok: false; reason: PublicUrlBuildFailure };

export type UploadFailureReason =
  | PublicAccessFailureReason
  | PublicUrlBuildFailure
  | PurposeFailureReason;

export interface PublicAccessCheckResult {
  ok: boolean;
  reason?: PublicAccessFailureReason;
  status?: number;
  contentType?: string;
}

export interface VerifyPublicImageAccessOptions {
  /** Configured storage endpoint — the ONLY host this probe may contact. */
  endpoint: string;
  timeoutMs?: number;
  /** Injectable for tests; defaults to the global fetch. */
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
}

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** Parse and validate the configured endpoint (https, or http only on loopback). */
function parseEndpoint(endpoint: string | undefined): URL | null {
  if (!endpoint) return null;
  try {
    const url = new URL(endpoint);
    // Credentials must never ride inside the endpoint/URL.
    if (url.username || url.password) return null;
    if (url.protocol === "https:") return url;
    if (url.protocol === "http:" && LOCAL_HOSTNAMES.has(url.hostname)) return url;
    return null;
  } catch {
    return null;
  }
}

function isSafeBucket(bucket: string): boolean {
  if (!bucket || bucket.length > 255) return false;
  // One path segment: no separators, traversal, whitespace or control chars.
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(bucket);
}

function isSafeKey(key: string): boolean {
  if (!key || key.length > 1024) return false;
  if (key.startsWith("/") || key.includes("\\") || key.includes("//")) return false;
  if (key.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
    return false;
  }
  // Object keys are generated server-side: ASCII path segments only.
  return /^[A-Za-z0-9._~!$&'()*+,;=:@%/-]+$/.test(key);
}

/**
 * Build the public object URL from trusted configuration.
 *
 * Output shape is preserved on purpose — `${origin}/${bucket}/${key}` — so
 * already-persisted URLs keep the same contract (no signed URLs, no CDN host).
 * Trailing slashes in `LIARA_ENDPOINT` are normalized instead of producing
 * `//bucket` paths.
 */
export function buildPublicObjectUrl(
  endpoint: string | undefined,
  bucket: string,
  key: string
): PublicUrlBuildResult {
  const base = parseEndpoint(endpoint);
  if (!base) return { ok: false, reason: "invalid_endpoint" };
  if (!isSafeBucket(bucket) || !isSafeKey(key)) {
    return { ok: false, reason: "invalid_key" };
  }

  const encodedKey = key.split("/").map(encodeURIComponent).join("/");
  return { ok: true, url: `${base.origin}/${encodeURIComponent(bucket)}/${encodedKey}` };
}

/**
 * True only for a URL that points at the SAME origin as the configured
 * endpoint AND inside a PUBLIC storage namespace.
 *
 * Host-only validation is not enough: the same bucket also holds private
 * documents and legacy `uploads/*` objects, so an origin check alone would
 * turn this probe into a "is this private file readable?" oracle.
 */
export function isTrustedStorageUrl(
  url: string | undefined | null,
  endpoint: string | undefined
): boolean {
  if (!url) return false;
  const base = parseEndpoint(endpoint);
  if (!base) return false;
  try {
    const target = new URL(url);
    if (target.origin !== base.origin) return false;
    return isPublicStoragePath(target.pathname);
  } catch {
    return false;
  }
}

/**
 * Build the app-mediated public URL for a PUBLIC object:
 *   `<NEXT_PUBLIC_APP_URL origin>/public/images/<key…>` (or `/public/cms/…`).
 *
 * The path intentionally matches the long-standing app-public allowlist
 * (`isPublicAppPath`), so these URLs validate with the existing WRITE/READ
 * validators and are served by the app's own public delivery routes
 * (src/app/public/images, src/app/public/cms) — no provider bucket-policy
 * change, no signed URL. `appUrl` comes from trusted configuration only
 * (NEXT_PUBLIC_APP_URL), never from request input.
 */
export function buildAppPublicImageUrl(
  appUrl: string | undefined,
  key: string
): PublicUrlBuildResult {
  const base = parseEndpoint(appUrl);
  if (!base) return { ok: false, reason: "invalid_endpoint" };
  if (!isSafeKey(key) || !isPublicAppPath(`/${key}`)) {
    return { ok: false, reason: "invalid_key" };
  }

  const encodedKey = key.split("/").map(encodeURIComponent).join("/");
  return { ok: true, url: `${base.origin}/${encodedKey}` };
}

/** Validate the application origin before any public upload write. */
export function validateAppPublicOrigin(
  appUrl: string | undefined
): { ok: true } | { ok: false; reason: "invalid_endpoint" } {
  return parseEndpoint(appUrl) ? { ok: true } : { ok: false, reason: "invalid_endpoint" };
}

/**
 * True only for a URL on the SAME origin as the app AND inside the app-public
 * path allowlist (`/public/images/*`, `/public/cms/*`). Used by the delivery
 * verification probe (the app-origin analogue of `isTrustedStorageUrl`).
 */
export function isTrustedAppDeliveryUrl(
  url: string | undefined | null,
  appUrl: string | undefined
): boolean {
  if (!url) return false;
  const base = parseEndpoint(appUrl);
  if (!base) return false;
  try {
    const target = new URL(url);
    if (target.origin !== base.origin) return false;
    return isPublicAppPath(target.pathname);
  } catch {
    return false;
  }
}

/**
 * One strict anonymous probe shared by both public-delivery checks.
 *
 * Contract: full GET (no Range), HTTP 200 only, manual redirects (never
 * followed), allowlisted image MIME, bounded streaming read up to the
 * application image limit, and structural/signature validation of the body.
 */
async function probePublicImageDelivery(
  url: string,
  options: {
    timeoutMs?: number;
    fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  }
): Promise<PublicAccessCheckResult> {
  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = normalizeTimeout(options.timeoutMs);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await doFetch(url, {
      method: "GET",
      headers: { "Cache-Control": "no-store" },
      signal: controller.signal,
      redirect: "manual",
      cache: "no-store",
      // Anonymous probe: no cookies, no Authorization header.
      credentials: "omit",
    });

    const status = response.status;
    const contentType = normalizeContentType(
      response.headers.get("content-type")
    );

    if (status >= 300 && status < 400) {
      await cancelResponseBody(response);
      return { ok: false, reason: "redirect_not_allowed", status };
    }
    if (status === 206) {
      await cancelResponseBody(response);
      return { ok: false, reason: "http_partial_content_not_allowed", status };
    }
    if (status === 401 || status === 403) {
      await cancelResponseBody(response);
      return { ok: false, reason: "forbidden", status, contentType };
    }
    if (status === 404 || status === 410) {
      await cancelResponseBody(response);
      return { ok: false, reason: "not_found", status, contentType };
    }
    if (status === 408 || status === 504) {
      await cancelResponseBody(response);
      return { ok: false, reason: "timeout", status, contentType };
    }
    if (status !== 200) {
      await cancelResponseBody(response);
      return { ok: false, reason: "unexpected_status", status, contentType };
    }
    if (!isAllowedImageMimeType(contentType)) {
      await cancelResponseBody(response);
      return { ok: false, reason: "invalid_content_type", status, contentType };
    }

    const bodyResult = await readBoundedBody(response, MAX_IMAGE_BYTES);
    if (!bodyResult.ok) {
      return {
        ok: false,
        reason: bodyResult.reason as PublicAccessFailureReason,
        status,
        contentType,
      };
    }

    const imageResult = validateImageBuffer(bodyResult.body, contentType);
    if (!imageResult.ok) {
      return {
        ok: false,
        reason: imageResult.reason as PublicAccessFailureReason,
        status,
        contentType,
      };
    }

    return { ok: true, status, contentType };
  } catch (error) {
    const name = (error as { name?: string } | null)?.name;
    if (name === "AbortError" || name === "TimeoutError") {
      return { ok: false, reason: "timeout" };
    }
    return { ok: false, reason: "network_error" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Verify that an anonymous reader can fetch a PUBLIC object through the
 * app's own delivery route — the app-origin analogue of
 * `verifyPublicImageAccess`.
 */
export async function verifyPublicDeliveryAccess(
  url: string,
  options: {
    appUrl: string;
    timeoutMs?: number;
    fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  }
): Promise<PublicAccessCheckResult> {
  if (!isTrustedAppDeliveryUrl(url, options.appUrl)) {
    return { ok: false, reason: "untrusted_host" };
  }
  return probePublicImageDelivery(url, options);
}

function normalizeTimeout(timeoutMs?: number): number {
  if (timeoutMs && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    return Math.min(timeoutMs, 60_000);
  }
  return DEFAULT_PUBLIC_VERIFY_TIMEOUT_MS;
}

/**
 * Verify that an anonymous reader can fetch the object.
 *
 * Uses the same strict full-GET contract as the app delivery probe and the
 * read-only verifier (HTTP 200 only, manual redirects, bounded body, image
 * MIME + structural signature validation).
 */
export async function verifyPublicImageAccess(
  url: string,
  options: VerifyPublicImageAccessOptions
): Promise<PublicAccessCheckResult> {
  if (!isTrustedStorageUrl(url, options.endpoint)) {
    return { ok: false, reason: "untrusted_host" };
  }
  return probePublicImageDelivery(url, options);
}

/**
 * Administrator-facing message. Contains NO host, bucket, key, provider name
 * or credential — only what the admin can act on.
 */
export function publicAccessErrorMessage(reason: UploadFailureReason): string {
  switch (reason) {
    case "forbidden":
      return "فایل آپلود شد اما دسترسی خواندن عمومی برای آن فعال نیست (خطای ۴۰۳ مخزن). فضای عمومی تصاویر باید برای همان مسیر مجاز تنظیم شده باشد؛ با مدیر سیستم تماس بگیرید.";
    case "not_found":
      return "فایل آپلود شد اما در مخزن تصاویر یافت نشد (خطای ۴۰۴). لطفاً دوباره تلاش کنید.";
    case "timeout":
      return "بررسی دسترسی تصویر آپلودشده بیش از حد طول کشید. لطفاً دوباره تلاش کنید.";
    case "network_error":
      return "ارتباط با مخزن تصاویر برقرار نشد؛ تصویر قابل نمایش نیست. لطفاً دوباره تلاش کنید.";
    case "unexpected_status":
      return "مخزن تصاویر پاسخ غیرمنتظره‌ای برگرداند؛ تصویر قابل نمایش نیست. لطفاً با مدیر سیستم تماس بگیرید.";
    case "invalid_content_type":
      return "محتوای ذخیره‌شده به‌عنوان تصویر سرو نمی‌شود و در مرورگر نمایش داده نخواهد شد.";
    case "redirect_not_allowed":
      return "مسیر عمومی تصویر پاسخ تغییر مسیر داد؛ مسیر تصویر باید مستقیم و بدون تغییر مسیر باشد.";
    case "http_partial_content_not_allowed":
      return "مسیر عمومی تصویر به‌جای تصویر کامل، بخشی از محتوا را برگرداند.";
    case "invalid_content_length":
      return "طول پاسخ مسیر عمومی تصویر نامعتبر است.";
    case "size_limit_exceeded":
      return "حجم تصویر برگشتی از مسیر عمومی بیشتر از حد مجاز آپلود تصویر است.";
    case "empty_body":
      return "مسیر عمومی تصویر محتوای خالی برگرداند.";
    case "incomplete_body":
      return "محتوای تصویر برگشتی ناقص است.";
    case "stream_error":
      return "خواندن محتوای تصویر از مسیر عمومی کامل نشد.";
    case "malformed_image":
      return "محتوای ذخیره‌شده ساختار تصویر معتبر ندارد.";
    case "mime_signature_mismatch":
      return "نوع اعلام‌شدهٔ تصویر با محتوای واقعی آن هم‌خوان نیست.";
    case "untrusted_host":
      return "آدرس تصویر با دامنهٔ ذخیره‌سازی پیکربندی‌شده هم‌خوان نیست.";
    case "invalid_endpoint":
      return "تنظیمات مخزن تصاویر نامعتبر است. با مدیر سیستم تماس بگیرید.";
    case "invalid_key":
      return "مسیر ذخیره‌سازی فایل نامعتبر است.";
    case "purpose_forbidden":
    case "purpose_required":
    case "purpose_unknown":
    case "purpose_not_supported":
      return purposeErrorMessage(reason);
    case "unconfigured":
      return "سیستم آپلود پیکربندی نشده است.";
    default:
      return "خطا در آپلود فایل. لطفاً دقایقی دیگر تلاش کنید.";
  }
}

/** Machine-readable code for clients/logs (no infrastructure detail). */
export function publicAccessErrorCode(reason: UploadFailureReason): string {
  return `UPLOAD_${reason.toUpperCase()}`;
}

/**
 * HTTP status for a failed upload:
 *   400 — validation (unchanged legacy contract)
 *   500 — configuration/contract bug on our side
 *   502 — upstream storage says the object is not publicly readable
 *   504 — the readability probe timed out / the storage host was unreachable
 */
export function uploadFailureStatus(reason?: UploadFailureReason): number {
  switch (reason) {
    case "timeout":
    case "network_error":
      return 504;
    case "forbidden":
    case "not_found":
    case "unexpected_status":
    case "invalid_content_type":
    case "redirect_not_allowed":
    case "http_partial_content_not_allowed":
    case "invalid_content_length":
    case "size_limit_exceeded":
    case "empty_body":
    case "incomplete_body":
    case "malformed_image":
    case "mime_signature_mismatch":
      return 502;
    case "stream_error":
      return 504;
    case "untrusted_host":
    case "unconfigured":
    case "invalid_endpoint":
    case "invalid_key":
      return 500;
    case "purpose_forbidden":
      return 403;
    case "purpose_required":
    case "purpose_unknown":
    case "purpose_not_supported":
      return 400;
    default:
      return 400;
  }
}
