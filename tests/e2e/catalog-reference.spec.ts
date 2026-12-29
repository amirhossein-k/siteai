import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { getState } from "./helpers/fixtures";

test.describe("Reference catalog UX", () => {
  test("fragrance facets combine, reset pagination and clear on desktop and mobile", async ({ page, playwright, baseURL }) => {
    const state = getState();
    expect(baseURL).toBe(state.baseURL);
    expect(baseURL).toMatch(/^http:\/\/(localhost|127\.0\.0\.1):3000$/);
    const admin = await playwright.request.newContext({ baseURL, storageState: state.adminStatePath });
    const run = `${state.prefix}filters-${randomUUID()}`;
    const owned: string[] = [];
    async function create(path: string, suffix: string, data: Record<string, unknown>) {
      const slug = `${run}-${suffix}`;
      const response = await admin.post(path, { data: { name: slug, slug, isActive: true, ...data } });
      expect(response.status()).toBe(201);
      const row = await response.json();
      expect(row.slug).toBe(slug);
      expect(row._id).toMatch(/^[a-f0-9]{24}$/);
      owned.push(`${path}?id=${row._id}`);
      return row._id as string;
    }

    try {
      const category = await create("/api/admin/categories", "category", {});
      const product = {
        category, supplier: state.supplierId, images: [], price: 800000, supplierPrice: 500000,
        stock: 5, hasVariants: false, variants: [],
      };
      const scent = { gender: "women", season: ["spring", "winter"], occasion: ["daily", "office"] };
      const seed = (suffix: string, data: Record<string, unknown>) =>
        create("/api/admin/products", suffix, { ...product, ...data });
      await seed("match", scent);
      await seed("other", { ...scent, gender: "men" });
      await seed("legacy", {});
      await seed("inactive", { ...scent, isActive: false });
      await seed("empty", { ...scent, stock: 0 });

      const query = `category=${category}&season=winter&occasion=office`;
      const list = async (params: string) => {
        const response = await page.request.get(`/api/products?${params}`);
        expect(response.status()).toBe(200);
        const body = await response.json();
        expect(body.total).toBe(body.data.length);
        return body.data.map((row: { slug: string }) => row.slug).sort();
      };
      expect(await list(`category=${category}`)).toEqual([`${run}-legacy`, `${run}-match`, `${run}-other`]);
      expect(await list(query)).toEqual([`${run}-match`, `${run}-other`]);
      expect(await list(`${query}&gender=women`)).toEqual([`${run}-match`]);

      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.goto(`/products?${query}&page=2`);
      const sidebar = page.locator(".cr-sidebar");
      await expect(sidebar.getByLabel("فصل", { exact: true })).toHaveValue("winter");
      await expect(page.locator(".cr-empty")).toBeVisible();
      await sidebar.getByLabel("مناسب برای").selectOption("women");
      await expect(page).toHaveURL(/gender=women/);
      expect(new URL(page.url()).searchParams.has("page")).toBe(false);
      const result = page.locator(".cr-grid a").filter({ hasText: `${run}-match` });
      await expect(result).toBeVisible();
      await expect(page.locator(".cr-grid a").filter({ hasText: `${run}-other` })).toHaveCount(0);
      await page.locator(".cr-chips").getByRole("button", { name: /مناسب برای/ }).click();
      await expect(page.locator(".cr-grid a").filter({ hasText: `${run}-other` })).toBeVisible();
      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator(".cr-mobile-filter").click();
      const drawer = page.getByRole("dialog");
      await expect(drawer.getByLabel("موقعیت")).toHaveValue("office");
      await drawer.getByLabel("فصل", { exact: true }).selectOption("summer");
      await expect(page).toHaveURL(/season=summer/);
      await drawer.getByRole("button", { name: "نمایش نتایج" }).click();
      await expect(page.locator(".cr-empty")).toBeVisible();
      await page.locator(".cr-chips").getByRole("button", { name: "پاک کردن همه" }).click();
      await expect(page).toHaveURL(/\/products$/);
      await expect(page.locator(".cr-chips")).toHaveCount(0);
    } finally {
      const failures: unknown[] = [];
      for (const path of owned.reverse()) {
        try {
          expect((await admin.delete(path)).status()).toBe(200);
        } catch (error) {
          failures.push(error);
        }
      }
      await admin.dispose();
      if (failures.length) throw new AggregateError(failures, "Catalog fixture cleanup failed");
    }
  });

  test("renders the new catalog and keeps grid/list controls", async ({ page }) => {
    await page.goto("/products");
    await expect(page.locator(".cr-hero h1")).toContainText("لیست محصولات");
    await page.getByRole("button", { name: "نمایش فهرستی", exact: true }).click();
    await expect(page.getByRole("button", { name: "نمایش فهرستی", exact: true })).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: "نمایش شبکه‌ای", exact: true }).click();
    await expect(page.getByRole("button", { name: "نمایش شبکه‌ای", exact: true })).toHaveAttribute("aria-pressed", "true");
  });
  test("mobile drawer locks focus, closes with Escape, and has no horizontal overflow", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/products");
    const open = page.locator(".cr-mobile-filter");
    await open.click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).not.toBeVisible();
    await expect(open).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
  test("price values reach the real catalog API", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto("/products");
    const request = page.waitForRequest(r => {
      const url = new URL(r.url());
      return url.pathname === "/api/products" && url.searchParams.get("minPrice") === "10000000" && url.searchParams.get("maxPrice") === "50000000";
    });
    await page.locator(".cr-sidebar").getByRole("button", { name: "۱۰ تا ۵۰ میلیون", exact: true }).click();
    await request;
    await expect(page.locator("#desktop-min")).toHaveValue("10000000");
    await page.locator(".cr-sidebar").getByRole("button", { name: "حذف همه", exact: true }).click();
    await expect(page.locator("#desktop-min")).toHaveValue("");
    await expect(page.locator("#desktop-max")).toHaveValue("");
  });
});
