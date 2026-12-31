/**
 * Zarinpal gateway endpoint + initiation-failure contract.
 *
 * Only preflight rejection proves no request was sent. A failure after
 * dispatch must preserve the order and reservation for reconciliation.
 *
 * Every interaction is intercepted via global fetch — no real network, no
 * payment transaction initiated, no merchant/credentials printed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.hoisted(() => vi.fn());
vi.stubGlobal("fetch", fetchMock);

const TEST_MERCHANT_ID = "01234567-89ab-cdef-0123-456789abcdef";

/**
 * Re-import the module with a fresh NODE_ENV so the module-level
 * `const isDev` re-evaluates (vitest: vi.resetModules + dynamic import).
 * Secrets/env names are set but never printed.
 */
async function importZarinpal(nodeEnv: "production" | "development") {
  vi.resetModules();
  vi.stubEnv("NODE_ENV", nodeEnv);
  delete process.env.ZARINPAL_MOCK;
  process.env.ZARINPAL_MERCHANT_ID = TEST_MERCHANT_ID;
  return await import("@/lib/zarinpal");
}

function zarinPayload(data: unknown, errors: unknown = []) {
  return { ok: true, status: 200, json: async () => ({ data, errors }) };
}

beforeEach(() => {
  fetchMock.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  fetchMock.mockReset();
});

describe("gateway host selection (endpoint contract)", () => {
  it("PRODUCTION posts request.json to the documented payment.zarinpal.com host — never the legacy api.zarinpal.com (403) host", async () => {
    const { requestPayment } = await importZarinpal("production");
    fetchMock.mockResolvedValueOnce(
      zarinPayload({ code: 100, authority: "A00000000000000000000000000000AUTH02" })
    );

    await requestPayment(5000, "سفارش #test", "orderEP");

    const url = String(fetchMock.mock.calls[0][0]);
    expect(url).toBe(
      "https://payment.zarinpal.com/pg/v4/payment/request.json"
    );
    expect(url).not.toContain("api.zarinpal.com");
  });

  it("PRODUCTION verify.json uses the same documented host", async () => {
    const { verifyPayment } = await importZarinpal("production");
    fetchMock.mockResolvedValueOnce(
      zarinPayload({ code: 100, ref_id: 111222, card_pan: "" })
    );

    await verifyPayment(5000, "A00000000000000000000000000000AUTH02");

    const url = String(fetchMock.mock.calls[0][0]);
    expect(url).toBe("https://payment.zarinpal.com/pg/v4/payment/verify.json");
    expect(url).not.toContain("api.zarinpal.com");
  });

  it("DEVELOPMENT (ZARINPAL_MOCK unset) posts to sandbox.zarinpal.com — the documented host-swap of payment.zarinpal.com", async () => {
    const { requestPayment } = await importZarinpal("development");
    fetchMock.mockResolvedValueOnce(
      zarinPayload({ code: 100, authority: "S000000000000000000000000000000SBX01" })
    );

    const result = await requestPayment(5000, "desc", "orderSbx");

    expect(result).toMatchObject({ outcome: "issued", authority: expect.stringMatching(/^S/) });
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      "https://sandbox.zarinpal.com/pg/v4/payment/request.json"
    );
  });
});

