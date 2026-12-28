#!/usr/bin/env node
/**
 * READ-ONLY anonymous verification of app-mediated PUBLIC image delivery.
 *
 *   VERIFY_LIVE_STORAGE_ACCESS=1 \
 *   NEXT_PUBLIC_APP_URL=https://staging.example.test \
 *   VERIFY_PUBLIC_IMAGE_KEY=public/images/2025/01/02/example.png \
 *   node scripts/verify-image-public-access.js
 *
 * What this script does:
 *   - Sends ONE anonymous full GET (no Range header, credentials omitted,
 *     redirects NOT followed) to the app's own public delivery route for an
 *     EXISTING public/images key:
 *       <NEXT_PUBLIC_APP_URL>/public/images/<key-segments>
 *   - Requires HTTP 200, an allowlisted image Content-Type, and a bounded
 *     response body (maximum 10 MiB, matching the application's image upload
 *     limit) whose structural signature matches the Content-Type (PNG, JPEG,
 *     GIF, WebP, AVIF).
 *
 * What this script explicitly does NOT do:
 *   - It does NOT upload, write, overwrite, or delete any Storage object.
 *   - It does NOT touch MongoDB or create/modify File records.
 *   - It does NOT call incident reconciliation or cleanup workflows.
 *   - It does NOT test private documents, legacy uploads/*, bucket policy,
 *     signed URLs, upload behavior, or a complete storage contract.
 *   - Its image validation is SIGNATURE/STRUCTURE validation only. It is not
 *     a full image decoder and does not prove pixel-level decodability.
 *
 * Production safety:
 *   - Known Production hostnames (marloo.shop and www.marloo.shop, including
 *     subdomains) are rejected. This is a defence-in-depth guard, NOT a
 *     substitute for operator environment isolation: run this only in an
 *     isolated staging/dev environment with staging configuration. There is
 *     no fallback to any Production or default URL.
 *   - No environment variable value, credential, URL, or response body is
 *     printed.
 */

const OPT_IN_FLAG = "VERIFY_LIVE_STORAGE_ACCESS";
const APP_URL_ENV = "NEXT_PUBLIC_APP_URL";
const IMAGE_KEY_ENV = "VERIFY_PUBLIC_IMAGE_KEY";

const DEFAULT_TIMEOUT_MS = 15000;
const MAX_KEY_LENGTH = 1024;

const {
  MAX_IMAGE_BYTES,
  ALLOWED_IMAGE_MIME_TYPES: ALLOWED_IMAGE_MIME_TYPE_LIST,
  normalizeContentType,
  validateImageBuffer,
  cancelResponseBody,
  readBoundedBody,
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- CommonJS CLI script shares the app validation module.
} = require("../src/lib/public-image-validation.js");
const ALLOWED_IMAGE_MIME_TYPES = new Set(ALLOWED_IMAGE_MIME_TYPE_LIST);

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const PRODUCTION_HOSTNAMES = new Set(["marloo.shop", "www.marloo.shop"]);
// Same conservative generated-key charset as the app, minus "%" (single-decode
// contract: any literal percent is rejected by the public delivery route).
const SAFE_KEY_PATTERN = /^[A-Za-z0-9._~!$&'()*+,;=:@/-]+$/;
const UNSAFE_URL_CHARS = /[\s\u0000-\u001f\u007f\\]/;

const EXIT_OK = 0;
const EXIT_CONFIG = 2;
const EXIT_NETWORK = 3;
const EXIT_HTTP = 4;
const EXIT_CONTENT_TYPE = 5;
const EXIT_MALFORMED_IMAGE = 6;
const EXIT_SIZE_LIMIT = 7;
const EXIT_EMPTY_BODY = 8;
const EXIT_TIMEOUT = 9;

function normalizeHostname(hostname) {
  return String(hostname || "")
    .toLowerCase()
    .replace(/\.+$/, "");
}

function isProductionHostname(hostname) {
  const normalized = normalizeHostname(hostname);
  if (!normalized) return false;
  if (PRODUCTION_HOSTNAMES.has(normalized)) return true;
  return normalized.endsWith(".marloo.shop");
}

/**
 * Validate the configured application origin.
 * Rules: https (or http ONLY on loopback), no userinfo, no query/fragment,
 * origin-only path, no non-default/non-loopback port, no Production hostname.
 */
function validateAppUrl(raw) {
  if (typeof raw !== "string" || raw.length === 0) {
    return { ok: false, reason: "app_url_missing" };
  }
  if (raw !== raw.trim() || UNSAFE_URL_CHARS.test(raw)) {
    return { ok: false, reason: "app_url_unsafe_form" };
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, reason: "app_url_malformed" };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, reason: "app_url_unsupported_scheme" };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, reason: "app_url_userinfo" };
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    return { ok: false, reason: "app_url_query_or_fragment" };
  }
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    return { ok: false, reason: "app_url_must_be_origin" };
  }
  const hostname = normalizeHostname(parsed.hostname);
  if (!hostname) {
    return { ok: false, reason: "app_url_missing_hostname" };
  }
  if (isProductionHostname(hostname)) {
    return { ok: false, reason: "production_hostname_rejected" };
  }
  const isLoopback = LOOPBACK_HOSTNAMES.has(hostname);
  if (parsed.protocol === "http:" && !isLoopback) {
    return { ok: false, reason: "app_url_http_not_allowed" };
  }
  if (parsed.port !== "" && !(parsed.protocol === "http:" && isLoopback)) {
    return { ok: false, reason: "app_url_unexpected_port" };
  }
  return { ok: true, origin: parsed.origin };
}

