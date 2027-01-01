import { liveRequested } from "@/lib/settlement-live";
import { reservedSaleLine, legacyOrderOnly } from "@/lib/settlement-order-lifecycle";
import { admitsLegacyWrite } from "@/lib/settlement-control";
import { NextResponse, NextRequest } from "next/server";
import mongoose from "mongoose";
import { dbConnect } from "@/lib/dbConnect";
import { requireAuth, unauthorized } from "@/lib/auth-utils";
import Order from "@/models/Order";
import Product from "@/models/Product";
import Supplier from "@/models/Supplier";
import SupplierOrder from "@/models/SupplierOrder";
import User from "@/models/User";
import { sendNewOrderNotification, sendAdminNewOrderNotification } from "@/lib/telegram";
import { notifyOrderEvent } from "@/lib/notifications";
import { paymentReviewMessage } from "@/lib/payment-attempt";
import { reserveStock, restoreStock, type FifoConsumption } from "@/lib/inventory";
import { checkCart, readCheckout } from "@/lib/checkout-cart";
import InventoryMovement from "@/models/InventoryMovement";
import { claimCouponForOrder, releaseCouponClaim, validateCoupon } from "@/lib/coupons";
import { checkoutAttempts, validAttempt, withLiveCheckout } from "@/lib/checkout-attempt";
import { durable } from "@/lib/checkout-effects";
import { isolatedCheckoutLifecycle, liveCheckoutLifecycle } from "@/lib/checkout-lifecycle";
import { getEffectivePrice } from "@/lib/product-pricing";
import { issueClaimedPayment, rollbackUnavailablePaymentCheckout } from "@/lib/checkout-rollback";
import { buildSmsEventMarker, fireOrderSmsEvent } from "@/lib/sms-order-events";


/** Build a human-readable variant label from variant attributes */
function buildVariantLabel(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  variant: any
): string {
  if (!variant?.attributes || variant.attributes.length === 0) return "";
  return variant.attributes
    .map((a: { name: string; value: string }) => `${a.name}: ${a.value}`)
    .join("، ");
}

interface ReservedEntry {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  product: any;
  quantity: number;
  variantId?: string;
  fifoUnitCost?: number;
  fifo?: FifoConsumption;
  pricedAt: Date;
}

/** Drain the list once, even if a restore fails, to avoid a double credit. */
async function restoreReserved(reserved: ReservedEntry[]): Promise<void> {
  const results = await Promise.allSettled(reserved.splice(0).map(entry =>
    restoreStock(String(entry.product._id), entry.quantity, entry.variantId, entry.fifoUnitCost, {
      supplier: String(entry.product.supplier),
      fifo: entry.fifo,
    })
  ));
  if (results.some(result => result.status === "rejected")) {
    throw new Error("Checkout stock restoration failed");
  }
}

const headers = { "Cache-Control": "private, no-store" };
const pending = () => NextResponse.json({ status: "pending", message: paymentReviewMessage }, { status: 202, headers });
function attemptResponse(result: { status: string; orderId?: string }) {
  if (result.status === "committed") return NextResponse.json({ status: "committed", orderId: result.orderId }, { headers });
  if (result.status === "absent") return NextResponse.json({ status: "absent" }, { headers });
  if (result.status === "conflict") return NextResponse.json({ status: "conflict" }, { status: 409, headers });
  return pending();
}

export async function GET(req: NextRequest) {
  if (!liveRequested()) return getCheckout(req);
  try {
    const token = await requireAuth(req);
    if (!token || token.role !== "customer") return unauthorized();
    const connection = await dbConnect();
    if (!await User.exists({ _id: token.id, role: "customer", isActive: true })) return unauthorized();
    return await withLiveCheckout(connection.connection.db, () => getCheckout(req));
  } catch { return pending(); }
}

