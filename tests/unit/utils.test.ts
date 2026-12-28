import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cn,
  formatDate,
  formatPrice,
  getBaseUrl,
  isAllowedImageSrc,
  relationId,
  slugify,
  truncate,
} from "@/lib/utils";

describe("cn", () => {
  it("merges classes and resolves conflicts via tailwind-merge", () => {
    expect(cn("px-2", "px-4")).toBe("px-4");
    expect(cn("text-red-500", "text-blue-500")).toBe("text-blue-500");
  });

  it("handles conditional and falsy inputs", () => {
    expect(cn("base", false && "hidden", null, undefined, 0 && "x")).toBe(
      "base"
    );
    expect(cn("base", true && "active")).toBe("base active");
  });
});

describe("formatPrice", () => {
  it("formats with Persian digits and the تومان suffix", () => {
    expect(formatPrice(0)).toBe("۰ تومان");
    expect(formatPrice(1000000)).toBe("۱٬۰۰۰٬۰۰۰ تومان");
    expect(formatPrice(123456)).toBe("۱۲۳٬۴۵۶ تومان");
  });
});

describe("formatDate", () => {
  it("formats a Date as a Persian (Jalali) long date", () => {
    // Jan 15, 2025 (Gregorian) is 26 Dey 1403 in the Jalali calendar.
    const out = formatDate(new Date(2025, 0, 15));
    expect(out).toContain("۱۴۰۳");
    expect(out).toContain("دی");
    expect(out).toContain("۲۶");
  });

  it("formats in English when requested", () => {
    expect(formatDate(new Date(2025, 0, 15), "en")).toBe("January 15, 2025");
  });
});

