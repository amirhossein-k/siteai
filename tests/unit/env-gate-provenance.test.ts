import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  isRealStorageEnabled,
  getEffectiveRealStorageEnvValue,
  createRealStorageChildEnv,
} from "../../scripts/lib/regression-gating";

/**
 * Phase S3 remediation — environment provenance for the real-Storage gate.
 *
 * These tests simulate invocation-level env values and local `.env.local`
 * files with temporary fixtures only. They never read or modify the user's
 * real `.env.local`, never spawn a real suite/runner, never connect to
 * MongoDB, and never touch Storage or the network.
 */
const ENV_KEY = "REGRESSION_REAL_STORAGE";
const OTHER_KEY = "MARLOO_ENV_FIXTURE_OTHER";
const ROOT = path.resolve(__dirname, "../..");
const GATING_MODULE = path.join(ROOT, "scripts/lib/regression-gating.js");

let envSnapshot: Record<string, string> = {};
const tempDirs: string[] = [];

function setEnv(env: Record<string, string | undefined>, key: string, value: string | undefined) {
  if (value === undefined) delete env[key];
  else env[key] = value;
}

function setInvocation(value: string | undefined) {
  setEnv(process.env, ENV_KEY, value);
}

function writeEnvFixture(lines: string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "marloo-env-gate-"));
  tempDirs.push(dir);
  const file = path.join(dir, ".env.local");
  fs.writeFileSync(file, lines.join("\n"), "utf8");
  return file;
}

function runWorkerGateChild(
  env: Record<string, string | undefined> = process.env
): boolean {
  const code =
    `const { isRealStorageEnabled } = require(${JSON.stringify(GATING_MODULE)});` +
    `process.stdout.write(isRealStorageEnabled(process.env) ? "1" : "0");`;
  const cleanEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") cleanEnv[key] = value;
  }
  const res = spawnSync(process.execPath, ["-e", code], {
    cwd: ROOT,
    env: cleanEnv as unknown as NodeJS.ProcessEnv,
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`worker gate child failed: ${res.stderr || res.error}`);
  }
  return res.stdout.trim() === "1";
}

async function evaluateRunnerScenario(
  invocation: string | undefined,
  localLines: string[]
) {
  setInvocation(invocation);
  vi.resetModules();
  const runner = await import("../../scripts/run-regression");
  const envFile = writeEnvFixture([...localLines, `${OTHER_KEY}=loaded`]);
  runner.loadLocalEnvFile(envFile, process.env);
  // Simulate a hostile/dotenv-style loader that writes the local file value
  // into process.env after module import. The gate must still use the
  // immutable invocation snapshot captured at the invocation boundary.
  const localGateLine = localLines.find((line) =>
    line.startsWith(`${ENV_KEY}=`)
  );
  if (localGateLine) {
    process.env[ENV_KEY] = localGateLine.slice(ENV_KEY.length + 1);
  }
  const exec = vi.fn((name: string) => `PASS ${name}`);
  const summary = await runner.runAll(true, {
    suites: ["verify-upload-repro", "verify-upload-formats"],
    execSuite: exec,
    clearLoginRateLimits: async () => {},
    log: () => {},
    write: () => {},
  });
  const childEnv = runner.buildSuiteChildEnv();
  return {
    summary,
    exec,
    otherLoaded: process.env[OTHER_KEY],
    childGateValue: childEnv[ENV_KEY],
  };
}

async function evaluatePlaywrightScenario(
  invocation: string | undefined,
  localLines: string[]
) {
  setInvocation(invocation);
  vi.resetModules();
  await import("../../playwright.config");
  const normalized = process.env[ENV_KEY];
  const envFile = writeEnvFixture([...localLines, `${OTHER_KEY}=loaded`]);
  const { loadEnv } = await import("../../tests/e2e/helpers/db");
  // Global setup runs in the main process after config capture.
  loadEnv(envFile, process.env);
  // Worker beforeAll/connectDb calls loadEnv again in the forked worker env.
  loadEnv(envFile, process.env);
  return {
    normalized,
    enabled: isRealStorageEnabled(process.env),
    workerEnabled: runWorkerGateChild(process.env),
    otherLoaded: process.env[OTHER_KEY],
  };
}

