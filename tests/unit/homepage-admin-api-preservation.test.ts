/**
 * Batch 5 — legacy CMS image preservation during unrelated admin edits.
 *
 * The update route may preserve ONLY the exact image values already stored on
 * the same CMS row. New rows and any replacement value must pass the strict
 * public-asset write validator (legacy pair, private namespaces and arbitrary
 * legacy uploads remain rejected). Route handlers are exercised directly with
 * mocked models/auth/DB; no real Mongo, Storage or network is touched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const ID = "507f1f77bcf86cd799439011";

const mocks = vi.hoisted(() => ({
  requireRoleOrError: vi.fn(),
  serverError: vi.fn(),
  sectionFindOne: vi.fn(),
}));

vi.mock("@/lib/dbConnect", () => ({
  dbConnect: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/auth-utils", () => ({
  requireRoleOrError: mocks.requireRoleOrError,
  serverError: mocks.serverError,
}));
vi.mock("@/models/HomepageSection", () => ({
  default: { findOne: mocks.sectionFindOne },
}));

import { createContentRouteHandlers } from "@/lib/homepage-admin-api";

const ACTIVE_HOST = "c986913.parspack.net";
const ACTIVE_BUCKET = "c986913";
const LEGACY_URL =
  "https://c589564.parspack.net/c589564/public/cms/2024/01/legacy.png";
const OTHER_LEGACY_URL =
  "https://c589564.parspack.net/c589564/public/cms/2024/01/other.png";
const ACTIVE_URL = `https://${ACTIVE_HOST}/${ACTIVE_BUCKET}/public/cms/2026/11/13/new.png`;
const PRIVATE_URL = `https://${ACTIVE_HOST}/${ACTIVE_BUCKET}/private/documents/receipt.pdf`;

function storedRow(overrides: Record<string, unknown> = {}) {
  return {
    _id: ID,
    sectionSlug: "hero",
    title: "اسلاید قدیمی",
    subtitle: "",
    tagline: "",
    ctaLabel: "",
    ctaHref: "",
    imageDesktop: LEGACY_URL,
    imageMobile: "",
    themeColor: "",
    sortOrder: 0,
    isActive: true,
    status: "published",
    deletedAt: null,
    ...overrides,
  };
}

function makeUpdateModel(row: Record<string, unknown>) {
  const existingDoc = {
    ...row,
    toObject: () => ({ ...row }),
  };
  const findById = vi.fn().mockResolvedValue(existingDoc);
  const findByIdAndUpdate = vi.fn((_id: unknown, update: Record<string, unknown>) => ({
    lean: async () => ({ ...row, ...update }),
  }));
  return {
    findById,
    findByIdAndUpdate,
  };
}

function putRequest(body: Record<string, unknown>) {
  return new NextRequest(
    `https://marloo.test/api/admin/homepage/hero-slides?id=${ID}`,
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }
  );
}

function postRequest(body: Record<string, unknown>) {
  return new NextRequest("https://marloo.test/api/admin/homepage/hero-slides", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.stubEnv("LIARA_ENDPOINT", `https://${ACTIVE_HOST}`);
  vi.stubEnv("LIARA_BUCKET_NAME", ACTIVE_BUCKET);
  vi.stubEnv("NEXT_PUBLIC_LIARA_BUCKET_NAME", ACTIVE_BUCKET);
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://marloo.test");
  mocks.requireRoleOrError.mockReset().mockResolvedValue({
    token: { id: "admin-1", role: "admin" },
    error: null,
  });
  mocks.serverError.mockReset().mockReturnValue(
    NextResponse.json({ error: "server error" }, { status: 500 })
  );
  mocks.sectionFindOne.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("PUT homepage content — exact legacy image preservation", () => {
  it("editing a non-image field preserves the exact existing legacy image", async () => {
    const model = makeUpdateModel(storedRow());
    const { PUT } = createContentRouteHandlers("hero-slide", model);

    const res = await PUT(putRequest({ title: "عنوان تازه" }));

    expect(res.status).toBe(200);
    expect(model.findByIdAndUpdate).toHaveBeenCalledTimes(1);
    const [, update] = model.findByIdAndUpdate.mock.calls[0] as [
      unknown,
      Record<string, unknown>,
    ];
    expect(update.imageDesktop).toBe(LEGACY_URL);
    expect(update.title).toBe("عنوان تازه");
    const body = (await res.json()) as { row: Record<string, unknown> };
    expect(body.row.imageDesktop).toBe(LEGACY_URL);
  });

  it("editing a non-image field preserves an existing current public image", async () => {
    const model = makeUpdateModel(storedRow({ imageDesktop: ACTIVE_URL }));
    const { PUT } = createContentRouteHandlers("hero-slide", model);

    const res = await PUT(putRequest({ subtitle: "زیرعنوان تازه" }));

    expect(res.status).toBe(200);
    const [, update] = model.findByIdAndUpdate.mock.calls[0] as [
      unknown,
      Record<string, unknown>,
    ];
    expect(update.imageDesktop).toBe(ACTIVE_URL);
  });

  it("replacing a legacy image with a valid current public image succeeds", async () => {
    const model = makeUpdateModel(storedRow());
    const { PUT } = createContentRouteHandlers("hero-slide", model);

    const res = await PUT(
      putRequest({ title: "عنوان تازه", imageDesktop: ACTIVE_URL })
    );

    expect(res.status).toBe(200);
    const [, update] = model.findByIdAndUpdate.mock.calls[0] as [
      unknown,
      Record<string, unknown>,
    ];
    expect(update.imageDesktop).toBe(ACTIVE_URL);
  });

  it("replacing a legacy image with a different arbitrary legacy URL fails", async () => {
    const model = makeUpdateModel(storedRow());
    const { PUT } = createContentRouteHandlers("hero-slide", model);

    const res = await PUT(
      putRequest({ title: "عنوان تازه", imageDesktop: OTHER_LEGACY_URL })
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("فضای عمومی");
    expect(model.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it("replacing a legacy image with a private document URL fails", async () => {
    const model = makeUpdateModel(storedRow());
    const { PUT } = createContentRouteHandlers("hero-slide", model);

    const res = await PUT(
      putRequest({ title: "عنوان تازه", imageDesktop: PRIVATE_URL })
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("فضای عمومی");
    expect(model.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it("a client cannot move a stored legacy URL into another image field", async () => {
    const model = makeUpdateModel(storedRow({ imageMobile: "" }));
    const { PUT } = createContentRouteHandlers("hero-slide", model);

    const res = await PUT(
      putRequest({ title: "عنوان تازه", imageMobile: LEGACY_URL })
    );

    expect(res.status).toBe(400);
    expect(model.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it("authorization is unchanged: a denied caller never reads or writes the row", async () => {
    const denied = NextResponse.json({ error: "forbidden" }, { status: 403 });
    mocks.requireRoleOrError.mockResolvedValue({ token: null, error: denied });
    const model = makeUpdateModel(storedRow());
    const { PUT } = createContentRouteHandlers("hero-slide", model);

    const res = await PUT(putRequest({ title: "عنوان" }));

    expect(res.status).toBe(403);
    expect(model.findById).not.toHaveBeenCalled();
    expect(model.findByIdAndUpdate).not.toHaveBeenCalled();
  });
});

describe("POST homepage content — creation stays strict", () => {
  it("new CMS rows still reject legacy image references", async () => {
    mocks.sectionFindOne.mockReturnValue({
      lean: async () => ({ _id: "section-1", slug: "hero" }),
    });
    const create = vi.fn();
    const model = {
      create,
      findById: vi.fn(() => ({ lean: async () => ({ _id: ID }) })),
    };
    const { POST } = createContentRouteHandlers("hero-slide", model);

    const res = await POST(
      postRequest({
        sectionSlug: "hero",
        title: "اسلاید تازه",
        imageDesktop: LEGACY_URL,
      })
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("فضای عمومی");
    expect(create).not.toHaveBeenCalled();
  });
});
