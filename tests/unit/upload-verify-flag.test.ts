/**
 * F-A3 — explicit UPLOAD_PUBLIC_VERIFY parsing and the production fail-fast
 * guard.
 *
 * Contract (src/lib/upload-verify-flag.ts + src/lib/constants.ts):
 *   - unset/empty → enabled (safe production default, NO configuration needed);
 *   - "1"/"true"/"0"/"false" (case-insensitive, trimmed) → explicit values;
 *   - ANY other value → "invalid" → fail-closed error (never silently mapped);
 *   - production + "0"/"false" → fail-fast at module load (constants guard);
 *   - development/test keep the controlled escape hatch.
 * No real services are contacted; no credential values are printed anywhere.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseUploadVerificationSetting } from "@/lib/upload-verify-flag";

const REQUIRED = ["MONGODB_URI", "NEXTAUTH_SECRET", "NEXTAUTH_URL"] as const;

// Next.js typings mark NODE_ENV read-only; tests intentionally override it.
const proc = process.env as { NODE_ENV: string; [key: string]: string | undefined };

function setProductionEnv(overrides: Record<string, string | undefined> = {}) {
  proc.NODE_ENV = "production";
  for (const name of REQUIRED) process.env[name] = `test-only-${name}`;
  // The constants guard also validates NEXT_PUBLIC_APP_URL — provide a valid
  // production-shaped value (test-only, not a real domain) so the import
  // reaches the UPLOAD_PUBLIC_VERIFY check.
  process.env.NEXT_PUBLIC_APP_URL = "https://verify-flag.test";
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

afterEach(() => {
  proc.NODE_ENV = "test";
  for (const name of REQUIRED) delete process.env[name];
  delete process.env.UPLOAD_PUBLIC_VERIFY;
  delete process.env.NEXT_PUBLIC_APP_URL;
  vi.resetModules();
});

describe("parseUploadVerificationSetting — explicit boolean parsing", () => {
  it("unset/empty → enabled (safe default)", () => {
    expect(parseUploadVerificationSetting(undefined)).toBe("enabled");
    expect(parseUploadVerificationSetting("")).toBe("enabled");
  });

  it("1/true (any case, trimmed) → enabled", () => {
    expect(parseUploadVerificationSetting("1")).toBe("enabled");
    expect(parseUploadVerificationSetting("true")).toBe("enabled");
    expect(parseUploadVerificationSetting(" TRUE ")).toBe("enabled");
  });

  it("0/false (any case, trimmed) → disabled", () => {
    expect(parseUploadVerificationSetting("0")).toBe("disabled");
    expect(parseUploadVerificationSetting("false")).toBe("disabled");
    expect(parseUploadVerificationSetting(" False ")).toBe("disabled");
  });

  it("unknown values → invalid (fail-closed, never silently enabled/disabled)", () => {
    for (const bad of ["yes", "off", "fals", "2", "on", "  "]) {
      expect(parseUploadVerificationSetting(bad)).toBe("invalid");
    }
  });
});

describe("production fail-fast (constants module guard)", () => {
  it("production + unset → no throw (verification enabled by default)", async () => {
    setProductionEnv({ UPLOAD_PUBLIC_VERIFY: undefined });
    await expect(import("@/lib/constants")).resolves.toBeDefined();
  });

  it("production + 1/true → no throw", async () => {
    setProductionEnv({ UPLOAD_PUBLIC_VERIFY: "1" });
    await expect(import("@/lib/constants")).resolves.toBeDefined();
  });

  it("production + 0 → FAIL FAST", async () => {
    setProductionEnv({ UPLOAD_PUBLIC_VERIFY: "0" });
    await expect(import("@/lib/constants")).rejects.toThrow(
      /UPLOAD_PUBLIC_VERIFY must not be disabled/
    );
  });

  it("production + false → FAIL FAST", async () => {
    setProductionEnv({ UPLOAD_PUBLIC_VERIFY: "false" });
    await expect(import("@/lib/constants")).rejects.toThrow(
      /UPLOAD_PUBLIC_VERIFY must not be disabled/
    );
  });

  it("production + invalid value → FAIL FAST with a clear message", async () => {
    setProductionEnv({ UPLOAD_PUBLIC_VERIFY: "yes" });
    await expect(import("@/lib/constants")).rejects.toThrow(
      /UPLOAD_PUBLIC_VERIFY has an invalid value/
    );
  });

  it("the fail-fast error never prints environment values", async () => {
    setProductionEnv({ UPLOAD_PUBLIC_VERIFY: "0" });
    try {
      await import("@/lib/constants");
      throw new Error("expected throw");
    } catch (error) {
      const message = (error as Error).message;
      expect(message).not.toContain("test-only-");
      expect(message).not.toMatch(/MONGODB|SECRET|URI/);
    }
  });
});