beforeEach(() => {
  envSnapshot = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") envSnapshot[key] = value;
  }
});

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in envSnapshot)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(envSnapshot)) {
    if (process.env[key] !== value) process.env[key] = value;
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
  vi.resetModules();
});

const scenarios: Array<{
  label: string;
  invocation: string | undefined;
  localLines: string[];
  expectEnabled: boolean;
}> = [
  {
    label: "invocation missing; .env.local supplies \"1\" -> disabled",
    invocation: undefined,
    localLines: [`${ENV_KEY}=1`],
    expectEnabled: false,
  },
  {
    label: "invocation empty; .env.local supplies \"1\" -> disabled",
    invocation: "",
    localLines: [`${ENV_KEY}=1`],
    expectEnabled: false,
  },
  {
    label: "invocation \"0\"; .env.local supplies \"1\" -> disabled",
    invocation: "0",
    localLines: [`${ENV_KEY}=1`],
    expectEnabled: false,
  },
  {
    label: "invocation \"true\"; .env.local supplies \"1\" -> disabled",
    invocation: "true",
    localLines: [`${ENV_KEY}=1`],
    expectEnabled: false,
  },
  {
    label: "invocation \"1\"; .env.local supplies \"0\" -> enabled",
    invocation: "1",
    localLines: [`${ENV_KEY}=0`],
    expectEnabled: true,
  },
  {
    label: "invocation \"1\"; .env.local supplies \"true\" -> enabled",
    invocation: "1",
    localLines: [`${ENV_KEY}=true`],
    expectEnabled: true,
  },
  {
    label: "invocation \"1\"; .env.local omits the variable -> enabled",
    invocation: "1",
    localLines: ["# no gate variable"],
    expectEnabled: true,
  },
];

for (const scenario of scenarios) {
  describe(`env provenance: ${scenario.label}`, () => {
    it("regression runner gate and child env use the invocation value only", async () => {
      const res = await evaluateRunnerScenario(
        scenario.invocation,
        scenario.localLines
      );
      expect(res.otherLoaded).toBe("loaded");
      if (scenario.expectEnabled) {
        expect(res.summary.gated).toHaveLength(0);
        expect(res.exec).toHaveBeenCalledWith("verify-upload-repro");
        expect(res.exec).toHaveBeenCalledWith("verify-upload-formats");
        expect(res.childGateValue).toBe("1");
      } else {
        expect(res.summary.gated).toHaveLength(2);
        expect(res.exec).not.toHaveBeenCalledWith("verify-upload-repro");
        expect(res.exec).not.toHaveBeenCalledWith("verify-upload-formats");
        expect(res.childGateValue).toBe("0");
      }
    });

    it("Playwright config, global setup and worker keep the invocation gate", async () => {
      const res = await evaluatePlaywrightScenario(
        scenario.invocation,
        scenario.localLines
      );
      expect(res.otherLoaded).toBe("loaded");
      expect(res.normalized).toBe(scenario.expectEnabled ? "1" : "0");
      expect(res.enabled).toBe(scenario.expectEnabled);
      expect(res.workerEnabled).toBe(scenario.expectEnabled);
    });
  });
}

