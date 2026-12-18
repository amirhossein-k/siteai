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
  | "invalid_content_type";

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
 * Verify that an anonymous reader can fetch a PUBLIC object through the
 * app's own delivery route — the app-origin analogue of
 * `verifyPublicImageAccess`. One bounded ranged GET; headers only; no
 * credentials; body cancelled immediately.
 */
export async function verifyPublicDeliveryAccess(
  url: string,
  options: { appUrl: string; timeoutMs?: number; fetchImpl?: (input: string, init?: RequestInit) => Promise<Response> }
): Promise<PublicAccessCheckResult> {
  if (!isTrustedAppDeliveryUrl(url, options.appUrl)) {
    return { ok: false, reason: "untrusted_host" };
  }

  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = normalizeTimeout(options.timeoutMs);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await doFetch(url, {
      method: "GET",
      headers: { Range: "bytes=0-0", "Cache-Control": "no-store" },
      signal: controller.signal,
      redirect: "follow",
      cache: "no-store",
      // Anonymous probe: no cookies, no Authorization header.
      credentials: "omit",
    });

    try {
      await response.body?.cancel();
    } catch {
      // A body that is already closed/locked is irrelevant here.
    }

    const status = response.status;
    const contentType = (response.headers.get("content-type") || "")
      .split(";")[0]
      .trim()
      .toLowerCase();

    if (status === 401 || status === 403) {
      return { ok: false, reason: "forbidden", status, contentType };
    }
    if (status === 404 || status === 410) {
      return { ok: false, reason: "not_found", status, contentType };
    }
    if (status === 408 || status === 504) {
      return { ok: false, reason: "timeout", status, contentType };
    }
    if (status < 200 || status >= 300) {
      return { ok: false, reason: "unexpected_status", status, contentType };
    }
    // 200 or 206 are both fine (providers may ignore Range).
    if (!contentType.startsWith("image/")) {
      return { ok: false, reason: "invalid_content_type", status, contentType };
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

function normalizeTimeout(timeoutMs?: number): number {
  if (timeoutMs && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    return Math.min(timeoutMs, 60_000);
  }
  return DEFAULT_PUBLIC_VERIFY_TIMEOUT_MS;
}

/**
 * Verify that an anonymous reader can fetch the object.
 *
 * One request only: a ranged GET (1 byte) so the check validates exactly what
 * a browser will do — public read + served content type — without downloading
 * the file. The response body is cancelled immediately after the headers.
 */
export async function verifyPublicImageAccess(
  url: string,
  options: VerifyPublicImageAccessOptions
): Promise<PublicAccessCheckResult> {
  if (!isTrustedStorageUrl(url, options.endpoint)) {
    return { ok: false, reason: "untrusted_host" };
  }

  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = normalizeTimeout(options.timeoutMs);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await doFetch(url, {
      method: "GET",
      headers: { Range: "bytes=0-0", "Cache-Control": "no-store" },
      signal: controller.signal,
      redirect: "follow",
      cache: "no-store",
      // Anonymous probe: no cookies, no Authorization header.
      credentials: "omit",
    });

    // Headers are all we need — never buffer the object body.
    try {
      await response.body?.cancel();
    } catch {
      // A body that is already closed/locked is irrelevant here.
    }

    const status = response.status;
    const contentType = (response.headers.get("content-type") || "")
      .split(";")[0]
      .trim()
      .toLowerCase();

    if (status === 401 || status === 403) {
      return { ok: false, reason: "forbidden", status, contentType };
    }
    if (status === 404 || status === 410) {
      return { ok: false, reason: "not_found", status, contentType };
    }
    if (status === 408 || status === 504) {
      return { ok: false, reason: "timeout", status, contentType };
    }
    if (status < 200 || status >= 300) {
      return { ok: false, reason: "unexpected_status", status, contentType };
    }
    // 200 or 206 are both fine (providers may ignore Range).
    if (!contentType.startsWith("image/")) {
      return { ok: false, reason: "invalid_content_type", status, contentType };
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
      return 502;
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
