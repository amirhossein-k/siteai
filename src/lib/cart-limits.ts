// Checkout and the cart use the same ceilings, in addition to live stock.
export const MAX_CART_LINES = 100;
export const MAX_LINE_QUANTITY = 100;
export const MAX_CHECKOUT_BYTES = 256 * 1024;

export function isCartQuantity(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_LINE_QUANTITY;
}

export function isCartId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{24}$/i.test(value);
}
