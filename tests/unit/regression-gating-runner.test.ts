/**
 * Phase S3 — regression runner real-Storage gate tests.
 *
 * These tests exercise the ACTUAL `scripts/run-regression.js` loop through its
 * injected, fake `execSuite`/`clearLoginRateLimits` hooks. No real suite is
 * spawned, no dev server or DB is contacted, and no Storage provider request
 * (PutObject / GetObject / DeleteObject) is ever made.
 */
import { describe, expect, it, vi } from "vitest";
import {
  STORAGE_SUITES,
  getSuiteGateDecision,
  isRealStorageEnabled,
} from "../../scripts/lib/regression-gating";
import { runAll } from "../../scripts/run-regression";

const STORAGE_A = "verify-upload-repro";
const STORAGE_B = "verify-upload-formats";
const NON_STORAGE = "verify-health";

type RunnerOptions = {
  suites?: string[];
  env?: unknown;
  execSuite?: (name: string) => string;
  clearLoginRateLimits?: () => Promise<void>;
  log?: (...args: unknown[]) => void;
  write?: (text: string) => void;
};

function makeHarness(env: unknown, suites: string[] = [STORAGE_A, STORAGE_B, NON_STORAGE]) {
  const logs: string[] = [];
  const exec = vi.fn((name: string) => `PASS ${name}`);
  const clear = vi.fn(async () => {});
  const run = (overrides: RunnerOptions = {}) =>
    runAll(true, {
      suites,
      env,
      execSuite: exec,
      clearLoginRateLimits: clear,
      log: (...args: unknown[]) => {
        logs.push(args.map((a) => String(a)).join(" "));
      },
      write: (text: string) => {
        logs.push(text);
      },
      ...overrides,
    });
  return { run, exec, clear, logs };
}

