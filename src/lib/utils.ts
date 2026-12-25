import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";
import { isPublicAssetReference, isSafeStorageKey } from "@/lib/upload-purpose";

export { clsx, type ClassValue };

/**
 * Merges Tailwind CSS classes with proper conflict resolution.
 * Combines clsx for conditional classes and tailwind-merge for deduplication.
 *
 * @example
 * cn("px-4 py-2", isActive && "bg-blue-500", "px-6")
 * // => "py-2 bg-blue-500 px-6"
 */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * Format a date string into Persian/English format
 */
export function formatDate(date: string | Date, locale: "fa" | "en" = "fa") {
  const d = new Date(date);
  return d.toLocaleDateString(locale === "fa" ? "fa-IR" : "en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}

/**
 * Format a number as currency (Toman)
 */
export function formatPrice(price: number): string {
  return new Intl.NumberFormat("fa-IR").format(price) + " تومان";
}

/** Persian + Arabic digits → Latin (e.g. "۱۰۰۰۰۰" → "100000"). */
const FA = "۰۱۲۳۴۵۶۷۸۹";
const AR = "٠١٢٣٤٥٦٧٨٩";
const DIGIT_MAP: Record<string, string> = {};
FA.split("").forEach((d, i) => (DIGIT_MAP[d] = String(i)));
AR.split("").forEach((d, i) => (DIGIT_MAP[d] = String(i)));
const PERSIAN_ARABIC_DIGITS = /[\u06F0-\u06F9\u0660-\u0669]/g;

/**
 * Convert Persian/Arabic-Indic digits to Latin digits ("۱۰۰" → "100").
 * Shared by slugify (SEO slugs keep universal Latin digits) and the CSV
 * import path (Session 51).
 */
export function toLatinDigits(value: string): string {
  return value.replace(PERSIAN_ARABIC_DIGITS, (ch) => DIGIT_MAP[ch] ?? ch);
}

// Arabic ي (U+064A) → Persian ی (U+06CC), Arabic ك (U+0643) → Persian ک (U+06A9)
// so normalized Persian names produce consistent, readable slugs.
const ARABIC_YE = /\u064A/g;
const ARABIC_KAF = /\u0643/g;
// Arabic diacritics (harakat), superscript alef and tatweel — removed.
const ARABIC_DIACRITICS = /[\u064B-\u0652\u0670\u0640]/g;
// ZWNJ (نیم‌فاصله U+200C) — handled as a word separator.
const ZWNJ = /\u200C/g;
// Anything outside the slug alphabet (lowercase Latin, digits, Arabic/Persian
// block U+0600–U+06FF, hyphen) is removed. No `u`-flag property escapes here
// so the project's ES2017 tsconfig target stays happy (constructor form is
// not target-checked anyway) and the output ALWAYS satisfies SLUG_PATTERN.
const INVALID_SLUG_CHARS = new RegExp("[^a-z0-9\\u0600-\\u06FF-]", "g");

/**
 * Generate a slug from a string (Session 70 — SEO-first, Persian-first).
 *
 * Persian/Arabic product names keep their own script in the slug —
 * «هدفون بیسیم بلوتوثی» → `هدفون-بیسیم-بلوتوثی` — instead of a transliteration
 * or a hash. The output is deterministic and ALWAYS satisfies the slug
 * validation contract /^[a-z0-9\u0600-\u06FF]+(?:-[a-z0-9\u0600-\u06FF]+)*$/
 * (src/lib/product-slug.ts). Uniqueness stays at the server/DB layer; an
 * auto-generated slug that collides gets a deterministic `-2`/`-3` suffix
 * server-side (see src/lib/product-slug.ts createWithUniqueSlug).
 *
 * Normalization steps:
 *  1. trim + Latin lowercase,
 *  2. Arabic ي/ك → Persian ی/ک, remove Arabic diacritics,
 *  3. ZWNJ → word separator (`-`),
 *  4. Persian/Arabic digits → Latin digits,
 *  5. whitespace/underscore runs → `-`,
 *  6. remove anything outside the slug alphabet,
 *  7. collapse repeated hyphens, strip leading/trailing hyphens.
 */
export function slugify(text: string): string {
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(ARABIC_YE, "\u06CC")
    .replace(ARABIC_KAF, "\u06A9")
    .replace(ARABIC_DIACRITICS, "")
    .replace(ZWNJ, "-")
    .replace(/[\s_]+/g, "-");

  return toLatinDigits(normalized)
    .replace(INVALID_SLUG_CHARS, "")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Truncate text with ellipsis
 */
export function truncate(text: string, length: number): string {
  if (text.length <= length) return text;
  return text.slice(0, length) + "...";
}

/**
 * Session 65 — normalize a (possibly populated) Mongo relation into its id
 * string. Product edit pages receive relations from populated API responses
 * where a deleted ref surfaces as `null` (and legacy/edge payloads may carry
 * the raw ObjectId string):
 *   - populated doc     → its `_id` string
 *   - raw ObjectId instance → its hex string (via its custom toString)
 *   - ObjectId string   → itself
 *   - null / undefined  → "" (safe fallback — the forms treat "" as unset)
 * The previous `typeof x === "object" ? x._id : x` pattern crashed on null
 * because `typeof null === "object"` then dereferences `null._id`.
 */
export function relationId(value: unknown): string {
  if (value && typeof value === "object") {
    const id = (value as { _id?: unknown })._id;
    if (id != null) return String(id);
    // Raw ObjectId instance (e.g. server-side with live Mongoose docs) has no
    // `_id` property but a custom toString yielding the hex string. Guard with
    // the toString check so plain objects ({name}) never produce "[object Object]".
    const toString = (value as { toString?: () => string }).toString;
    if (typeof toString === "function" && toString !== Object.prototype.toString) {
      return toString.call(value);
    }
    return "";
  }
  return typeof value === "string" ? value : "";
}

/**
 * Get base URL for API calls
 */
export function getBaseUrl(): string {
  if (typeof window !== "undefined") return "";
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`;
  return `http://localhost:${process.env.PORT ?? 3000}`;
}

/**
 * READ/DISPLAY image-source guard (next/image host allowlist mirror).
 *
 * next/image throws a RENDER-TIME error on any `src` whose hostname is not in
 * `images.remotePatterns` — where the old native <img> just degraded to a
 * broken image / the onError placeholder. Storefront components therefore
 * skip <Image> for URLs outside the allowlist and fall back to their existing
 * placeholder (identical to a failed image load).
 *
 * Actual runtime behavior — delegates to the shared READ validator
 * `isPublicAssetReference` (src/lib/upload-purpose.ts):
 *   - the ACTIVE storage host is resolved at runtime from the environment
 *     (LIARA_ENDPOINT on the server; NEXT_PUBLIC_LIARA_ENDPOINT, falling back
 *     to LIARA_ENDPOINT, in the browser) — it is never hard-coded here;
 *   - the fixed LEGACY host+bucket pair is accepted for DISPLAY of
 *     pre-migration records only (read compatibility);
 *   - same-origin relative paths must be public storage namespaces
 *     (`/public/images/...`, `/public/cms/...`) or one of the approved static
 *     assets; private, `uploads/`, `/api/files/...` and unapproved paths are
 *     rejected;
 *   - caller-supplied options are NEVER consulted — trusted configuration
 *     comes from the environment only.
 *
 * This is the DISPLAY validator. Code that PERSISTS an image reference must
 * use the WRITE validator instead (`isPublicAssetUrl` /
 * `filterPublicImageUrls`), which additionally rejects the legacy pair.
 * Fail-safe by design: an unknown host degrades to a placeholder, never a
 * crash.
 */
export function isAllowedImageSrc(
  src: string | undefined | null,
  // Add-only compatibility shim: callers may pass options, but the trusted
  // configuration always comes from env — options are NEVER consulted. Typing
  // this as `unknown` keeps `isAllowedImageSrc` usable directly as an
  // `Array.prototype.filter` predicate (`(value, index) => …`).
  _options?: unknown
): boolean {
  // The shared resolver supplies realm-appropriate trusted configuration.
  // Rejected sources retain every caller's existing placeholder behavior.
  return isPublicAssetReference(src);
}

/**
 * DISPLAY-time public-image resolver (MARLOO_PUBLIC_IMAGE_DELIVERY_FINAL_FIX).
 *
 * Maps a persisted storage-host public URL onto the app's own delivery route
 * (same-origin `/public/…`) so already-stored rows render WITHOUT any provider
 * bucket-policy change and WITHOUT any DB migration — the object is streamed by
 * the app with server credentials.
 *
 * Contract (fail-safe, display-time only):
 *   - `undefined` / `null` / `""` → `""`;
 *   - relative, app-origin, already-mapped and malformed references are
 *     returned UNCHANGED;
 *   - an absolute URL is remapped ONLY when its origin matches the configured
 *     public storage endpoint EXACTLY (scheme + host + port, no userinfo), its
 *     bucket matches EXACTLY, and its key is inside `public/images/` or
 *     `public/cms/`;
 *   - private (`private/documents/*`), legacy `uploads/*`, other/unknown
 *     hosts, other buckets, credential-bearing URLs, other ports, traversal,
 *     encoded/double-encoded path tricks and malformed URLs are NEVER remapped
 *     — they must not become publicly displayable through this path.
 */

/** Mounts the app serves itself as public assets. */
const APP_PUBLIC_MOUNTS = ["images", "cms"] as const;

interface TrustedPublicStorage {
  endpoint: URL | null;
  bucket: string | null;
}

/**
 * Trusted configuration for display remapping.
 *
 * ONLY browser-safe variables are consulted: both are inlined into the client
 * bundle, so the server render and the browser agree on the SAME origin and
 * bucket instead of silently diverging. A missing or malformed value fails
 * closed (nothing is remapped).
 */
function trustedPublicStorage(): TrustedPublicStorage {
  const rawEndpoint = process.env.NEXT_PUBLIC_LIARA_ENDPOINT;
  const bucket = process.env.NEXT_PUBLIC_LIARA_BUCKET_NAME || null;

  let endpoint: URL | null = null;
  if (rawEndpoint) {
    try {
      const parsed = new URL(rawEndpoint);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        endpoint = parsed;
      }
    } catch {
      endpoint = null; // malformed env → fail closed
    }
  }

  return { endpoint, bucket: endpoint ? bucket : null };
}

/**
 * Single-pass, fail-closed decoder for a storage URL path.
 *
 * Rejects empty/duplicate segments, `.` and `..`, separators smuggled inside a
 * segment (encoded slash or backslash), NULs, malformed escapes and anything
 * that would still decode a SECOND time (double encoding). The re-classified
 * key can therefore never differ between this check and the delivery route.
 */
function decodeStoragePathSegments(pathname: string): string[] | null {
  const raw = pathname.split("/");
  if (raw[0] !== "") return null; // absolute path required
  const parts = raw.slice(1);
  if (parts.length === 0 || parts.some((part) => part === "")) return null;

  const decoded: string[] = [];
  for (const part of parts) {
    let segment: string;
    try {
      segment = decodeURIComponent(part);
    } catch {
      return null; // malformed escape
    }
    if (
      segment === "" ||
      segment === "." ||
      segment === ".." ||
      segment.includes("%") || // survives a decode → double encoding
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

export function resolvePublicAssetSrc(src: string | undefined | null): string {
  if (typeof src !== "string" || src === "") return "";

  let parsed: URL;
  try {
    parsed = new URL(src);
  } catch {
    return src; // relative / already-mapped / malformed → unchanged
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return src;
  // Userinfo makes the origin ambiguous: never trusted, never remapped.
  if (parsed.username !== "" || parsed.password !== "") return src;

  const { endpoint, bucket } = trustedPublicStorage();
  if (!endpoint || !bucket) return src;
  // Exact origin: scheme + host + port. A look-alike host, another port or a
  // downgraded scheme is a different origin → unchanged.
  if (
    parsed.protocol !== endpoint.protocol ||
    parsed.hostname !== endpoint.hostname ||
    parsed.port !== endpoint.port
  ) {
    return src;
  }

  const segments = decodeStoragePathSegments(parsed.pathname);
  if (!segments || segments.length < 4) return src;
  const [actualBucket, namespace, mount, ...rest] = segments;
  if (actualBucket !== bucket) return src;
  if (namespace !== "public") return src;
  if (!APP_PUBLIC_MOUNTS.includes(mount as (typeof APP_PUBLIC_MOUNTS)[number])) {
    return src; // private/documents, uploads, anything else → unchanged
  }

  const key = `public/${mount}/${rest.join("/")}`;
  if (!isSafeStorageKey(key)) return src;
  return `/${key}`;
}
