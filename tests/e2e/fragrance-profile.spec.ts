import { randomUUID } from "node:crypto";
import { expect, test, type Page, type APIResponse, type Response } from "@playwright/test";
import { getState } from "./helpers/fixtures";
import { formatPrice } from "./helpers/money";

// Resolve the session only at execution time. Discovery needs no auth files.
test.use({
  storageState: async ({ baseURL }, applyState) => {
    const state = getState();
    if (baseURL !== state.baseURL || !/^http:\/\/(localhost|127\.0\.0\.1):3000$/.test(baseURL)) {
      throw new Error("Fragrance E2E requires the local Playwright server");
    }
    await applyState(state.adminStatePath);
  },
});

const adminProducts = "/api/admin/products";
const privateFields = [
  "supplierPrice", "costLayers", "stockVersion", "sourcing", "priceVersion",
  "priceLastUpdatedAt", "barcode", "soldCount",
];

async function submit(page: Page, id?: string) {
  const path = id ? `${adminProducts}?id=${id}` : adminProducts;
  const [response] = await Promise.all([
    page.waitForResponse(r =>
      r.request().method() === (id ? "PUT" : "POST") && r.url() === new URL(path, page.url()).href
    ),
    page.getByRole("button", { name: id ? "ذخیره تغییرات" : "ایجاد محصول" }).click(),
  ]);
  expect(response.status()).toBe(id ? 200 : 201);
  return response;
}

async function openProfile(page: Page) {
  const fields = page.locator("details").filter({ hasText: "مشخصات عطر و ادکلن" });
  await expect(fields).toHaveAttribute("dir", "rtl");
  await fields.locator("summary").click();
  await expect(fields.getByLabel("نت‌های اولیه")).toHaveCSS("direction", "rtl");
  return fields;
}

async function publicDetail(page: Page, slug: string, id: string) {
  const response = await page.request.get(`/api/products?slug=${slug}`);
  expect(response.status()).toBe(200);
  const product = await response.json();
  expect(product).toMatchObject({ _id: id, slug });
  for (const record of [product, ...product.variants]) {
    for (const field of privateFields) expect(record).not.toHaveProperty(field);
  }
  expect(Object.keys(product.supplier)).toEqual(expect.arrayContaining(["_id", "businessName"]));
  for (const key of Object.keys(product.supplier)) {
    expect(["_id", "businessName", "logo"]).toContain(key);
  }
  await page.goto(`/products/${slug}`);
  await expect(page.getByRole("heading", { name: product.name, exact: true })).toBeVisible();
  await expect(page.getByText(formatPrice(product.price)).first()).toBeVisible();
  return product;
}

