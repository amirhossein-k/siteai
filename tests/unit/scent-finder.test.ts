import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_CANDIDATES, parsePreferences, recommend, scentWeights, type Candidate } from "@/lib/scent-finder";
import { GET } from "@/app/api/scent-finder/route";

const db = vi.hoisted(() => ({ connect: vi.fn(), find: vi.fn(), close: vi.fn() }));
vi.mock("@/lib/dbConnect", () => ({ dbConnect: db.connect }));
vi.mock("@/models/Product", () => ({ default: { find: db.find } }));

const now = new Date("2026-01-15T12:00:00Z");
function product(slug: string, fields: Partial<Candidate> = {}): Candidate {
  return { slug, name: slug, price: 1000, stock: 2, isActive: true, perfumeType: "edp", ...fields };
}

describe("scent matching", () => {
  it("weights each actual match, including membership beyond the first array item", async () => {
    expect(scentWeights).toEqual({ fragranceFamily: 4, occasion: 3, season: 2, longevity: 1 });
    const preferences = { fragranceFamily: "woody", season: "winter", occasion: "office", longevity: "long" };
    const rows = [
      product("family", { fragranceFamily: "woody" }),
      product("partial", { occasion: ["daily", "office"], season: ["spring", "winter"] }),
      product("lasting", { longevity: "long" }),
      product("unknown", { fragranceFamily: null, season: [], occasion: null }),
    ];
    const results = await recommend(rows, preferences, now);
    expect(results.map(item => item.slug)).toEqual(["partial", "family", "lasting"]);
    expect(results[0].matches).toEqual([{ key: "occasion", value: "office" }, { key: "season", value: "winter" }]);
  });

  it("returns the best three across the entire stream, breaking ties by price then slug", async () => {
    const rows = Array.from({ length: 130 }, (_, i) => product(`other-${i}`, { price: 5000 }));
    rows.push(product("b"), product("a"), product("cheap", { price: 500 }));
    const result = await recommend(rows, {}, now);
    expect(result.map(item => item.slug)).toEqual(["cheap", "a", "b"]);
    expect(result.every(item => !item.matches.length)).toBe(true);
    expect(await recommend(rows.reverse(), {}, now)).toEqual(result);
  });

  it("excludes generic, inactive, unavailable and zero-match products", async () => {
    const rows = [
      product("generic", { perfumeType: null, gender: "women", topNotes: ["  "] }),
      product("inactive", { isActive: false }), product("empty", { stock: 0 }),
      product("stale", { hasVariants: true, variants: [
        { price: 100, isActive: false, stock: 10 }, { price: 200, isActive: true, stock: 0 },
      ] }),
      product("missing", { hasVariants: true }),
    ];
    expect(await recommend(rows, {}, now)).toEqual([]);
    expect(await recommend([product("unknown")], { season: "winter" }, now)).toEqual([]);
    expect(await recommend([product("notes", { perfumeType: null, heartNotes: ["یاس"] })], {}, now)).toHaveLength(1);
  });

  it("uses the cheapest available variant, applies the live discount and enforces the exact ceiling", async () => {
    const row = product("offer", {
      hasVariants: true, price: 200, discount: { type: "percent", value: 20, startsAt: now, isActive: true },
      variants: [
        { price: 200, stock: 0, isActive: true }, { price: 300, stock: 2, isActive: false },
        { price: 1400, stock: 2, isActive: true },
        { price: 1000, stock: 1, isActive: true, attributes: [{ name: "حجم", value: "۵۰ میل" }] },
      ],
    });
    expect(await recommend([row], { budget: 799 }, now)).toEqual([]);
    expect(await recommend([row], { budget: 800 }, now)).toEqual([
      { name: "offer", slug: "offer", price: 800, variant: "حجم: ۵۰ میل", matches: [] },
    ]);
  });

  it("uses the checkout discount window for simple products", async () => {
    const discount = { type: "fixed" as const, value: 100, isActive: true };
    const rows = [
      product("active", { discount }), product("expired", { discount: { ...discount, endsAt: now } }),
      product("future", { discount: { ...discount, startsAt: new Date(now.getTime() + 1) } }),
      product("disabled", { discount: { ...discount, isActive: false } }),
    ];
    expect((await recommend(rows, { budget: 900 }, now)).map(item => item.slug)).toEqual(["active"]);
  });

  it("counts duplicated slugs once and skips malformed stock, prices and metadata", async () => {
    const same = product("same", { season: ["winter"] });
    const rows = [
      same, same, product("fraction", { price: 99.5 }), product("bad-stock", { stock: 0.5 }),
      product("bad-season", { season: "winter" as unknown as Candidate["season"] }),
    ];
    expect((await recommend(rows, { season: "winter" }, now)).map(item => item.slug)).toEqual(["same"]);
    expect((await recommend(rows, {}, now)).map(item => item.slug)).toEqual(["bad-season", "same"]);
  });
});

