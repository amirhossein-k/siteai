import { z } from "zod";
import Product from "@/models/Product";
import { getEffectivePrice, type ProductDiscountInput } from "@/lib/product-pricing";
import { isCartId, isCartQuantity, MAX_CART_LINES, MAX_CHECKOUT_BYTES } from "@/lib/cart-limits";

const id = z.string().refine(isCartId).transform(value => value.toLowerCase());
const item = z.object({
  id,
  variantId: id.optional(),
  quantity: z.number().refine(isCartQuantity),
  price: z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER),
  name: z.string().max(512).optional(),
});
const checkout = z.object({
  items: z.array(item).min(1).max(MAX_CART_LINES),
  shippingAddress: z.object({
    fullName: z.string().trim().min(1).max(200),
    phone: z.string().trim().min(1).max(32),
    address: z.string().trim().min(1).max(2000),
    postalCode: z.string().trim().max(32).optional(),
  }),
  paymentMethod: z.enum(["manual", "zarinpal"]).optional(),
  couponCode: z.string().max(128).optional(),
});

export async function readCheckout(request: Request) {
  const size = request.headers.get("content-length");
  if (size !== null && (!/^\d+$/.test(size) || Number(size) > MAX_CHECKOUT_BYTES)) return null;
  if (!request.body) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let json = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_CHECKOUT_BYTES) {
        await reader.cancel();
        return null;
      }
      json += decoder.decode(value, { stream: true });
    }
    const result = checkout.safeParse(JSON.parse(json + decoder.decode()));
    if (!result.success) return null;
    const keys = new Set<string>();
    let total = 0;
    for (const line of result.data.items) {
      const key = line.id + ":" + (line.variantId ?? "");
      if (keys.has(key)) return null;
      keys.add(key);
      total += line.price * line.quantity;
      if (total > Number.MAX_SAFE_INTEGER) return null;
    }
    return result.data;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

interface Offer {
  _id: unknown;
  isActive: boolean;
  price: number;
  stock: number;
}
interface CheckoutProduct extends Offer {
  name: string;
  supplier: unknown;
  sourcing?: string;
  hasVariants?: boolean;
  variants?: Offer[];
  discount?: ProductDiscountInput;
}

// Validate all lines together before the first write. This snapshot is only
// advisory: reserveStock rechecks ownership, mode and availability atomically.
export async function checkCart(items: z.infer<typeof item>[]) {
  const products = await Product.find({ _id: { $in: items.map(line => line.id) } })
    .select("name supplier sourcing isActive hasVariants stock price discount variants._id variants.isActive variants.stock variants.price")
    .lean<CheckoutProduct[]>();
  const byId = new Map(products.map(product => [String(product._id), product]));
  const identities = new Map<string, { supplier: string; sourcing: "purchased" | "consignment" }>();
  const requested = new Map<string, number>();
  const now = new Date();
  for (const line of items) {
    const product = byId.get(line.id);
    if (!product || product.isActive !== true) {
      return { status: 409, error: "محصول در دسترس نیست" };
    }
    const supplier = String(product.supplier);
    if (!isCartId(supplier)) return { status: 400, error: "فروشنده محصول نامعتبر است" };
    const sourcing = product.sourcing ?? "consignment";
    if (sourcing !== "purchased" && sourcing !== "consignment") {
      return { status: 409, error: "نوع تأمین محصول نامعتبر است" };
    }
    identities.set(line.id, { supplier, sourcing });
    const variant = product.variants?.find(entry => String(entry._id) === line.variantId);
    if (product.hasVariants === true ? !variant : line.variantId || product.variants?.length) {
      return { status: 400, error: "تنوع محصول نامعتبر است. سبد خرید را به‌روز کنید" };
    }
    const offer = variant ?? product;
    const combined = (requested.get(line.id) ?? 0) + line.quantity;
    requested.set(line.id, combined);
    if (offer.isActive !== true || !(offer.stock >= line.quantity) || !(product.stock >= combined)) {
      return { status: 409, error: `موجودی "${product.name}" کافی نیست` };
    }
    if (getEffectivePrice(offer.price, product.discount, now).finalPrice !== line.price) {
      return { status: 409, error: `قیمت "${product.name}" تغییر کرده است. لطفاً سبد خرید را به‌روز کنید` };
    }
  }
  return { identities };
}
