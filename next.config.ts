import type { NextConfig } from "next";

const securityHeaders = [
  {
    key: "X-DNS-Prefetch-Control",
    value: "on",
  },
  {
    key: "X-XSS-Protection",
    value: "1; mode=block",
  },
  {
    key: "X-Frame-Options",
    value: "SAMEORIGIN",
  },
  {
    key: "X-Content-Type-Options",
    value: "nosniff",
  },
  {
    key: "Referrer-Policy",
    value: "strict-origin-when-cross-origin",
  },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=()",
  },
];

/**
 * Session 61 — hostname allowlist for next/image optimization.
 * Derived from env at config-load time (never from user input):
 *   - LIARA_ENDPOINT (S3-compatible storage) → its hostname — the ACTIVE
 *     storage host comes ONLY from this variable (Phase 1B: the previously
 *     hard-coded Active hostname c986913.parspack.net was removed; rotating
 *     the endpoint no longer leaves the old host trusted);
 *   - the fixed LEGACY storage hostname stays explicitly configured — READ/
 *     DISPLAY compatibility for records stored before the endpoint migration;
 *   - NEXT_PUBLIC_APP_URL (when set) → its hostname;
 *   - localhost (dev — any locally-served image URL).
 * Additive allowlist only — it never rewrites or blocks existing URLs.
 */
function hostnameOf(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    // Only http(s) endpoints are optimizer candidates — consistent with the
    // asset validators, which reject every other scheme.
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.hostname
      : null;
  } catch {
    return null;
  }
}

/** Read-only display compatibility — exact legacy storage hostname. */
const LEGACY_STORAGE_HOSTNAME = "c589564.parspack.net";

/** Namespace restrictions for every storage host (public objects only). */
const STORAGE_NAMESPACE_PATHNAMES = [
  "/**/public/images/**",
  "/**/public/cms/**",
] as const;

/** One https storage-host pattern restricted to the public namespaces. */
interface StorageRemotePattern {
  protocol: "https";
  hostname: string;
  pathname: string;
}

/**
 * Pure builder (exported for unit tests): optimizer patterns for the storage
 * hosts — the ACTIVE host derived from the configured endpoint, plus the fixed
 * legacy read-compat host. An unconfigured or malformed endpoint contributes
 * NO active host (fail-closed), the legacy host never disappears, and no
 * static Active hostname exists. The namespace pathnames are always preserved.
 */
export function buildStorageRemotePatterns(
  endpoint: string | undefined
): StorageRemotePattern[] {
  const activeHostname = hostnameOf(endpoint);
  const hostnames = Array.from(
    new Set(
      [activeHostname, LEGACY_STORAGE_HOSTNAME].filter(
        (h): h is string => Boolean(h)
      )
    )
  );
  return hostnames.flatMap((hostname) =>
    STORAGE_NAMESPACE_PATHNAMES.map((pathname) => ({
      protocol: "https" as const,
      hostname,
      pathname,
    }))
  );
}

const appUrlHostname = hostnameOf(process.env.NEXT_PUBLIC_APP_URL);

// Storage hosts serve BOTH public and private objects, so the optimizer is
// restricted to the public namespaces — host-only patterns would let legacy
// `uploads/*` and `private/documents/*` URLs through the image pipeline.
const remotePatterns: NonNullable<
  NextConfig["images"]
>["remotePatterns"] = [...buildStorageRemotePatterns(process.env.LIARA_ENDPOINT)];
if (appUrlHostname) {
  remotePatterns.push({ protocol: "https", hostname: appUrlHostname });
}
// Dev-only convenience: localhost (http + https) so locally-imported image
// URLs keep working through the optimizer.
remotePatterns.push(
  { protocol: "http", hostname: "localhost" },
  { protocol: "https", hostname: "localhost" }
);

const nextConfig: NextConfig = {
  /* config options here */
  reactCompiler: true,

  poweredByHeader: false,

  async headers() {
    return [
      {
        source: "/(.*)",
        headers: securityHeaders,
      },
    ];
  },

  // Image optimization (Session 61 — remotePatterns for next/image)
  images: {
    formats: ["image/avif", "image/webp"],
    deviceSizes: [640, 750, 828, 1080, 1200, 1920],
    imageSizes: [16, 32, 48, 64, 96, 128, 256, 384],
    remotePatterns,
  },

  // Compress responses
  compress: true,

  // Enable React strict mode
  reactStrictMode: true,
};

export default nextConfig;
