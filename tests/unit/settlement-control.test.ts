import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SettlementControl from "@/models/SettlementControl";
import { admitsLegacyWrite, settlementControl } from "@/lib/settlement-control";

const row = { _id: "marketplace", epoch: "test-1", state: "frozen" };
beforeEach(() => {
  vi.stubEnv("SETTLEMENT_CONTROL_MODE", "guarded");
  vi.stubEnv("SETTLEMENT_CONTROL_EPOCH", row.epoch);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("C2 control admission", () => {
  it("uses the default disabled path without creating or looking up control data", async () => {
    vi.stubEnv("SETTLEMENT_CONTROL_MODE", undefined);
    vi.stubEnv("SETTLEMENT_CONTROL_EPOCH", undefined);
    const read = vi.spyOn(SettlementControl.collection, "findOne").mockResolvedValue(null);
    expect(await admitsLegacyWrite()).toBe(true);
    expect(read).not.toHaveBeenCalled();
    expect(SettlementControl.schema.options.autoCreate).toBe(false);
    expect(SettlementControl.schema.options.autoIndex).toBe(false);
  });

  it.each(["disabled", "draining", "frozen"])("admits only the permitted work for %s", async state => {
    const read = vi.spyOn(SettlementControl.collection, "findOne").mockResolvedValue({ ...row, state });
    expect(await admitsLegacyWrite()).toBe(state === "disabled");
    expect(await admitsLegacyWrite(true)).toBe(true);
    expect(read).toHaveBeenCalledWith({ _id: "marketplace" }, { maxTimeMS: 1500, readPreference: "primary" });
  });

  it.each([null, { ...row, epoch: "old" }, { ...row, state: "active" }, { ...row, state: ["disabled"] },
    { ...row, enrollment: "mixed" }, { ...row, _id: "wrong" }])("holds invalid singleton %j", async value => {
    vi.spyOn(SettlementControl.collection, "findOne").mockResolvedValue(value);
    expect(await settlementControl()).toEqual({ state: "invalid" });
    expect(await admitsLegacyWrite()).toBe(false);
    expect(await admitsLegacyWrite(true)).toBe(false);
  });

  it("holds stale configuration and read errors", async () => {
    const read = vi.spyOn(SettlementControl.collection, "findOne").mockRejectedValue(new Error("lost"));
    expect(await admitsLegacyWrite()).toBe(false);
    vi.stubEnv("SETTLEMENT_CONTROL_MODE", "active");
    expect(await admitsLegacyWrite()).toBe(false);
    vi.stubEnv("SETTLEMENT_CONTROL_MODE", "guarded");
    vi.stubEnv("SETTLEMENT_CONTROL_EPOCH", undefined);
    expect(await admitsLegacyWrite(true)).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
  });
});
