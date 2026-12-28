/**
 * Phase 2L-C — unit tests for the seven-collection-group (twelve-location)
 * reference scanner used by the Mark-only DELETE contract.
 *
 * Contract pins (Phase 2L-B):
 *   - exact normalized matching (active pair + legacy read pair + raw key),
 *     NEVER unsafe substring matching;
 *   - any DB failure / ambiguous structure / traversal-limit breach →
 *     "unknown" (fail closed) — never "clean";
 *   - a "clean" result is UX/early-refusal gating only and must never be
 *     read as orphan-proof or a physical-deletion authorization.
 *
 * All model seams are mocked; no MongoDB, storage or endpoint is touched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  productFind: vi.fn(),
  categoryFind: vi.fn(),
  supplierFind: vi.fn(),
  brandFind: vi.fn(),
  heroSlideFind: vi.fn(),
  campaignBannerFind: vi.fn(),
  giftCollectionFind: vi.fn(),
}));

vi.mock("@/models/Product", () => ({ default: { find: mocks.productFind } }));
vi.mock("@/models/Category", () => ({ default: { find: mocks.categoryFind } }));
vi.mock("@/models/Supplier", () => ({ default: { find: mocks.supplierFind } }));
vi.mock("@/models/Brand", () => ({ default: { find: mocks.brandFind } }));
vi.mock("@/models/HomepageHeroSlide", () => ({
  default: { find: mocks.heroSlideFind },
}));
vi.mock("@/models/HomepageCampaignBanner", () => ({
  default: { find: mocks.campaignBannerFind },
}));
vi.mock("@/models/HomepageGiftCollection", () => ({
  default: { find: mocks.giftCollectionFind },
}));

import { scanFileReferences } from "@/lib/file-reference-scan";
import { REFERENCE_LOCATIONS } from "@/lib/storage-orphan-report";

const KEY = "public/images/2024/01/01/abc12-photo.png";
const ACTIVE_URL = `https://storage.example.test/test-bucket/${KEY}`;
const LEGACY_URL = `https://c589564.parspack.net/c589564/${KEY}`;

const ENV_KEYS = ["LIARA_ENDPOINT", "LIARA_BUCKET_NAME"] as const;
const originalEnv: Record<string, string | undefined> = {};

/** Query shim: find(...).lean() chain. */
const lean = <T,>(value: T): { lean: () => Promise<T> } => ({
  lean: async () => value,
});

const ALL_FINDS = [
  mocks.productFind,
  mocks.categoryFind,
  mocks.supplierFind,
  mocks.brandFind,
  mocks.heroSlideFind,
  mocks.campaignBannerFind,
  mocks.giftCollectionFind,
];

beforeEach(() => {
  for (const k of ENV_KEYS) originalEnv[k] = process.env[k];
  process.env.LIARA_ENDPOINT = "https://storage.example.test";
  process.env.LIARA_BUCKET_NAME = "test-bucket";
  for (const find of ALL_FINDS) {
    find.mockReset();
    find.mockReturnValue(lean([]));
  }
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (originalEnv[k] === undefined) delete process.env[k];
    else process.env[k] = originalEnv[k];
  }
  vi.restoreAllMocks();
});