describe("slugify", () => {
  // The product slug validation contract — the single source of truth is
  // src/lib/product-slug.ts SLUG_PATTERN (validations/product.ts and
  // product-csv.ts import it). Session 70 made it Unicode-aware so Persian
  // product names keep their own script in the URL.
  const SLUG_CONTRACT = /^[a-z0-9\u0600-\u06FF]+(?:-[a-z0-9\u0600-\u06FF]+)*$/;

  it("lowercases and dashes internal whitespace", () => {
    expect(slugify("Hello World")).toBe("hello-world");
  });

  it("strips leading/trailing dashes so the result is always valid", () => {
    // "  Hello   World  " used to produce "-hello-world-", which the
    // validation contract rejects (leading/trailing dashes).
    expect(slugify("  Hello   World  ")).toBe("hello-world");
    expect(SLUG_CONTRACT.test(slugify("  Hello   World  "))).toBe(true);
  });

  it("removes non-word characters", () => {
    expect(slugify("Multiple   spaces & special # chars")).toBe(
      "multiple-spaces-special-chars"
    );
    expect(slugify("Café!")).toBe("caf");
  });

  it("collapses repeated dashes", () => {
    expect(slugify("A--B")).toBe("a-b");
  });

  it("maps underscores to dashes (underscores violate the slug contract)", () => {
    expect(slugify("foo_bar_baz")).toBe("foo-bar-baz");
    expect(SLUG_CONTRACT.test(slugify("foo_bar_baz"))).toBe(true);
  });

  it("handles empty input", () => {
    expect(slugify("")).toBe("");
  });

  it("returns empty for whitespace/punctuation-only input (the form's min(1) then surfaces «اسلاگ الزامی است»)", () => {
    expect(slugify(" ")).toBe("");
    expect(slugify("---")).toBe("");
    expect(slugify("!!!")).toBe("");
  });

  it("keeps Persian product names readable — «هدفون بیسیم بلوتوثی» → «هدفون-بیسیم-بلوتوثی»", () => {
    // Session 70 — SEO-first: Persian keeps its own script in the slug
    // (originally every Persian char was stripped → "-" → the dead-click
    // bug; the first fix fell back to a p-<hash>, which the SEO audit
    // replaced with the readable Unicode slug).
    expect(slugify("هدفون بیسیم بلوتوثی")).toBe("هدفون-بیسیم-بلوتوثی");
    expect(SLUG_CONTRACT.test(slugify("هدفون بیسیم بلوتوثی"))).toBe(true);
    // Deterministic — same input, same slug, no timestamps/randomness.
    expect(slugify("هدفون بیسیم بلوتوثی")).toBe(slugify("هدفون بیسیم بلوتوثی"));
  });

  it("preserves the Latin/numeric portion of mixed names — «مایکروویو X200» → «مایکروویو-x200»", () => {
    expect(slugify("مایکروویو X200")).toBe("مایکروویو-x200");
    expect(SLUG_CONTRACT.test(slugify("مایکروویو X200"))).toBe(true);
    expect(slugify("کولر گازی 24000 BTU")).toBe("کولر-گازی-24000-btu");
    expect(SLUG_CONTRACT.test(slugify("کولر گازی 24000 BTU"))).toBe(true);
  });

  it("normalizes Arabic ي/ك to Persian ی/ک — «يخچال كلاسيك» → «یخچال-کلاسیک»", () => {
    // Arabic ye (U+064A) → Persian ye (U+06CC), Arabic kaf (U+0643) → Persian
    // kaf (U+06A9): normalized names produce consistent, readable slugs.
    expect(slugify("يخچال كلاسيك")).toBe("یخچال-کلاسیک");
    expect(slugify("يخچال كلاسيك")).toBe(slugify("یخچال کلاسیک"));
  });

  it("removes Arabic/Persian diacritics", () => {
    // Fatha (U+064E) on «ب» and tashdid (U+0651) on «ق» — both INSIDE the
    // U+0600–U+06FF block, so they must be stripped BEFORE the alphabet
    // filter or they would leak into the slug.
    expect(slugify("بَرق قویّ")).toBe("برق-قوی");
    expect(SLUG_CONTRACT.test(slugify("بَرق قویّ"))).toBe(true);
  });

  it("treats ZWNJ (نیمفاصله U+200C) as a word separator", () => {
    expect(slugify("بی\u200Cسیم")).toBe("بی-سیم");
    expect(SLUG_CONTRACT.test(slugify("بی\u200Cسیم"))).toBe(true);
  });

  it("normalizes Persian/Arabic digits to Latin digits", () => {
    expect(slugify("هدفون ۲۴۰۰۰")).toBe("هدفون-24000");
    expect(slugify("کولر ٠١٢")).toBe("کولر-012");
    expect(SLUG_CONTRACT.test(slugify("هدفون ۲۴۰۰۰"))).toBe(true);
  });

  it("strips punctuation and symbols — «قیمت: ۸۵۰,۰۰۰ تومان!» → «قیمت-850000-تومان»", () => {
    expect(slugify("قیمت: ۸۵۰,۰۰۰ تومان!")).toBe("قیمت-850000-تومان");
    expect(SLUG_CONTRACT.test(slugify("قیمت: ۸۵۰,۰۰۰ تومان!"))).toBe(true);
  });

  it("always emits a contract-valid slug for representative inputs", () => {
    for (const input of [
      "Hello World",
      "  Hello   World  ",
      "هدفون بیسیم بلوتوثی",
      "مایکروویو X200",
      "کولر گازی 24000 BTU",
      "يخچال كلاسيك",
      "بَرق قویّ",
      "بی\u200Cسیم",
      "هدفون ۲۴۰۰۰",
      "A--B",
      "foo_bar_baz",
      "Café!",
      "123",
    ]) {
      expect(SLUG_CONTRACT.test(slugify(input)), JSON.stringify(input)).toBe(true);
    }
  });
});

describe("truncate", () => {
  it("returns short text unchanged", () => {
    expect(truncate("short", 10)).toBe("short");
  });

  it("truncates with an ellipsis", () => {
    expect(truncate("hello world", 5)).toBe("hello...");
  });

  it("returns exact-length text unchanged", () => {
    expect(truncate("exactly", 7)).toBe("exactly");
  });
});

