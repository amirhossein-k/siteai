import { describe, expect, it, vi } from "vitest";
import { confirmPayout, payoutLabels, retainedPayout, retainPayout } from "@/lib/payout-request";

const seller = "a".repeat(24);
function storage() {
  const rows = new Map<string, string>();
  return {
    getItem: (key: string) => rows.get(key) ?? null,
    setItem: (key: string, value: string) => rows.set(key, value),
    removeItem: (key: string) => rows.delete(key),
  } as unknown as Storage;
}

describe("supplier payout retry", () => {
  it("retains the same scoped request on reload and clears only an exact acknowledged response", () => {
    const local = storage();
    const first = retainPayout(local, seller, 40);
    expect(first.request).toMatch(/^[a-f0-9]{24}$/);
    expect(retainedPayout(local, seller)).toEqual(first);
    expect(retainPayout(local, seller, 40)).toEqual(first);
    expect(retainedPayout(local, "b".repeat(24))).toBeNull();
    expect(() => retainPayout(local, seller, 41)).toThrow();
    expect(() => confirmPayout(local, first, { request: "c".repeat(24), status: "pending" })).toThrow();
    expect(() => confirmPayout(local, first, { request: first.request, status: "unknown" })).toThrow();
    expect(retainedPayout(local, seller)).toEqual(first);
    confirmPayout(local, first, { request: first.request, status: "approved" });
    expect(retainedPayout(local, seller)).toBeNull();
    expect(payoutLabels.approved).toContain("واریز بانکی تأیید نشده است");
  });

  it("fails closed when retention is blocked or corrupted", () => {
    const local = storage();
    vi.spyOn(local, "setItem").mockImplementation(() => undefined);
    expect(() => retainPayout(local, seller, 40)).toThrow();
    vi.spyOn(local, "getItem").mockReturnValue("invalid");
    expect(() => retainPayout(local, seller, 40)).toThrow();
  });
})