describe("scanFileReferences — matched references (fail closed → referenced)", () => {
  it("finds an active-pair URL in Product.images", async () => {
    mocks.productFind.mockReturnValue(lean([{ images: [ACTIVE_URL] }]));
    expect(await scanFileReferences(KEY)).toEqual({
      status: "referenced",
      location: "Product.images",
    });
  });

  it("finds a legacy read-pair URL (Read-contract parity)", async () => {
    mocks.productFind.mockReturnValue(lean([{ images: [LEGACY_URL] }]));
    expect(await scanFileReferences(KEY)).toMatchObject({ status: "referenced" });
  });

  it("finds a raw-key value (legacy rows may store a bare key)", async () => {
    mocks.categoryFind.mockReturnValue(lean([{ image: KEY }]));
    expect(await scanFileReferences(KEY)).toEqual({
      status: "referenced",
      location: "Category.image",
    });
  });

  it("reserved-char key → FAIL CLOSED (unknown), Phase 2L-E D-1", async () => {
    // CHANGED in Phase 2L-E (documented justification — this is a
    // strengthening, not a weakening): reserved-char keys (~ ! $ & ' ( ) * +
    // , ; = : @ %) have cross-encoder percent-encoding variance that the
    // prefilter cannot enumerate without guessing. Per D-1 such keys must
    // never yield a false "clean" → scan returns "unknown" and no mark is
    // recorded (the DELETE handler maps it to 409 FILE_REFERENCE_UNKNOWN).
    const spicyKey = "public/images/2024/01/01/ab-name$a.png";
    mocks.supplierFind.mockReturnValue(
      lean([
        {
          logo: `https://storage.example.test/test-bucket/${encodeURIComponent(spicyKey)}`,
        },
      ])
    );
    expect(await scanFileReferences(spicyKey)).toEqual({
      status: "unknown",
      location: "prefilter",
    });
    // The scanner must not even reach the DB for such keys.
    expect(mocks.supplierFind).not.toHaveBeenCalled();
  });

  it("finds a reference in Product.variants[].images", async () => {
    mocks.productFind.mockReturnValue(
      lean([{ variants: [{ images: ["x.png", ACTIVE_URL] }] }])
    );
    expect(await scanFileReferences(KEY)).toEqual({
      status: "referenced",
      location: "Product.variants[].images",
    });
  });

  it("finds an img-node URL anywhere inside the descriptionRich JSON tree", async () => {
    mocks.productFind.mockReturnValue(
      lean([
        {
          descriptionRich: {
            children: [
              { type: "p", children: [{ text: "سلام" }] },
              { type: "img", url: ACTIVE_URL },
            ],
          },
        },
      ])
    );
    expect(await scanFileReferences(KEY)).toEqual({
      status: "referenced",
      location: "Product.descriptionRich",
    });
  });

  it("finds CMS imageDesktop/imageMobile references with canonical field-level locations", async () => {
    mocks.heroSlideFind.mockReturnValue(lean([{ imageDesktop: ACTIVE_URL }]));
    expect(await scanFileReferences(KEY)).toMatchObject({
      location: "HomepageHeroSlide.imageDesktop",
    });

    mocks.heroSlideFind.mockReturnValue(lean([{ imageMobile: ACTIVE_URL }]));
    expect(await scanFileReferences(KEY)).toMatchObject({
      location: "HomepageHeroSlide.imageMobile",
    });

    mocks.heroSlideFind.mockReturnValue(lean([]));
    mocks.campaignBannerFind.mockReturnValue(lean([{ imageDesktop: ACTIVE_URL }]));
    expect(await scanFileReferences(KEY)).toMatchObject({
      location: "HomepageCampaignBanner.imageDesktop",
    });

    mocks.campaignBannerFind.mockReturnValue(lean([{ imageMobile: ACTIVE_URL }]));
    expect(await scanFileReferences(KEY)).toMatchObject({
      location: "HomepageCampaignBanner.imageMobile",
    });

    mocks.campaignBannerFind.mockReturnValue(lean([]));
    mocks.giftCollectionFind.mockReturnValue(lean([{ imageDesktop: ACTIVE_URL }]));
    expect(await scanFileReferences(KEY)).toMatchObject({
      location: "HomepageGiftCollection.imageDesktop",
    });

    mocks.giftCollectionFind.mockReturnValue(lean([{ imageMobile: ACTIVE_URL }]));
    expect(await scanFileReferences(KEY)).toMatchObject({
      location: "HomepageGiftCollection.imageMobile",
    });
  });

  it("finds Supplier.logo and Brand.logo references", async () => {
    mocks.supplierFind.mockReturnValue(lean([{ logo: ACTIVE_URL }]));
    expect(await scanFileReferences(KEY)).toMatchObject({
      location: "Supplier.logo",
    });

    mocks.supplierFind.mockReturnValue(lean([]));
    mocks.brandFind.mockReturnValue(lean([{ logo: ACTIVE_URL }]));
    expect(await scanFileReferences(KEY)).toMatchObject({ location: "Brand.logo" });
  });

  it("emits canonical field-level locations matching REFERENCE_LOCATIONS for all 12 locations", async () => {
    const cases: Array<{ expected: string; arrange: () => void }> = [
      {
        expected: "Product.images",
        arrange: () =>
          mocks.productFind.mockReturnValue(lean([{ images: [ACTIVE_URL] }])),
      },
      {
        expected: "Product.variants[].images",
        arrange: () =>
          mocks.productFind.mockReturnValue(
            lean([{ variants: [{ images: [ACTIVE_URL] }] }])
          ),
      },
      {
        expected: "Product.descriptionRich",
        arrange: () =>
          mocks.productFind.mockReturnValue(
            lean([
              {
                descriptionRich: {
                  type: "img",
                  url: ACTIVE_URL,
                },
              },
            ])
          ),
      },
      {
        expected: "HomepageHeroSlide.imageDesktop",
        arrange: () =>
          mocks.heroSlideFind.mockReturnValue(
            lean([{ imageDesktop: ACTIVE_URL }])
          ),
      },
      {
        expected: "HomepageHeroSlide.imageMobile",
        arrange: () =>
          mocks.heroSlideFind.mockReturnValue(
            lean([{ imageMobile: ACTIVE_URL }])
          ),
      },
      {
        expected: "HomepageCampaignBanner.imageDesktop",
        arrange: () =>
          mocks.campaignBannerFind.mockReturnValue(
            lean([{ imageDesktop: ACTIVE_URL }])
          ),
      },
      {
        expected: "HomepageCampaignBanner.imageMobile",
        arrange: () =>
          mocks.campaignBannerFind.mockReturnValue(
            lean([{ imageMobile: ACTIVE_URL }])
          ),
      },
      {
        expected: "HomepageGiftCollection.imageDesktop",
        arrange: () =>
          mocks.giftCollectionFind.mockReturnValue(
            lean([{ imageDesktop: ACTIVE_URL }])
          ),
      },
      {
        expected: "HomepageGiftCollection.imageMobile",
        arrange: () =>
          mocks.giftCollectionFind.mockReturnValue(
            lean([{ imageMobile: ACTIVE_URL }])
          ),
      },
      {
        expected: "Category.image",
        arrange: () =>
          mocks.categoryFind.mockReturnValue(lean([{ image: ACTIVE_URL }])),
      },
      {
        expected: "Supplier.logo",
        arrange: () =>
          mocks.supplierFind.mockReturnValue(lean([{ logo: ACTIVE_URL }])),
      },
      {
        expected: "Brand.logo",
        arrange: () =>
          mocks.brandFind.mockReturnValue(lean([{ logo: ACTIVE_URL }])),
      },
    ];

    expect(cases).toHaveLength(12);
    const seen = new Set<string>();
    for (const testCase of cases) {
      for (const find of ALL_FINDS) find.mockReturnValue(lean([]));
      testCase.arrange();
      const result = await scanFileReferences(KEY);
      expect(result, testCase.expected).toEqual({
        status: "referenced",
        location: testCase.expected,
      });
      expect(REFERENCE_LOCATIONS, testCase.expected).toContain(result.location);
      if (result.location) seen.add(result.location);
    }
    expect([...seen].sort()).toEqual([...REFERENCE_LOCATIONS].sort());
  });
});