describe("Phase S3 runner gate: disabled by default (fail-closed)", () => {
  it("unset REGRESSION_REAL_STORAGE → both storage suites are gated and never executed", async () => {
    const { run, exec, logs } = makeHarness({});
    const summary = await run();
    expect(exec.mock.calls.map((c) => c[0])).toEqual([NON_STORAGE]);
    expect(summary.gated.map((r: { name: string }) => r.name)).toEqual([STORAGE_A, STORAGE_B]);
    expect(summary.exitCode).toBe(0);
    expect(logs.join("\n")).toContain("SKIP (gated");
    expect(logs.join("\n")).toContain("SKIP (gated)  " + STORAGE_A);
    expect(logs.join("\n")).toContain("SKIP (gated)  " + STORAGE_B);
    expect(logs.join("\n")).toContain("Gated: 2");
  });

  it('value "0" → both storage suites are gated and never executed', async () => {
    const { run, exec } = makeHarness({ REGRESSION_REAL_STORAGE: "0" });
    const summary = await run();
    expect(exec.mock.calls.map((c) => c[0])).toEqual([NON_STORAGE]);
    expect(summary.gated.map((r: { name: string }) => r.name)).toEqual([STORAGE_A, STORAGE_B]);
  });

  it('value "false" → both storage suites are gated and never executed', async () => {
    const { run, exec } = makeHarness({ REGRESSION_REAL_STORAGE: "false" });
    const summary = await run();
    expect(exec.mock.calls.map((c) => c[0])).toEqual([NON_STORAGE]);
    expect(summary.gated.map((r: { name: string }) => r.name)).toEqual([STORAGE_A, STORAGE_B]);
  });

  it('value "true" → both storage suites are gated and never executed', async () => {
    const { run, exec } = makeHarness({ REGRESSION_REAL_STORAGE: "true" });
    const summary = await run();
    expect(exec.mock.calls.map((c) => c[0])).toEqual([NON_STORAGE]);
    expect(summary.gated.map((r: { name: string }) => r.name)).toEqual([STORAGE_A, STORAGE_B]);
  });

  it("other non-exact values (empty, yes, whitespace) stay fail-closed", async () => {
    for (const value of ["", "yes", " 1", "1 ", "TRUE", "01"]) {
      const { run, exec } = makeHarness({ REGRESSION_REAL_STORAGE: value });
      const summary = await run();
      expect(exec.mock.calls.map((c) => c[0])).toEqual([NON_STORAGE]);
      expect(summary.gated).toHaveLength(2);
    }
  });

  it("non-Storage suites keep their normal behavior while the gate is disabled", async () => {
    const { run, exec, clear } = makeHarness({}, [NON_STORAGE]);
    const summary = await run();
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledWith(NON_STORAGE);
    expect(clear).toHaveBeenCalledTimes(1);
    expect(summary.passed).toBe(1);
    expect(summary.failed).toHaveLength(0);
    expect(summary.skipped).toHaveLength(0);
    expect(summary.gated).toHaveLength(0);
    expect(summary.exitCode).toBe(0);
  });

  it("SKIPPED (gated) is reported, never PASS, and gated suites are not counted as failures", async () => {
    const { run, logs } = makeHarness({});
    const summary = await run();
    const joined = logs.join("\n");
    expect(joined).toContain(`  SKIP (gated)  ${STORAGE_A}`);
    expect(joined).toContain(`  SKIP (gated)  ${STORAGE_B}`);
    expect(joined).not.toContain(`  PASS  ${STORAGE_A}`);
    expect(joined).not.toContain(`  PASS  ${STORAGE_B}`);
    expect(joined).not.toContain(`  FAIL  ${STORAGE_A}`);
    expect(joined).not.toContain(`  FAIL  ${STORAGE_B}`);
    expect(summary.failed).toHaveLength(0);
    expect(summary.exitCode).toBe(0);
  });

  it("a read error or invalid env object never enables execution", async () => {
    const throwingEnv = {};
    Object.defineProperty(throwingEnv, "REGRESSION_REAL_STORAGE", {
      enumerable: true,
      get() {
        throw new Error("settings read failed");
      },
    });
    const { run, exec } = makeHarness(throwingEnv);
    const summary = await run();
    expect(exec).not.toHaveBeenCalledWith(STORAGE_A);
    expect(exec).not.toHaveBeenCalledWith(STORAGE_B);
    expect(summary.gated).toHaveLength(2);
    expect(getSuiteGateDecision(STORAGE_A, throwingEnv as never)).toMatchObject({
      allowed: false,
      gated: true,
    });
    expect(getSuiteGateDecision(STORAGE_A, null as never)).toMatchObject({
      allowed: false,
      gated: true,
    });
    expect(isRealStorageEnabled(throwingEnv as never)).toBe(false);
  });

  it("in disabled mode the runner makes zero calls toward Storage suites (no provider access)", async () => {
    const forbidden = vi.fn((name: string) => {
      throw new Error(`Storage suite executed while disabled: ${name}`);
    });
    const { run } = makeHarness({});
    const summary = await run({ execSuite: forbidden });
    expect(forbidden.mock.calls.map((c) => c[0])).toEqual([NON_STORAGE]);
    expect(forbidden).not.toHaveBeenCalledWith(STORAGE_A);
    expect(forbidden).not.toHaveBeenCalledWith(STORAGE_B);
    expect(summary.gated).toHaveLength(2);
  });
});

describe("Phase S3 runner gate: explicit opt-in only", () => {
  it('exact value "1" opens the gate (fake exec only — no real suite runs)', async () => {
    const { run, exec } = makeHarness({ REGRESSION_REAL_STORAGE: "1" });
    const summary = await run();
    expect(exec.mock.calls.map((c) => c[0])).toEqual([STORAGE_A, STORAGE_B, NON_STORAGE]);
    expect(summary.gated).toHaveLength(0);
    expect(summary.passed).toBe(3);
    expect(summary.exitCode).toBe(0);
    expect(getSuiteGateDecision(STORAGE_A, { REGRESSION_REAL_STORAGE: "1" })).toMatchObject({
      allowed: true,
      gated: false,
    });
  });

  it("gate module and runner agree on the guarded suite list", () => {
    expect(STORAGE_SUITES).toEqual([STORAGE_A, STORAGE_B]);
    for (const name of STORAGE_SUITES) {
      expect(getSuiteGateDecision(name, {} as never)).toMatchObject({ allowed: false, gated: true });
      expect(getSuiteGateDecision(name, { REGRESSION_REAL_STORAGE: "1" } as never)).toMatchObject({
        allowed: true,
        gated: false,
      });
    }
    expect(getSuiteGateDecision(NON_STORAGE, {} as never)).toMatchObject({ allowed: true, gated: false });
  });
});
