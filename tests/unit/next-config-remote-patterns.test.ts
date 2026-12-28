/**
 * Phase 1B — Next.js optimizer hostnames follow the endpoint contract.
 *
 * `buildStorageRemotePatterns` (next.config.ts) must:
 *   - derive the ACTIVE storage hostname ONLY from the configured endpoint
 *     (no hard-coded Active hostname — c986913.parspack.net must never appear
 *     unless the endpoint itself resolves to it);
 *   - keep the fixed legacy hostname for READ/DISPLAY compatibility of
 *     pre-migration records;
 *   - preserve the public-namespace pathnames (public/images, public/cms) for
 *     every storage host;
 *   - contribute NO active host when the endpoint is unset or malformed
 *     (fail-closed), and never broaden the allowlist to other hosts.
 */
import { describe, expect, it } from "vitest";

import { buildStorageRemotePatterns } from "../../next.config";

const ACTIVE_ENDPOINT = "https://c986913.parspack.net";
const ACTIVE_HOST = "c986913.parspack.net";
const LEGACY_HOST = "c589564.parspack.net";
const NAMESPACE_PATHNAMES = ["/**/public/images/**", "/**/public/cms/**"];

function hostsFor(endpoint: string | undefined): string[] {
  return Array.from(
    new Set(buildStorageRemotePatterns(endpoint).map((p) => p.hostname))
  );
}

describe("next.config storage remotePatterns — endpoint-derived only", () => {
  it("derives the active hostname from LIARA_ENDPOINT and keeps the legacy host", () => {
    const hostnames = hostsFor(ACTIVE_ENDPOINT);
    expect(hostnames).toContain(ACTIVE_HOST);
    expect(hostnames).toContain(LEGACY_HOST);
    expect(hostnames).toHaveLength(2);
  });

  it("contains NO hard-coded Active hostname when the endpoint differs", () => {
    // A previous active host must vanish the moment the endpoint changes —
    // exactly the Phase 1B requirement.
    const hostnames = hostsFor("https://storage.example.test");
    expect(hostnames).not.toContain(ACTIVE_HOST);
    expect(hostnames).toEqual(["storage.example.test", LEGACY_HOST]);
  });

  it("contributes no active host when the endpoint is unset or malformed", () => {
    expect(hostsFor(undefined)).toEqual([LEGACY_HOST]);
    expect(hostsFor("")).toEqual([LEGACY_HOST]);
    expect(hostsFor("not-a-url")).toEqual([LEGACY_HOST]);
    // Non-http(s) endpoint schemes are not optimizer candidates.
    expect(hostsFor("ftp://c986913.parspack.net")).toEqual([LEGACY_HOST]);
  });

  it("deduplicates when the endpoint points at the legacy host", () => {
    expect(hostsFor(`https://${LEGACY_HOST}`)).toEqual([LEGACY_HOST]);
  });

  it("preserves the public-namespace pathnames for every storage host", () => {
    const patterns = buildStorageRemotePatterns(ACTIVE_ENDPOINT);
    expect(patterns.length).toBe(4); // 2 hosts × 2 namespaces
    for (const pattern of patterns) {
      expect(pattern.protocol).toBe("https");
      expect(NAMESPACE_PATHNAMES).toContain(pattern.pathname);
    }
    // Legacy host gets the same (namespace-restricted) treatment.
    for (const pattern of patterns.filter((p) => p.hostname === LEGACY_HOST)) {
      expect(NAMESPACE_PATHNAMES).toContain(pattern.pathname);
    }
  });

  it("emits only the endpoint-derived host plus the fixed legacy host", () => {
    // The builder's output is bounded by design: the endpoint-derived host
    // and the legacy host — nothing else (the app URL and localhost are
    // appended separately at config level, outside this builder).
    const hostnames = hostsFor("https://evil.example.test");
    expect(hostnames).toEqual(["evil.example.test", LEGACY_HOST]);
    expect(hostnames).not.toContain(ACTIVE_HOST);
  });
});