describe("scanFileReferences — no false positives (exact matching)", () => {
  it("ignores a different key that merely CONTAINS the target key as a substring", async () => {
    mocks.productFind.mockReturnValue(
      lean([{ images: [`https://storage.example.test/test-bucket/${KEY}.bak`] }])
    );
    expect(await scanFileReferences(KEY)).toEqual({ status: "clean" });
  });

  it("ignores strings that are neither URLs of a known pair nor the key", async () => {
    mocks.productFind.mockReturnValue(
      lean([{ images: ["not-a-url", "/relative/path.png"] }])
    );
    expect(await scanFileReferences(KEY)).toEqual({ status: "clean" });
  });

  it("ignores empty arrays and missing fields", async () => {
    mocks.productFind.mockReturnValue(lean([{ images: [], variants: [] }]));
    expect(await scanFileReferences(KEY)).toEqual({ status: "clean" });
  });
});

describe("scanFileReferences — fail closed (unknown, never clean)", () => {
  it("any DB query failure → unknown (fail closed)", async () => {
    mocks.categoryFind.mockReturnValue({
      lean: () => Promise.reject(new Error("db down")),
    });
    const result = await scanFileReferences(KEY);
    expect(result.status).toBe("unknown");
    expect(result.location).toBe("query");
  });

  it("a non-string value inside a string-array field → unknown", async () => {
    mocks.productFind.mockReturnValue(lean([{ images: [{ malicious: true }] }]));
    expect(await scanFileReferences(KEY)).toMatchObject({
      status: "unknown",
      location: "Product.images",
    });
  });

  it("a known-pair URL with broken percent-encoding → ambiguous → unknown", async () => {
    mocks.supplierFind.mockReturnValue(
      lean([{ logo: `https://storage.example.test/test-bucket/${KEY}%ZZ` }])
    );
    expect(await scanFileReferences(KEY)).toMatchObject({
      status: "unknown",
      location: "Supplier.logo",
    });
  });

  it("a descriptionRich tree exceeding traversal limits → unknown", async () => {
    const huge = Array.from({ length: 51_000 }, (_, i) => `node-${i}`);
    mocks.productFind.mockReturnValue(lean([{ descriptionRich: { huge } }]));
    expect(await scanFileReferences(KEY)).toMatchObject({
      status: "unknown",
      location: "Product.descriptionRich",
    });
  });

  it("regex metacharacters in the key are escaped (exact match, no injection)", async () => {
    // CHANGED in Phase 2L-E: `(` `)` are now fail-closed (D-1); the escape
    // property is proven with `.` — a regex metacharacter INSIDE the provably
    // raw charset [A-Za-z0-9._/-]. An unescaped `.` would over-match.
    const metaKey = "public/images/2024/01/01/ab-c.v2.png";
    mocks.brandFind.mockReturnValue(
      lean([{ logo: `https://storage.example.test/test-bucket/${metaKey}` }])
    );
    expect(await scanFileReferences(metaKey)).toMatchObject({
      status: "referenced",
      location: "Brand.logo",
    });
    // A doc whose value matches the UNESCAPED pattern would be a false
    // positive; it must not be treated as a reference.
    mocks.brandFind.mockReturnValue(lean([]));
    mocks.supplierFind.mockReturnValue(
      lean([{ logo: "https://storage.example.test/test-bucket/public/images/xXyY.png" }])
    );
    expect(await scanFileReferences("public/images/x.y.png")).toEqual({ status: "clean" });
  });
});

