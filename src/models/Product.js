import mongoose from "mongoose";
import { guardLegacyCheckout } from "./legacy-checkout-guard";

/**
 * Embedded Product Variant — one row of the variant matrix.
 * The subdocument `_id` serves as the `variantId` used in cart/order flows.
 */
const ProductVariantSchema = new mongoose.Schema(
  {
    sku: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      maxlength: 64,
    },
    // Denormalized attribute selections: [{ attributeId, name, value }]
    attributes: [
      {
        attributeId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Attribute",
          required: true,
        },
        name: { type: String, required: true },
        value: { type: String, required: true },
      },
      { _id: false },
    ],
    // قیمت این تنوع — کاملاً جایگزین قیمت پایه محصول می‌شود
    price: {
      type: Number,
      required: true,
      min: 0,
    },
    supplierPrice: {
      type: Number,
      required: true,
      min: 0,
    },
    stock: {
      type: Number,
      default: 0,
      min: 0,
    },
    // optimistic concurrency lock per variant
    stockVersion: {
      type: Number,
      default: 0,
    },
    images: {
      type: [String],
      default: [],
    },
    // Session 82 — variant-level FIFO cost layers (store-owned inventory).
    // Same rules as Product.costLayers; kept per-variant so a sale consumes
    // exactly that variant's layers in the same single-document atomic update.
    costLayers: {
      type: [
        new mongoose.Schema(
          {
            qty: { type: Number, required: true, min: 1 },
            remaining: { type: Number, required: true, min: 0 },
            unitCost: { type: Number, required: true, min: 0 },
            acquiredAt: { type: Date, required: true },
            source: {
              type: String,
              enum: ["opening", "receipt", "adjustment"],
              required: true,
            },
            ref: { type: String, default: "" },
          },
          { _id: false }
        ),
      ],
      default: [],
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  { _id: true }
);