describe("env provenance: child-process propagation and local-file markers", () => {
  it("propagates the invocation decision to an actual child process", () => {
    setInvocation(undefined);
    process.env[ENV_KEY] = "1"; // simulated .env.local pollution in parent
    const disabledChildEnv = createRealStorageChildEnv(process.env, {} as never);
    expect(disabledChildEnv[ENV_KEY]).toBe("0");
    expect(runWorkerGateChild(disabledChildEnv)).toBe(false);

    const enabledChildEnv = createRealStorageChildEnv(
      { ...process.env, [ENV_KEY]: "0" },
      { [ENV_KEY]: "1" } as never
    );
    expect(enabledChildEnv[ENV_KEY]).toBe("1");
    expect(runWorkerGateChild(enabledChildEnv)).toBe(true);
  });

  it("does not trust a gate marker supplied only by a local env file", async () => {
    setInvocation(undefined);
    vi.resetModules();
    const runner = await import("../../scripts/run-regression");
    const envFile = writeEnvFixture([`${ENV_KEY}=1`, `${OTHER_KEY}=loaded`]);

    const runnerTarget: Record<string, string | undefined> = {};
    runner.loadLocalEnvFile(envFile, runnerTarget as never);
    expect(runnerTarget[ENV_KEY]).toBeUndefined();
    expect(runnerTarget[OTHER_KEY]).toBe("loaded");

    const { loadEnv } = await import("../../tests/e2e/helpers/db");
    const playwrightTarget: Record<string, string | undefined> = {};
    loadEnv(envFile, playwrightTarget);
    expect(playwrightTarget[ENV_KEY]).toBeUndefined();
    expect(playwrightTarget[OTHER_KEY]).toBe("loaded");
    expect(isRealStorageEnabled(playwrightTarget as never)).toBe(false);
  });

  it("keeps the effective child env value exact-1 only", () => {
    expect(getEffectiveRealStorageEnvValue({} as never)).toBe("0");
    expect(getEffectiveRealStorageEnvValue({ [ENV_KEY]: "" } as never)).toBe("0");
    expect(getEffectiveRealStorageEnvValue({ [ENV_KEY]: "true" } as never)).toBe("0");
    expect(getEffectiveRealStorageEnvValue({ [ENV_KEY]: "1" } as never)).toBe("1");
  });
});

describe("env provenance: case-insensitive local-file key exclusion", () => {
  const variants = [
    "REGRESSION_REAL_STORAGE",
    "regression_real_storage",
    "Regression_Real_Storage",
    "rEgReSsIoN_rEaL_sToRaGe",
  ];

  for (const variant of variants) {
    it(`runner loader rejects ${variant} and keeps unrelated keys`, async () => {
      vi.resetModules();
      const runner = await import("../../scripts/run-regression");
      const envFile = writeEnvFixture([`${variant}=1`, `${OTHER_KEY}=loaded`]);
      const target: Record<string, string | undefined> = {};
      runner.loadLocalEnvFile(envFile, target as never);
      expect(target[OTHER_KEY]).toBe("loaded");
      expect(Object.keys(target).filter((k) => k.toUpperCase() === ENV_KEY)).toEqual([]);
      expect(isRealStorageEnabled(target as never)).toBe(false);
    });

    it(`Playwright db loader rejects ${variant} and keeps unrelated keys`, async () => {
      const envFile = writeEnvFixture([`${variant}=1`, `${OTHER_KEY}=loaded`]);
      const { loadEnv } = await import("../../tests/e2e/helpers/db");
      const target: Record<string, string | undefined> = {};
      loadEnv(envFile, target);
      expect(target[OTHER_KEY]).toBe("loaded");
      expect(Object.keys(target).filter((k) => k.toUpperCase() === ENV_KEY)).toEqual([]);
      expect(isRealStorageEnabled(target as never)).toBe(false);
    });
  }

  it("case variants do not create any gate key in real process.env", async () => {
    setInvocation(undefined);
    vi.resetModules();
    const runner = await import("../../scripts/run-regression");
    const runnerFile = writeEnvFixture(["regression_real_storage=1"]);
    runner.loadLocalEnvFile(runnerFile, process.env);
    expect(
      Object.keys(process.env).filter((k) => k.toUpperCase() === ENV_KEY)
    ).toEqual([]);
    expect(isRealStorageEnabled(process.env)).toBe(false);

    const dbFile = writeEnvFixture(["Regression_Real_Storage=1"]);
    const { loadEnv } = await import("../../tests/e2e/helpers/db");
    loadEnv(dbFile, process.env);
    expect(
      Object.keys(process.env).filter((k) => k.toUpperCase() === ENV_KEY)
    ).toEqual([]);
    expect(isRealStorageEnabled(process.env)).toBe(false);
  });
});

