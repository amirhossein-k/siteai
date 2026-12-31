import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { getState } from "./helpers/fixtures";

async function checkCatalogThemes(page: Page) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const origin = await page.evaluate(() => performance.timeOrigin);
  const normalized = await page.evaluate(() => {
    const normalize = (property: "color" | "backgroundColor" | "backgroundImage", value: string) => {
      const reference = document.createElement("div");
      reference.style.cssText = "all:initial;position:fixed;visibility:hidden;transition:none!important;animation:none!important";
      reference.style[property] = value;
      try {
        document.body.append(reference);
        return getComputedStyle(reference)[property];
      } finally {
        reference.remove();
      }
    };
    const values = {
      lightHeader: normalize("backgroundColor", "hsl(0 0% 100% / 0.85)"),
      darkHeader: normalize("backgroundColor", "hsl(228 30% 5% / 0.75)"),
      lightBody: normalize("backgroundColor", "hsl(220 24% 98%)"),
      darkBody: normalize("backgroundColor", "hsl(228 25% 5%)"),
      lightText: normalize("color", "hsl(224 32% 11%)"),
      darkText: normalize("color", "#f4f6fb"),
      lightCard: normalize("backgroundImage", "linear-gradient(165deg, #ffffff, #f8fafc)"),
      darkCard: normalize("backgroundImage", "linear-gradient(165deg, #ffffff0d, #ffffff04)"),
      lightBase: normalize("backgroundColor", "hsl(220 24% 98%)"),
      darkBase: normalize("backgroundColor", "#03060a"),
      // The solid last background layer contributes an explicit "none" image.
      lightWash: normalize("backgroundImage", "radial-gradient(ellipse at 45% 4%, #2563eb0a, transparent 45%), none"),
      darkWash: normalize("backgroundImage", "radial-gradient(ellipse at 45% 4%, #1e5ac838, transparent 45%), none"),
      lightHero: normalize("backgroundImage", "radial-gradient(#eef2f8 1px, transparent 1px), linear-gradient(160deg, #e8f0ff, #f8faff)"),
      darkHero: normalize("backgroundImage", "radial-gradient(#ffffff09 1px, transparent 1px), linear-gradient(160deg, #1e50c82e, #0a1e5a15)"),
      lightToolbar: normalize("backgroundColor", "#fff"),
      darkToolbar: normalize("backgroundColor", "#ffffff06"),
      lightDrawer: normalize("backgroundColor", "#fff"),
      darkDrawer: normalize("backgroundColor", "#080e19"),
      lightSelect: normalize("backgroundColor", "#fff"),
      darkSelect: normalize("backgroundColor", "#0c1524"),
    };
    return values;
  });
  expect(normalized.lightHeader).toBe("rgba(255, 255, 255, 0.85)");
  expect(normalized.lightBody).toBe("rgb(249, 249, 251)");
  expect(normalized.lightText).toBe("rgb(19, 24, 37)");
  expect(normalized.darkText).toBe("rgb(244, 246, 251)");
  expect(new Set([normalized.darkHeader, normalized.darkBody, normalized.darkText]).size).toBe(3);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const theme of ["light", "dark", "light"]) {
      const toggle = page.locator("[data-theme-switcher]:visible").first();
      await expect(toggle).toBeVisible();
      if (await page.locator("html").getAttribute("data-sf-theme") !== theme) {
        await toggle.click();
      }
      await expect(page.locator("html")).toHaveAttribute("data-sf-theme", theme);
      if (width === 390) await page.locator(".cr-mobile-filter").click();
      const scope = width === 390 ? ".cr-drawer" : ".cr-sidebar";
      await expect(page.locator(scope)).toBeVisible();
      const expected = theme === "light"
        ? {
            header: normalized.lightHeader,
            body: normalized.lightBody,
            card: normalized.lightCard,
            select: normalized.lightSelect,
            drawer: normalized.lightDrawer,
            text: normalized.lightText,
            base: normalized.lightBase, wash: normalized.lightWash,
            hero: normalized.lightHero, toolbar: normalized.lightToolbar,
          }
        : {
            header: normalized.darkHeader,
            body: normalized.darkBody,
            card: normalized.darkCard,
            select: normalized.darkSelect,
            drawer: normalized.darkDrawer,
            text: normalized.darkText,
            base: normalized.darkBase, wash: normalized.darkWash,
            hero: normalized.darkHero, toolbar: normalized.darkToolbar,
          };
      const header = page.locator("header.glass-strong").first();
      await expect(header, "storefront sticky header background").toHaveCSS(
        "background-color", expected.header
      );
      await expect(page.locator("body"), "document background").toHaveCSS(
        "background-color", expected.body
      );
      await expect(page.locator(".cr-grid > .sf-surface").first(), "product card gradient")
        .toHaveCSS("background-image", expected.card);
      await expect(page.locator(scope + " select").first(), "catalog filter control")
        .toHaveCSS("background-color", expected.select);
      await expect(page.locator(".cr-catalog"), "catalog text")
        .toHaveCSS("color", expected.text);
      await expect(page.locator(".cr-catalog")).toHaveCSS("background-color", expected.base);
      await expect(page.locator(".cr-catalog")).toHaveCSS("background-image", expected.wash);
      await expect(page.locator(".cr-hero")).toHaveCSS("background-image", expected.hero);
      await expect(page.locator(".cr-toolbar")).toHaveCSS("background-color", expected.toolbar);
      if (width === 1440) {
        await expect(page.locator(".cr-sidebar")).toHaveCSS("background-image", expected.card);
      }
      if (width === 390) {
        await expect(page.locator(".cr-drawer"), "mobile filter drawer")
          .toHaveCSS("background-color", expected.drawer);
      }
      // Real computed foreground/background contrast on opaque select controls.
      const contrast = await page.locator(scope + " select").first().evaluate((el) => {
        const css = getComputedStyle(el);
        const luminance = (color: string) => {
          const rgb = color.match(/[\d.]+/g)!.slice(0, 3).map(Number).map((n) => {
            const v = n / 255;
            return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
          });
          return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
        };
        const a = luminance(css.color), b = luminance(css.backgroundColor);
        return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      });
      expect(contrast).toBeGreaterThanOrEqual(4.5);
      expect(await page.evaluate(() =>
        document.documentElement.scrollWidth <= document.documentElement.clientWidth
      )).toBe(true);
      if (width === 390) await page.keyboard.press("Escape");
    }
  }
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(origin);
}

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

      await page.goto(`/products?category=${category}`);
      await expect(page.locator(".cr-grid > .sf-surface").first()).toBeVisible();
      await checkCatalogThemes(page);
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute("data-sf-theme", "light");
      await page.locator(".cr-grid a").filter({ hasText: `${run}-match` }).click();
      await expect(page).toHaveURL(new RegExp("/products/" + run + "-match"));
      const detailLight = await page.locator(".storefront").first().evaluate(
        (el) => getComputedStyle(el).backgroundColor
      );
      await page.locator("[data-theme-switcher]:visible").first().click();
      await expect.poll(() => page.locator(".storefront").first().evaluate(
        (el) => getComputedStyle(el).backgroundColor
      )).not.toBe(detailLight);
      await page.goBack();
      await expect(page.locator("html")).toHaveAttribute("data-sf-theme", "dark");
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute("data-sf-theme", "dark");
      await page.locator("[data-theme-switcher]:visible").first().click();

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