const ProductSchema = new mongoose.Schema(
  {
    checkoutScope: { type: String, immutable: true },
    checkoutReceipt: mongoose.Schema.Types.Mixed,
    name: {
      type: String,
      required: true,
      trim: true,
    },
    slug: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    description: {
      type: String,
      default: "",
    },
    // Session 69 — rich product description: Slate JSON tree from the
    // @platejs editor (server-validated against an allowlist in
    // src/lib/product-description.ts). `description` above stays as the
    // derived plain-text projection (search/CSV/JSON-LD/legacy rendering).
    // ADDITIVE & OPTIONAL — legacy products have only `description`.
    descriptionRich: {
      type: mongoose.Schema.Types.Mixed,
      default: undefined,
    },
    images: {
      type: [String],
      default: [],
    },
    // برند محصول (اختیاری)
    brand: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Brand",
      default: null,
    },
    // برچسب‌های محصول (چندتایی)
    tags: {
      type: [mongoose.Schema.Types.ObjectId],
      ref: "Tag",
      default: [],
    },
    category: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Category",
      required: true,
    },
    supplier: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Supplier",
      required: true,
    },
    // قیمتی که فروشنده از تو می‌گیره (هزینه‌ی تمام‌شده)
    supplierPrice: {
      type: Number,
      required: true,
      min: 0,
    },
    // قیمتی که مشتری توی سایت می‌بینه و پرداخت می‌کنه
    // برای محصولات دارای تنوع، این مقدار = کمترین قیمت تنوع فعال است
    price: {
      type: Number,
      required: true,
      min: 0,
    },
    // برای محصولات دارای تنوع، این مقدار = مجموع موجودی تنوع‌های فعال است
    stock: {
      type: Number,
      default: 0,
      min: 0,
    },
    // نسخه موجودی برای optimistic concurrency (محصول ساده)
    stockVersion: {
      type: Number,
      default: 0,
    },
    // آیا محصول دارای تنوع است؟
    hasVariants: {
      type: Boolean,
      default: false,
    },
    // تنوع‌های محصول (خالی برای محصولات ساده)
    variants: {
      type: [ProductVariantSchema],
      default: [],
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    // Session 82 — inventory ownership/source mode. ONE mode per product at any
    // time (the sourcing invariant): all units of a product share a single
    // ownership source, so checkout can decide supplier-payout behavior from
    // this field alone. Default "consignment" preserves every existing product
    // byte-for-byte (marketplace flow: sale → SupplierOrder.amountOwed → payout).
    // "purchased" products: stock is the store's own, backed by FIFO cost
    // layers (Product.costLayers / variants.$[].costLayers); checkout consumes
    // layers and creates NO SupplierOrder line for those units (supplier was
    // already paid via the purchase). IMMUTABLE after creation: the admin
    // update route never accepts it; conversions happen ONLY through the audited
    // initialization wizard (creates confirmed opening layers covering 100% of
    // on-hand stock + opening_balance movement). supplierPrice is the
    // marketplace wholesale price and is NEVER an ownership signal.
    sourcing: {
      type: String,
      enum: ["consignment", "purchased"],
      default: "consignment",
    },
    // Session 82 — active FIFO inventory cost layers (store-owned inventory,
    // i.e. sourcing="purchased" only). Embedded so that checkout can decrement
    // stock AND consume layers in ONE single-document atomic update (Mongo
    // serializes per-document writes; no multi-document transactions exist —
    // the DB is a standalone node). Only layers with remaining > 0 are kept;
    // fully-consumed layers are archived to the append-only InventoryMovement
    // ledger. source: "opening" | "receipt" | "adjustment".
    costLayers: {
      type: [
        new mongoose.Schema(
          {
            qty: { type: Number, required: true, min: 1 },
            remaining: { type: Number, required: true, min: 0 },
            unitCost: { type: Number, required: true, min: 0 },
            acquiredAt: { type: Date, required: true },
            source: {
              type: String,
              enum: ["opening", "receipt", "adjustment"],
              required: true,
            },
            ref: { type: String, default: "" },
          },
          { _id: false }
        ),
      ],
      default: [],
    },
    // Product discount / sale pricing (optional embedded subdocument).
    // ABSENT on all pre-discount products — zero migration. Admin-only write
    // (the supplier product routes never map it). Pricing math + validation
    // live in src/lib/product-pricing.ts (single source of truth); this is
    // storage only. Public shapes NEVER expose the raw subdoc — only the
    // active-only metadata computed by getEffectivePrice/toPublicDiscount.
    discount: {
      type: new mongoose.Schema(
        {
          type: {
            type: String,
            enum: ["percent", "fixed"],
            required: true,
          },
          // percent → discount percent (1–90); fixed → whole toman amount
          value: {
            type: Number,
            required: true,
            min: 1,
          },
          startsAt: { type: Date, default: null },
          endsAt: { type: Date, default: null },
          isActive: {
            type: Boolean,
            default: true,
          },
        },
        { _id: false }
      ),
      default: undefined,
    },
    // Session 93 — PRICE STAMP (trustworthy «آخرین تغییر تنظیمات قیمت و تخفیف»).
    // `priceLastUpdatedAt` moves ONLY when the product's pricing configuration
    // changes (price · variant prices · variant availability · discount) — never
    // when a non-pricing field is edited (name, description, images, slug,
    // category, brand, tags, isActive, ...). It is INITIALIZED AT CREATION (admin
    // POST / supplier POST / CSV import, via `initialPriceStampFields`): the price
    // a product is created with is its first price. `priceVersion` is the CAS
    // (compare-and-set) token that makes that decision trustworthy under
    // concurrency: a pricing write pins the token it read and lands only while
    // the stored token still matches (`$inc` on success), bounded to 3 attempts
    // (PRICE_STAMP_MAX_ATTEMPTS) with a 409 on exhaustion — never an
    // unconditional fallback write. Decision + write live in
    // src/lib/product-price-audit.ts / src/lib/product-price-cas.ts.
    // INTERNAL: both fields are `select: false` — they never appear in any API
    // response (the PUBLIC detail payload exposes a rendered label instead, and
    // write responses are stripped via omitInternalPriceFields). Legacy documents
    // simply have no `priceVersion` (treated as `null` = "no version yet") and no
    // `priceLastUpdatedAt` (no backfill — the public payload then renders no
    // label at all).
    priceVersion: {
      type: Number,
      default: 0,
      select: false,
    },
    priceLastUpdatedAt: {
      type: Date,
      default: null,
      select: false,
    },
    // Session 56 — Best-Sellers: total units SOLD (paid, non-refunded).
    // Incremented at payment verify (pending→paid claim) and decremented at
    // admin refund (paid→refunded claim) — both exactly-once by construction.
    // Product-level sum across ALL variants; per-variant sales tracking is
    // future scope (documented in NEXT_SESSION.md). INTERNAL: never exposed
    // through the public products API (excluded by projection) — it exists
    // only to power the sort=best_selling ranking.
    soldCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    // ===== Perfume/Cologne specific fields (optional, additive) =====
    // Session 82 — storage for the 14-field PUT contract
    // (src/types/index.ts). Deliberately NO defaults: an absent field must
    // stay absent on legacy documents (no backfill, no implicit []), and
    // `null` is preserved as an explicit BSON null by the API.
    gender: {
      type: String,
      enum: ["men", "women", "unisex"],
      default: undefined,
    },
    perfumeType: {
      type: String,
      enum: ["parfum", "edp", "edt", "edc", "cologne", "body_spray"],
      default: undefined,
    },
    fragranceFamily: {
      type: String,
      enum: ["woody", "floral", "fresh", "oriental", "aromatic", "fougere", "chypre", "gourmand"],
      default: undefined,
    },
    topNotes: {
      type: [String],
      default: undefined,
    },
    heartNotes: {
      type: [String],
      default: undefined,
    },
    baseNotes: {
      type: [String],
      default: undefined,
    },
    longevity: {
      type: String,
      enum: ["weak", "moderate", "long", "very_long"],
      default: undefined,
    },
    sillage: {
      type: String,
      enum: ["intimate", "moderate", "strong", "enormous"],
      default: undefined,
    },
    season: {
      type: [String],
      enum: ["spring", "summer", "autumn", "winter"],
      default: undefined,
    },
    occasion: {
      type: [String],
      enum: ["daily", "evening", "formal", "party", "office", "romantic"],
      default: undefined,
    },
    countryOfOrigin: {
      type: String,
      default: undefined,
    },
    releaseYear: {
      type: Number,
      default: undefined,
    },
    barcode: {
      type: String,
      default: undefined,
    },
    authenticityType: {
      type: String,
      enum: ["original", "tester", "decant", "sample"],
      default: undefined,
    },
    // ===== End Perfume/Cologne fields =====
  },
  { timestamps: true }
);