async function getCheckout(req: NextRequest) {
  const attempts = checkoutAttempts();
  if (attempts && attempts.db !== mongoose.connection.db) return pending();
  const token = await requireAuth(req);
  if (!token) return unauthorized();
  const key = req.headers.get("x-checkout-attempt");
  const customer = req.headers.get("x-checkout-customer");
  if (customer !== null && customer !== token.id) return attemptResponse({ status: "conflict" });
  if (!attempts && key === null) return NextResponse.json({ status: "disabled" }, { headers });
  if (!attempts || customer !== token.id || token.role !== "customer" || (key !== null && !validAttempt(key))) {
    return attemptResponse({ status: "conflict" });
  }
  try {
    return key ? attemptResponse(await attempts.status(key, token.id))
      : NextResponse.json({ status: "ready" }, { headers });
  } catch {
    return pending();
  }
}

export async function POST(req: NextRequest) {
  if (!liveRequested()) return postCheckout(req);
  try {
    const token = await requireAuth(req);
    if (!token || token.role !== "customer") return unauthorized();
    const connection = await dbConnect();
    if (!await User.exists({ _id: token.id, role: "customer", isActive: true })) return unauthorized();
    return await withLiveCheckout(connection.connection.db, () => postCheckout(req));
  } catch { return pending(); }
}

