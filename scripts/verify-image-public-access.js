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
 *     response body (maximum 2 MiB) whose structural signature matches the
 *     Content-Type (PNG, JPEG, GIF, WebP, AVIF).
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
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const PRODUCTION_HOSTNAMES = new Set(["marloo.shop", "www.marloo.shop"]);
const ALLOWED_IMAGE_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
]);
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

const FORMAT_MIME = {
  png: "image/png",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
};

const SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce,
  0xcf,
]);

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

function normalizeContentType(value) {
  return String(value || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
}

function ascii(bytes, offset, length) {
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += String.fromCharCode(bytes[offset + i]);
  }
  return out;
}

function readU16BE(bytes, offset) {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function readU16LE(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readU32BE(bytes, offset) {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function readU32LE(bytes, offset) {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

function readU64BE(bytes, offset) {
  let value = BigInt(0);
  for (let i = 0; i < 8; i += 1) {
    value = (value << BigInt(8)) | BigInt(bytes[offset + i]);
  }
  return value;
}

function detectFormat(bytes) {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "png";
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    return "jpeg";
  }
  if (bytes.length >= 6) {
    const gif = ascii(bytes, 0, 6);
    if (gif === "GIF87a" || gif === "GIF89a") return "gif";
  }
  if (
    bytes.length >= 12 &&
    ascii(bytes, 0, 4) === "RIFF" &&
    ascii(bytes, 8, 4) === "WEBP"
  ) {
    return "webp";
  }
  if (bytes.length >= 8 && ascii(bytes, 4, 4) === "ftyp") {
    return "avif";
  }
  return null;
}

/** PNG: signature, first IHDR (13 bytes), at least one IDAT, IEND at end. */
function isValidPng(bytes) {
  if (bytes.length < 33) return false;
  let pos = 8;
  let seenIhdr = false;
  let seenIdat = false;
  while (pos + 12 <= bytes.length) {
    const length = readU32BE(bytes, pos);
    if (length > 0x7fffffff) return false;
    const type = ascii(bytes, pos + 4, 4);
    if (!/^[A-Za-z]{4}$/.test(type)) return false;
    const dataStart = pos + 8;
    const dataEnd = dataStart + length;
    const crcEnd = dataEnd + 4;
    if (crcEnd > bytes.length) return false;

    if (!seenIhdr) {
      if (type !== "IHDR" || length !== 13) return false;
      const width = readU32BE(bytes, dataStart);
      const height = readU32BE(bytes, dataStart + 4);
      const bitDepth = bytes[dataStart + 8];
      const colorType = bytes[dataStart + 9];
      const compression = bytes[dataStart + 10];
      const filter = bytes[dataStart + 11];
      const interlace = bytes[dataStart + 12];
      if (width === 0 || height === 0) return false;
      if (![1, 2, 4, 8, 16].includes(bitDepth)) return false;
      if (![0, 2, 3, 4, 6].includes(colorType)) return false;
      if (colorType === 3 && bitDepth === 16) return false;
      if (compression !== 0 || filter !== 0) return false;
      if (interlace !== 0 && interlace !== 1) return false;
      seenIhdr = true;
    } else if (type === "IHDR") {
      return false;
    } else if (type === "IDAT") {
      seenIdat = true;
    } else if (type === "IEND") {
      if (length !== 0 || !seenIdat || crcEnd !== bytes.length) return false;
      return true;
    }
    pos = crcEnd;
  }
  return false;
}

/** JPEG: SOI, marker segments, SOF dimensions, SOS entropy data, and EOI. */
function isValidJpeg(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return false;
  }
  let pos = 2;
  let seenSof = false;
  let seenSos = false;
  while (pos < bytes.length) {
    if (bytes[pos] !== 0xff) return false;
    let markerPos = pos;
    while (markerPos < bytes.length && bytes[markerPos] === 0xff) {
      markerPos += 1;
    }
    if (markerPos >= bytes.length) return false;
    const marker = bytes[markerPos];
    const next = markerPos + 1;
    if (marker === 0x00 || marker === 0xd8) return false;
    if (marker === 0xd9) {
      return seenSof && seenSos && next === bytes.length;
    }
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      pos = next;
      continue;
    }
    if (next + 2 > bytes.length) return false;
    const segmentLength = readU16BE(bytes, next);
    if (segmentLength < 2) return false;
    const segmentEnd = next + segmentLength;
    if (segmentEnd > bytes.length) return false;
    const dataStart = next + 2;
    const dataLength = segmentLength - 2;

    if (SOF_MARKERS.has(marker)) {
      if (dataLength < 6) return false;
      const precision = bytes[dataStart];
      const height = readU16BE(bytes, dataStart + 1);
      const width = readU16BE(bytes, dataStart + 3);
      const components = bytes[dataStart + 5];
      if (precision < 2 || precision > 16) return false;
      if (width === 0 || height === 0 || components === 0) return false;
      if (dataLength < 6 + 3 * components) return false;
      seenSof = true;
      pos = segmentEnd;
    } else if (marker === 0xda) {
      if (!seenSof) return false;
      if (dataLength < 4) return false;
      const components = bytes[dataStart];
      if (components < 1) return false;
      if (dataLength < 1 + 2 * components + 3) return false;
      seenSos = true;
      let j = segmentEnd;
      let foundMarker = false;
      while (j < bytes.length) {
        if (bytes[j] === 0xff) {
          if (j + 1 >= bytes.length) return false;
          const nextByte = bytes[j + 1];
          if (nextByte === 0x00 || (nextByte >= 0xd0 && nextByte <= 0xd7)) {
            j += 2;
            continue;
          }
          pos = j;
          foundMarker = true;
          break;
        }
        j += 1;
      }
      if (!foundMarker) return false;
    } else {
      pos = segmentEnd;
    }
  }
  return false;
}

/** GIF: GIF87a/GIF89a header, screen descriptor, blocks, image, trailer. */
function isValidGif(bytes) {
  if (bytes.length < 14) return false;
  const signature = ascii(bytes, 0, 6);
  if (signature !== "GIF87a" && signature !== "GIF89a") return false;
  if (readU16LE(bytes, 6) === 0 || readU16LE(bytes, 8) === 0) return false;
  const packed = bytes[10];
  let pos = 13;
  if ((packed & 0x80) !== 0) {
    const entries = 1 << ((packed & 0x07) + 1);
    const tableSize = 3 * entries;
    if (pos + tableSize > bytes.length) return false;
    pos += tableSize;
  }
  let seenImage = false;
  while (pos < bytes.length) {
    const block = bytes[pos];
    if (block === 0x3b) {
      return seenImage && pos + 1 === bytes.length;
    }
    if (block === 0x2c) {
      if (pos + 10 > bytes.length) return false;
      const imagePacked = bytes[pos + 9];
      pos += 10;
      if ((imagePacked & 0x80) !== 0) {
        const entries = 1 << ((imagePacked & 0x07) + 1);
        const tableSize = 3 * entries;
        if (pos + tableSize > bytes.length) return false;
        pos += tableSize;
      }
      if (pos >= bytes.length) return false;
      pos += 1; // LZW minimum code size
      let done = false;
      while (pos < bytes.length) {
        const size = bytes[pos];
        pos += 1;
        if (size === 0) {
          done = true;
          break;
        }
        if (pos + size > bytes.length) return false;
        pos += size;
      }
      if (!done) return false;
      seenImage = true;
    } else if (block === 0x21) {
      if (pos + 2 > bytes.length) return false;
      pos += 2;
      let done = false;
      while (pos < bytes.length) {
        const size = bytes[pos];
        pos += 1;
        if (size === 0) {
          done = true;
          break;
        }
        if (pos + size > bytes.length) return false;
        pos += size;
      }
      if (!done) return false;
    } else {
      return false;
    }
  }
  return false;
}

/** WebP: RIFF/WEBP sizes, bounded chunks, and a valid VP8/VP8L/ANMF payload. */
function isValidWebp(bytes) {
  if (bytes.length < 20) return false;
  if (ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WEBP") {
    return false;
  }
  const riffSize = readU32LE(bytes, 4);
  if (riffSize + 8 !== bytes.length) return false;
  let pos = 12;
  let seenPayload = false;
  while (pos < bytes.length) {
    if (pos + 8 > bytes.length) return false;
    const fourcc = ascii(bytes, pos, 4);
    const chunkSize = readU32LE(bytes, pos + 4);
    const dataStart = pos + 8;
    const dataEnd = dataStart + chunkSize;
    if (dataEnd > bytes.length) return false;
    const paddedEnd = dataEnd + (chunkSize & 1);
    if (paddedEnd > bytes.length) return false;

    if (fourcc === "VP8 ") {
      if (chunkSize < 10) return false;
      if (
        bytes[dataStart + 3] !== 0x9d ||
        bytes[dataStart + 4] !== 0x01 ||
        bytes[dataStart + 5] !== 0x2a
      ) {
        return false;
      }
      const width = readU16LE(bytes, dataStart + 6) & 0x3fff;
      const height = readU16LE(bytes, dataStart + 8) & 0x3fff;
      if (width === 0 || height === 0) return false;
      seenPayload = true;
    } else if (fourcc === "VP8L") {
      if (chunkSize < 5 || bytes[dataStart] !== 0x2f) return false;
      seenPayload = true;
    } else if (fourcc === "VP8X") {
      if (chunkSize !== 10) return false;
    } else if (fourcc === "ANMF") {
      if (chunkSize < 16) return false;
      seenPayload = true;
    } else if (
      fourcc === "ANIM" ||
      fourcc === "ALPH" ||
      fourcc === "ICCP" ||
      fourcc === "EXIF" ||
      fourcc === "XMP "
    ) {
      // Structural container chunk; bounds already checked.
    } else {
      return false;
    }
    pos = paddedEnd;
  }
  return seenPayload && pos === bytes.length;
}

/** AVIF: ISO-BMFF top-level boxes; first must be ftyp with avif/avis brand. */
function isValidAvif(bytes) {
  if (bytes.length < 24) return false;
  let pos = 0;
  let seenFtyp = false;
  let seenOther = false;
  while (pos < bytes.length) {
    if (pos + 8 > bytes.length) return false;
    let boxSize = readU32BE(bytes, pos);
    const type = ascii(bytes, pos + 4, 4);
    if (!/^[A-Za-z0-9 ]{4}$/.test(type)) return false;
    let headerSize = 8;
    if (boxSize === 1) {
      if (pos + 16 > bytes.length) return false;
      const largeSize = readU64BE(bytes, pos + 8);
      if (largeSize > BigInt(Number.MAX_SAFE_INTEGER)) return false;
      boxSize = Number(largeSize);
      headerSize = 16;
    } else if (boxSize === 0) {
      boxSize = bytes.length - pos;
    }
    if (boxSize < headerSize || pos + boxSize > bytes.length) return false;

    if (!seenFtyp) {
      if (type !== "ftyp" || boxSize < 16 || boxSize % 4 !== 0) return false;
      const brands = [ascii(bytes, pos + headerSize, 4)];
      for (
        let offset = pos + headerSize + 8;
        offset + 4 <= pos + boxSize;
        offset += 4
      ) {
        brands.push(ascii(bytes, offset, 4));
      }
      if (!brands.some((brand) => brand === "avif" || brand === "avis")) {
        return false;
      }
      seenFtyp = true;
    } else {
      seenOther = true;
    }
    pos += boxSize;
  }
  return seenFtyp && seenOther && pos === bytes.length;
}

const FORMAT_VALIDATORS = {
  png: isValidPng,
  jpeg: isValidJpeg,
  gif: isValidGif,
  webp: isValidWebp,
  avif: isValidAvif,
};

/**
 * Validate response bytes against the declared image Content-Type using
 * structural/signature checks only. Returns { ok, format, mime } or a failure.
 */
function validateImageBuffer(buffer, contentType) {
  const mime = normalizeContentType(contentType);
  if (!ALLOWED_IMAGE_MIME_TYPES.has(mime)) {
    return { ok: false, reason: "invalid_content_type" };
  }
  const bytes =
    buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer || []);
  const format = detectFormat(bytes);
  if (!format) {
    return { ok: false, reason: "malformed_image" };
  }
  if (!FORMAT_VALIDATORS[format](bytes)) {
    return { ok: false, reason: "malformed_image", format };
  }
  if (FORMAT_MIME[format] !== mime) {
    return { ok: false, reason: "mime_signature_mismatch", format, mime };
  }
  return { ok: true, format, mime };
}

