import mongoose from "mongoose";

const OrderItemSchema = new mongoose.Schema(
  {
    product: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      required: true,
    },
    supplier: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Supplier",
      required: true,
    },
    // --- Immutable variant snapshot (present only for variant orders) ---
    variantId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },
    sku: { type: String, default: "" },
    variantLabel: { type: String, default: "" },
    // Variant/product image snapshot for display (best-effort, empty for old orders)
    image: { type: String, default: "" },
    // اسنپ‌شات از اطلاعات لحظه‌ی خرید، تا اگه بعدا محصول تغییر کرد سفارش قدیمی خراب نشه
    name: { type: String, required: true },
    // قیمت واحدی که مشتری واقعاً پرداخت کرده (برای تخفیف‌دارها = قیمت نهایی بعد از تخفیف)
    price: { type: Number, required: true },
    // --- Discount snapshot (Session 77 — additive, absent on old orders) ---
    // price = ACTUAL effective unit price paid; originalPrice = pre-discount
    // unit price (== price when no discount was active); discountAmount =
    // originalPrice − price (0 when no discount). Immutable — later discount
    // changes or expiration never alter existing orders.
    originalPrice: { type: Number, default: null },
    discountAmount: { type: Number, default: 0 },
    supplierPrice: { type: Number, required: true }, // قیمت واحد از فروشنده
    saleSourcing: { type: String, enum: ["purchased", "consignment"], immutable: true },
    // Legacy re-reservation refreshes both FIFO costs together. Opted-in
    // orders bind the original cost in their manifest and cannot use retry.
    fifoConsumedCost: { type: Number },
    // --- FIFO unit cost snapshot (Session 82 Phase C — additive, absent on
    // pre-cutover and consignment orders) ---
    // For purchased-sourcing products sold AFTER the accounting cutover, this
    // is the authoritative COGS snapshot: the exact weighted FIFO cost consumed
    // from the inventory layers at checkout (consumedCost / quantity).
    // supplierPrice stays untouched for historical compatibility. Reports use
    // fifoUnitCost when present, else the supplierPrice snapshot. Immutable —
    // later purchases/receipts never alter an existing order.
    fifoUnitCost: { type: Number, default: null },
    quantity: { type: Number, required: true, min: 1 },
  },
  { _id: false }
);

