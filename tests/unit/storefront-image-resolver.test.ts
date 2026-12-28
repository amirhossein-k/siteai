/**
 * Storefront public-image resolver integration (representative consumers).
 *
 * Verifies at the component/renderer boundary that active-endpoint public
 * storage URLs are displayed through the app delivery route, private and
 * legacy references are never converted to `/public/...`, and the existing
 * allowlist/fallback behavior stays intact. SSR-only (no real network/DB).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: null, status: "unauthenticated" }),
}));

vi.mock("@/hooks/use-wishlist", () => ({
  useWishlistIds: () => ({ data: undefined }),
  useToggleWishlist: () => ({ mutate: vi.fn() }),
}));

vi.mock("@/stores/cart-store", () => ({
  useCartStore: (selector: (state: { addItem: () => void }) => unknown) =>
    selector({ addItem: vi.fn() }),
}));

vi.mock("@/components/ui/toast", () => ({
  showToast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock("next/image", () => ({
  default: (props: Record<string, unknown>) =>
    React.createElement("img", {
      src: String(props.src ?? ""),
      alt: String(props.alt ?? ""),
    }),
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
  }: {
    href: unknown;
    children: React.ReactNode;
  }) => React.createElement("a", { href: String(href) }, children),
}));

vi.mock("@/components/storefront/reviews-section", () => ({
  ReviewsSection: () => React.createElement("div", { "data-stub": "reviews" }),
}));
vi.mock("@/components/storefront/variant-selector", () => ({
  VariantSelector: () => React.createElement("div", { "data-stub": "variants" }),
}));
vi.mock("@/components/storefront/discount-countdown", () => ({
  DiscountCountdown: () =>
    React.createElement("div", { "data-stub": "countdown" }),
}));
vi.mock("@/components/storefront/image-lightbox", () => ({
  ImageLightbox: () => null,
}));

import { ProductDetailView } from "@/components/storefront/product-detail-view";
import { ProductCard } from "@/components/storefront/product-card";
import { ProductDescription } from "@/components/storefront/product-description";
import { buildCategoryMetadata } from "@/lib/category-pages";
import type { Product, RichDescriptionNode } from "@/types";

const ENDPOINT = "https://storage.test";
const BUCKET = "marloo-bucket";
const ACTIVE_IMAGE = `${ENDPOINT}/${BUCKET}/public/images/2025/01/02/abc.png`;
const ACTIVE_CMS = `${ENDPOINT}/${BUCKET}/public/cms/2025/02/03/hero.jpg`;
const PRIVATE_DOC = `${ENDPOINT}/${BUCKET}/private/documents/2025/scan.png`;
const LEGACY_UPLOADS = `${ENDPOINT}/${BUCKET}/uploads/2024/old.png`;
const LEGACY_EXTERNAL =
  "https://c589564.parspack.net/c589564/uploads/2024/old.png";

function product(overrides: Partial<Product> = {}): Product {
  return {
    _id: "6aaab0a2351255a9fdea5c01",
    name: "گوشی تست",
    slug: "resolver-item",
    description: "توضیح",
    price: 1000000,
    effectivePrice: 1000000,
    discount: null,
    images: [],
    category: { _id: "6aaab0a2351255a9fdea5c02", name: "موبایل", slug: "mobile" },
    supplier: null,
    stock: 5,
    hasVariants: false,
    variants: [],
    isActive: true,
    ratingSummary: null,
    ...overrides,
  } as Product;
}

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_LIARA_ENDPOINT", ENDPOINT);
  vi.stubEnv("NEXT_PUBLIC_LIARA_BUCKET_NAME", BUCKET);
  vi.stubEnv("LIARA_ENDPOINT", ENDPOINT);
  vi.stubEnv("LIARA_BUCKET_NAME", BUCKET);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("storefront image resolver — ProductDetailView gallery", () => {
  it("resolves active public images and filters private/legacy values", () => {
    const html = renderToStaticMarkup(
      React.createElement(ProductDetailView, {
        product: product({
          images: [
            ACTIVE_IMAGE,
            PRIVATE_DOC,
            LEGACY_UPLOADS,
            LEGACY_EXTERNAL,
          ],
        }),
      })
    );

    expect(html).toContain('src="/public/images/2025/01/02/abc.png"');
    expect(html).not.toContain(`src="${ACTIVE_IMAGE}"`);
    expect(html).not.toContain("private/documents");
    expect(html).not.toContain("uploads/2024/old.png");
    expect(html).not.toContain("c589564.parspack.net");
  });
});

describe("storefront image resolver — ProductCard", () => {
  it("resolves an active public image URL", () => {
    const html = renderToStaticMarkup(
      React.createElement(ProductCard, {
        product: product({ images: [ACTIVE_IMAGE] }),
      })
    );
    expect(html).toContain('src="/public/images/2025/01/02/abc.png"');
    expect(html).not.toContain(`src="${ACTIVE_IMAGE}"`);
  });

  it("keeps the existing placeholder for private and legacy images", () => {
    for (const url of [PRIVATE_DOC, LEGACY_UPLOADS, LEGACY_EXTERNAL]) {
      const html = renderToStaticMarkup(
        React.createElement(ProductCard, {
          product: product({ images: [url] }),
        })
      );
      expect(html, url).not.toContain("/public/");
      expect(html, url).not.toContain(url);
    }
  });
});

describe("storefront image resolver — ProductDescription", () => {
  const img = (url: string): RichDescriptionNode[] => [
    { type: "img", url, children: [{ text: "" }] },
  ];

  it("resolves active public CMS images to the app route", () => {
    const html = renderToStaticMarkup(
      React.createElement(ProductDescription, { value: img(ACTIVE_CMS) })
    );
    expect(html).toContain('src="/public/cms/2025/02/03/hero.jpg"');
    expect(html).not.toContain(`src="${ACTIVE_CMS}"`);
  });

  it("never renders private or legacy image nodes", () => {
    for (const url of [PRIVATE_DOC, LEGACY_UPLOADS, LEGACY_EXTERNAL]) {
      const html = renderToStaticMarkup(
        React.createElement(ProductDescription, { value: img(url) })
      );
      expect(html, url).not.toContain("<img");
      expect(html, url).not.toContain("/public/");
      expect(html, url).not.toContain(url);
    }
  });
});

describe("storefront image resolver — category metadata", () => {
  const BASE = "https://marloo.example";
  const category = {
    _id: "c1",
    name: "هدفون",
    slug: "headphones",
    description: "",
    image: "",
    metaTitle: "",
    metaDescription: "",
  };

  it("maps an active public storage image to the app delivery route", () => {
    const meta = buildCategoryMetadata(
      { ...category, image: ACTIVE_IMAGE },
      BASE
    );
    expect(meta.openGraph.images).toEqual([
      `${BASE}/public/images/2025/01/02/abc.png`,
    ]);
    expect(meta.twitter.images).toEqual([
      `${BASE}/public/images/2025/01/02/abc.png`,
    ]);
  });

  it("drops private and legacy references instead of publicizing them", () => {
    for (const url of [PRIVATE_DOC, LEGACY_UPLOADS, LEGACY_EXTERNAL]) {
      const meta = buildCategoryMetadata(
        { ...category, image: url },
        BASE
      );
      expect(meta.openGraph.images, url).toBeUndefined();
      expect(meta.twitter.images, url).toBeUndefined();
    }
  });
});
