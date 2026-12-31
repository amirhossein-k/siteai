/**
 * Zarinpal Payment Gateway Service
 *
 * Implements Zarinpal REST API v4 for online payment processing.
 * Docs: https://www.zarinpal.com/mp/pages/restApi
 *
 * CURRENCY CONTRACT (critical financial invariant):
 *   - The APPLICATION stores and computes every amount in TOMAN (integer,
 *     no decimals) — product prices, discounts, coupons and order.totalAmount
 *     are all Toman (src/lib/product-pricing.ts, src/lib/coupons.ts).
 *   - Zarinpal v4 accepts an optional `currency` field: "IRR" (Rial, the
 *     DEFAULT when omitted — official docs/connectToGateway + fee docs
 *     "پیش‌فرض: IRR") or "IRT" (Toman).
 *   - requestPayment therefore sends the Toman value with currency:"IRT"
 *     explicitly, so the gateway page charges exactly the payable amount.
 *   - verifyPayment requires the SAME amount as charged, expressed in the
 *     unit the transaction was negotiated in. Since the request was made in
 *     IRT, the verify amount is ALSO sent in Toman with currency:"IRT"
 *     (explicit unit on both calls — no silent ×10 conversions to drift).
 *
 * Both functions take TOMAN integers and never expose Rial arithmetic to
 * callers; conversion is impossible to apply twice because no caller ever
 * deals in Rial.
 */

const isDev = process.env.NODE_ENV === "development";

/**
 * Session 59 — E2E mock seam (dev-only, fail-safe).
 *
 * When `ZARINPAL_MOCK=1` AND `NODE_ENV=development`, the interactive Zarinpal
 * sandbox gateway is replaced with a hermetic same-origin stub:
 *   - requestPayment returns a deterministic authority + a redirectUrl that
 *     points straight at our own /api/payment/verify with Status=OK — the
 *     browser completes the payment journey without touching sandbox.zarinpal.com
 *   - verifyPayment returns a fixed success (refId/cardPan)
 *
 * Production cannot activate the mock. An inconsistent configuration blocks dispatch.
 */
function isZarinpalMock(): boolean {
  return isDev && process.env.ZARINPAL_MOCK === "1";
}

/** Deterministic mock authority derived from the order id (callback cross-check passes). */
function mockAuthority(orderId: string): string {
  return `E2E_MOCK_${orderId}`;
}

// Gateway hosts (official v4 docs):
//   - request/verify endpoint (current, documented):
//       https://payment.zarinpal.com/pg/v4/payment/{request,verify}.json
//     The older api.zarinpal.com host now REJECTS /pg/v4 API calls
//     (HTTP 403 observed on the same path), so posting there fails every
//     production initiation (checkout answered 502 «درگاه پرداخت موقتاً
//     در دسترس نیست» even with a valid merchant/amount).
//   - sandbox (docs, سرویس تست): SAME paths with the host swapped
//     payment.zarinpal.com → sandbox.zarinpal.com; accepts an arbitrary
//     UUID merchant and issues an S-prefixed authority.
//     StartPay keeps the hosts it already uses.
const ZARINPAL_API_BASE = isDev
  ? "https://sandbox.zarinpal.com/pg/v4"
  : "https://payment.zarinpal.com/pg/v4";
const ZARINPAL_START_PAY = isDev
  ? "https://sandbox.zarinpal.com/pg/StartPay"
  : "https://www.zarinpal.com/pg/StartPay";

function getMerchantId(): string {
  return process.env.ZARINPAL_MERCHANT_ID || "";
}

/**
 * Validate a gateway amount BEFORE contacting Zarinpal.
 *
 * The amount arrives server-side (order.totalAmount, computed from server
 * prices + server coupon logic — never from the browser). It must be a
 * positive integer within Zarinpal's documented bounds before any request:
 *   - integer (no floating-point currency arithmetic anywhere in this module)
 *   - > 0
 *   - ≤ 100_000_000 IRT — Zarinpal's documented maximum, error list code -41:
 *     "Maximum amount is 100,000,000 tomans" (payments error list, first-party
 *     docs). Matching the provider cap exactly fails closed locally, before
 *     any network call, instead of relying on the gateway to reject the
 *     same value later with -41.
 *
 * Invalid amounts cannot initiate or confirm a transaction.
 */
