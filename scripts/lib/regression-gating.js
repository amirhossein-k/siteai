"use strict";

/**
 * Phase S3 (Interim C) — real-Storage suite gating for the regression runner.
 *
 * Contract (owner-approved):
 *   - The three real-Storage paths (verify-upload-repro,
 *     verify-upload-formats and the Playwright "Liara upload integration")
 *     must NEVER run in the nightly `schedule` trigger.
 *   - They may only run on an explicit manual decision: either a
 *     `workflow_dispatch` run with the explicit `run_real_storage` input set
 *     to true, or a direct local script execution with
 *     `REGRESSION_REAL_STORAGE=1` in the environment.
 *   - Every other value (absent, empty, "true" as env, "yes", "0", …) is
 *     fail-closed: the suites are skipped and reported as SKIPPED (gated) —
 *     never as PASS.
 *
 * The workflow gate step (`.github/workflows/regression.yml`) mirrors this
 * exact logic in shell for the `REGRESSION_REAL_STORAGE` env it injects;
 * the unit tests assert both sides stay in sync (meta-test on the YAML text).
 */

/** Suites that touch REAL Storage objects. */
const STORAGE_SUITES = ["verify-upload-repro", "verify-upload-formats"];
const STORAGE_SUITE_SET = new Set(STORAGE_SUITES);

// Immutable invocation-boundary snapshot. Captured when this module first
// loads (before any local env-file loading). Helper defaults MUST use this
// snapshot, never a potentially dotenv-mutated process.env.
const INVOCATION_GATE_ENV = Object.freeze({
  REGRESSION_REAL_STORAGE: process.env.REGRESSION_REAL_STORAGE,
});

/**
 * Direct script execution (`run-regression.js`): only the exact value "1"
 * enables real-Storage suites. Fail-closed for everything else, including a
 * missing/invalid env object or an error while reading the value.
 */
function isRealStorageEnabled(env = process.env) {
  try {
    if (!env || typeof env !== "object") return false;
    return env.REGRESSION_REAL_STORAGE === "1";
  } catch {
    return false;
  }
}

/**
 * Single gate decision for one suite. Used by `scripts/run-regression.js`
 * before a suite is spawned. Non-Storage suites are never gated. Storage
 * suites fail closed: any value other than the exact string "1" (including
 * an error while reading the setting) denies execution.
 *
 * @param {string} suiteName
 * @param {object} env
 * @returns {{ allowed: boolean, gated: boolean, storage: boolean, reason: string }}
 */
function getSuiteGateDecision(suiteName, env = process.env) {
  const storage = STORAGE_SUITE_SET.has(suiteName);
  if (!storage) {
    return { allowed: true, gated: false, storage: false, reason: "non-Storage suite" };
  }
  let enabled = false;
  try {
    enabled = isRealStorageEnabled(env);
  } catch {
    enabled = false;
  }
  if (enabled) {
    return {
      allowed: true,
      gated: false,
      storage: true,
      reason: 'REGRESSION_REAL_STORAGE="1"',
    };
  }
  return {
    allowed: false,
    gated: true,
    storage: true,
    reason: 'REGRESSION_REAL_STORAGE is not "1" (fail-closed)',
  };
}

/**
 * Full gate resolution mirroring the workflow's shell gate. Used by unit
 * tests to prove the workflow semantics (schedule can never enable; dispatch
 * requires the explicit input; direct runs require the exact env flag).
 *
 * @param {{ eventName?: string, dispatchInput?: boolean|string, env?: object }} params
 * @returns {{ enabled: string, reason: string }} enabled is "1" or "" —
 *   empty string maps to an unset/empty env var in the workflow step.
 */
function resolveRealStorageRunGate({ eventName, dispatchInput, env = {} } = {}) {
  if (eventName === "schedule") {
    return {
      enabled: "",
      reason: "schedule trigger can never enable real-Storage suites",
    };
  }
  if (eventName === "workflow_dispatch") {
    if (dispatchInput === true || dispatchInput === "true") {
      return {
        enabled: "1",
        reason: "manual workflow_dispatch with explicit run_real_storage=true",
      };
    }
    return {
      enabled: "",
      reason:
        "workflow_dispatch without an explicit run_real_storage=true input",
    };
  }
  // Direct/local execution or any other event: exact env flag only.
  if (env.REGRESSION_REAL_STORAGE === "1") {
    return { enabled: "1", reason: "explicit REGRESSION_REAL_STORAGE=1 env" };
  }
  return {
    enabled: "",
    reason: "real-Storage suites disabled (REGRESSION_REAL_STORAGE not \"1\")",
  };
}

/**
 * Effective child-process env value derived from the explicit gate env or the invocation snapshot.
 * @param {unknown} [env] explicit gate environment object
 * @returns {"0" | "1"}
 */
function getEffectiveRealStorageEnvValue(env = INVOCATION_GATE_ENV) {
  try {
    if (!env || typeof env !== "object") return "0";
    const gate = /** @type {{ REGRESSION_REAL_STORAGE?: unknown }} */ (env);
    return gate.REGRESSION_REAL_STORAGE === "1" ? "1" : "0";
  } catch {
    return "0";
  }
}

/** Child env whose gate value reflects the invocation snapshot (or explicit gate env), never a local env file. */
function createRealStorageChildEnv(baseEnv = process.env, gateEnv = INVOCATION_GATE_ENV) {
  let base = {};
  try {
    if (baseEnv && typeof baseEnv === "object") base = { ...baseEnv };
  } catch {
    base = {};
  }
  return {
    ...base,
    REGRESSION_REAL_STORAGE: getEffectiveRealStorageEnvValue(gateEnv),
  };
}

module.exports = {
  STORAGE_SUITES,
  isRealStorageEnabled,
  getSuiteGateDecision,
  resolveRealStorageRunGate,
  getEffectiveRealStorageEnvValue,
  createRealStorageChildEnv,
};
