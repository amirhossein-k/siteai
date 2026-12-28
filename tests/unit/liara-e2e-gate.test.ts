import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Phase S3 — unit/source-level coverage for the Playwright real-Storage gate.
 *
 * The E2E spec is imported with Playwright, mongoose and fixtures mocked.
 * No Playwright runner, browser, Storage, MongoDB or network is used.
 */
const state = vi.hoisted(() => {
  const calls = {
    skip: [] as Array<{
      condition: unknown;
      description: unknown;
      describe: string;
    }>,
    describes: [] as string[],
    tests: [] as string[],
    uses: [] as unknown[],
  };
  const describeStack: string[] = [];
  const test = ((title: string) => {
    calls.tests.push(title);
  }) as unknown as Record<string, unknown> & ((title: string) => void);
  test.use = (arg: unknown) => {
    calls.uses.push(arg);
  };
  test.describe = (title: string, fn: () => void) => {
    calls.describes.push(title);
    describeStack.push(title);
    try {
      fn();
    } finally {
      describeStack.pop();
    }
  };
  test.skip = (condition: unknown, description?: unknown) => {
    calls.skip.push({
      condition,
      description,
      describe: describeStack[describeStack.length - 1] ?? "",
    });
  };
  test.beforeAll = () => {};
  test.afterAll = () => {};
  test.beforeEach = () => {};
  test.afterEach = () => {};
  return { calls, test, expect: () => undefined };
});

vi.mock("@playwright/test", () => ({
  test: state.test,
  expect: state.expect,
}));

vi.mock("mongoose", () => ({
  default: { connection: { db: undefined } },
}));

vi.mock("../e2e/helpers/fixtures", () => ({
  getState: () => ({
    prefix: "e2e_test_",
    baseURL: "http://localhost:3000",
    supplierId: "supplier-id",
    supplierUserId: "supplier-user-id",
    customerId: "customer-id",
    supplierPhone: "09120000001",
    customerPhone: "09120000002",
    adminStatePath: "tests/e2e/.auth/admin.json",
    supplierStatePath: "tests/e2e/.auth/supplier.json",
    customerStatePath: "tests/e2e/.auth/customer.json",
  }),
  createCategory: vi.fn(),
  createProduct: vi.fn(),
}));

const ENV_KEY = "REGRESSION_REAL_STORAGE";
let hadOriginalEnv = false;
let originalEnv: string | undefined;

function resetCalls() {
  state.calls.skip.length = 0;
  state.calls.describes.length = 0;
  state.calls.tests.length = 0;
  state.calls.uses.length = 0;
}

async function loadSpec(envValue: string | undefined) {
  if (envValue === undefined) {
    delete process.env[ENV_KEY];
  } else {
    process.env[ENV_KEY] = envValue;
  }
  resetCalls();
  vi.resetModules();
  await import("../e2e/product-rich-description.spec");
}

beforeEach(() => {
  hadOriginalEnv = Object.prototype.hasOwnProperty.call(process.env, ENV_KEY);
  originalEnv = process.env[ENV_KEY];
  resetCalls();
});

afterEach(() => {
  if (hadOriginalEnv) {
    process.env[ENV_KEY] = originalEnv;
  } else {
    delete process.env[ENV_KEY];
  }
  vi.resetModules();
});

describe("Phase S3: Playwright Liara upload integration gate", () => {
  it("enables the Liara group only for the exact runtime value \"1\"", async () => {
    await loadSpec("1");

    expect(state.calls.skip).toHaveLength(1);
    expect(state.calls.skip[0]?.condition).toBe(false);
    expect(state.calls.skip[0]?.describe).toBe("Liara upload integration");
    expect(state.calls.skip[0]?.description).toContain(
      "REGRESSION_REAL_STORAGE=1"
    );
  });

  it("keeps the Liara group skipped for missing and every non-exact value", async () => {
    const values: Array<[string, string | undefined]> = [
      ["missing", undefined],
      ["empty", ""],
      ["true", "true"],
      ["TRUE", "TRUE"],
      ["yes", "yes"],
      ["01", "01"],
      ["leading space", " 1"],
      ["trailing space", "1 "],
      ["zero", "0"],
    ];

    for (const [label, value] of values) {
      await loadSpec(value);
      expect(state.calls.skip, label).toHaveLength(1);
      expect(state.calls.skip[0]?.condition, label).toBe(true);
      expect(state.calls.skip[0]?.describe, label).toBe(
        "Liara upload integration"
      );
    }
  });

  it("applies the skip only inside the Liara group and leaves non-Liara tests unaffected", async () => {
    await loadSpec(undefined);

    expect(state.calls.skip).toHaveLength(1);
    expect(state.calls.skip[0]?.describe).toBe("Liara upload integration");
    expect(state.calls.describes).toEqual([
      "Rich product description",
      "Liara upload integration",
    ]);

    const nonLiaraTests = [
      "legacy plain-text product still renders with the fallback",
      "API-seeded rich product renders structured content on the storefront",
      "real editor: create a product with rich description through the admin UI",
      "pasted HTML link survives the full flow (deserializer target)",
      "preview toggle renders the storefront-equivalent description",
      "editor stays editable (Backspace) after a server-side submit error",
      "legacy edit: saving without touching the editor preserves plain text",
    ];
    for (const title of nonLiaraTests) {
      expect(state.calls.tests).toContain(title);
    }
    expect(state.calls.tests).toContain(
      "editor: upload an image via the toolbar and store the img node"
    );
    expect(state.calls.tests).toContain(
      "main image upload: thumbnail + badge, persists after save, flags unallowed hosts"
    );
  });
});
