import { test, expect } from "@playwright/test";

for (const preference of ["missing", "invalid", "blocked", "dark", "light"]) {
  test(`storefront initializes ${preference} preference with dark OS`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.addInitScript((preference) => {
      if (preference === "blocked") {
        Object.defineProperty(window, "localStorage", {
          get() { throw new Error("blocked storage fixture"); },
        });
      } else if (preference !== "missing") {
        localStorage.setItem("marloo-storefront-theme", preference);
      }
    }, preference);
    await page.goto("/products");
    const expected = preference === "dark" ? "dark" : "light";
    await expect(page.locator("html")).toHaveAttribute("data-sf-theme", expected);
    await expect(page.locator(".cr-catalog")).toHaveCSS("color-scheme", expected);
    const body = await page.locator("body").evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(body).toBe(expected === "light" ? "rgb(249, 249, 251)" : "rgb(10, 11, 16)");
    if (preference === "blocked") {
      expect(await page.evaluate(() => {
        try { localStorage.getItem("marloo-storefront-theme"); return false; }
        catch { return true; }
      })).toBe(true);
    }
    if (preference === "invalid") {
      await page.evaluate(() => document.documentElement.setAttribute("data-sf-theme", "invalid"));
      await expect(page.locator(".storefront").first()).toHaveCSS("color-scheme", "light");
      await expect(page.locator("body")).toHaveCSS("background-color", "rgb(249, 249, 251)");
    }
  });
}

test.describe("storefront without JavaScript", () => {
  test.use({ javaScriptEnabled: false, colorScheme: "dark" });
  test("SSR has the full light palette without a theme attribute", async ({ page }) => {
    await page.goto("/products");
    await expect(page.locator("html")).not.toHaveAttribute("data-sf-theme");
    await expect(page.locator(".storefront").first()).toHaveCSS("color-scheme", "light");
    await expect(page.locator("body")).toHaveCSS("background-color", "rgb(249, 249, 251)");
  });
});