describe("GET /api/scent-finder", () => {
  const request = (query: string) => GET(new Request(`http://localhost/api/scent-finder?${query}`));
  beforeEach(() => vi.resetAllMocks());

  function mockCursor(rows: AsyncIterable<Candidate>) {
    const chain = {
      select: vi.fn<(projection: string) => unknown>().mockReturnThis(),
      lean: () => chain,
      limit: vi.fn().mockReturnThis(),
      maxTimeMS: vi.fn().mockReturnThis(),
      setOptions: vi.fn().mockReturnThis(),
      cursor: vi.fn(() => ({ ...rows, close: db.close })),
    };
    db.find.mockReturnValue(chain);
    return chain;
  }

  it.each([
    "budget=0", "budget=-1", "budget=1.5", "budget=1e6", "budget=1234567890123",
    "budget=1&budget=1", "season=winter&season=summer", "occasion=unknown", "longevity=",
    "fragranceFamily=__proto__", "season%5B%24ne%5D=summer", "gender=men", "name=abc",
    "season=winter&budget=500&unknown=1", "occasion=" + "a".repeat(300),
    "season=winter&&budget=1", "budget=1&", "budget=1&%62udget=2", "season=%FF",
  ])("rejects invalid input before DB: %s", async query => {
    expect((await request(query)).status).toBe(400);
    expect(db.connect).not.toHaveBeenCalled();
    expect(db.find).not.toHaveBeenCalled();
  });

  it("accepts all five answers or skipping every question", () => {
    expect(parsePreferences("")).toEqual({});
    expect(parsePreferences("fragranceFamily=floral&budget=101&season=spring&occasion=party&longevity=moderate"))
      .toEqual({ fragranceFamily: "floral", budget: 101, season: "spring", occasion: "party", longevity: "moderate" });
  });

  it("projects only public inputs and returns a minimal DTO even with private fields in the source", async () => {
    const raw = { ...product("safe", { season: ["winter"] }), supplierPrice: 1, barcode: "private",
      stockVersion: 4, costLayers: [], supplier: "internal", credentials: "private" };
    const chain = mockCursor({ async *[Symbol.asyncIterator]() { yield raw; } });
    const response = await request("season=winter&budget=1000");
    expect(response.status).toBe(200);
    expect(db.find).toHaveBeenCalledWith({ isActive: true, stock: { $gt: 0 }, $or: [{ season: "winter" }] });
    expect(chain.select.mock.calls[0][0]).not.toMatch(/supplier|barcode|costLayers|stockVersion|credentials/);
    expect(chain.cursor).toHaveBeenCalledWith({ batchSize: 64 });
    expect(chain.limit).toHaveBeenCalledWith(MAX_CANDIDATES + 1);
    expect(chain.maxTimeMS).toHaveBeenCalledWith(5000);
    expect(await response.json()).toEqual({ results: [
      { slug: "safe", name: "safe", price: 1000, variant: null, matches: [{ key: "season", value: "winter" }] },
    ] });
    expect(db.close).toHaveBeenCalledOnce();
  });

  it("closes the cursor on failure and never returns partial rankings", async () => {
    mockCursor({ async *[Symbol.asyncIterator]() { yield product("first"); throw new Error(); } });
    expect((await request("")).status).toBe(503);
    expect(db.close).toHaveBeenCalledOnce();
  });

  it("fails closed on the overflow row rather than returning an incomplete ranking", async () => {
    mockCursor({ async *[Symbol.asyncIterator]() {
      for (let i = 0; i <= MAX_CANDIDATES; i++) yield product(String(i));
    } });
    const response = await request("");
    expect(response.status).toBe(503);
    expect(await response.json()).not.toHaveProperty("results");
    expect(db.close).toHaveBeenCalledOnce();
  });

  it("times out a stalled cursor, aborts its read and closes it without publishing partial results", async () => {
    vi.useFakeTimers();
    try {
      const chain = mockCursor({ async *[Symbol.asyncIterator]() {
        yield product("first");
        await new Promise<void>(resolve => setTimeout(resolve, 10000));
        yield product("late");
      } });
      const pending = request("");
      await vi.advanceTimersByTimeAsync(6000);
      const response = await pending;
      expect(response.status).toBe(503);
      expect(await response.json()).not.toHaveProperty("results");
      expect(chain.setOptions.mock.calls[0][0].signal.aborted).toBe(true);
      expect(db.close).toHaveBeenCalledOnce();
      await vi.runAllTimersAsync();
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds concurrent work and does not start a late query after a connection timeout", async () => {
    vi.useFakeTimers();
    try {
      db.connect.mockImplementation(() => new Promise<void>(resolve => setTimeout(resolve, 7000)));
      const pending = Array.from({ length: 4 }, () => request(""));
      expect((await request("")).status).toBe(503);
      expect(db.connect).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(6000);
      expect((await Promise.all(pending)).every(response => response.status === 503)).toBe(true);
      await vi.runAllTimersAsync();
      expect(db.find).not.toHaveBeenCalled();
      db.connect.mockResolvedValue(undefined);
      mockCursor({ async *[Symbol.asyncIterator]() { yield product("ok"); } });
      expect((await request("")).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });
});
