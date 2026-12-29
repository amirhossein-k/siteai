import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { getState } from "./helpers/fixtures";
import { formatPrice } from "./helpers/money";

test("mobile scent finder ranks available perfumes, respects budget and restarts", async ({ page, playwright, baseURL }) => {
  test.skip(
    process.env.GITHUB_ACTIONS !== "true" || process.env.REGRESSION_SERVER === "1",
    "Requires the disposable CI MongoDB service and Playwright-owned app"
  );
  const state = getState();
  expect(baseURL).toBe(state.baseURL);
  expect(baseURL).toMatch(/^http:\/\/(localhost|127\.0\.0\.1):3000$/);
  if (process.env.MONGODB_URI !== "mongodb://localhost:27017") {
    throw new Error("Scent Finder requires the isolated CI app and database");
  }
  const admin = await playwright.request.newContext({ baseURL, storageState: state.adminStatePath });
  const run = `${state.prefix}finder-${randomUUID()}`;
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
    const base = {
      category, supplier: state.supplierId, images: [], supplierPrice: 1, stock: 5,
      price: 100, hasVariants: false, variants: [], fragranceFamily: "chypre",
      season: ["spring", "winter"], occasion: ["daily", "office"], longevity: "long",
    };
    const seed = (suffix: string, data: Record<string, unknown>) =>
      create("/api/admin/products", suffix, { ...base, ...data });
    await seed("first", { discount: { type: "percent", value: 20, isActive: true } });
    await seed("second", { price: 60, longevity: "weak" });
    await seed("expensive", { price: 101 });
    await seed("inactive", { price: 10, isActive: false });
    await seed("empty", { price: 10, stock: 0 });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/products");
    const notice = page.getByRole("button", { name: "بستن معرفی دستیار هوشمند" });
    if (await notice.isVisible()) await notice.click();
    await page.getByRole("link", { name: "عطر مناسب من را پیدا کن" }).click();
    await expect(page).toHaveURL(/\/scent-finder$/);
    const quiz = page.locator("section").filter({ has: page.getByRole("heading", { name: "عطر مناسب من" }) });
    await expect(quiz).toHaveAttribute("dir", "rtl");
    await expect(quiz.getByRole("progressbar")).toHaveAttribute("value", "1");
    const click = (name: string) => quiz.getByRole("button", { name, exact: true }).click();
    const choose = async (label: string) => {
      await quiz.getByText(label, { exact: true }).click();
      await click("بعدی");
    };
    await choose("شیپغ");
    await quiz.getByLabel("بودجه به تومان").fill("۸۰");
    await click("قبلی");
    await expect(quiz.getByRole("radio", { name: "شیپغ" })).toBeChecked();
    await click("بعدی");
    await expect(quiz.getByLabel("بودجه به تومان")).toHaveValue("80");
    await click("بعدی");
    await choose("زمستان");
    await choose("محل کار");
    await quiz.getByText("زیاد", { exact: true }).click();
    await page.route("**/api/scent-finder?*", route => route.fulfill({ status: 503 }), { times: 1 });
    await click("دیدن پیشنهادها");
    await expect(quiz.getByRole("alert")).toBeVisible();
    await expect(quiz.getByRole("radio", { name: "زیاد", exact: true })).toBeChecked();
    await click("تلاش دوباره");
    const items = quiz.getByRole("listitem");
    await expect(items.first()).toContainText(`${run}-first`);
    await expect(items.first()).toContainText(formatPrice(80));
    await expect(items.first()).toContainText("فصل: زمستان");
    await expect(items.nth(1)).toContainText(`${run}-second`);
    await expect(items.nth(1)).not.toContainText("ماندگاری");
    await expect(quiz).not.toContainText(`${run}-expensive`);
    await expect(quiz).not.toContainText(`${run}-inactive`);
    await expect(quiz).not.toContainText(`${run}-empty`);
    await click("شروع دوباره");
    await expect(quiz.getByRole("radio", { name: "فرقی ندارد" })).toBeChecked();
    await click("رد کردن و ادامه");
    await quiz.getByLabel("بودجه به تومان").fill("1");
    await click("بعدی");
    await click("رد کردن و ادامه");
    await click("رد کردن و ادامه");
    await click("دیدن پیشنهادها");
    await expect(quiz).toContainText("عطری با این انتخاب‌ها پیدا نشد");
    await expect(quiz.getByRole("link", { name: "مشاهدهٔ همهٔ محصولات" })).toHaveAttribute("href", "/products");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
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
    if (failures.length) throw new AggregateError(failures, "Scent Finder cleanup failed");
  }
});