describe("requestPayment issuance uncertainty", () => {
  it("a thrown/rejected fetch (server unreachable) returns unknown", async () => {
    const { requestPayment } = await importZarinpal("production");
    fetchMock.mockRejectedValueOnce(new Error("network down"));

    const result = await requestPayment(5000, "desc", "orderNetFail");
    expect(result).toEqual({ outcome: "unknown" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("an HTTP-error response with a JSON errors object returns unknown", async () => {
    const { requestPayment } = await importZarinpal("production");
    fetchMock.mockResolvedValueOnce({
      ok: false,
      json: async () => ({
        data: null,
        errors: { code: -3, message: " Мерچنت id نامعتبر است ".trim() },
      }),
    });

    const result = await requestPayment(5000, "desc", "orderHttpFail");
    expect(result).toEqual({ outcome: "unknown" });
  });

  it("a non-JSON body (HTML error page) throws in res.json and is caught → unknown — no unhandled crash", async () => {
    const { requestPayment } = await importZarinpal("production");
    fetchMock.mockResolvedValueOnce({
      ok: true, status: 200,
      json: async () => {
        throw new TypeError("Unexpected token < in JSON");
      },
    });

    const result = await requestPayment(5000, "desc", "orderHtmlFail");
    expect(result).toEqual({ outcome: "unknown" });
  });

  it("the legacy-v4 quirk `errors: []` (EMPTY array, truthy in JS) is treated as SUCCESS, not failure", async () => {
    const { requestPayment } = await importZarinpal("production");
    fetchMock.mockResolvedValueOnce(
      zarinPayload({ code: 100, authority: "A00000000000000000000000000000000000" })
    );

    const result = await requestPayment(5000, "desc", "orderEmptyErrors");
    expect(result).toMatchObject({ outcome: "issued", authority: expect.stringMatching(/^A/) });
  });

  it("data.code !== 100 (e.g. gateway refusal) returns unknown", async () => {
    const { requestPayment } = await importZarinpal("production");
    fetchMock.mockResolvedValueOnce(
      zarinPayload({ code: 99, message: "درخواست نامعتبر" })
    );

    const result = await requestPayment(5000, "desc", "orderCode99");
    expect(result).toEqual({ outcome: "unknown" });
  });

  it("a missing merchant id is a definitive local rejection", async () => {
    vi.resetModules();
    vi.stubEnv("NODE_ENV", "production");
    delete process.env.ZARINPAL_MOCK;
    delete process.env.ZARINPAL_MERCHANT_ID;
    const { requestPayment } = await import("@/lib/zarinpal");

    const result = await requestPayment(5000, "desc", "orderNoMerchant");
    expect(result).toEqual({ outcome: "definitely-not-issued", reason: "configuration" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("holds malformed or contradictory success payloads", async () => {
    const { requestPayment } = await importZarinpal("production");
    const authority = "A" + "0".repeat(35);
    const valid = { code: 100, authority };
    for (const response of [
      zarinPayload({ code: 100 }), zarinPayload({ ...valid, authority: "A1" }),
      zarinPayload({ ...valid, authority: "S" + "0".repeat(35) }),
      zarinPayload({ ...valid, authority: authority + " " }), zarinPayload({ ...valid, amount: 1 }),
      zarinPayload({ ...valid, currency: "IRR" }), zarinPayload(valid, { code: -51 }),
      zarinPayload(valid, null), zarinPayload(null), { ...zarinPayload(valid), status: 201 },
    ]) {
      fetchMock.mockResolvedValueOnce(response);
      expect(await requestPayment(5000, "desc", "order")).toEqual({ outcome: "unknown" });
    }
  });

  it("aborts stalled issuance without resending the request", async () => {
    const { requestPayment } = await importZarinpal("production");
    vi.useFakeTimers();
    try {
      fetchMock.mockImplementationOnce((_url, { signal }: RequestInit) => new Promise((_resolve, reject) => {
        signal!.addEventListener("abort", () => reject(new Error("aborted")));
      }));
      const result = requestPayment(5000, "desc", "order");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
      expect(await result).toEqual({ outcome: "unknown" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the issuance mock development-only", async () => {
    const { requestPayment } = await importZarinpal("development");
    vi.stubEnv("ZARINPAL_MOCK", "1");
    expect(await requestPayment(5000, "desc", "order")).toMatchObject({ outcome: "issued", authority: "E2E_MOCK_order" });
    const prod = await importZarinpal("production");
    vi.stubEnv("ZARINPAL_MOCK", "1");
    expect(await prod.requestPayment(5000, "desc", "order")).toEqual({ outcome: "definitely-not-issued", reason: "configuration" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("verifyPayment — outcome evidence", () => {
  const authority = "A" + "0".repeat(35);
  const amount = 5000;
  const unknown = { outcome: "unknown" };
  const replay = { code: 101, ref_id: 123, amount, authority };
  const paid = { ...replay, code: 100 };

  it("recognizes only the documented unsuccessful payment response", async () => {
    const { verifyPayment } = await importZarinpal("production");
    const rejection = { code: -51, message: "Session is not active paid try" };
    fetchMock.mockResolvedValueOnce(zarinPayload([], rejection)).mockResolvedValueOnce(zarinPayload(rejection));
    expect(await verifyPayment(amount, authority)).toEqual({ outcome: "unpaid" });
    expect(await verifyPayment(amount, authority)).toEqual({ outcome: "unpaid" });
  });

  it("accepts a bound replay with a valid reference, never a bare 101", async () => {
    const { verifyPayment } = await importZarinpal("production");
    fetchMock.mockResolvedValueOnce(zarinPayload(replay));
    expect(await verifyPayment(amount, authority)).toMatchObject({ outcome: "paid", refId: 123 });
    for (const data of [{ code: 101 }, { code: 101, ref_id: 123 }, { ...replay, ref_id: 0 },
      { ...replay, amount: 5001 }, { ...replay, authority: "another" }]) {
      fetchMock.mockResolvedValueOnce(zarinPayload(data));
      expect(await verifyPayment(amount, authority)).toEqual(unknown);
    }
  });

  it("does not infer rejection or success from malformed, contradictory or unexpected results", async () => {
    const { verifyPayment } = await importZarinpal("production");
    for (const response of [
      zarinPayload({ code: -50, message: "amount mismatch" }), zarinPayload({ code: -52 }),
      zarinPayload({ code: -53 }), zarinPayload({ code: 999 }), zarinPayload(null),
      zarinPayload({ code: 100 }), zarinPayload({ ...paid, ref_id: -1 }),
      zarinPayload({ ...paid, ref_id: "123" }), zarinPayload({ ...paid, ref_id: 1.5 }),
      zarinPayload({ ...paid, ref_id: Number.MAX_SAFE_INTEGER + 1 }), zarinPayload({ ...paid, currency: "IRR" }),
      zarinPayload({ ...paid, authority: "wrong" }), zarinPayload({ ...paid, amount: 4 }),
      zarinPayload({ code: -51 }), zarinPayload(paid, { code: -51, message: "contradiction" }),
      zarinPayload([], { code: -51, message: "failed", amount: 1 }),
      zarinPayload([], { code: -51, message: "failed", authority: "wrong" }),
      { ok: true, status: 200, json: async () => ({ data: paid }) },
      { ...zarinPayload(paid), status: 503, ok: false },
      { ...zarinPayload([], { code: -51, message: "failed" }), status: 422, ok: false },
      { ok: true, status: 200, json: async () => { throw new SyntaxError("invalid JSON"); } },
    ]) {
      fetchMock.mockResolvedValueOnce(response);
      expect(await verifyPayment(amount, authority)).toEqual(unknown);
    }
  });

  it("does not leak transport errors or raw provider payloads", async () => {
    const { verifyPayment } = await importZarinpal("production");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockRejectedValueOnce(new Error("network down")).mockResolvedValueOnce(zarinPayload(null, { code: -52 }));
    expect(await verifyPayment(amount, authority)).toEqual(unknown);
    expect(await verifyPayment(amount, authority)).toEqual(unknown);
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it("aborts stalled verification and reports an unknown outcome", async () => {
    const { verifyPayment } = await importZarinpal("production");
    vi.useFakeTimers();
    try {
      fetchMock.mockImplementationOnce((_url, { signal }: RequestInit) => new Promise((_resolve, reject) => {
        signal!.addEventListener("abort", () => reject(new Error("aborted")));
      }));
      const result = verifyPayment(amount, authority);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
      expect(await result).toEqual(unknown);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects missing and malformed configuration and cross-environment authorities without fetching", async () => {
    const { verifyPayment } = await importZarinpal("production");
    expect(await verifyPayment(amount, "S" + "0".repeat(35))).toEqual(unknown);
    vi.stubEnv("ZARINPAL_MOCK", "1");
    expect(await verifyPayment(amount, authority)).toEqual(unknown);
    vi.stubEnv("ZARINPAL_MOCK", "0");
    for (const merchant of ["", "invalid"]) {
      vi.stubEnv("ZARINPAL_MERCHANT_ID", merchant);
      expect(await verifyPayment(amount, authority)).toEqual(unknown);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("preserves the development-only mock without contacting the gateway", async () => {
    const { verifyPayment } = await importZarinpal("development");
    vi.stubEnv("ZARINPAL_MOCK", "1");
    expect(await verifyPayment(amount, "E2E_MOCK_order")).toMatchObject({ outcome: "paid" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