function isValidGatewayAmount(amount: unknown): amount is number {
  return (
    typeof amount === "number" &&
    Number.isInteger(amount) &&
    amount > 0 &&
    amount <= 100_000_000
  );
}

function getCallbackUrl(): string {
  return (
    process.env.ZARINPAL_CALLBACK_URL ||
    `${process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000"}/api/payment/verify`
  );
}

export type IssuanceOutcome =
  | { outcome: "issued"; authority: string; redirectUrl: string }
  | { outcome: "definitely-not-issued"; reason: "configuration" | "amount" }
  | { outcome: "unknown" };

const GATEWAY_TIMEOUT_MS = 10_000;

function validAuthority(authority: unknown): authority is string {
  return typeof authority === "string" && /^[AS][a-zA-Z0-9]{35}$/.test(authority) &&
    authority[0] === (isDev ? "S" : "A");
}

/**
 * Request a payment from Zarinpal gateway.
 *
 * @param amount - Amount in Tomans (Rials / 10)
 * @param description - Order description shown in gateway
 * @param orderId - Internal order ID for metadata
 * @param mobile - Optional customer mobile for gateway
 */
export async function requestPayment(
  amount: number,
  description: string,
  orderId: string,
  mobile?: string
): Promise<IssuanceOutcome> {
  if (!isValidGatewayAmount(amount)) return { outcome: "definitely-not-issued", reason: "amount" };
  // Session 59 — hermetic E2E stub: no merchant id required, no network call.
  if (isZarinpalMock()) {
    const authority = mockAuthority(orderId);
    // Point the browser at our own verify route with Status=OK so the whole
    // payment journey (checkout → redirect → verify → paid) runs locally.
    const redirectUrl = `${getCallbackUrl()}?orderId=${orderId}&Authority=${authority}&Status=OK`;
    return { outcome: "issued", authority, redirectUrl };
  }

  const merchantId = getMerchantId();
  if (process.env.ZARINPAL_MOCK === "1" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(merchantId)) {
    return { outcome: "definitely-not-issued", reason: "configuration" };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GATEWAY_TIMEOUT_MS);
  try {
    const callbackUrl = `${getCallbackUrl()}?orderId=${orderId}`;

    const res = await fetch(`${ZARINPAL_API_BASE}/payment/request.json`, {
      method: "POST",
      redirect: "error",
      signal: controller.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        merchant_id: merchantId,
        // CURRENCY CONTRACT: `amount` is TOMAN (order.totalAmount is Toman).
        // marketing copy in the gateway is unit-neutral, but the numeric
        // value MUST be interpreted as IRT — otherwise Zarinpal's default
        // IRR would read the Toman number as Rial and charge 1/10th.
        // Declaring currency:"IRT" pins the unit explicitly at the
        // gateway boundary (single conversion point — none elsewhere).
        amount,
        currency: "IRT",
        description: description.substring(0, 255),
        callback_url: callbackUrl,
        ...(mobile ? { mobile } : {}),
      }),
    });

    if (!res.ok || res.status !== 200 || controller.signal.aborted) return { outcome: "unknown" };
    const result: unknown = await res.json();
    if (controller.signal.aborted || !isRecord(result) || !Array.isArray(result.errors) ||
        result.errors.length !== 0 || !isRecord(result.data)) return { outcome: "unknown" };
    const { data } = result;
    if (data.code !== 100 || !validAuthority(data.authority) ||
        (data.amount !== undefined && data.amount !== amount) ||
        (data.currency !== undefined && data.currency !== "IRT") ||
        (data.message !== undefined && typeof data.message !== "string") ||
        data.ref_id !== undefined) return { outcome: "unknown" };

    return {
      outcome: "issued", authority: data.authority,
      redirectUrl: `${ZARINPAL_START_PAY}/${data.authority}`,
    };
  } catch {
    // Once sent, even an HTTP error can hide a successfully issued authority.
    return { outcome: "unknown" };
  } finally {
    clearTimeout(timer);
  }
}