describe("scanFileReferences — D-1 fail-closed charset (Phase 2L-E)", () => {
  // Every char here is allowed by isSafeStorageKey but OUTSIDE the provably
  // raw charset [A-Za-z0-9._/-] derived from the key-producing code — a
  // foreign producer may percent-encode it (fully/partially), so the scanner
  // must refuse to answer "clean" and let the DELETE handler fail closed.
  const spicyKeys = [
    "public/images/2024/01/01/ab-a~b.png",
    "public/images/2024/01/01/ab-a!b.png",
    "public/images/2024/01/01/ab-a'b.png",
    "public/images/2024/01/01/ab-a(b).png",
    "public/images/2024/01/01/ab-a*b.png",
    "public/images/2024/01/01/ab-a&b.png",
    "public/images/2024/01/01/ab-a+b.png",
  ];

  for (const spicyKey of spicyKeys) {
    it(`unknown for key containing special char: ${spicyKey.split("/").pop()}`, async () => {
      expect(await scanFileReferences(spicyKey)).toEqual({
        status: "unknown",
        location: "prefilter",
      });
      // Fail closed BEFORE any DB access — no collection is consulted.
      for (const find of ALL_FINDS) expect(find).not.toHaveBeenCalled();
    });
  }

  it("unknown even when the stored URL is percent-encoded (partial encoding gap)", async () => {
    // The reference EXISTS with a percent-encoded form (~ → %7E) — under the
    // old behavior the prefilter missed it and returned a false "clean".
    // Now the spicy key itself fails closed: no mark can be recorded.
    const spicyKey = "public/images/2024/01/01/ab-a~b.png";
    mocks.categoryFind.mockReturnValue(
      lean([{ image: `https://storage.example.test/test-bucket/public/images/2024/01/01/ab-a%7Eb.png` }])
    );
    expect(await scanFileReferences(spicyKey)).toEqual({
      status: "unknown",
      location: "prefilter",
    });
  });

  it("malformed encoding on a spicy key → unknown (never clean)", async () => {
    const spicyKey = "public/images/2024/01/01/ab-a~b.png";
    mocks.categoryFind.mockReturnValue(
      lean([{ image: `https://storage.example.test/test-bucket/public/images/2024/01/01/ab-a%ZZb.png` }])
    );
    expect(await scanFileReferences(spicyKey)).toEqual({
      status: "unknown",
      location: "prefilter",
    });
  });

  it("normal app-generated keys still scan (charset gate is no-op for them)", async () => {
    expect(await scanFileReferences(KEY)).toEqual({ status: "clean" });
    for (const find of ALL_FINDS) expect(find).toHaveBeenCalledTimes(1);
  });
});

