/**
 * Explicit, single-source parsing for the `UPLOAD_PUBLIC_VERIFY` flag
 * (F-A3 / predeploy audit finding).
 *
 * Contract:
 *   - unset or empty string        → "enabled"  (the SAFE default; production
 *     keeps verification ON without any configuration);
 *   - "1" / "true" (case-insensitive, trimmed) → "enabled";
 *   - "0" / "false" (case-insensitive, trimmed) → "disabled" (escape hatch for
 *     local/test environments only);
 *   - ANY other value              → "invalid"  (fail-closed: callers must
 *     treat this as a configuration error — never silently map an unknown
 *     string to a behavior).
 *
 * Production additionally FAILS FAST on "disabled" and "invalid" at startup
 * (src/lib/constants.ts guard) — anonymous readability verification is
 * mandatory in production and must never be silently switched off.
 */
export type UploadVerificationSetting = "enabled" | "disabled" | "invalid";

export function parseUploadVerificationSetting(
  raw: string | undefined
): UploadVerificationSetting {
  if (raw === undefined || raw === "") return "enabled";
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true") return "enabled";
  if (normalized === "0" || normalized === "false") return "disabled";
  return "invalid";
}