async function cancelResponseBody(response) {
  try {
    await response.body?.cancel();
  } catch {
    /* body already closed */
  }
}

function readContentLength(response) {
  if (typeof response.headers.get !== "function") {
    return { ok: true, value: null };
  }
  const raw = response.headers.get("content-length");
  if (raw === null) return { ok: true, value: null };
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return { ok: false, reason: "invalid_content_length" };
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) {
    return { ok: false, reason: "invalid_content_length" };
  }
  return { ok: true, value };
}

function classifyStreamError(error) {
  const name = error && error.name;
  if (name === "AbortError" || name === "TimeoutError") return "timeout";
  return "stream_error";
}

/**
 * Read the response body with a hard byte limit. Rejects before reading when
 * Content-Length exceeds the limit, and enforces the limit while streaming.
 */
async function readBoundedBody(response, maxBytes) {
  const declared = readContentLength(response);
  if (!declared.ok) {
    await cancelResponseBody(response);
    return { ok: false, reason: declared.reason };
  }
  if (declared.value !== null) {
    if (declared.value > maxBytes) {
      await cancelResponseBody(response);
      return { ok: false, reason: "size_limit_exceeded" };
    }
    if (declared.value === 0) {
      await cancelResponseBody(response);
      return { ok: false, reason: "empty_body" };
    }
  }
  if (!response.body || typeof response.body.getReader !== "function") {
    return {
      ok: false,
      reason: declared.value === null ? "empty_body" : "incomplete_body",
    };
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          /* body already closed */
        }
        return { ok: false, reason: "size_limit_exceeded" };
      }
      chunks.push(value);
    }
  } catch (error) {
    try {
      await reader.cancel();
    } catch {
      /* body already closed */
    }
    return { ok: false, reason: classifyStreamError(error) };
  }

  if (total === 0) return { ok: false, reason: "empty_body" };
  if (declared.value !== null && total !== declared.value) {
    return { ok: false, reason: "incomplete_body" };
  }
  const body = Buffer.concat(chunks, total);
  return { ok: true, body };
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
    return { ok: false, reason: "redirect_not_allowed", status };
  }
  if (status === 206) {
    return { ok: false, reason: "http_partial_content_not_allowed", status };
  }
  if (status === 401 || status === 403) {
    return { ok: false, reason: "http_forbidden", status };
  }
  if (status === 404 || status === 410) {
    return { ok: false, reason: "http_not_found", status };
  }
  if (status !== 200) {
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
