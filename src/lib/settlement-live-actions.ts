import { Types, type mongo } from "mongoose";
import { checkoutAttempts, withLiveCheckout } from "./checkout-attempt";
import { liveCheckoutLifecycle, type CheckoutAuthority } from "./checkout-lifecycle";

type Actor = NonNullable<CheckoutAuthority["actor"]>;
type OrderAction =
  | { kind: "verify"; authority: string }
  | { kind: "cancel"; actor: Actor }
  | { kind: "manual" | "refund"; actor: Actor; reference: unknown; signature: unknown; amount: unknown }
  | { kind: "dispatch"; actor: Actor }
  | { kind: "advance"; actor: Actor; status: string; shipping?: { provider: string; trackingCode: string } };

const read = { readPreference: "primary" as const, maxTimeMS: 1500 };
const hold = { status: "pending" } as const;

export async function liveOrderAction(db: mongo.Db, orderId: string, action: OrderAction) {
  if (!/^[a-f0-9]{24}$/.test(orderId)) return hold;
  const trusted: CheckoutAuthority = { actor: action.kind === "verify" ? undefined : action.actor };
  try {
    return await withLiveCheckout(db, async () => {
      const context = checkoutAttempts()!;
      const version = context.live!.version;
      const order = await db.collection("orders").findOne({
        _id: new Types.ObjectId(orderId), "settlement.version": version,
        ...(action.kind === "cancel" && action.actor.role === "customer" ?
          { customer: new Types.ObjectId(action.actor.id) } : {}),
      }, { ...read, projection: { customer: 1, checkoutAttempt: 1, totalAmount: 1 } });
      if (!order || !(order.customer instanceof Types.ObjectId) || typeof order.checkoutAttempt !== "string") return hold;
      const claim = await context.loadOrder(order._id, order.checkoutAttempt);
      if (!claim || claim.version !== version || !claim.customer.equals(order.customer)) return hold;
      const customer = String(order.customer);
      const lifecycle = await liveCheckoutLifecycle();
      if (action.kind === "verify") return lifecycle.verify(claim._id, customer, action.authority);
      if (action.kind === "advance") return lifecycle.advance(claim._id, customer, action.status, action.shipping);
      if (action.kind === "dispatch") {
        if (action.actor.role !== "admin") return hold;
        const results = await lifecycle.settlement.onPaid({ id: action.actor.id, role: "admin" }, orderId);
        return { status: results.some(row => row.state === "held") ? "pending" : "reviewed" };
      }
      if (action.kind === "cancel") return lifecycle.dispose(claim._id, customer, "cancel", {
        order: orderId, currency: "IRT", amount: order.totalAmount, reference: "cancel-" + orderId,
      });
      if (action.actor.role !== "admin" || typeof action.reference !== "string" ||
          typeof action.signature !== "string" || action.amount !== order.totalAmount) return hold;
      trusted.signature = action.signature;
        const input = { order: orderId, currency: "IRT" as const, amount: order.totalAmount, reference: action.reference };
      return action.kind === "manual" ? lifecycle.manual(claim._id, customer, input)
        : lifecycle.dispose(claim._id, customer, "refund", input);
    }, trusted);
  } catch { return hold; }
}

export function withLiveSettlement<T>(db: mongo.Db,
  run: (service: Awaited<ReturnType<typeof liveCheckoutLifecycle>>["settlement"]) => Promise<T>) {
  return withLiveCheckout(db, async () => run((await liveCheckoutLifecycle()).settlement));
}