// حاشیه سود هر واحد محصول (virtual، توی دیتابیس ذخیره نمی‌شه)
ProductSchema.virtual("margin").get(function () {
  return this.price - this.supplierPrice;
});
ProductSchema.set("toJSON", { virtuals: true });

// Globally unique SKU across all products (sparse — simple products excluded)
ProductSchema.index({ "variants.sku": 1 }, { unique: true, sparse: true });

// Best-sellers ranking (Session 56) — most-sold first, newest as tie-breaker.
// Non-unique; serves the public sort=best_selling path. soldCount is internal
// (excluded from public responses) — the index only powers the sort.
ProductSchema.index({ soldCount: -1, createdAt: -1 });

// Active-discount queries (homepage «محصولات تخفیف‌دار» rail): filters
// discount.isActive + startsAt/endsAt window at request time. Non-unique;
// catalog size is small — the index is cheap insurance, not a dependency.
ProductSchema.index({
  "discount.isActive": 1,
  "discount.startsAt": 1,
  "discount.endsAt": 1,
});

// Auto-increment stockVersion whenever stock changes (via save)
guardLegacyCheckout(ProductSchema);
ProductSchema.pre("save", function (next) {
  if (this.isModified("stock")) {
    this.stockVersion = (this.stockVersion || 0) + 1;
  }
  next();
});

// Auto-increment stockVersion for findOneAndUpdate (used by findByIdAndUpdate)
// This covers admin/supplier direct stock edits via product PUT handlers.
// IMPORTANT: Only adds $inc: { stockVersion: 1 } if stockVersion is NOT already
// being explicitly set in the update query. Avoids Mongoose conflict error
// when the same path appears in both $set and $inc.
// Variant-level stock changes use the "variants.$" path — the top-level
// `stock` summary is updated alongside, which keeps the summary version bumping.
ProductSchema.pre("findOneAndUpdate", function (next) {
  const update = this.getUpdate();
  if (update && typeof update === "object") {
    const setUpdate = update.$set;
    const hasStockInc = update.$inc && update.$inc.stock !== undefined;
    const hasStockSet = setUpdate && setUpdate.stock !== undefined;
    const hasStockDirect = update.stock !== undefined;

    // Skip if stockVersion is already being explicitly set or incremented
    const versionAlreadyInc = update.$inc && update.$inc.stockVersion !== undefined;
    const versionAlreadySet = setUpdate && setUpdate.stockVersion !== undefined;

    if ((hasStockInc || hasStockSet || hasStockDirect) && !versionAlreadyInc && !versionAlreadySet) {
      const existingInc = update.$inc || {};
      this.setUpdate({
        ...update,
        $inc: {
          ...existingInc,
          stockVersion: 1,
        },
      });
    }
  }
  next();
});

export default mongoose.models.Product ||
  mongoose.model("Product", ProductSchema);