describe("scanFileReferences — C-7-E tracer (additive, behavior-preserving)", () => {
  it("default call (no options) is unchanged and emits nothing", async () => {
    expect(await scanFileReferences(KEY)).toEqual({ status: "clean" });
  });

  it("clean scan emits scanned for all seven collection groups", async () => {
    const seen: Array<{ collection: string; status: string }> = [];
    const result = await scanFileReferences(KEY, {
      onCollectionScan: (e) => seen.push(e),
    });
    expect(result.status).toBe("clean");
    expect(seen).toEqual([
      { collection: "products", status: "scanned" },
      { collection: "homepageHeroSlides", status: "scanned" },
      { collection: "homepageCampaignBanners", status: "scanned" },
      { collection: "homepageGiftCollections", status: "scanned" },
      { collection: "categories", status: "scanned" },
      { collection: "suppliers", status: "scanned" },
      { collection: "brands", status: "scanned" },
    ]);
  });

  it("early exit after a match: later groups are skipped, not failed", async () => {
    mocks.productFind.mockReturnValue(lean([{ images: [ACTIVE_URL] }]));
    const seen: Array<{ collection: string; status: string }> = [];
    const result = await scanFileReferences(KEY, {
      onCollectionScan: (e) => seen.push(e),
    });
    expect(result).toMatchObject({ status: "referenced" });
    expect(seen).toEqual([{ collection: "products", status: "scanned" }]);
  });

  it("failed collection emits failed, then the scan still fails closed", async () => {
    mocks.categoryFind.mockReturnValue({
      lean: () => Promise.reject(new Error("db down")),
    });
    const seen: Array<{ collection: string; status: string }> = [];
    const result = await scanFileReferences(KEY, {
      onCollectionScan: (e) => seen.push(e),
    });
    expect(result.status).toBe("unknown");
    expect(
      seen.some((e) => e.collection === "categories" && e.status === "failed")
    ).toBe(true);
  });
});

describe("scanFileReferences — clean baseline", () => {
  it("no candidates anywhere → clean (early-refusal gate passes)", async () => {
    expect(await scanFileReferences(KEY)).toEqual({ status: "clean" });
    for (const find of ALL_FINDS) expect(find).toHaveBeenCalledTimes(1);
  });
});
