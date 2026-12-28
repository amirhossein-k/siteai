/**
 * Phase 1B — CMS image persistence uses the WRITE validator.
 *
 * validateContentRow is the route-level persistence gate for every
 * hero-slide / campaign-banner / gift-collection create & update, so its
 * image fields must reject the legacy read-compat pair, mixed pairs, unknown
 * hosts and private/legacy namespaces EXPLICITLY (Persian error, row not
 * saved). Empty image fields stay allowed (historical rows and the static
 * seed use ""). Historical CMS content keeps rendering through the display
 * path — the storefront components guard with the READ validator
 * (isAllowedImageSrc), which is unchanged and verified below.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { validateContentRow } from "@/lib/homepage-content";
import { isAllowedImageSrc } from "@/lib/utils";

const ACTIVE_HOST = "c986913.parspack.net";
const ACTIVE_BUCKET = "c986913";
const LEGACY_HOST = "c589564.parspack.net";
const LEGACY_BUCKET = "c589564";
const ACTIVE_URL = `https://${ACTIVE_HOST}/${ACTIVE_BUCKET}/public/images/2026/11/13/hero.png`;
const LEGACY_URL = `https://${LEGACY_HOST}/${LEGACY_BUCKET}/public/cms/2024/01/banner.png`;

function stubStorageEnv() {
  vi.stubEnv("LIARA_ENDPOINT", `https://${ACTIVE_HOST}`);
  vi.stubEnv("LIARA_BUCKET_NAME", ACTIVE_BUCKET);
  vi.stubEnv("NEXT_PUBLIC_LIARA_BUCKET_NAME", ACTIVE_BUCKET);
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
}

function heroBody(imageDesktop: string, imageMobile = "") {
  return {
    title: "اسلاید",
    subtitle: "",
    tagline: "",
    ctaLabel: "",
    ctaHref: "",
    imageDesktop,
    imageMobile,
    themeColor: "",
  } as Record<string, unknown>;
}

describe("Phase 1B — CMS image persistence (write validator)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("hero-slide: empty image fields stay allowed (historical rows preserved)", () => {
    const out: Record<string, unknown> = {};
    expect(validateContentRow("hero-slide", heroBody(""), out)).toBeNull();
    expect(out.imageDesktop).toBe("");
    expect(out.imageMobile).toBe("");
  });

  it("hero-slide: active exact pair and approved relative paths persist", () => {
    stubStorageEnv();
    const out: Record<string, unknown> = {};
    expect(
      validateContentRow("hero-slide", heroBody(ACTIVE_URL, "/public/cms/b.png"), out)
    ).toBeNull();
    expect(out.imageDesktop).toBe(ACTIVE_URL);
    expect(out.imageMobile).toBe("/public/cms/b.png");
  });

  it("hero-slide: the legacy read-compat pair is rejected for new persistence", () => {
    stubStorageEnv();
    const out: Record<string, unknown> = {};
    const error = validateContentRow("hero-slide", heroBody(LEGACY_URL), out);
    expect(error).toContain("فضای عمومی");
    expect(out.imageDesktop).toBeUndefined();
  });

  it("hero-slide: mixed pairs and unknown hosts are rejected", () => {
    stubStorageEnv();
    for (const [label, url] of [
      ["desktop mixed", `https://${LEGACY_HOST}/${ACTIVE_BUCKET}/public/images/a.png`],
      ["mobile mixed", `https://${ACTIVE_HOST}/${LEGACY_BUCKET}/public/images/a.png`],
      ["unknown host", "https://c000000.parspack.net/c986913/public/images/a.png"],
    ] as const) {
      const desktop = label.startsWith("mobile") ? "" : url;
      const mobile = label.startsWith("mobile") ? url : "";
      const error = validateContentRow(
        "hero-slide",
        heroBody(desktop, mobile),
        {}
      );
      expect(error, label).toContain("فضای عمومی");
      expect(error, label).toContain(label.startsWith("mobile") ? "موبایل" : "دسکتاپ");
    }
  });

  it("hero-slide: private/legacy namespaces and /api/files stay rejected", () => {
    stubStorageEnv();
    for (const url of [
      `https://${ACTIVE_HOST}/${ACTIVE_BUCKET}/private/documents/r.pdf`,
      `https://${ACTIVE_HOST}/${ACTIVE_BUCKET}/uploads/old.png`,
      "/api/files/private/documents/r.pdf",
      "/uploads/old.png",
    ]) {
      expect(validateContentRow("hero-slide", heroBody(url), {})).toContain(
        "فضای عمومی"
      );
    }
  });

  it("campaign-banner and gift-collection enforce the same write rule", () => {
    stubStorageEnv();
    for (const type of [
      "campaign-banner",
      "gift-collection",
    ] as const) {
      const ok: Record<string, unknown> = {};
      expect(
        validateContentRow(
          type,
          { title: "بنر", description: "", imageDesktop: ACTIVE_URL } as Record<string, unknown>,
          ok
        )
      ).toBeNull();
      expect(ok.imageDesktop).toBe(ACTIVE_URL);

      const bad: Record<string, unknown> = {};
      expect(
        validateContentRow(
          type,
          { title: "بنر", description: "", imageDesktop: LEGACY_URL } as Record<string, unknown>,
          bad
        )
      ).toContain("فضای عمومی");
      expect(bad.imageDesktop).toBeUndefined();
    }
  });

  it("non-image rows are unaffected (trust-badge, seo-accordion-item)", () => {
    const badge: Record<string, unknown> = {};
    expect(
      validateContentRow(
        "trust-badge",
        { title: "ارسال سریع", description: "توضیح", icon: "truck" } as Record<string, unknown>,
        badge
      )
    ).toBeNull();
    expect(badge.icon).toBe("truck");

    const accordion: Record<string, unknown> = {};
    expect(
      validateContentRow(
        "seo-accordion-item",
        { title: "سوال", description: "پاسخ" } as Record<string, unknown>,
        accordion
      )
    ).toBeNull();
  });

  it("update-only preservation keeps the exact stored legacy image and rejects replacements", () => {
    stubStorageEnv();
    const preserved = { imageDesktop: LEGACY_URL, imageMobile: "" };

    const same: Record<string, unknown> = {};
    expect(
      validateContentRow("hero-slide", heroBody(LEGACY_URL), same, preserved)
    ).toBeNull();
    expect(same.imageDesktop).toBe(LEGACY_URL);

    const differentLegacy: Record<string, unknown> = {};
    expect(
      validateContentRow(
        "hero-slide",
        heroBody("https://c589564.parspack.net/c589564/public/cms/2024/01/other.png"),
        differentLegacy,
        preserved
      )
    ).toContain("فضای عمومی");
    expect(differentLegacy.imageDesktop).toBeUndefined();

    const privateReplacement: Record<string, unknown> = {};
    expect(
      validateContentRow(
        "hero-slide",
        heroBody(`https://${ACTIVE_HOST}/${ACTIVE_BUCKET}/private/documents/r.pdf`),
        privateReplacement,
        preserved
      )
    ).toContain("فضای عمومی");

    const activeReplacement: Record<string, unknown> = {};
    expect(
      validateContentRow("hero-slide", heroBody(ACTIVE_URL), activeReplacement, preserved)
    ).toBeNull();
    expect(activeReplacement.imageDesktop).toBe(ACTIVE_URL);
  });

  it("historical CMS content keeps rendering (display path unchanged)", () => {
    stubStorageEnv();
    expect(isAllowedImageSrc(LEGACY_URL)).toBe(true);
    expect(isAllowedImageSrc(ACTIVE_URL)).toBe(true);
  });
});