describe("env provenance: safe default gate environment sources", () => {
  it("getEffectiveRealStorageEnvValue defaults to the invocation snapshot", async () => {
    setInvocation(undefined);
    vi.resetModules();
    let gating = await import("../../scripts/lib/regression-gating");
    expect(gating.getEffectiveRealStorageEnvValue()).toBe("0");
    process.env[ENV_KEY] = "1";
    expect(gating.getEffectiveRealStorageEnvValue()).toBe("0");

    setInvocation("1");
    vi.resetModules();
    gating = await import("../../scripts/lib/regression-gating");
    expect(gating.getEffectiveRealStorageEnvValue()).toBe("1");
    process.env[ENV_KEY] = "0";
    expect(gating.getEffectiveRealStorageEnvValue()).toBe("1");
  });

  it("createRealStorageChildEnv defaults to the invocation snapshot", async () => {
    setInvocation(undefined);
    vi.resetModules();
    let gating = await import("../../scripts/lib/regression-gating");
    process.env[ENV_KEY] = "1";
    const disabled = gating.createRealStorageChildEnv();
    expect(disabled[ENV_KEY]).toBe("0");
    expect(runWorkerGateChild(disabled)).toBe(false);

    setInvocation("1");
    vi.resetModules();
    gating = await import("../../scripts/lib/regression-gating");
    process.env[ENV_KEY] = "0";
    const enabled = gating.createRealStorageChildEnv();
    expect(enabled[ENV_KEY]).toBe("1");
    expect(runWorkerGateChild(enabled)).toBe(true);
  });

  it("supports explicit invocation snapshots and intentional overrides", () => {
    const disabledChildEnv = createRealStorageChildEnv(
      { ...process.env, [ENV_KEY]: "1" },
      {} as never
    );
    expect(disabledChildEnv[ENV_KEY]).toBe("0");

    const enabledChildEnv = createRealStorageChildEnv(
      { ...process.env, [ENV_KEY]: "0" },
      { [ENV_KEY]: "1" } as never
    );
    expect(enabledChildEnv[ENV_KEY]).toBe("1");
    expect(runWorkerGateChild(enabledChildEnv)).toBe(true);
    expect(getEffectiveRealStorageEnvValue({ [ENV_KEY]: "1" } as never)).toBe("1");
    expect(getEffectiveRealStorageEnvValue({ [ENV_KEY]: "true" } as never)).toBe("0");
    expect(getEffectiveRealStorageEnvValue(null as never)).toBe("0");
  });

  it("importing the runner does not access the repository .env.local", () => {
    const code = `
      const fs = require("fs");
      const path = require("path");
      const target = path.resolve(process.cwd(), ".env.local");
      let touched = false;
      const origExists = fs.existsSync;
      const origRead = fs.readFileSync;
      fs.existsSync = function (p) {
        if (path.resolve(String(p)) === target) { touched = true; return false; }
        return origExists.apply(this, arguments);
      };
      fs.readFileSync = function (p) {
        if (path.resolve(String(p)) === target) {
          touched = true;
          throw new Error("blocked .env.local read");
        }
        return origRead.apply(this, arguments);
      };
      require("./scripts/run-regression");
      process.stdout.write(touched ? "1" : "0");
    `;
    const res = spawnSync(process.execPath, ["-e", code], {
      cwd: ROOT,
      env: { ...process.env } as unknown as NodeJS.ProcessEnv,
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe("0");
  });
});