/**
 * Validate an EXPLICIT existing public image storage key.
 * Exact namespace only: "public/images/<non-empty path>".
 * Rejects private/documents, uploads/*, public/cms, traversal, dot/empty
 * segments, backslashes, NUL/control chars, percent/encoded separators,
 * malformed encoding, query strings and fragments.
 */
function validatePublicImageKey(raw) {
  if (typeof raw !== "string" || raw.length === 0) {
    return { ok: false, reason: "image_key_missing" };
  }
  if (raw.length > MAX_KEY_LENGTH) {
    return { ok: false, reason: "image_key_too_long" };
  }
  if (raw !== raw.trim()) {
    return { ok: false, reason: "image_key_whitespace" };
  }
  if (
    raw.includes("?") ||
    raw.includes("#") ||
    raw.includes("%") ||
    raw.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(raw)
  ) {
    return { ok: false, reason: "image_key_unsafe_characters" };
  }
  if (raw.startsWith("/") || raw.includes("//")) {
    return { ok: false, reason: "image_key_bad_segments" };
  }
  const segments = raw.split("/");
  if (
    segments.some(
      (segment) => segment === "" || segment === "." || segment === ".."
    )
  ) {
    return { ok: false, reason: "image_key_bad_segments" };
  }
  if (segments[0] !== "public" || segments[1] !== "images") {
    return { ok: false, reason: "image_key_wrong_namespace" };
  }
  if (segments.length < 3) {
    return { ok: false, reason: "image_key_missing_object_path" };
  }
  if (!SAFE_KEY_PATTERN.test(raw)) {
    return { ok: false, reason: "image_key_unsafe_characters" };
  }
  return { ok: true, key: raw };
}

/** Build the canonical app delivery URL with each key segment encoded once. */
function buildDeliveryUrl(appOrigin, key) {
  const encodedKey = key.split("/").map(encodeURIComponent).join("/");
  return `${appOrigin}/${encodedKey}`;
}

/**
 * Perform one anonymous full GET. No Range header. Redirects are handled
 * explicitly with redirect: "manual" and are NEVER followed.
 */