test("fragrance form round trip, selective clearing and a non-fragrance variant control", async ({ page, browser, baseURL }) => {
  test.setTimeout(120_000);
  const { prefix, supplierId } = getState();
  const runId = randomUUID().replaceAll("-", "");
  const run = `${prefix}fragrance-${runId}`;
  const slug = run.replaceAll("_", "-");
  const controlSlug = `${run}-control`;
  const admin = page.request;
  const storefront = await browser.newPage({ baseURL });
  const owned: string[] = [];

  async function remember(response: APIResponse | Response, path: string, expectedSlug: string) {
    expect(response.status()).toBe(201);
    const row = await response.json();
    expect(row.slug).toBe(expectedSlug);
    expect(row._id).toMatch(/^[a-f0-9]{24}$/);
    owned.push(`${path}?id=${row._id}`);
    return row._id as string;
  }

  async function seed(path: string, seedSlug: string, data: Record<string, unknown>) {
    const response = await admin.post(path, { data: { ...data, slug: seedSlug, isActive: true } });
    return remember(response, path, seedSlug);
  }

  try {
    const category = await seed("/api/admin/categories", `${run}-cat`, { name: `دسته ${run}` });
    const attributeId = await seed("/api/admin/attributes", `${run}-size`, {
      name: `اندازه ${run}`, type: "text", values: ["کوچک", "بزرگ"],
    });
    const controlId = await seed(adminProducts, controlSlug, {
      name: `کیف ${run}`, category, supplier: supplierId, images: [], hasVariants: true,
      price: 0, supplierPrice: 0, stock: 0,
      variants: ["کوچک", "بزرگ"].map((value, i) => ({
        sku: `E2E-FR-${runId.toUpperCase()}-${i + 1}`, attributes: [{ attributeId, value }],
        price: 300000 + i * 100000, supplierPrice: 200000, stock: 3, isActive: true, images: [],
      })),
    });

    await page.goto("/admin/products/new");
    await page.getByLabel("نام محصول").fill(`عطر ${run}`);
    await page.getByLabel("اسلاگ (لینک)").fill(slug);
    await page.getByLabel(/دسته/).selectOption(category);
    await page.getByLabel(/فروشنده/).selectOption(supplierId);
    await page.getByLabel("قیمت فروش (تومان)").fill("850000");
    await page.getByLabel("قیمت تأمین (تومان)").fill("650000");
    await page.getByLabel("موجودی").fill("5");

    const fields = await openProfile(page);
    await fields.getByLabel("نت‌های اولیه").fill("ترنج، لیمو");
    await fields.getByLabel("نت‌های میانی").fill("یاس");
    await fields.getByLabel("نت‌های پایه").fill("چوب صندل");
    await fields.getByLabel("خانواده بویایی").selectOption("woody");
    await fields.getByLabel("نوع و غلظت").selectOption("edp");
    await fields.getByLabel("ماندگاری").selectOption("long");
    await fields.getByLabel("بهار").check();
    await fields.getByLabel("بارکد").fill("1234567890123");
    const id = await remember(await submit(page), adminProducts, slug);
    const edit = `/admin/products/${id}/edit`;
    const profile = storefront.getByRole("region", { name: "پروفایل عطر" });

    async function reloadEdit(family: string, cleared = false) {
      await expect(page).toHaveURL(/\/admin\/products$/);
      await page.goto(edit);
      await expect(page.getByLabel("اسلاگ (لینک)")).toHaveValue(slug);
      await page.reload();
      const form = await openProfile(page);
      await expect(form.getByLabel("نت‌های اولیه")).toHaveValue("ترنج، لیمو");
      await expect(form.getByLabel("نت‌های میانی")).toHaveValue("یاس");
      await expect(form.getByLabel("نت‌های پایه")).toHaveValue("چوب صندل");
      await expect(form.getByLabel("نوع و غلظت")).toHaveValue("edp");
      await expect(form.getByLabel("خانواده بویایی")).toHaveValue(family);
      await expect(form.getByLabel("ماندگاری")).toHaveValue(cleared ? "" : "long");
      await expect(form.getByLabel("بهار")).toBeChecked({ checked: !cleared });
      await expect(form.getByLabel("بارکد")).toHaveValue("1234567890123");
      return form;
    }

    async function checkPublic(family: string, cleared = false) {
      const product = await publicDetail(storefront, slug, id);
      expect(product).toMatchObject({
        price: 850000, stock: 5, topNotes: ["ترنج", "لیمو"], heartNotes: ["یاس"],
        baseNotes: ["چوب صندل"], perfumeType: "edp", fragranceFamily: family,
        longevity: cleared ? null : "long", season: cleared ? [] : ["spring"],
      });
      await expect(profile).toHaveAttribute("dir", "rtl");
      await expect(profile.locator("h4")).toHaveText(["نت‌های اولیه", "نت‌های میانی", "نت‌های پایه"]);
      await expect(profile.locator("h4 + p")).toHaveText(["ترنج، لیمو", "یاس", "چوب صندل"]);
      await expect(profile.locator("dt")).toHaveText([
        "خانواده بویایی", "نوع و غلظت", ...(cleared ? [] : ["ماندگاری", "فصل"]),
      ]);
      await expect(profile.locator("dd")).toHaveText([
        family === "woody" ? "چوبی" : "گلی", "ادو پرفیوم", ...(cleared ? [] : ["زیاد", "بهار"]),
      ]);
      await expect(profile).not.toContainText("1234567890123");
    }

    const firstEdit = await reloadEdit("woody");
    await checkPublic("woody");
    await firstEdit.getByLabel("خانواده بویایی").selectOption("floral");
    const update = (await submit(page, id)).request().postDataJSON();
    expect(update.fragranceFamily).toBe("floral");
    for (const key of ["topNotes", "heartNotes", "baseNotes", "season", "longevity", "perfumeType", "barcode"]) {
      expect(update).not.toHaveProperty(key);
    }
    const secondEdit = await reloadEdit("floral");
    await checkPublic("floral");
    await secondEdit.getByLabel("ماندگاری").selectOption("");
    await secondEdit.getByLabel("بهار").uncheck();
    expect((await submit(page, id)).request().postDataJSON()).toMatchObject({ longevity: null, season: [] });
    await reloadEdit("floral", true);
    await checkPublic("floral", true);

    const control = await publicDetail(storefront, controlSlug, controlId);
    expect(control.variants).toHaveLength(2);
    await expect(profile).toHaveCount(0);
    const small = storefront.getByRole("button", { name: "کوچک", exact: true });
    await expect(small).toHaveAttribute("aria-pressed", "false");
    await small.click();
    await expect(small).toHaveAttribute("aria-pressed", "true");
    await storefront.getByRole("button", { name: "بزرگ", exact: true }).click();
    await expect(storefront.getByText(formatPrice(400000)).first()).toBeVisible();
  } finally {
    const failures: unknown[] = [];
    for (const path of owned.reverse()) {
      try {
        expect((await admin.delete(path)).status()).toBe(200);
      } catch (reason) {
        failures.push(reason);
      }
    }
    await storefront.close();
    if (failures.length) throw new AggregateError(failures, "Fixture cleanup failed");
  }
});
