import { randomUUID } from "node:crypto";
import { test, expect, type APIRequestContext, type Request, type Response } from "@playwright/test";
import { getState, type E2EState } from "./helpers/fixtures";

/**
 * Session 90 — Admin business-SMS management (پیامک‌ها).
 *
 * /admin/sms: the admin creates a template through the UI, the template list
 * reflects it (variables are SERVER-derived from the body), sends a manual
 * SMS from the send tab (the dev mock provider never touches the network)
 * and the send appears in the log tab. A customer session is denied 403 by
 * the /api/admin/sms surfaces (RBAC is server-side, not UI-hidden).
 *
 * Desktop chromium only (the mobile project's testMatch excludes this spec).
 * Fixture rows carry the run prefix and are removed by global-teardown
 * (tests/e2e/helpers/db.ts — smstemplates/smslogs sweep).
 */
test.describe("Admin SMS management", () => {
  // Logged-in admin session for the whole spec.
  test.use({ storageState: getState().adminStatePath });

  let state: E2EState;
  let adminCtx: APIRequestContext;
  test.beforeAll(async ({ playwright }) => {
    state = getState();
    adminCtx = await playwright.request.newContext({
      storageState: state.adminStatePath,
    });
  });

  test("admin creates a template, sends a manual SMS, sees the log row", async ({
    page,
  }) => {
    await page.goto("/admin/sms");
    await expect(
      page.getByRole("heading", { name: "پیامک‌ها", exact: true })
    ).toBeVisible();

    // A full UUID makes each Playwright retry own a distinct template while
    // retaining the run prefix consumed by exact global-teardown cleanup.
    const attemptNonce = randomUUID().replace(/-/g, "");
    const templateName = `قالب پیامک ${state.prefix}${attemptNonce}`;
    const code = `${state.prefix}code_${attemptNonce}`;

    // Observe real app requests before the save. Sequence numbers distinguish
    // an initial/stale GET from the invalidation GET after POST.
    type ListObservation = {
      request: Request;
      sequence: number;
      response?: Response;
      failure?: string;
    };
    let eventSequence = 0;
    let postResponseSequence: number | undefined;
    const listObservations: ListObservation[] = [];
    const isTemplateEndpoint = (url: string) =>
      new URL(url).pathname === "/api/admin/sms/templates";
    const onRequest = (request: Request) => {
      if (request.method() === "GET" && isTemplateEndpoint(request.url())) {
        listObservations.push({ request, sequence: ++eventSequence });
      } else {
        eventSequence += 1;
      }
    };
    const onResponse = (response: Response) => {
      const request = response.request();
      if (
        request.method() === "POST" &&
        isTemplateEndpoint(request.url())
      ) {
        postResponseSequence = ++eventSequence;
        return;
      }
      eventSequence += 1;
      if (request.method() === "GET" && isTemplateEndpoint(request.url())) {
        const observation = listObservations.find(
          (item) => item.request === request
        );
        if (observation) observation.response = response;
      }
    };
    const onRequestFailed = (request: Request) => {
      const observation = listObservations.find(
        (item) => item.request === request
      );
      if (observation) {
        observation.failure = request.failure()?.errorText ?? "request failed";
      }
    };
    page.on("request", onRequest);
    page.on("response", onResponse);
    page.on("requestfailed", onRequestFailed);

    try {
      // --- Create a template through the UI ---
      await page.getByRole("button", { name: "قالب جدید" }).click();
      await page.getByLabel("نام قالب").fill(templateName);
      await page
        .getByLabel("متن قالب", { exact: false })
        .fill("سفارش {{orderNo}} ثبت شد");
      const createResponsePromise = page.waitForResponse(
        (response) =>
          isTemplateEndpoint(response.url()) &&
          response.request().method() === "POST"
      );
      await page.getByRole("button", { name: "ذخیره", exact: true }).click();
      const createResponse = await createResponsePromise;
      expect(createResponse.status()).toBe(201);
      const created = (await createResponse.json()) as {
        _id: string;
        name: string;
      };
      expect(created._id).toMatch(/^[a-f0-9]{24}$/i);
      expect(created.name).toBe(templateName);

      // Require a GET that actually STARTED after the POST response. A stale
      // pre-submit GET cannot satisfy this check.
      await expect
        .poll(
          () =>
            listObservations.some(
              (observation) =>
                postResponseSequence !== undefined &&
                observation.sequence > postResponseSequence
            ),
          {
            message:
              "No app-initiated template-list GET started after the successful POST response",
          }
        )
        .toBe(true);
      const refresh = listObservations.find(
        (observation) =>
          postResponseSequence !== undefined &&
          observation.sequence > postResponseSequence
      );
      expect(refresh, "post-save app list request must be recorded").toBeDefined();
      await expect
        .poll(() => Boolean(refresh?.response || refresh?.failure), {
          message:
            "The post-save template-list GET neither completed nor failed visibly",
        })
        .toBe(true);
      if (refresh?.failure) {
        throw new Error(
          `The app's post-save template-list GET failed: ${refresh.failure}`
        );
      }
      const listResponse = refresh?.response;
      expect(
        listResponse,
        "post-save template-list GET must have a response"
      ).toBeDefined();
      if (!listResponse) {
        throw new Error("post-save template-list GET completed without a response object");
      }
      expect(listResponse.status(), "post-save template-list GET status").toBe(200);
      const listed = (await listResponse.json()) as Array<{
        _id?: unknown;
        variables?: unknown;
      }>;
      expect(Array.isArray(listed), "template-list response must be an array").toBe(
        true
      );
      const listedTemplate = listed.find((item) => item._id === created._id);
      expect(
        listedTemplate,
        `POST created template ${created._id}, but its subsequent 200 list response omitted it`
      ).toBeDefined();
      expect(listedTemplate?.variables).toEqual(["orderNo"]);

      // The list reflects the new template with its SERVER-DERIVED variables.
      const row = page
        .locator("div", { has: page.getByText(templateName) })
        .filter({ has: page.getByText("متغیرها: orderNo") });
      await expect(
        row.first(),
        "the post-save GET included the created ID and variables, but the UI row was not rendered"
      ).toBeVisible();
    } finally {
      page.off("request", onRequest);
      page.off("response", onResponse);
      page.off("requestfailed", onRequestFailed);
    }

    // --- Manual send with the template (mock provider — no real SMS) ---
    await page.getByRole("button", { name: "ارسال دستی" }).click();
    await page.getByLabel("شماره گیرنده").fill("09123456789");
    await page.getByLabel("قالب", { exact: true }).selectOption({ label: templateName });
    // The code embeds the run prefix so this run's log row is swept by
    // global-teardown (smslogs.message $regex prefix) and never collides
    // with rows left by earlier runs.
    await page.locator("input.max-w-xs").last().fill(code);
    await page.getByRole("button", { name: "ارسال پیامک" }).click();
    await expect(page.getByText("پیامک با موفقیت ارسال شد")).toBeVisible();

    // --- The send is audited in the logs tab ---
    // Scope to the ROW element (div.p-3) — the Card wrapper also contains
    // the filter dropdown whose <option> labels («ارسال شده») would trip
    // strict mode otherwise.
    await page.getByRole("button", { name: "گزارش ارسال" }).click();
    const logRow = page.locator("div.p-3", {
      hasText: `سفارش ${code} ثبت شد`,
    });
    await expect(logRow).toBeVisible();
    await expect(logRow).toContainText("09123456789");
    await expect(logRow.getByText("ارسال شده", { exact: true })).toBeVisible();
    await expect(logRow).toContainText(templateName);
  });

  test("business-SMS APIs deny a customer session (403, server-side RBAC)", async () => {
    // The customer storage state proves the denial is server-enforced (the
    // admin UI is never even rendered for a customer).
    const customerCtx = await (
      await import("@playwright/test")
    ).request.newContext({
      storageState: state.customerStatePath,
      baseURL: state.baseURL,
    });
    const list = await customerCtx.get("/api/admin/sms/templates");
    expect(list.status()).toBe(403);
    const send = await customerCtx.post("/api/admin/sms/send", {
      data: { phone: "09123456789", message: "nope" },
    });
    expect(send.status()).toBe(403);
    const logs = await customerCtx.get("/api/admin/sms/logs");
    expect(logs.status()).toBe(403);
    await customerCtx.dispose();
  });

  test("inactive template cannot be sent (server-enforced)", async () => {
    // Deactivate through the API, then attempt the send through the API —
    // the server must refuse regardless of what any UI allows.
    const create = await adminCtx.post("/api/admin/sms/templates", {
      data: {
        name: `قالب غیرفعال ${state.prefix}${randomUUID().replace(/-/g, "")}`,
        type: "custom",
        body: "غیرفعال {{v}}",
      },
    });
    expect(create.status()).toBe(201);
    const { _id } = (await create.json()) as { _id: string };

    const deactivate = await adminCtx.put(`/api/admin/sms/templates?id=${_id}`, {
      data: { isActive: false },
    });
    expect(deactivate.status()).toBe(200);

    const send = await adminCtx.post("/api/admin/sms/send", {
      data: { phone: "09123456789", templateId: _id, variables: { v: "x" } },
    });
    expect(send.status()).toBe(400);
  });
});