async function probePublicDelivery(url, options = {}) {
  const doFetch = options.fetchImpl || fetch;
  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? options.timeoutMs
    : DEFAULT_TIMEOUT_MS;
  const maxBytes = Number.isFinite(options.maxBytes)
    ? options.maxBytes
    : MAX_IMAGE_BYTES;
  let response;
  try {
    response = await doFetch(url, {
      method: "GET",
      headers: { "Cache-Control": "no-store" },
      credentials: "omit",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const name = error && error.name;
    if (name === "AbortError" || name === "TimeoutError") {
      return { ok: false, reason: "timeout" };
    }
    return { ok: false, reason: "network_error" };
  }

  const status = response.status;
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
    return { ok: false, reason: "http_forbidden", status };
  }
  if (status === 404 || status === 410) {
    await cancelResponseBody(response);
    return { ok: false, reason: "http_not_found", status };
  }
  if (status !== 200) {
    await cancelResponseBody(response);
    return { ok: false, reason: "http_unexpected_status", status };
  }

  const contentType = normalizeContentType(
    response.headers.get("content-type")
  );
  if (!ALLOWED_IMAGE_MIME_TYPES.has(contentType)) {
    await cancelResponseBody(response);
    return {
      ok: false,
      reason: "invalid_content_type",
      status,
      contentType,
    };
  }

  const bodyResult = await readBoundedBody(response, maxBytes);
  if (!bodyResult.ok) {
    return {
      ok: false,
      reason: bodyResult.reason,
      status,
      contentType,
    };
  }

  const imageResult = validateImageBuffer(bodyResult.body, contentType);
  if (!imageResult.ok) {
    return {
      ok: false,
      reason: imageResult.reason,
      status,
      contentType,
      format: imageResult.format,
    };
  }
  return {
    ok: true,
    status,
    contentType,
    format: imageResult.format,
  };
}

function formatConfigFailure(validation) {
  switch (validation.reason) {
    case "app_url_missing":
      return `${APP_URL_ENV} is required (application origin only).`;
    case "production_hostname_rejected":
      return "Production hostnames (marloo.shop / www.marloo.shop) are rejected. Use isolated staging/dev configuration.";
    case "app_url_userinfo":
    case "app_url_unsafe_form":
    case "app_url_malformed":
    case "app_url_unsupported_scheme":
    case "app_url_query_or_fragment":
    case "app_url_must_be_origin":
    case "app_url_missing_hostname":
    case "app_url_http_not_allowed":
    case "app_url_unexpected_port":
      return `${APP_URL_ENV} is invalid or unsafe (${validation.reason}).`;
    case "image_key_missing":
      return `${IMAGE_KEY_ENV} is required (an existing public/images/... storage key).`;
    case "image_key_wrong_namespace":
      return `${IMAGE_KEY_ENV} must be an exact public/images/... key (public/cms, private/documents and uploads/* are rejected).`;
    case "image_key_missing_object_path":
    case "image_key_bad_segments":
    case "image_key_unsafe_characters":
    case "image_key_whitespace":
    case "image_key_too_long":
      return `${IMAGE_KEY_ENV} is invalid (${validation.reason}).`;
    default:
      return "Configuration is invalid.";
  }
}

/**
 * Run the read-only check. Returns { skipped, exitCode, reason? }.
 * No network call happens when the opt-in flag is absent or config is invalid.
 */
async function runVerification(env = process.env, options = {}) {
  if (env[OPT_IN_FLAG] !== "1") {
    return { skipped: true, exitCode: EXIT_OK, reason: "opt_in_absent" };
  }
  const app = validateAppUrl(env[APP_URL_ENV]);
  if (!app.ok) {
    return {
      skipped: false,
      exitCode: EXIT_CONFIG,
      reason: app.reason,
      message: formatConfigFailure(app),
    };
  }
  const key = validatePublicImageKey(env[IMAGE_KEY_ENV]);
  if (!key.ok) {
    return {
      skipped: false,
      exitCode: EXIT_CONFIG,
      reason: key.reason,
      message: formatConfigFailure(key),
    };
  }

  const url = buildDeliveryUrl(app.origin, key.key);
  const probe = await probePublicDelivery(url, options);
  if (probe.ok) {
    return {
      skipped: false,
      exitCode: EXIT_OK,
      reason: "ok",
      status: probe.status,
      contentType: probe.contentType,
      format: probe.format,
    };
  }
  let exitCode = EXIT_HTTP;
  if (probe.reason === "timeout") {
    exitCode = EXIT_TIMEOUT;
  } else if (
    probe.reason === "network_error" ||
    probe.reason === "stream_error" ||
    probe.reason === "incomplete_body"
  ) {
    exitCode = EXIT_NETWORK;
  } else if (
    probe.reason === "invalid_content_type" ||
    probe.reason === "mime_signature_mismatch"
  ) {
    exitCode = EXIT_CONTENT_TYPE;
  } else if (probe.reason === "malformed_image") {
    exitCode = EXIT_MALFORMED_IMAGE;
  } else if (probe.reason === "size_limit_exceeded") {
    exitCode = EXIT_SIZE_LIMIT;
  } else if (probe.reason === "empty_body") {
    exitCode = EXIT_EMPTY_BODY;
  }
  return {
    skipped: false,
    exitCode,
    reason: probe.reason,
    status: probe.status,
    contentType: probe.contentType,
    format: probe.format,
  };
}

function logResult(result) {
  if (result.skipped) {
    console.log(
      `SKIPPED: read-only app-delivery check is opt-in. Re-run with ${OPT_IN_FLAG}=1.`
    );
    return;
  }
  if (result.exitCode === EXIT_CONFIG) {
    console.error(`FAIL[config] ${result.message}`);
    return;
  }
  if (result.exitCode === EXIT_OK) {
    console.log(
      `PASS app-mediated public image delivery: anonymous GET returned ${result.status} with content-type ${result.contentType} (detected ${result.format}; structural signature check only).`
    );
    console.log(
      "NOTE: this proves only app-route delivery for one existing public/images key. It is not a full image decoder and does not verify storage bucket policy, private/documents delivery, legacy uploads/*, or upload behavior."
    );
    return;
  }
  if (result.exitCode === EXIT_TIMEOUT) {
    console.error("FAIL[timeout] app delivery probe exceeded the bounded timeout.");
    return;
  }
  if (result.exitCode === EXIT_NETWORK) {
    console.error(
      `FAIL[network] app delivery probe could not complete (${result.reason}).`
    );
    return;
  }
  if (result.exitCode === EXIT_CONTENT_TYPE) {
    if (result.reason === "mime_signature_mismatch") {
      console.error(
        `FAIL[content-type] response Content-Type "${result.contentType}" does not match detected image format "${result.format}".`
      );
    } else {
      console.error(
        `FAIL[content-type] app route returned contentType="${result.contentType || "missing"}", which is not an allowlisted image type.`
      );
    }
    return;
  }
  if (result.exitCode === EXIT_MALFORMED_IMAGE) {
    console.error(
      "FAIL[malformed-image] response body is not a structurally valid image for its Content-Type."
    );
    return;
  }
  if (result.exitCode === EXIT_SIZE_LIMIT) {
    console.error(
      `FAIL[size-limit] response exceeds the maximum allowed size of ${MAX_IMAGE_BYTES} bytes.`
    );
    return;
  }
  if (result.exitCode === EXIT_EMPTY_BODY) {
    console.error(
      `FAIL[empty-body] app route returned ${result.status} with an empty body.`
    );
    return;
  }
  if (result.reason === "redirect_not_allowed") {
    console.error(
      `FAIL[http] app route answered with redirect status ${result.status}; redirects are not followed.`
    );
    return;
  }
  if (result.reason === "http_partial_content_not_allowed") {
    console.error(
      `FAIL[http] app route returned 206 Partial Content for a full GET; expected HTTP 200.`
    );
    return;
  }
  if (result.reason === "http_forbidden") {
    console.error(
      `FAIL[http] app route returned ${result.status} (anonymous access refused).`
    );
    return;
  }
  if (result.reason === "http_not_found") {
    console.error(
      `FAIL[http] app route returned ${result.status} (public key or public File record not found).`
    );
    return;
  }
  if (result.reason === "invalid_content_length") {
    console.error("FAIL[http] response Content-Length header is invalid.");
    return;
  }
  console.error(
    `FAIL[http] app route returned unexpected status ${result.status}.`
  );
}

async function main() {
  const result = await runVerification(process.env);
  logResult(result);
  return result.exitCode;
}

if (require.main === module) {
  main().then((code) => process.exit(code));
}

module.exports = {
  OPT_IN_FLAG,
  APP_URL_ENV,
  IMAGE_KEY_ENV,
  MAX_IMAGE_BYTES,
  ALLOWED_IMAGE_MIME_TYPES,
  validateAppUrl,
  validatePublicImageKey,
  buildDeliveryUrl,
  validateImageBuffer,
  probePublicDelivery,
  runVerification,
  logResult,
  main,
};
