export const paymentReviewMessage =
  "وضعیت پرداخت نیاز به بررسی دارد. لطفاً دوباره پرداخت نکنید و با پشتیبانی تماس بگیرید.";

type Attempt = {
  _id: unknown;
  totalAmount?: number;
  stockRestored?: boolean;
  payment?: {
    method?: string;
    status?: string;
    authority?: string | null;
    retryToken?: unknown;
    issuance?: unknown;
    unpaidProof?: {
      orderId?: string;
      amount?: number;
      authority?: string;
      currency?: string;
      verifiedAt?: Date;
    } | null;
  } | null;
};

// Return the exact predicates to include in the write. A pending attempt
// with an issued authority, or a historical failure without proof, is held.
export function safeAttemptFilter(order: Attempt) {
  const payment = order.payment;
  if (!payment || payment.retryToken !== undefined || payment.issuance !== undefined) return null;
  const { method, status, authority, unpaidProof } = payment;
  const scope = {
    "payment.method": method,
    "payment.status": status,
    "payment.authority": authority ?? null,
    "payment.retryToken": { $exists: false },
    "payment.issuance": { $exists: false },
  };
  if (authority == null || authority === "") {
    if (status !== "pending" || (method !== "manual" && method !== "zarinpal") ||
        unpaidProof !== undefined || order.stockRestored !== false) return null;
    return { ...scope, stockRestored: false, "payment.unpaidProof": { $exists: false } };
  }
  if (method !== "zarinpal" || status !== "failed" || order.stockRestored !== true ||
      typeof authority !== "string" || !authority.trim() || !unpaidProof ||
      unpaidProof.authority !== authority || unpaidProof.orderId !== String(order._id) ||
      unpaidProof.currency !== "IRT" || unpaidProof.amount !== order.totalAmount ||
      !Number.isSafeInteger(order.totalAmount) || order.totalAmount! <= 0 ||
      !(unpaidProof.verifiedAt instanceof Date) || !Number.isFinite(unpaidProof.verifiedAt.getTime())) {
    return null;
  }
  return {
    ...scope, stockRestored: true, totalAmount: order.totalAmount,
    "payment.unpaidProof.orderId": unpaidProof.orderId,
    "payment.unpaidProof.authority": authority,
    "payment.unpaidProof.amount": order.totalAmount,
    "payment.unpaidProof.currency": "IRT",
    "payment.unpaidProof.verifiedAt": unpaidProof.verifiedAt,
  };
}
