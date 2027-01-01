/**
 * F-02 — Admin/Supplier public image previews use the shared
 * `resolvePublicAssetSrc` display resolver.
 *
 * These are component-level renders (react-dom/server, same style as
 * product-description.test.ts): the real consumer component decides the <img>
 * src. Only data-fetch hooks are mocked for the admin/supplier pages; no real
 * network, DB or storage is involved.
 *
 * Contract verified at the component boundary:
 *   - active-endpoint public/images|cms URLs render through `/public/...`;
 *   - private/documents and legacy uploads/* are NEVER remapped to public;
 *   - blob:, data: and external URLs keep their existing src behavior;
 *   - FileUpload's hidden submitted values and removal controls still carry
 *     the ORIGINAL stored URL (preview remapping never mutates form state);
 *   - rich-editor display remapping leaves the persisted node untouched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const mocks = vi.hoisted(() => {
  const ENDPOINT = "https://storage.test";
  const BUCKET = "marloo-bucket";
  return {
    routerBack: vi.fn(),
    activeImage: `${ENDPOINT}/${BUCKET}/public/images/2025/01/02/abc.png`,
    activeCms: `${ENDPOINT}/${BUCKET}/public/cms/2025/02/03/hero.jpg`,
    privateDoc: `${ENDPOINT}/${BUCKET}/private/documents/2025/scan.png`,
    legacyUploads: `${ENDPOINT}/${BUCKET}/uploads/2024/old.png`,
    legacyExternal: "https://c589564.parspack.net/c589564/uploads/2024/old.png",
    external: "https://cdn.example.com/photo.png",
    blob: "blob:http://localhost:3000/abc",
    dataUrl: "data:image/png;base64,AAAA",
  };
});

vi.mock("next/navigation", () => ({
  useRouter: () => ({ back: mocks.routerBack }),
}));

vi.mock("@/hooks/use-admin-homepage", () => ({
  useAdminHomepageContent: () => ({
    data: [
      {
        _id: "row-1",
        sectionSlug: "hero",
        title: "Hero Title",
        subtitle: "",
        imageDesktop: mocks.activeImage,
        sortOrder: 1,
        isActive: true,
        status: "published",
      },
    ],
    isLoading: false,
  }),
  useCreateHomepageContent: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useUpdateHomepageContent: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useDeleteHomepageContent: () => ({ isPending: false, mutateAsync: vi.fn() }),
}));

vi.mock("@/hooks/use-admin-brands", () => ({
  useBrands: () => ({
    data: [
      {
        _id: "brand-1",
        name: "Brand",
        slug: "brand",
        logo: mocks.activeImage,
        isActive: true,
      },
    ],
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useCreateBrand: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useUpdateBrand: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useDeleteBrand: () => ({ isPending: false, mutateAsync: vi.fn() }),
}));

vi.mock("@/hooks/use-admin-categories", () => ({
  useCategories: () => ({
    data: [
      {
        _id: "cat-1",
        name: "Category",
        slug: "category",
        image: mocks.activeImage,
        isActive: true,
      },
    ],
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useCreateCategory: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useUpdateCategory: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useDeleteCategory: () => ({ isPending: false, mutateAsync: vi.fn() }),
}));

vi.mock("@/hooks/use-supplier-orders", () => ({
  useSupplierOrder: () => ({
    data: {
      _id: "supplier-order-1",
      order: {
        _id: "order-1",
        customer: { _id: "cust-1", name: "Customer", phone: "09120000000" },
        totalAmount: 1000,
        payment: { status: "paid" },
        status: "pending",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      supplier: "supplier-1",
      items: [
        {
          product: "product-1",
          image: mocks.activeImage,
          name: "Product",
          supplierPrice: 500,
          quantity: 2,
        },
      ],
      amountOwed: 1000,
      status: "pending",
      isPaidOut: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useUpdateSupplierOrderStatus: () => ({
    isPending: false,
    mutateAsync: vi.fn(),
  }),
}));

import { FileUpload } from "@/components/ui/file-upload";
import { ImageField } from "@/components/admin/homepage/image-field";
import { ContentEditor } from "@/components/admin/homepage/content-editor";
import { ProductDescriptionEditor } from "@/components/admin/product/product-description-editor";
import AdminBrandsPage from "@/app/admin/brands/page";
import AdminCategories from "@/app/admin/categories/page";
import SupplierOrderDetailPage from "@/app/supplier/orders/[id]/page";
import type { RichDescriptionNode } from "@/types";

function render(element: React.ReactElement): string {
  return renderToStaticMarkup(element);
}

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_LIARA_ENDPOINT", "https://storage.test");
  vi.stubEnv("NEXT_PUBLIC_LIARA_BUCKET_NAME", "marloo-bucket");
  vi.stubEnv("LIARA_ENDPOINT", "https://storage.test");
  vi.stubEnv("LIARA_BUCKET_NAME", "marloo-bucket");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("F-02 — FileUpload preview resolver + intact form behavior", () => {
  it("remaps active public namespace previews to app-mediated delivery URLs", () => {
    for (const [url, expected] of [
      [mocks.activeImage, "/public/images/2025/01/02/abc.png"],
      [mocks.activeCms, "/public/cms/2025/02/03/hero.jpg"],
    ] as const) {
      const html = render(React.createElement(FileUpload, { existingImages: [url] }));
      expect(html).toContain(`src="${expected}"`);
      expect(html).not.toContain(`src="${url}"`);
    }
  });

  it("keeps the stored/submitted URL unchanged while displaying the resolved preview", () => {
    const html = render(
      React.createElement(FileUpload, { existingImages: [mocks.activeImage] })
    );
    const resolved = "/public/images/2025/01/02/abc.png";

    expect(html).toContain(`src="${resolved}"`);
    // Hidden form input still carries the persisted original URL.
    expect(html).toContain(
      `<input type="hidden" name="images" value="${mocks.activeImage}"/>`
    );
    // Selection and removal affordances remain present.
    expect(html).toContain('type="file"');
    expect(html).toContain('accept="image/*"');
    expect(html).toContain('type="button"');
  });

  it("never turns private document or legacy uploads references into public previews", () => {
    for (const url of [mocks.privateDoc, mocks.legacyUploads, mocks.legacyExternal]) {
      const html = render(React.createElement(FileUpload, { existingImages: [url] }));
      expect(html, url).not.toContain("/public/");
      expect(html, url).not.toContain(`src="${url}"`);
      expect(html, url).toContain('data-testid="upload-image-domain-rejected"');
      // Original value stays in the hidden input (removal still targets it).
      expect(html, url).toContain(`value="${url}"`);
    }
  });
});

describe("F-02 — ImageField (Admin CMS) resolver compatibility", () => {
  function renderField(value: string): string {
    return render(
      React.createElement(ImageField, { label: "Image", value, onChange: () => {} })
    );
  }

  it("renders active public namespace URLs through the app route", () => {
    expect(renderField(mocks.activeImage)).toContain(
      'src="/public/images/2025/01/02/abc.png"'
    );
    expect(renderField(mocks.activeCms)).toContain(
      'src="/public/cms/2025/02/03/hero.jpg"'
    );
  });

  it("leaves private, legacy, blob, data and external sources unchanged", () => {
    for (const url of [
      mocks.privateDoc,
      mocks.legacyUploads,
      mocks.legacyExternal,
      mocks.blob,
      mocks.dataUrl,
      mocks.external,
    ]) {
      const html = renderField(url);
      expect(html, url).toContain(`src="${url}"`);
      expect(html, url).not.toContain("/public/");
    }
  });
});

describe("F-02 — Admin previews use the resolver", () => {
  it("ContentEditor row thumbnails resolve active public URLs", () => {
    const html = render(
      React.createElement(ContentEditor, { type: "hero-slide", sectionSlug: "hero" })
    );
    expect(html).toContain('src="/public/images/2025/01/02/abc.png"');
    expect(html).not.toContain(`src="${mocks.activeImage}"`);
  });

  it("ProductDescriptionEditor displays resolved img nodes without mutating content", () => {
    const value: RichDescriptionNode[] = [
      {
        type: "img",
        url: mocks.activeCms,
        children: [{ text: "" }],
      },
    ];
    const snapshot = JSON.stringify(value);

    const html = render(
      React.createElement(ProductDescriptionEditor, {
        initialValue: value,
        onChange: () => {},
      })
    );

    expect(html).toContain('src="/public/cms/2025/02/03/hero.jpg"');
    expect(html).not.toContain(`src="${mocks.activeCms}"`);
    // Display-only remap: persisted rich-text node value is untouched.
    expect(JSON.stringify(value)).toBe(snapshot);
  });

  it("Admin brands page resolves brand logo previews", () => {
    const html = render(React.createElement(AdminBrandsPage));
    expect(html).toContain('src="/public/images/2025/01/02/abc.png"');
    expect(html).not.toContain(`src="${mocks.activeImage}"`);
  });

  it("Admin categories page resolves category image previews", () => {
    const html = render(React.createElement(AdminCategories));
    expect(html).toContain('src="/public/images/2025/01/02/abc.png"');
    expect(html).not.toContain(`src="${mocks.activeImage}"`);
  });
});

describe("F-02 — Supplier previews use the resolver", () => {
  it("supplier order item thumbnails resolve active public URLs", () => {
    const params = Object.assign(Promise.resolve({ id: "order-1" }), {
      status: "fulfilled",
      value: { id: "order-1" },
    });
    const html = render(
      React.createElement(SupplierOrderDetailPage, { params })
    );
    expect(html).toContain('src="/public/images/2025/01/02/abc.png"');
    expect(html).not.toContain(`src="${mocks.activeImage}"`);
    expect(html).toContain('dir="rtl"');
    expect(html).toContain("سهم ثبت‌شده سفارش");
    expect(html).toContain("واریز تأیید نشده");
    expect(html).not.toContain("واریز شده");
  });
});
