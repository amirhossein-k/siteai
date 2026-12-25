import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  STORAGE_SUITES,
  isRealStorageEnabled,
  resolveRealStorageRunGate,
} from "../../scripts/lib/regression-gating";

describe("regression-gating: fail-closed real-Storage gate", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("schedule trigger can NEVER enable real-Storage suites", () => {
    expect(resolveRealStorageRunGate({ eventName: "schedule" }).enabled).toBe("");
    expect(
      resolveRealStorageRunGate({ eventName: "schedule", dispatchInput: true, env: { REGRESSION_REAL_STORAGE: "1" } }).enabled
    ).toBe("");
  });

  it("workflow_dispatch without the input (or with a wrong value) is fail-closed", () => {
    expect(resolveRealStorageRunGate({ eventName: "workflow_dispatch" }).enabled).toBe("");
    expect(resolveRealStorageRunGate({ eventName: "workflow_dispatch", dispatchInput: "false" }).enabled).toBe("");
    expect(resolveRealStorageRunGate({ eventName: "workflow_dispatch", dispatchInput: "1" }).enabled).toBe("");
    expect(resolveRealStorageRunGate({ eventName: "workflow_dispatch", dispatchInput: "yes" }).enabled).toBe("");
    expect(resolveRealStorageRunGate({ eventName: "workflow_dispatch", dispatchInput: true }).enabled).toBe("1");
    expect(resolveRealStorageRunGate({ eventName: "workflow_dispatch", dispatchInput: "true" }).enabled).toBe("1");
  });

  it("direct/local execution requires the exact env value \"1\"", () => {
    expect(isRealStorageEnabled({} as never)).toBe(false);
    expect(isRealStorageEnabled({ REGRESSION_REAL_STORAGE: "" } as never)).toBe(false);
    expect(isRealStorageEnabled({ REGRESSION_REAL_STORAGE: "true" } as never)).toBe(false);
    expect(isRealStorageEnabled({ REGRESSION_REAL_STORAGE: " 1" } as never)).toBe(false);
    expect(isRealStorageEnabled({ REGRESSION_REAL_STORAGE: "1" } as never)).toBe(true);
  });

  it("gates exactly the real-Storage suites", () => {
    expect(STORAGE_SUITES).toEqual(["verify-upload-repro", "verify-upload-formats"]);
  });
});

describe("workflow meta: regression.yml gate stays in sync with the gating contract", () => {
  const yml = readFileSync(
    path.resolve(__dirname, "../../.github/workflows/regression.yml"),
    "utf8"
  );

  it("declares run_real_storage with an explicit non-enabling default", () => {
    expect(yml).toMatch(/run_real_storage:/);
    expect(yml).toMatch(/default:\s*false/);
  });

  it("gates the Liara upload integration E2E step on the storage-gate output", () => {
    const liaraStep = yml.split("\n").findIndex((l) => l.includes("Run Liara upload integration E2E"));
    expect(liaraStep).toBeGreaterThan(0);
    const stepBlock = yml.split("\n").slice(liaraStep, liaraStep + 10).join("\n");
    expect(stepBlock).toContain("steps.storage-gate.outputs.enabled == '1'");
  });

  it("passes the same fail-closed gate output into the Liara E2E step env", () => {
    const lines = yml.split("\n");
    const liaraStep = lines.findIndex((l) => l.includes("Run Liara upload integration E2E"));
    expect(liaraStep).toBeGreaterThan(0);
    const nextStep = lines.findIndex(
      (l, i) => i > liaraStep && l.trimStart().startsWith("- name:")
    );
    const stepBlock = lines
      .slice(liaraStep, nextStep > liaraStep ? nextStep : liaraStep + 12)
      .join("\n");
    expect(stepBlock).toContain("env:");
    expect(stepBlock).toContain('REGRESSION_SERVER: "1"');
    expect(stepBlock).toContain(
      "REGRESSION_REAL_STORAGE: ${{ steps.storage-gate.outputs.enabled }}"
    );
  });

  it("feeds the fail-closed gate output into the regression runner env", () => {
    expect(yml).toContain("REGRESSION_REAL_STORAGE: ${{ steps.storage-gate.outputs.enabled }}");
  });

  it("the gate step itself is fail-closed (schedule/wrong input produce an empty value)", () => {
    const gateIdx = yml.split("\n").findIndex((l) => l.includes("Resolve real-storage gate"));
    expect(gateIdx).toBeGreaterThan(0);
    const gateBlock = yml.split("\n").slice(gateIdx, gateIdx + 14).join("\n");
    expect(gateBlock).toContain('github.event_name }}" = "workflow_dispatch"');
    expect(gateBlock).toContain('inputs.run_real_storage }}" = "true"');
  });
});