async function postCheckout(req: NextRequest) {
  const attempts = checkoutAttempts();
  if (attempts && attempts.db !== mongoose.connection.db) return pending();
  const token = await requireAuth(req);
  if (!token) return unauthorized();
  const key = req.headers.get("x-checkout-attempt");
  const customer = req.headers.get("x-checkout-customer");
  if (attempts ? !validAttempt(key) || token.role !== "customer" || customer !== token.id
    : key !== null || customer !== null) return attemptResponse({ status: "conflict" });
  const reject = (error: string, status: number) => NextResponse.json(
    { error, ...(attempts ? { status: "invalid" } : {}) }, { status, headers });

  try {
    const body = await readCheckout(req);
    if (!body) return reject("اطلاعات سفارش نامعتبر است", 400);
    const { items, shippingAddress, paymentMethod, couponCode } = body;
    if (attempts) {
      const replay = await attempts.status(key!, token.id, body);
      if (replay.status !== "absent") return attemptResponse(replay);
      if (couponCode) {
        const coupon = await validateCoupon(couponCode, token.id);
        if (!coupon.ok) return reject("کد تخفیف نامعتبر است", 400);
      }
    } else await dbConnect();
    const checked = await checkCart(items);
    if ("error" in checked) {
      return reject(checked.error ?? "اطلاعات سفارش نامعتبر است", checked.status ?? 400);
    }

    // Only a fully validated cart reaches reservation. The atomic guard
    // remains authoritative if any offer changes after the preflight read.

    const reservedProducts: ReservedEntry[] = [];
    // checkCart maps missing sourcing to consignment. reserveStock repeats
    // the same seller and sourcing in its atomic product/variant predicate.
    const purchasedOnly = items.every(item => checked.identities.get(item.id)?.sourcing === "purchased");
    if (!attempts?.live && !await admitsLegacyWrite(purchasedOnly)) {
      return reject("ثبت این سفارش موقتاً نیاز به بررسی مالی دارد", 409);
    }
    const admission = attempts && await attempts.admit(key!, token.id, body, checked.identities);
    if (admission && admission.status !== "winner") return attemptResponse(admission);
    const claim = admission?.claim;

    try {
      if (claim && attempts) reservedProducts.push(...await attempts.execute(claim));
      for (const cartItem of claim ? [] : items) {
        const identity = checked.identities.get(cartItem.id)!;
        const product = await reserveStock(
          cartItem.id,
          cartItem.quantity,
          cartItem.variantId,
          identity.supplier,
          identity.sourcing
        );

        if (!product) {
          if (claim) return pending();
          // Read current state for a helpful error message
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const current: any = await Product.findById(cartItem.id)
            .select("name stock variants")
            .lean();

          const productName = current?.name || cartItem.name;

          let errorMsg: string;
          if (cartItem.variantId) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const variant: any = (current?.variants || []).find(
              (v: { _id: unknown }) =>
                String(v._id) === String(cartItem.variantId)
            );
            const variantLabel = buildVariantLabel(variant);
            const label = variantLabel ? ` (${variantLabel})` : "";
            const availableStock = variant?.stock ?? 0;

            if (!variant) {
              errorMsg = `تنوع "${productName}"${label} در دسترس نیست`;
            } else if (variant.isActive === false) {
              errorMsg = `تنوع "${productName}"${label} در دسترس نیست`;
            } else {
              errorMsg =
                availableStock <= 0
                  ? `موجودی تنوع "${productName}"${label} به اتمام رسیده است`
                  : `موجودی تنوع "${productName}"${label} کافی نیست. موجودی: ${availableStock}`;
            }
          } else {
            const availableStock = current?.stock ?? 0;
            errorMsg =
              availableStock <= 0
                ? `محصول "${productName}" در انبار موجود نیست`
                : `موجودی "${productName}" کافی نیست. موجودی: ${availableStock}`;
          }

          // Roll back all successfully reserved stock
          await restoreReserved(reservedProducts);

          return NextResponse.json({ error: errorMsg }, { status: 409 });
        }

        const fifo = product.__fifoConsumption as FifoConsumption | undefined;
        const entry: ReservedEntry = {
          product,
          quantity: cartItem.quantity,
          variantId: cartItem.variantId,
          fifo,
          fifoUnitCost: fifo?.fifoUnitCost,
          pricedAt: new Date(),
        };
        // Register immediately, including the current line if pricing throws.
        reservedProducts.push(entry);
        const variant = cartItem.variantId
          ? entry.product.variants?.find((v: { _id: unknown }) => String(v._id) === cartItem.variantId)
          : undefined;
        if (entry.product.isActive !== true || (cartItem.variantId && !variant)) {
          if (claim) return pending();
          await restoreReserved(reservedProducts);
          return NextResponse.json({ error: "محصول در دسترس نیست" }, { status: 409 });
        }
        const price = variant ? variant.price : entry.product.price;
        const effective = getEffectivePrice(price, entry.product.discount, entry.pricedAt);
        if (effective.finalPrice !== cartItem.price) {
          if (claim) return pending();
          await restoreReserved(reservedProducts);
          return NextResponse.json(
            { error: `قیمت "${entry.product.name}" تغییر کرده است. لطفاً سبد خرید را به‌روز کنید` },
            { status: 409 }
          );
        }
      }
    } catch (err) {
      if (claim) return pending();
      // Unexpected error during reservation — roll back everything
      await restoreReserved(reservedProducts);
      throw err;
    }

    // ============================================================
    // PHASE 2: Build order items from successfully reserved stock
    // ============================================================

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const orderItems: Array<any> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const supplierItemsMap: Record<string, any[]> = {};
    let totalAmount = 0;

    for (const entry of reservedProducts) {
      const { product, quantity, variantId } = entry;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const productAny: any = product;
      const supplierId = String(productAny.supplier || "");
      if (!supplierId) {
        if (claim) return pending();
        await restoreReserved(reservedProducts);
        return NextResponse.json(
          { error: `محصول "${productAny.name}" فروشنده ندارد` },
          { status: 400 }
        );
      }

      const variant = (variantId
        ? (productAny.variants || []).find(
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (v: any) => String(v._id) === String(variantId)
        )
        : null) as
        | {
          price: number;
          supplierPrice?: number;
          sku?: string;
          attributes?: Array<{ name: string; value: string }>;
          images?: string[];
        }
        | null;

      // Session 77 — server-authoritative discounted unit price:
      // price = the ACTUAL effective unit price paid (getEffectivePrice),
      // originalPrice = pre-discount snapshot, discountAmount = per-unit
      // reduction (0 when no discount was active). Immutable — later discount
      // changes or expiration never touch existing orders.
      const snapshot = reservedSaleLine(entry);

      const orderItem = {
        product: String(productAny._id),
        supplier: supplierId,
        // Variant snapshot (immutable — survives later product edits)
        variantId: claim ? snapshot.variantId : variantId,
        sku: variant?.sku || undefined,
        variantLabel: variant ? buildVariantLabel(variant) : undefined,
        image: (variant?.images?.[0] as string | undefined) ||
          (productAny.images?.[0] as string | undefined) ||
          "",
        name: productAny.name as string,
        price: snapshot.price,
        originalPrice: snapshot.originalPrice,
        discountAmount: snapshot.discountAmount,
        supplierPrice: snapshot.supplierPrice,
        fifoUnitCost: snapshot.fifoUnitCost,
        ...(snapshot.saleSourcing ? { saleSourcing: snapshot.saleSourcing } : {}),
        ...(snapshot.fifoConsumedCost !== undefined ? { fifoConsumedCost: snapshot.fifoConsumedCost } : {}),
        quantity,
      };

      orderItems.push(orderItem);
      totalAmount += snapshot.price * quantity;

      // Session 82 Phase C — supplier payout safety: purchased-sourcing units
      // are the store's OWN inventory (the supplier was already paid via the
      // purchase receipt); ONLY consignment units generate a SupplierOrder /
      // amountOwed. A purchased sale must never create BOTH FIFO COGS AND a
      // supplier payout for the same units.
      const sourcing =
        productAny.sourcing === "purchased" ? "purchased" : "consignment";
      if (sourcing === "consignment") {
        if (!supplierItemsMap[supplierId]) {
          supplierItemsMap[supplierId] = [];
        }
        supplierItemsMap[supplierId].push(orderItem);
      }
    }

    // ============================================================
    // PHASE 2.5: Apply coupon (server-authoritative, AFTER price revalidation)
    //
    // The subtotal was computed from freshly reserved server prices above, so
    // a stale client cart price can neither bypass the 409 revalidation nor
    // inflate the discount. totalAmount becomes the PAYABLE amount (subtotal −
    // discount); requestPayment/verifyPayment keep using totalAmount unchanged.
    //
    // The coupon usage is CLAIMED here (atomic global + per-user), before
    // Order.create. If order/supplier creation fails afterwards, the claim is
    // released via releaseCouponClaim in the catch blocks below.
    // ============================================================
    const subtotalAmount = totalAmount;
    let discountInfo: Record<string, unknown> | null = null;
    let claimedCoupon: { id: string; userId: string } | null = null;

    if (claim && claim.plan.coupon) {
      const coupon = claim.plan.coupon;
      discountInfo = { code: coupon.code, couponId: coupon.id, type: coupon.type,
        value: coupon.value, amount: coupon.discount, released: false };
      totalAmount = claim.plan.total;
    } else if (couponCode && !claim) {
      const couponResult = await claimCouponForOrder(
        couponCode,
        token.id,
        subtotalAmount
      ).catch(async error => {
        if (!claim) await restoreReserved(reservedProducts);
        throw error;
      });

      if (!couponResult.ok) {
        if (claim) return pending();
        // Roll back all successfully reserved stock before returning the error
        await restoreReserved(reservedProducts);
        return NextResponse.json(
          { error: couponResult.error || "کد تخفیف نامعتبر است" },
          { status: 400 }
        );
      }

      claimedCoupon = {
        id: String(couponResult.coupon!._id),
        userId: token.id,
      };
      discountInfo = {
        code: couponResult.coupon!.code,
        couponId: couponResult.coupon!._id,
        type: couponResult.coupon!.type,
        value: couponResult.coupon!.value,
        amount: couponResult.discount!,
        released: false,
      };
      totalAmount = couponResult.payable!;
    }

    // ============================================================
    // PHASE 3: Create Order (with stockReserved flag already false)
    // ============================================================

    let order;
    // Session 91 — pre-generate the order _id so the durable ORDER_CREATED
    // marker can be committed in the SAME create() (the marker needs the id,
    // which is otherwise only known after create returns). Single-document
    // create => marker is durable atomically with the order.
    const preOrderId = claim?.order ?? new mongoose.Types.ObjectId();
    const suborderIds = new Map(Object.keys(supplierItemsMap).map(seller =>
      [seller, claim && attempts ? attempts.groupId(claim, seller) : new mongoose.Types.ObjectId()]));
    const gatewayToken = paymentMethod === "zarinpal" ? claim?.owner ?? crypto.randomUUID() : undefined;
    const review = () => NextResponse.json({
      status: "pending", orderId: String(preOrderId), message: paymentReviewMessage,
    }, { status: 202, headers: { "Cache-Control": "no-store" } });
    try {
      const document = {
        _id: preOrderId,
        customer: token.id,
        ...(claim && attempts ? { checkoutAttempt: claim.intent, settlement: attempts.manifest(claim, orderItems) } : {}),
        items: orderItems,
        totalAmount,
        subtotalAmount,
        discount: discountInfo,
        shippingAddress: {
          fullName: shippingAddress.fullName,
          phone: shippingAddress.phone,
          address: shippingAddress.address,
          postalCode: shippingAddress.postalCode || "",
        },
        payment: {
          status: "pending",
          method: paymentMethod === "zarinpal" ? "zarinpal" : "manual",
          ...(claim || gatewayToken ? { retryToken: claim?.owner ?? gatewayToken } : {}),
        },
        status: "pending_payment",
        stockRestored: false,
        statusHistory: [
          {
            status: "pending_payment",
            at: new Date(),
            note: "سفارش ثبت شد",
          },
        ],
        // Session 91 — durable ORDER_CREATED marker committed IN the same
        // create() as the order itself, so the event survives any crash
        // between order commit and SMS processing. Fire-and-forget below.
        smsEvents: claim ? [] : [buildSmsEventMarker(String(preOrderId), "ORDER_CREATED")],
      };
      order = claim ? (await Order.create([document], durable))[0] : await Order.create(document);
      if (claim && (String(order._id) !== String(claim.order) || String(order.customer) !== token.id ||
          order.checkoutAttempt !== claim.intent)) return pending();
    } catch (err) {
      if (claim) return pending();
      // A lost insert acknowledgement can leave an owned gateway claim.
      // Never compensate an online order whose persistence is uncertain.
      if (gatewayToken) return review();
      await Promise.all([
        restoreReserved(reservedProducts),
        claimedCoupon && releaseCouponClaim(claimedCoupon.id, claimedCoupon.userId),
      ]);
      throw err;
    }

    // --- Create SupplierOrders for each supplier ---
    try {
      const supplierOrderPromises = Object.entries(supplierItemsMap).map(
        ([supplierId, supplierItems]) => {
          const amountOwed = supplierItems.reduce(
            (sum, item) => sum + item.supplierPrice * item.quantity,
            0
          );

          const document = {
            _id: suborderIds.get(supplierId),
            order: order._id,
            supplier: supplierId,
            ...(claim ? { settlementVersion: order.settlement.version, settlementManifest: order.settlement.manifestHash } : {}),
            items: supplierItems.map((item) => ({
              product: item.product,
              variantId: item.variantId,
              sku: item.sku,
              variantLabel: item.variantLabel,
              image: item.image || "",
              name: item.name,
              supplierPrice: item.supplierPrice,
              quantity: item.quantity,
            })),
            amountOwed,
            status: "pending",
            isPaidOut: false,
          };
          const creation = claim ? SupplierOrder.create([document], durable).then(([group]) => group)
            : SupplierOrder.create(document);
          return creation.then(group => {
            if (claim && (String(group._id) !== String(suborderIds.get(supplierId)) ||
                String(group.order) !== String(claim.order) || String(group.supplier) !== supplierId ||
                group.amountOwed !== amountOwed)) throw new Error("Unconfirmed seller group");
            return group;
          });
        }
      );

      // Wait for every supplier write before compensating. A late successful
      // write must not recreate a suborder after the cleanup.
      const results = await Promise.allSettled(supplierOrderPromises);
      const failure = results.find(result => result.status === "rejected");
      if (failure) throw failure.reason;
    } catch (err) {
      if (claim) return pending();
      // SupplierOrder creation failed — release the coupon claim (if any),
      // roll back stock AND delete the order.
      //
      // Session 82 Phase C hardening (HIGH-1): purchased items restore their
      // exact FIFO layers at the snapshot cost (r.fifoUnitCost — captured from
      // reserveStock's __fifoConsumption) — stock and layers always move
      // together. Consignment items keep the stock-only restore. Any
      // SupplierOrders already created for this order in this request are
      // removed with it (no orphaned payout obligations pointing at a deleted
      // order).
      await Promise.all([
        restoreReserved(reservedProducts),
        claimedCoupon && releaseCouponClaim(claimedCoupon.id, claimedCoupon.userId),
      ]);
      await SupplierOrder.deleteMany({
        order: order._id, settlementVersion: { $exists: false }, settlementManifest: { $exists: false },
        settlementDisposition: { $exists: false },
      });
      await Order.findOneAndDelete({ _id: order._id, ...legacyOrderOnly });
      throw err;
    }

    // ============================================================
    // NOTE: Stock is ALREADY decremented at this point (reserved in Phase 1).
    // No additional stock decrement needed.
    // ============================================================

    // ============================================================
    // Session 82 Phase C — record FIFO sale movements (append-only ledger).
    // The order + supplier orders are fully committed above, so a ledger
    // write can never fail the checkout (fail-silent on error; the unique
    // sourceRef partial index dedupes any retry). Negative quantity = the
    // signed convention for outgoing (sale) movements.
    // ============================================================
    const saleMovementPromises = (claim ? [] : reservedProducts)
      .filter((r) => r.fifoUnitCost !== undefined)
      .map((r) => {
        const sourceRef = `sale-${order._id}-${String(r.product._id)}${r.variantId ? "-" + String(r.variantId) : ""
          }`;
        return InventoryMovement.create({
          product: String(r.product._id),
          variantId: r.variantId ?? null,
          type: "sale",
          quantity: -r.quantity,
          unitCost: Math.round(r.fifoUnitCost as number),
          totalCost: Math.round((r.fifoUnitCost as number) * r.quantity),
          sourceRef,
          description: `فروش ${r.quantity} واحد (سفارش ${String(
            order._id
          ).slice(-8)})`,
        }).catch((err) => {
          if (claim) throw err;
          if ((err as { code?: number })?.code !== 11000) {
            console.error("[Checkout] Sale movement failed:", err);
          }
        });
      });
    await Promise.all(saleMovementPromises);

    if (claim && attempts) {
      const result = await attempts.complete(key!, claim, totalAmount);
      if (gatewayToken) {
        if (attempts.live) {
          const lifecycle = await liveCheckoutLifecycle();
          const issued = await lifecycle.issue(key!, token.id);
          if (issued.status === "issued" && "redirectUrl" in issued && issued.redirectUrl) {
            return NextResponse.json({ status: "issued", orderId: String(claim.order), paymentUrl: issued.redirectUrl },
              { status: 201, headers });
          }
          return review();
        }
        await isolatedCheckoutLifecycle().issue(key!, token.id);
        return pending();
      }
      return result.status === "committed" ? NextResponse.json(result, { status: 201, headers }) : pending();
    }

    // --- Send Telegram notifications (fire-and-forget) ---
    const customerName = token.name || "مشتری";
    const orderShortId = order._id.toString();

    // Notify admin about new order
    sendAdminNewOrderNotification(
      orderShortId,
      customerName,
      orderItems.length,
      totalAmount,
      `${shippingAddress.fullName} - ${shippingAddress.address}`
    );

    // Session 91 — ORDER_CREATED business SMS (best-effort, non-blocking).
    // The durable marker was committed in Order.create above; this only fires
    // the send. Any failure is isolated (never throws) and the order stays
    // committed. Phone/name come from the server-side auth record, never the
    // client. fire-and-forget so a slow provider never delays the redirect.
    void fireOrderSmsEvent({
      orderId: orderShortId,
      event: "ORDER_CREATED",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      order: order as any,
      phone: token.phone || "",
      customerName,
    });

    // Session 80 — in-app notification to every active admin (the Telegram
    // alert above stays; in-app is the source of truth for the admin bell).
    // Fire-and-forget like the supplier loop below — the order already
    // committed and a notification can never delay the payment redirect nor
    // fail the checkout. Templated message, no customer PII. Per-admin dedupe
    // via notificationKey.
    void (async () => {
      try {
        const admins = await User.find({ role: "admin", isActive: true })
          .select("_id")
          .lean();
        for (const admin of admins) {
          await notifyOrderEvent({
            recipient: String(admin._id),
            type: "new_order",
            category: "order",
            message: `سفارش جدید #${orderShortId.slice(
              -8
            )} ثبت شد (${orderItems.length} قلم کالا).`,
            relatedOrder: String(order._id),
            link: `/admin/orders/${order._id}`,
            notificationKey: `order_${order._id}_admin_new_order`,
          });
        }
      } catch (err) {
        // Don't fail the checkout — notifications are best-effort
        console.error(
          "[Checkout] Admin notification failed:",
          err
        );
      }
    })();

    // Notify each supplier about their items (in-app = source of truth,
    // telegram = best-effort adapter)
    Object.entries(supplierItemsMap).forEach(
      async ([supplierId, supplierItems]) => {
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const supplier: any = await Supplier.findById(supplierId)
            .select("telegramChatId businessName user")
            .lean();

          if (!supplier?.user) return;

          // Build items summary (include variant label when present)
          const itemsSummary = supplierItems
            .map(
              (item) =>
                `  • ${item.name}${item.variantLabel ? ` (${item.variantLabel})` : ""} — ${item.quantity} × ${new Intl.NumberFormat(
                  "fa-IR"
                ).format(item.supplierPrice)} تومان`
            )
            .join("\n");

          // In-app notification + best-effort telegram adapter
          await notifyOrderEvent({
            recipient: String(supplier.user),
            type: "new_order",
            category: "order",
            message: `سفارش جدید #${orderShortId.slice(
              -8
            )} ثبت شد. ${supplierItems.length} محصول از شما در این سفارش موجود است.`,
            relatedOrder: String(order._id),
            link: "/supplier/orders",
            notificationKey: `order_${order._id}_new_order`,
            telegram: supplier.telegramChatId
              ? () =>
                sendNewOrderNotification(
                  supplier.telegramChatId,
                  orderShortId,
                  customerName,
                  itemsSummary,
                  supplierItems.reduce(
                    (sum, item) =>
                      sum + item.supplierPrice * item.quantity,
                    0
                  ),
                  `${shippingAddress.fullName} - ${shippingAddress.address}`
                )
              : undefined,
          });
        } catch (err) {
          // Don't fail the checkout — notifications are best-effort
          console.error(
            `[Checkout] Notification failed for supplier ${supplierId}:`,
            err
          );
        }
      }
    );

    // --- Handle Zarinpal payment (if selected) ---
    if (gatewayToken) {
      if (orderShortId !== String(preOrderId)) return review();
      const claim = {
        _id: orderShortId, customer: token.id, totalAmount, stockRestored: false,
        "payment.retryToken": gatewayToken, "payment.authority": "",
        "payment.unpaidProof": { $exists: false },
      };
      const reservations = reservedProducts.map((entry, index) => ({
        product: orderItems[index].product, supplier: orderItems[index].supplier,
        variantId: entry.variantId, quantity: entry.quantity,
        fifoUnitCost: entry.fifoUnitCost, fifo: entry.fifo,
      }));
      const result = await issueClaimedPayment(claim, orderItems, reservations, token.phone || "");
      if (result.outcome === "unknown") return review();
      if (result.outcome === "definitely-not-issued") {
        if (!await rollbackUnavailablePaymentCheckout(orderShortId, result.prepared)) return review();
        const config = result.reason === "configuration";
        return NextResponse.json({
          error: config
            ? "درگاه پرداخت آنلاین پیکربندی نشده است. لطفاً روش پرداخت نقدی را انتخاب کنید."
            : "مبلغ سفارش برای پرداخت آنلاین معتبر نیست.",
        }, { status: config ? 503 : 400 });
      }
      return NextResponse.json({
        message: "در حال انتقال به درگاه پرداخت...",
        orderId: orderShortId, paymentUrl: result.redirectUrl,
      }, { status: 201 });
    }

    return NextResponse.json(
      {
        message: "سفارش با موفقیت ثبت شد",
        orderId: orderShortId,
      },
      { status: 201 }
    );
  } catch (error) {
    if (attempts) return pending();
    console.error("Error placing order:", error);
    return NextResponse.json(
      { error: "خطا در ثبت سفارش" },
      { status: 500 }
    );
  }
}