export type VerificationOutcome =
  | { outcome: "paid"; refId: number; cardPan: string; message: string }
  | { outcome: "unpaid" }
  | { outcome: "unknown" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ZarinPal v4 PaymentVerify: only -51 denotes an unsuccessful payment.
// -50, configuration errors and other provider failures do not establish it.
// https://www.zarinpal.com/docs/paymentGateway/errorList
function classifyVerification(
  result: unknown, amount: number, authority: string
): VerificationOutcome {
  const unknown = { outcome: "unknown" } as const;
  if (!isRecord(result)) return unknown;
  const { data, errors } = result;
  if (isRecord(errors) && errors.code === -51 && typeof errors.message === "string" &&
      errors.ref_id === undefined && (errors.authority === undefined || errors.authority === authority) &&
      (errors.amount === undefined || errors.amount === amount) && (errors.currency === undefined || errors.currency === "IRT") &&
      errors.message.trim() && Array.isArray(data) && data.length === 0) {
    return { outcome: "unpaid" };
  }
  if (!Array.isArray(errors) || errors.length || !isRecord(data)) return unknown;
  if ((data.authority !== undefined && data.authority !== authority) ||
      (data.amount !== undefined && data.amount !== amount) ||
      (data.currency !== undefined && data.currency !== "IRT")) return unknown;
  if (data.code === -51 && typeof data.message === "string" && data.message.trim() &&
      data.ref_id === undefined) return { outcome: "unpaid" };

  // A fresh 100 verifies the submitted authority and amount. For a replay
  // require explicit binding as well as a usable reference. Incomplete 101s
  // require reconciliation, never compensation.
  // https://www.zarinpal.com/docs/paymentGateway/connectToGateway
  if (data.code !== 100 && data.code !== 101) return unknown;
  if (data.code === 101 && (data.authority !== authority || data.amount !== amount)) return unknown;
  if (typeof data.ref_id !== "number" || !Number.isSafeInteger(data.ref_id) || data.ref_id <= 0) return unknown;
  if (data.card_pan !== undefined && typeof data.card_pan !== "string") return unknown;
  if (data.message !== undefined && typeof data.message !== "string") return unknown;
  const cardPan = typeof data.card_pan === "string" && /^\d{4,6}\*{6,8}\d{4}$/.test(data.card_pan)
    ? data.card_pan : "";
  return { outcome: "paid", refId: data.ref_id, cardPan, message: "پرداخت با موفقیت انجام شد" };
}

export async function verifyPayment(amount: number, authority: string): Promise<VerificationOutcome> {
  if (!isValidGatewayAmount(amount) || typeof authority !== "string" || !authority) return { outcome: "unknown" };
  if (isZarinpalMock()) {
    return {
      outcome: "paid",
      refId: 100_000_000 + (authority.length % 1000),
      cardPan: "5022********0000",
      message: "پرداخت با موفقیت انجام شد",
    };
  }
  if (process.env.ZARINPAL_MOCK === "1") return { outcome: "unknown" };
  const merchantId = getMerchantId();
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(merchantId) ||
      !validAuthority(authority)) return { outcome: "unknown" };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GATEWAY_TIMEOUT_MS);
  try {
    const res = await fetch(`${ZARINPAL_API_BASE}/payment/verify.json`, {
      method: "POST",
      redirect: "error",
      signal: controller.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ merchant_id: merchantId, amount, currency: "IRT", authority }),
    });
    if (!res.ok || res.status !== 200 || controller.signal.aborted) return { outcome: "unknown" };
    const result: unknown = await res.json();
    if (controller.signal.aborted) return { outcome: "unknown" };
    return classifyVerification(result, amount, authority);
  } catch {
    // Transport, timeout and parsing failures cannot justify a restock.
    return { outcome: "unknown" };
  } finally {
    clearTimeout(timer);
  }
}
