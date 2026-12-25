/**
 * Phase S3 — direct-entrypoint gate tests for the two real-Storage scripts.
 *
 * The scripts are executed inside an isolated `vm` sandbox with mocked
 * `require`, `process`, `console` and `fetch`. No real script process is
 * spawned, no MongoDB/Storage/HTTP connection is made, and `run()` is never
 * reached in the disabled cases. The gate module itself is the REAL
 * `isRealStorageEnabled` from scripts/lib/regression-gating.js.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { isRealStorageEnabled } from "../../scripts/lib/regression-gating";

const SCRIPTS_DIR = path.resolve(__dirname, "../../scripts");
const SCRIPTS = ["verify-upload-repro.js", "verify-upload-formats.js"] as const;

type GatingModuleShape = { isRealStorageEnabled?: (env: unknown) => boolean };

type SandboxOptions = {
  env?: Record<string, unknown>;
  gating?: GatingModuleShape;
  gatingThrows?: Error;
};

function executeEntrypoint(script: string, options: SandboxOptions = {}) {
  const source = readFileSync(path.join(SCRIPTS_DIR, script), "utf8");
  const requires: string[] = [];
  const logs: string[] = [];
  const errors: string[] = [];
  const fetchCalls: string[] = [];
  const exitCodes: number[] = [];
  const exitSentinel = new Error("__PROCESS_EXIT__");
  let reachedPostGateRequire: string | null = null;

  const processStub = {
    env: options.env ?? {},
    exit(code = 0) {
      exitCodes.push(code);
      throw exitSentinel;
    },
  };
  const requireStub = (id: string) => {
    requires.push(id);
    if (id === "./lib/regression-gating") {
      if (options.gatingThrows) throw options.gatingThrows;
      return options.gating ?? { isRealStorageEnabled };
    }
    reachedPostGateRequire = id;
    throw new Error(`__POST_GATE_REQUIRE__:${id}`);
  };
  const sandbox = {
    __dirname: SCRIPTS_DIR,
    console: {
      log: (...args: unknown[]) => logs.push(args.map(String).join(" ")),
      error: (...args: unknown[]) => errors.push(args.map(String).join(" ")),
    },
    fetch: (...args: unknown[]) => {
      fetchCalls.push(String(args[0]));
      throw new Error("__FETCH__");
    },
    process: processStub,
    require: requireStub,
  };

  let uncaught: unknown = null;
  try {
    runInNewContext(source, sandbox, { filename: script });
  } catch (err) {
    const isPostGate =
      err instanceof Error && err.message.startsWith("__POST_GATE_REQUIRE__");
    if (err !== exitSentinel && !isPostGate) uncaught = err;
  }

  return {
    requires,
    logs,
    errors,
    fetchCalls,
    exitCodes,
    reachedPostGateRequire,
    uncaught,
  };
}

describe.each(SCRIPTS)("%s direct-entrypoint gate", (script) => {
  const disabledCases: Array<[string, Record<string, unknown>]> = [
    ["undefined (absent)", {}],
    ["empty string", { REGRESSION_REAL_STORAGE: "" }],
    ['"0"', { REGRESSION_REAL_STORAGE: "0" }],
    ['"false"', { REGRESSION_REAL_STORAGE: "false" }],
    ['"true"', { REGRESSION_REAL_STORAGE: "true" }],
    ['"yes"', { REGRESSION_REAL_STORAGE: "yes" }],
    ['" 1"', { REGRESSION_REAL_STORAGE: " 1" }],
    ['"1 "', { REGRESSION_REAL_STORAGE: "1 " }],
    ['"TRUE"', { REGRESSION_REAL_STORAGE: "TRUE" }],
    ['"01"', { REGRESSION_REAL_STORAGE: "01" }],
  ];

  it.each(disabledCases)(
    "SKIPs before any side effect when REGRESSION_REAL_STORAGE is %s",
    (_label, env) => {
      const res = executeEntrypoint(script, { env });
      expect(res.uncaught).toBeNull();
      expect(res.logs.join("\n")).toContain("SKIP (gated)");
      expect(res.errors).toHaveLength(0);
      expect(res.exitCodes).toEqual([0]);
      expect(res.requires).toEqual(["./lib/regression-gating"]);
      expect(res.reachedPostGateRequire).toBeNull();
      expect(res.fetchCalls).toHaveLength(0);
    }
  );

  it('continues past the gate only for the exact value "1"', () => {
    const res = executeEntrypoint(script, {
      env: { REGRESSION_REAL_STORAGE: "1" },
    });
    expect(res.uncaught).toBeNull();
    expect(res.exitCodes).toEqual([]);
    expect(res.logs.join("\n")).not.toContain("SKIP (gated)");
    expect(res.errors).toHaveLength(0);
    expect(res.requires).toEqual(["./lib/regression-gating", "fs"]);
    expect(res.reachedPostGateRequire).toBe("fs");
    expect(res.fetchCalls).toHaveLength(0);
  });

  it("fail-closes with a non-zero exit when the gate module fails to load", () => {
    const res = executeEntrypoint(script, {
      env: { REGRESSION_REAL_STORAGE: "1" },
      gatingThrows: new Error("module load failed"),
    });
    expect(res.uncaught).toBeNull();
    expect(res.exitCodes).toEqual([1]);
    expect(res.errors.join("\n")).toContain("fail-closed");
    expect(res.requires).toEqual(["./lib/regression-gating"]);
    expect(res.reachedPostGateRequire).toBeNull();
    expect(res.fetchCalls).toHaveLength(0);
  });

  it("fail-closes with a non-zero exit when the gate export is missing", () => {
    const res = executeEntrypoint(script, {
      env: { REGRESSION_REAL_STORAGE: "1" },
      gating: {},
    });
    expect(res.uncaught).toBeNull();
    expect(res.exitCodes).toEqual([1]);
    expect(res.errors.join("\n")).toContain("fail-closed");
    expect(res.reachedPostGateRequire).toBeNull();
    expect(res.fetchCalls).toHaveLength(0);
  });

  it("fail-closes with a non-zero exit when gate evaluation throws", () => {
    const res = executeEntrypoint(script, {
      env: { REGRESSION_REAL_STORAGE: "1" },
      gating: {
        isRealStorageEnabled: () => {
          throw new Error("gate evaluation failed");
        },
      },
    });
    expect(res.uncaught).toBeNull();
    expect(res.exitCodes).toEqual([1]);
    expect(res.errors.join("\n")).toContain("fail-closed");
    expect(res.reachedPostGateRequire).toBeNull();
    expect(res.fetchCalls).toHaveLength(0);
  });

  it("uses the shared gating module and does not import fs/mongoose before the gate", () => {
    const source = readFileSync(path.join(SCRIPTS_DIR, script), "utf8");
    const gatePos = source.indexOf('require("./lib/regression-gating")');
    const fsPos = source.indexOf('require("fs")');
    const mongoosePos = source.indexOf('require("mongoose")');
    expect(gatePos).toBeGreaterThan(-1);
    expect(fsPos).toBeGreaterThan(gatePos);
    expect(mongoosePos).toBeGreaterThan(gatePos);
    // The disabled sandbox showed the gate module is the ONLY require reached.
    const res = executeEntrypoint(script, { env: {} });
    expect(res.requires).toEqual(["./lib/regression-gating"]);
  });
});