describe("isAllowedImageSrc", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function configureServer() {
    vi.stubEnv("LIARA_ENDPOINT", "https://c986913.parspack.net");
    vi.stubEnv("LIARA_BUCKET_NAME", "c986913");
    vi.stubEnv("NEXT_PUBLIC_LIARA_BUCKET_NAME", "c986913");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://shop.example.test");
  }

  it("accepts the exact host+bucket pairs and rejects every mixed pair", () => {
    configureServer();
    // Active pair
    expect(isAllowedImageSrc("https://c986913.parspack.net/c986913/public/images/a.jpg")).toBe(true);
    expect(isAllowedImageSrc("https://c986913.parspack.net/c986913/public/cms/b.jpg")).toBe(true);
    // Legacy pair — READ compatibility only, both public namespaces
    expect(isAllowedImageSrc("https://c589564.parspack.net/c589564/public/images/a.jpg")).toBe(true);
    expect(isAllowedImageSrc("https://c589564.parspack.net/c589564/public/cms/b.jpg")).toBe(true);
    // Mixed pairs fail closed in BOTH directions
    expect(isAllowedImageSrc("https://c589564.parspack.net/c986913/public/cms/b.jpg")).toBe(false);
    expect(isAllowedImageSrc("https://c986913.parspack.net/c589564/public/images/a.jpg")).toBe(false);
    // Wrong bucket on either host
    expect(isAllowedImageSrc("https://c986913.parspack.net/other/public/images/a.jpg")).toBe(false);
    // A legacy pair never widens private/legacy namespaces
    expect(isAllowedImageSrc("https://c589564.parspack.net/c589564/private/documents/a.pdf")).toBe(false);
    expect(isAllowedImageSrc("https://c589564.parspack.net/c589564/uploads/a.jpg")).toBe(false);
    // Unknown host remains rejected even with a "legacy-looking" bucket
    expect(isAllowedImageSrc("https://c000000.parspack.net/c589564/public/images/a.jpg")).toBe(false);
  });

  it("fails closed for a missing server bucket or a public/server mismatch", () => {
    configureServer();
    vi.stubEnv("LIARA_BUCKET_NAME", "");
    expect(isAllowedImageSrc("https://c986913.parspack.net/c986913/public/images/a.jpg")).toBe(false);
    expect(isAllowedImageSrc("/public/images/a.jpg")).toBe(true);

    configureServer();
    vi.stubEnv("NEXT_PUBLIC_LIARA_BUCKET_NAME", "different");
    expect(isAllowedImageSrc("https://c986913.parspack.net/c986913/public/images/a.jpg")).toBe(false);
    expect(isAllowedImageSrc("/og-image.png")).toBe(true);
  });

  it("allows server validation without the optional public bucket", () => {
    configureServer();
    vi.stubEnv("NEXT_PUBLIC_LIARA_BUCKET_NAME", "");
    expect(isAllowedImageSrc("https://c986913.parspack.net/c986913/public/images/a.jpg")).toBe(true);
  });

  it("keeps app same-origin validation separate from storage validation", () => {
    configureServer();
    expect(isAllowedImageSrc("https://shop.example.test/public/images/a.jpg")).toBe(true);
    expect(isAllowedImageSrc("https://shop.example.test/api/files/private/documents/a.jpg")).toBe(false);
    expect(isAllowedImageSrc("https://localhost:3000/x.jpg")).toBe(false);
  });

  it("accepts only the two public namespaces and three static app assets", () => {
    configureServer();
    expect(isAllowedImageSrc("/public/images/a.jpg")).toBe(true);
    expect(isAllowedImageSrc("/public/cms/banner.jpg")).toBe(true);
    expect(isAllowedImageSrc("/icon-192.png")).toBe(true);
    expect(isAllowedImageSrc("/icon-512.png")).toBe(true);
    expect(isAllowedImageSrc("/og-image.png")).toBe(true);
    expect(isAllowedImageSrc("/logo.svg")).toBe(false);
    expect(isAllowedImageSrc("/public/other/a.jpg")).toBe(false);
    expect(isAllowedImageSrc("/uploads/a.jpg")).toBe(false);
    expect(isAllowedImageSrc("/private/documents/a.pdf")).toBe(false);
    expect(isAllowedImageSrc("/api/files/private/documents/a.pdf")).toBe(false);
  });

  it("ignores query and fragment while validating the pathname", () => {
    configureServer();
    expect(isAllowedImageSrc("https://c986913.parspack.net/c986913/public/images/a.jpg?v=2#hero")).toBe(true);
    expect(isAllowedImageSrc("https://c986913.parspack.net/c986913/private/a.jpg?next=/public/images/a.jpg")).toBe(false);
  });

  it("rejects host, scheme and malformed URL confusion", () => {
    configureServer();
    for (const value of [
      "https://c000000.parspack.net/c986913/public/images/a.jpg",
      "https://c986913.parspack.net.evil.test/c986913/public/images/a.jpg",
      "//c986913.parspack.net/c986913/public/images/a.jpg",
      "data:image/png;base64,AAAA",
      "blob:https://shop.example.test/id",
      "not-a-url",
      "https://c986913.parspack.net/c986913/public/images/%",
      "",
    ]) {
      expect(isAllowedImageSrc(value), value).toBe(false);
    }
    expect(isAllowedImageSrc(undefined)).toBe(false);
    expect(isAllowedImageSrc(null)).toBe(false);
  });

  it("rejects literal, encoded and double-encoded traversal and separators", () => {
    configureServer();
    for (const path of [
      "public/images/../private/a.jpg",
      "public/images/%2e%2e/private/a.jpg",
      "public/images/%252e%252e/private/a.jpg",
      "public/images/a%2fb.jpg",
      "public/images/a%5cb.jpg",
    ]) {
      expect(isAllowedImageSrc(`https://c986913.parspack.net/c986913/${path}`), path).toBe(false);
    }
  });

  it("does not let caller options replace authoritative server configuration", () => {
    configureServer();
    expect(isAllowedImageSrc("https://evil.test/attacker/public/images/a.jpg", {
      bucket: "attacker",
      storageHostname: "evil.test",
      appHostname: "evil.test",
    })).toBe(false);
    expect(isAllowedImageSrc("https://c986913.parspack.net/c986913/public/images/a.jpg", {
      bucket: "attacker",
      storageHostname: "evil.test",
    })).toBe(true);
  });

  it("in Client mode reads only NEXT_PUBLIC_LIARA_BUCKET_NAME and never falls back to LIARA_BUCKET_NAME", () => {
    configureServer();
    vi.stubGlobal("window", {});
    try {
      // Missing public bucket -> reject absolute storage URL even though LIARA_BUCKET_NAME is set
      vi.stubEnv("NEXT_PUBLIC_LIARA_BUCKET_NAME", "");
      expect(
        isAllowedImageSrc("https://c986913.parspack.net/c986913/public/images/a.jpg")
      ).toBe(false);
      // Relative and static remain independent of bucket
      expect(isAllowedImageSrc("/public/images/a.jpg")).toBe(true);
      expect(isAllowedImageSrc("/icon-512.png")).toBe(true);

      // Valid public bucket -> accept the active pair; the legacy pair is also
      // accepted (read-only) but the active bucket on the legacy host is NOT.
      vi.stubEnv("NEXT_PUBLIC_LIARA_BUCKET_NAME", "c986913");
      expect(
        isAllowedImageSrc("https://c986913.parspack.net/c986913/public/images/a.jpg")
      ).toBe(true);
      expect(
        isAllowedImageSrc("https://c589564.parspack.net/c589564/public/cms/b.jpg")
      ).toBe(true);
      expect(
        isAllowedImageSrc("https://c589564.parspack.net/c986913/public/cms/b.jpg")
      ).toBe(false);
      expect(
        isAllowedImageSrc("https://c986913.parspack.net/wrong-bucket/public/images/a.jpg")
      ).toBe(false);
      expect(
        isAllowedImageSrc("https://evil.test/c986913/public/images/a.jpg")
      ).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("resolves the ACTIVE hostname from the endpoint env — never a hard-coded list", () => {
    configureServer();
    vi.stubEnv("NEXT_PUBLIC_LIARA_ENDPOINT", "https://storage.example.test");

    // Server resolver: the active host comes EXCLUSIVELY from LIARA_ENDPOINT.
    // A public mirror variable must not widen server-side trust, and no
    // static allowlist keeps a previously active hostname trusted.
    expect(
      isAllowedImageSrc("https://c986913.parspack.net/c986913/public/images/a.jpg")
    ).toBe(true);
    expect(
      isAllowedImageSrc("https://storage.example.test/c986913/public/images/a.jpg")
    ).toBe(false);
    // The legacy READ pair is unaffected by endpoint configuration.
    expect(
      isAllowedImageSrc("https://c589564.parspack.net/c589564/public/cms/b.jpg")
    ).toBe(true);

    // Browser realm: NEXT_PUBLIC_LIARA_ENDPOINT wins over the server-only
    // LIARA_ENDPOINT fallback.
    vi.stubGlobal("window", {});
    try {
      expect(
        isAllowedImageSrc("https://storage.example.test/c986913/public/images/a.jpg")
      ).toBe(true);
      expect(
        isAllowedImageSrc("https://c986913.parspack.net/c986913/public/images/a.jpg")
      ).toBe(false);

      // Without a published public endpoint the client falls back to the
      // (server-only) LIARA_ENDPOINT — undefined in a real browser bundle,
      // where the guard then fails closed for absolute ACTIVE URLs.
      vi.stubEnv("NEXT_PUBLIC_LIARA_ENDPOINT", "");
      expect(
        isAllowedImageSrc("https://c986913.parspack.net/c986913/public/images/a.jpg")
      ).toBe(true);
      expect(isAllowedImageSrc("/public/images/a.jpg")).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("relationId", () => {
  // Session 65 — edit pages normalize populated relations that can be null
  // (deleted Category/Supplier/Brand) or a raw id string at runtime.
  it("extracts _id from a populated relation doc", () => {
    expect(relationId({ _id: "64eabc123", name: "دسته" })).toBe("64eabc123");
    expect(relationId({ _id: "64eabc456", businessName: "فروشنده" })).toBe(
      "64eabc456"
    );
  });

  it("passes through a raw ObjectId string", () => {
    expect(relationId("64eabc789")).toBe("64eabc789");
  });

  it("reads the hex string from a raw ObjectId instance (custom toString)", () => {
    const objectIdLike = {
      toString: () => "64eabc012",
      toHexString: () => "64eabc012",
    };
    expect(relationId(objectIdLike)).toBe("64eabc012");
    // Plain objects without an _id must NOT collapse to "[object Object]"
    expect(relationId({ name: "بدون شناسه" })).toBe("");
  });

  it("returns an empty string for null / undefined (deleted refs)", () => {
    expect(relationId(null)).toBe("");
    expect(relationId(undefined)).toBe("");
  });

  it("returns an empty string for other values", () => {
    expect(relationId("")).toBe("");
    expect(relationId(123)).toBe("");
    expect(relationId({ _id: null })).toBe("");
    expect(relationId({ _id: undefined })).toBe("");
  });
});

describe("getBaseUrl", () => {
  afterEach(() => {
    delete process.env.VERCEL_URL;
    delete process.env.PORT;
  });

  it("defaults to localhost:3000 in a node environment", () => {
    expect(getBaseUrl()).toBe("http://localhost:3000");
  });

  it("honors PORT", () => {
    process.env.PORT = "8080";
    expect(getBaseUrl()).toBe("http://localhost:8080");
  });

  it("prefers VERCEL_URL when set", () => {
    process.env.VERCEL_URL = "my-app.vercel.app";
    expect(getBaseUrl()).toBe("https://my-app.vercel.app");
  });
});
