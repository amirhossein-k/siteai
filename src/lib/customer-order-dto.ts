import { Types } from "mongoose";
import { z } from "zod";
import { safeAttemptFilter } from "./payment-attempt";

// Keep the database projection and the JSON boundary explicit. A projection
// alone cannot protect a scalar field containing a malformed nested object.
export const CUSTOMER_ORDER_LIST_FIELDS = [
  "_id status totalAmount createdAt payment.status",
  "items.name items.quantity items.price items.originalPrice items.discountAmount",
  "items.variantLabel items.sku items.image",
  "shippingAddress.fullName shippingAddress.phone shippingAddress.address shippingAddress.postalCode",
].join(" ");

export const CUSTOMER_ORDER_DETAIL_FIELDS = [
  CUSTOMER_ORDER_LIST_FIELDS,
  "updatedAt subtotalAmount discount.code discount.amount",
  "payment.method payment.refId payment.paidAt",
  "payment.authority payment.retryToken payment.unpaidProof payment.issuance.token stockRestored",
  "checkoutAttempt settlement.fence settlement.fulfillment settlement.worker settlement.disposition.action",
  "shipping.provider shipping.trackingCode shipping.shippedAt shipping.deliveredAt",
  "statusHistory.status statusHistory.at statusHistory.note",
].join(" ");

const text = z.string().nullish().catch(undefined);
const amount = z.number().finite();
const date = z.union([z.date().transform(value => value.toISOString()), z.string().datetime({ offset: true })]);
const optionalDate = date.nullish().catch(undefined);
const paymentStatus = z.enum(["pending", "paid", "failed", "canceled", "refunded"]);
const status = z.enum(["pending_payment", "processing", "confirmed", "shipped", "delivered", "cancelled"]);

const item = z.object({
  name: z.string(),
  price: amount,
  quantity: z.number().int().positive(),
  originalPrice: amount.nullish().catch(undefined),
  discountAmount: amount.nullish().catch(undefined),
  variantLabel: text,
  sku: text,
  image: text,
});

const list = z.object({
  _id: z.union([z.instanceof(Types.ObjectId).transform(id => id.toHexString()), z.string()]),
  status,
  createdAt: date,
  totalAmount: amount,
  items: z.array(item),
  payment: z.object({ status: paymentStatus.optional() }).nullish().catch(undefined),
  shippingAddress: z.object({
    fullName: text, phone: text, address: text, postalCode: text,
  }).nullish().catch(undefined),
});

// Admin notes, refund reasons and gateway messages can contain private text.
// Only known, static customer messages may reach the progress timeline.
const history = z.object({
  status: status.or(z.literal("refunded")),
  at: date,
  note: z.enum([
    "customer_cancelled", "سفارش ثبت شد", "پرداخت توسط کاربر لغو شد", "پرداخت تأیید نشد",
  ]).optional().catch(undefined),
});

const detail = list.extend({
  paymentReviewRequired: z.boolean().optional(),
  updatedAt: optionalDate,
  subtotalAmount: amount.nullish().catch(undefined),
  discount: z.object({ code: text, amount: amount }).nullish().catch(undefined),
  payment: z.object({
    status: paymentStatus.optional(),
    method: z.enum(["manual", "zarinpal"]).nullish().catch(undefined),
    refId: text,
    paidAt: optionalDate,
  }).nullish().catch(undefined),
  shipping: z.object({
    provider: text, trackingCode: text, shippedAt: optionalDate, deliveredAt: optionalDate,
  }).nullish().catch(undefined),
  statusHistory: z.array(history.nullable().catch(null))
    .transform(entries => entries.filter(entry => entry !== null))
    .nullish().catch(undefined),
});

export type CustomerOrderListItem = z.output<typeof list>;
export type CustomerOrder = z.output<typeof detail>;
export type InvoiceOrder = Pick<CustomerOrder, "items" | "totalAmount" | "subtotalAmount" | "discount">;

export function toCustomerOrderListItem(order: unknown): CustomerOrderListItem {
  return list.parse(order);
}

export function toCustomerOrder(order: unknown): CustomerOrder {
  const result = detail.parse(order);
  // Only derive the hold from private fields. Never trust a stored flag or
  // expose the authority, claim or verification evidence to the customer.
  delete result.paymentReviewRequired;
  const raw = order as { checkoutAttempt?: unknown; settlement?: Record<string, unknown> };
  if (raw.settlement?.fence !== undefined || raw.settlement?.worker !== undefined ||
      raw.settlement?.fulfillment !== undefined || (result.status === "pending_payment" &&
        (raw.checkoutAttempt !== undefined || !safeAttemptFilter(order as Parameters<typeof safeAttemptFilter>[0])))) {
    result.paymentReviewRequired = true;
  }
  return result;
}