const OrderSchema = new mongoose.Schema(
  {
    // Private linkage for the isolated checkout receipt, absent on legacy orders.
    checkoutAttempt: { type: String, immutable: true },
    // A legacy delivery may have credited a wallet even if its ledger write
    // was interrupted. Only a separate financial review may resolve that risk.
    legacyCreditHold: Boolean,
    settlement: {
      type: new mongoose.Schema({
        version: { type: String, immutable: true },
        manifestHash: { type: String, immutable: true },
        saleHash: { type: String, immutable: true },
        groups: { type: [String], default: undefined, immutable: true },
        paymentProof: {
          type: new mongoose.Schema({
            amount: Number,
            currency: { type: String, enum: ["IRT"] },
            binding: String,
            verificationClaim: String,
            reference: String,
            authority: String,
            paidAt: Date,
            admin: mongoose.Schema.Types.ObjectId,
            role: String,
          }, { _id: false }),
          immutable: true,
        },
        fence: String,
        fulfillment: String,
        issuance: mongoose.Schema.Types.Mixed,
        nonpayment: mongoose.Schema.Types.Mixed,
        disposition: mongoose.Schema.Types.Mixed,
        salesProof: String,
        worker: String,
        claims: { type: Map, of: String, default: undefined },
        credited: { type: Map, of: String, default: undefined },
      }, { _id: false }),
      default: undefined,
    },
    customer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    items: {
      type: [OrderItemSchema],
      required: true,
      validate: (v) => Array.isArray(v) && v.length > 0,
    },
    totalAmount: {
      type: Number,
      required: true,
      min: 0,
    },
    // Pre-discount subtotal (Session 39 — absent on old orders).
    subtotalAmount: {
      type: Number,
      default: null,
      min: 0,
    },
    // Coupon applied at order creation (Session 39 — absent on old orders).
    // amount = absolute toman discount; totalAmount = subtotal − amount.
    // `released` flips to true only via the idempotent releaseCouponUsage().
    discount: {
      type: new mongoose.Schema(
        {
          code: { type: String, default: "" },
          couponId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Coupon",
            default: null,
          },
          type: { type: String, enum: ["percent", "fixed"], default: "percent" },
          value: { type: Number, default: 0 },
          amount: { type: Number, default: 0 },
          released: { type: Boolean, default: false },
        },
        { _id: false }
      ),
      default: null,
    },
    shippingAddress: {
      fullName: String,
      phone: String,
      address: String,
      postalCode: String,
    },
    // --- Shipping fulfillment metadata (Session 57) ---
    // Additive — old orders render without tracking (all fields defaulted).
    // `shipping.*At` are denormalized convenience timestamps; statusHistory
    // remains the immutable source of truth for transitions. `provider` is
    // the courier name — the future courier-integration seam.
    shipping: {
      provider: { type: String, default: "" },
      trackingCode: { type: String, default: "" },
      shippedAt: { type: Date, default: null },
      deliveredAt: { type: Date, default: null },
      note: { type: String, default: "" },
    },
    payment: {
      status: {
        type: String,
        enum: ["pending", "paid", "failed", "canceled", "refunded"],
        default: "pending",
      },
      method: {
        type: String,
        enum: ["zarinpal", "manual"],
        default: "zarinpal",
      },
      authority: { type: String, default: "" }, // شناسه authority از زرین‌پال
      refId: { type: String, default: "" }, // کد پیگری تراکنش از زرین‌پال
      cardPan: { type: String, default: "" }, // چهار رقم آخر کارت
      paidAt: { type: Date, default: null },
      // Transient claim token for in-flight payment retries (serializes
      // concurrent retries of the same order — see /api/payment/retry).
      // Present only while a retry is being processed; $unset on completion.
      retryToken: { type: String },
      // Private evidence of the exact reservation held while issuance is uncertain.
      issuance: {
        type: new mongoose.Schema({
          token: String,
          priorAuthority: String,
          authority: String,
          reservations: [{
            _id: false,
            product: String,
            supplier: String,
            variantId: String,
            quantity: Number,
            fifoUnitCost: Number,
            fifo: mongoose.Schema.Types.Mixed,
          }],
        }, { _id: false }),
        default: undefined,
      },
      // Written only by the owned server verification claim on definitive
      // nonpayment. A new authority invalidates this evidence atomically.
      unpaidProof: {
        type: new mongoose.Schema({
          orderId: String,
          authority: String,
          amount: Number,
          currency: { type: String, enum: ["IRT"] },
          verifiedAt: Date,
        }, { _id: false }),
        default: undefined,
      },
    },
    // وضعیت کلی سفارش، مطابق جریانی که تعریف کردیم
    status: {
      type: String,
      enum: [
        "pending_payment", // ثبت شده، منتظر پرداخت
        "processing", // پرداخت شده، در حال ارسال به فروشنده(ها)
        "confirmed", // همه‌ی فروشنده‌ها موجودی رو تأیید کردن
        "shipped", // جنس ارسال شده
        "delivered", // تحویل مشتری
        "cancelled",
      ],
      default: "pending_payment",
    },
    // آیا موجودی برای این سفارش بازگردانی شده؟ (جلوگیری از بازگردانی دوباره)
    stockRestored: {
      type: Boolean,
      default: false,
    },
    // اطلاعات بازپرداخت (فقط برای سفارش‌های با payment.status=refunded)
    refund: {
      reason: { type: String, default: "" },
      refundedAt: { type: Date, default: null },
      refundedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null,
      },
    },
    // تاریخچه‌ی کامل تغییر وضعیت، برای پیگیری دقیق سفارش
    statusHistory: [
      {
        status: String,
        at: { type: Date, default: Date.now },
        note: String,
        // Actor who performed the transition (customer/admin/supplier/system).
        // Session 46: customer self-cancellation records actor: "customer" with
        // the machine-readable note "customer_cancelled" (raw customer input is
        // never stored here). Additive — old entries render as absent.
        actor: String,
      },
    ],
    // Session 91 — durable business-SMS event markers (additive outbox).
    // Each marker is pushed in the SAME atomic write that commits the
    // lifecycle transition (Order.create / the status-transition / refund
    // findOneAndUpdate), so the fact that an SMS event must be processed is
    // durable the instant the transition commits — there is no separate write
    // to lose in a crash between transition and notification. This is NOT a
    // general event bus: it tracks exactly the five order-event SMSes.
    //
    //   event    — "created"|"payment-success"|"shipped"|"delivered"|"refund-completed"
    //   dedupeKey— "order:<id>:<event>" (mirrors SmsLog.dedupeKey)
    //   status   — "pending": durable & waiting;   "sent"|"failed"|"unknown":
    //              terminal mirror of the SmsLog row so a re-run never resends
    //              a marker whose SmsLog already finalized.
    //
    // DURABILITY GUARANTEE: a pending marker survives a process crash (it
    // committed with the transition). Automatic eventual processing after a
    // crash is NOT guaranteed by this session — there is no worker/cron here.
    // A future worker, scheduled job, or admin recovery can process pending
    // markers idempotently (they check SmsLog.dedupeKey first).
    smsEvents: [
      {
        event: { type: String, required: true },
        dedupeKey: { type: String, default: "" },
        status: {
          type: String,
          enum: ["pending", "sent", "failed", "unknown"],
          default: "pending",
        },
        createdAt: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true }
);

// Admin orders list: status-filtered, newest-first (Session 57).
OrderSchema.index({ status: 1, createdAt: -1 });

export default mongoose.models.Order || mongoose.model("Order", OrderSchema);
