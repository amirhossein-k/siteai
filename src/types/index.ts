// ============================================================
// Shared TypeScript Types
// ============================================================

// --- User & Auth ---
export type UserRole = "customer" | "supplier" | "admin";

export interface User {
  id: string;
  name: string;
  phone: string;
  role: UserRole;
  image?: string;
}

export interface AuthSession {
  user: User;
  expires: string;
}

// --- API Responses ---
export interface ApiResponse<T = unknown> {
  data?: T;
  error?: string;
  message?: string;
}

export interface PaginatedResponse<T> {
  data: T[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

// --- Common ---
export interface Address {
  street: string;
  city: string;
  state: string;
  zipCode: string;
  country: string;
}

export interface ContactInfo {
  phone: string;
  email?: string;
}

// --- Attribute ---
export type AttributeType = "text" | "color" | "size" | "number";

export interface Attribute {
  _id: string;
  name: string;
  slug: string;
  type: AttributeType;
  values: string[];
  isActive?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

// --- Product Variant ---
export interface ProductVariantAttribute {
  attributeId: string;
  name: string;
  value: string;
}

export interface ProductVariant {
  _id: string;
  sku: string;
  attributes: ProductVariantAttribute[];
  price: number;
  /** Server-computed effective (post-discount) price â€” equals price when no discount is active. */
  effectivePrice?: number;
  supplierPrice: number;
  stock: number;
  stockVersion?: number;
  images: string[];
  isActive: boolean;
}

// --- Rich product description (Session 69) ---
// Structured Slate JSON emitted by the @platejs editor; server-validated
// against an allowlist (src/lib/product-description.ts). `description` stays
// the derived plain-text projection.
//
// Deliberately loosely typed at the API boundary: the editor's own TDescendant
// type is not exported from this app, and strict structural validation lives
// server-side. Consumers must only read allowed fields (type, children, text,
// url, align, bold/italic/.../color/backgroundColor marks).
export type RichDescriptionNode = {
  type?: string;
  text?: string;
  url?: string;
  /** Paste-deserializer key from @platejs/link (always "_blank" â€” server-bounded). */
  target?: string;
  align?: string;
  /** Plate ListPlugin list style on blocks (bounded CSS values: ul/ol/disc/...). */
  listStyleType?: string;
  /** Plate ListPlugin nesting depth (flat list model: block + indent). */
  indent?: number;
  /** Plate ListPlugin ol restart value. */
  listStart?: number;
  /** Plate's stable node id (short alphanumeric, server-bounded). */
  id?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  highlight?: boolean;
  code?: boolean;
  color?: string;
  backgroundColor?: string;
  children?: RichDescriptionNode[];
};

// --- Product discount / sale pricing (Session 77) ---
// The stored config is an OPTIONAL embedded Product.discount subdoc (absent on
// pre-discount products â€” zero migration). Pricing math + time semantics live
// in src/lib/product-pricing.ts (single source of truth). The STORED config
// is admin/API-only and NEVER appears on public shapes â€” public payloads
// carry only the ACTIVE-only summary below (discount = null when no discount
// is live, so future/expired/disabled configuration never leaks).
export type ProductDiscountType = "percent" | "fixed";

/** Raw stored/admin-submitted discount (Product.discount subdoc). */
export interface ProductDiscount {
  type: ProductDiscountType;
  /** percent â†’ 1â€“90; fixed â†’ whole toman amount */
  value: number;
  startsAt: string | null;
  endsAt: string | null;
  isActive: boolean;
}

/** Active-only public discount summary (product.discount = null when inactive). */
export interface ProductDiscountSummary {
  type: ProductDiscountType;
  value: number;
  /** Badge percentage: configured value for percent, computed for fixed. */
  percent: number;
  /** Absolute toman reduction on the relevant unit price. */
  amount: number;
  startsAt: string | null;
  endsAt: string | null;
}

// --- Product ---
export interface FragranceFields {
  // ===== Perfume/Cologne specific fields (optional, additive) =====
  gender?: "men" | "women" | "unisex" | null;
  perfumeType?: "parfum" | "edp" | "edt" | "edc" | "cologne" | "body_spray" | null;
  fragranceFamily?: "woody" | "floral" | "fresh" | "oriental" | "aromatic" | "fougere" | "chypre" | "gourmand" | null;
  topNotes?: string[] | null;
  heartNotes?: string[] | null;
  baseNotes?: string[] | null;
  longevity?: "weak" | "moderate" | "long" | "very_long" | null;
  sillage?: "intimate" | "moderate" | "strong" | "enormous" | null;
  season?: ("spring" | "summer" | "autumn" | "winter")[] | null;
  occasion?: ("daily" | "evening" | "formal" | "party" | "office" | "romantic")[] | null;
  countryOfOrigin?: string | null;
  releaseYear?: number | null;
  barcode?: string | null;
  authenticityType?: "original" | "tester" | "decant" | "sample" | null;
}

export interface Product extends Omit<FragranceFields, "barcode"> {
  _id: string;
  name: string;
  description: string;
  descriptionRich?: RichDescriptionNode[];
  /** Original/base price â€” NEVER overwritten by a discount. */
  price: number;
  /** Server-computed effective (post-discount) price â€” equals price when no discount is active. */
  effectivePrice?: number;
  /** Active-only discount summary (null when no discount is live). */
  discount?: ProductDiscountSummary | null;
  images: string[];
  category: string | { _id: string; name: string };
  stock: number;
  isActive?: boolean;
  slug?: string;
  brand?: string | { _id: string; name: string; slug?: string; logo?: string } | null;
  // Session 65/71 â€” populated relations are `null` at RUNTIME when the
  // referenced Supplier doc was deleted (Mongoose populate â†’ null); consumers
  // must null-check (the product page's supplier badge does).
  supplier?: string | { _id: string; businessName: string } | null;
  hasVariants?: boolean;
  variants?: Omit<ProductVariant, "supplierPrice" | "stockVersion">[];
  /**
   * Session 93 â€” DETAIL-ONLY price-stamp label, produced SERVER-side by the
   * public product loader: Â«Ø¢Ø®Ø±ÛŒÙ† ØªØºÛŒÛŒØ± ØªÙ†Ø¸ÛŒÙ…Ø§Øª Ù‚ÛŒÙ…Øª Ùˆ ØªØ®ÙÛŒÙ: Û²Ûµ Ø¢Ø¨Ø§Ù† Û±Û´Û°Û³ Ø³Ø§Ø¹Øª
   * Û°Û³:Û³Û°Â» (Jalali date + clock time in the store time zone). `null`/absent on
   * products created before the stamp existed (legacy, never backfilled) and on
   * every LIST payload â€” the detail view then renders no line at all. The raw
   * `priceLastUpdatedAt` timestamp and the CAS token `priceVersion` are internal
   * and never part of this shape.
   */
  priceLastUpdatedLabel?: string | null;
  ratingSummary?: RatingSummary;
}

// --- Public Catalog Facets (Session 47) ---

/** Public brand facet (GET /api/brands) â€” active only, strict projection. */
export interface PublicBrand {
  _id: string;
  name: string;
  slug: string;
}

/** Public tag facet (GET /api/tags) â€” active only, strict projection. */
export interface PublicTag {
  _id: string;
  name: string;
  slug: string;
}

// --- Attribute Facets (Session 47 extension) ---

/** One value bucket of an attribute facet (GET /api/attributes/facets). */
export interface AttributeFacetValue {
  value: string;
  count: number;
}

/**
 * One attribute facet group (GET /api/attributes/facets) â€” ACTIVE attributes
 * only, values carrying counts over the currently visible product set.
 */
export interface AttributeFacet {
  slug: string;
  name: string;
  type: AttributeType;
  values: AttributeFacetValue[];
}

/** GET /api/attributes/facets response. */
export interface AttributeFacetsResponse {
  facets: AttributeFacet[];
}

// --- Wishlist (Session 35) ---

/**
 * Wishlist row as returned by GET /api/wishlist.
 * `product` is null when the underlying product was deleted â€” the UI renders
 * an unavailable placeholder (the row is never silently dropped).
 * `variantId`/`variantSnapshot` are present ONLY on variant-level rows
 * (Session 43): null variantId = product-level row. Product-level and
 * variant-level rows for the same product COEXIST.
 */
export interface WishlistItem {
  _id: string;
  /** Ø´Ù†Ø§Ø³Ù‡ Ù…Ø­ØµÙˆÙ„ â€” Ø­ØªÛŒ ÙˆÙ‚ØªÛŒ Ø®ÙˆØ¯ Ù…Ø­ØµÙˆÙ„ Ø­Ø°Ù Ø´Ø¯Ù‡ (product=null) Ù‚Ø§Ø¨Ù„ Ø­Ø°Ù Ø§Ø² Ù„ÛŒØ³Øª Ø§Ø³Øª */
  productId: string;
  product: (Pick<
    Product,
    "_id" | "name" | "slug" | "price" | "stock" | "images" | "hasVariants"
  > & { isActive?: boolean; category?: string | { _id: string; name: string } }) | null;
  /** variant-level row id (null = product-level row) â€” Session 43 */
  variantId?: string | null;
  /** denormalized variant info saved at add time â€” Session 43 */
  variantSnapshot?: { sku?: string; label?: string } | null;
  createdAt: string;
}

/** GET /api/wishlist/ids */
export interface WishlistIdsResponse {
  ids: string[];
  /** Ø³Ø±Ø´Ù…Ø§Ø±ÛŒ Ú©Ù„ Ø§Ù‚Ù„Ø§Ù… Ø¹Ù„Ø§Ù‚Ù‡â€ŒÙ…Ù†Ø¯ÛŒ (Ø¨Ø±Ø§ÛŒ Ø¨Ø¬ Ù‡Ø¯Ø±) */
  count: number;
}

// --- Wishlist â†’ Cart bulk move (Session 38) ---

export type WishlistCartSkippedReason =
  | "deleted"
  | "inactive"
  | "out_of_stock"
  | "no_available_variant";

/**
 * A ready-to-add cart payload as resolved by POST /api/wishlist/add-to-cart.
 * Mirrors the Zustand CartItemInput contract (id/variantId/sku/variantLabel/
 * slug/name/price/maxQuantity/image) plus an extensible `variant` metadata
 * block reserved for future variant-wishlist support.
 */
export interface WishlistCartAddItem {
  id: string;
  variantId?: string;
  sku?: string;
  variantLabel?: string;
  slug: string;
  name: string;
  price: number;
  /** Live stock at resolution time â€” the client store clamps quantity to this */
  maxQuantity: number;
  image?: string;
  /** Extensible â€” reserved for future variant metadata */
  variant?: { id: string; sku?: string; label?: string };
}

/** POST /api/wishlist/add-to-cart response */
export interface WishlistCartAddResult {
  added: WishlistCartAddItem[];
  addedCount: number;
  skipped: Array<{ productId: string; reason: WishlistCartSkippedReason }>;
  skippedCount: number;
}

// --- Reviews & Ratings (Session 34) ---
export type ReviewStatus = "pending" | "approved" | "rejected";

export interface RatingSummary {
  /** Ù…ÛŒØ§Ù†Ú¯ÛŒÙ† Ø§Ù…ØªÛŒØ§Ø² Ø¯ÛŒØ¯Ú¯Ø§Ù‡â€ŒÙ‡Ø§ÛŒ ØªØ£ÛŒÛŒØ¯Ø´Ø¯Ù‡ (rounded to 1 decimal) */
  average: number;
  /** ØªØ¹Ø¯Ø§Ø¯ Ø¯ÛŒØ¯Ú¯Ø§Ù‡â€ŒÙ‡Ø§ÛŒ ØªØ£ÛŒÛŒØ¯Ø´Ø¯Ù‡ */
  count: number;
}

/** Supplier reply on an approved review (Session 37). */
export interface ReviewReply {
  author: { _id: string; name: string } | null;
  text: string;
  at: string | null;
}

/** Immutable order-item snapshot copied at review creation (audit). */
export interface ReviewItemSnapshot {
  name?: string;
  sku?: string;
  variantId?: string | null;
  variantLabel?: string;
  image?: string;
  price?: number;
  quantity?: number;
}

/** Public (approved-only) review as returned by GET /api/reviews */
export interface Review {
  _id: string;
  customer: { _id: string; name: string };
  product: string;
  order: string;
  itemSnapshot?: ReviewItemSnapshot;
  rating: number;
  text: string;
  status: ReviewStatus;
  rejectionReason?: string;
  /** Optional supplier reply (Session 37) â€” backward compatible */
  reply?: ReviewReply | null;
  createdAt: string;
  updatedAt: string;
}

/** Paginated public reviews + product-level aggregate */
export interface ReviewsResponse extends PaginatedResponse<Review> {
  ratingSummary: RatingSummary;
}

/** Admin queue item (GET /api/admin/reviews) */
export interface AdminReview extends Omit<Review, "customer" | "product"> {
  customer: { _id: string; name: string; phone: string };
  product: { _id: string; name: string; slug: string; images?: string[]; isActive?: boolean };
  reviewedBy?: { _id: string; name: string } | null;
  reviewedAt?: string | null;
  reply?: ReviewReply | null;
}

/** Supplier queue item (GET /api/supplier/reviews) â€” Session 37 */
export interface SupplierReview extends Omit<Review, "customer" | "product"> {
  customer: { _id: string; name: string };
  product: { _id: string; name: string; slug: string; images?: string[]; isActive?: boolean };
  reply?: ReviewReply | null;
}

/** My-review status for the storefront form (GET /api/reviews/mine) */
export interface MyReviewsResponse {
  reviews: Review[];
  eligibleOrders: Array<{
    _id: string;
    createdAt: string;
    totalAmount: number;
    itemName?: string;
  }>;
}

// --- Coupons & Discounts (Session 39) ---

export type CouponType = "percent" | "fixed";

/**
 * Coupon audience (Session 55) â€” WHO may redeem the code.
 * - public: anyone (default; a missing eligibility block means public).
 * - assigned_users: only the users in `assignedUsers`.
 * - user_groups: users belonging to any group slug in `groups` (groups are
 *   NOT implemented yet â€” group coupons are ineligible for everyone, fail-closed).
 */
export type CouponEligibilityMode = "public" | "assigned_users" | "user_groups";

/** Admin view of the eligibility block (GET /api/admin/coupons populates users). */
export interface CouponEligibility {
  mode: CouponEligibilityMode;
  /** ObjectId refs of explicitly-assigned users (mode: assigned_users).
   * Strings in raw POST/PUT payloads; populated user objects in admin GET. */
  assignedUsers: Array<{ _id: string; name: string; phone: string } | string>;
  /** Lowercase group slugs (mode: user_groups) â€” fail-closed today. */
  groups: string[];
}

/** Admin coupon row (GET /api/admin/coupons). */
export interface Coupon {
  _id: string;
  code: string;
  type: CouponType;
  /** percent â†’ discount percent; fixed â†’ toman amount */
  value: number;
  /** minimum pre-discount subtotal (0 = none) */
  minSubtotal: number;
  /** absolute cap for percent coupons (0 = none) */
  maxDiscount: number;
  startsAt: string | null;
  endsAt: string | null;
  isActive: boolean;
  /** Session 44: public marketing coupon (shown on the storefront + checkout picker) */
  isPublic: boolean;
  /** Session 55: who may redeem the code (absent on pre-Session-55 coupons = public). */
  eligibility?: CouponEligibility;
  /** total allowed uses (0 = unlimited) */
  usageLimit: number;
  /** max uses per customer (0 = unlimited) */
  perUserLimit: number;
  usedCount: number;
  createdAt: string;
  updatedAt: string;
}

export type AdminCoupon = Coupon;

/**
 * Public marketing coupon (GET /api/coupons/public) â€” Session 44.
 * Only isPublic + active + in-window coupons are ever exposed; internal
 * limits (usageLimit/perUserLimit/usedCount) are NEVER returned.
 */
export interface PublicCoupon {
  _id: string;
  code: string;
  type: CouponType;
  /** percent â†’ discount percent; fixed â†’ toman amount */
  value: number;
  /** minimum pre-discount subtotal (0 = none) */
  minSubtotal: number;
  /** absolute cap for percent coupons (0 = none) */
  maxDiscount: number;
  endsAt: string | null;
}

/** GET /api/coupons/public â€” paginated (Session 27 shape). */
export interface PublicCouponsResponse extends PaginatedResponse<PublicCoupon> {
  /** Total PUBLIC coupons (matches data.length only when all fit on one page). */
  total: number;
}

/** POST /api/coupons/validate â€” rules preview (no discount math). */
export interface CouponValidationResponse {
  valid: boolean;
  code: string;
  type: CouponType;
  value: number;
  maxDiscount: number;
  minSubtotal: number;
  usageLimit: number;
  perUserLimit: number;
}

/** Order discount snapshot (additive â€” absent on orders placed before Session 39). */
export interface OrderDiscount {
  code: string;
  couponId: string;
  type: CouponType;
  value: number;
  amount: number;
  released: boolean;
}

// --- Order ---
export interface Order {
  _id: string;
  userId: string;
  products: Array<{
    productId: string;
    name: string;
    quantity: number;
    price: number;
  }>;
  totalAmount: number;
  status: OrderStatus;
  createdAt: string;
}

export type OrderStatus =
  | "pending"
  | "processing"
  | "shipped"
  | "delivered"
  | "cancelled";

// --- SEO ---
export interface SeoMetadata {
  title: string;
  description: string;
  keywords?: string[];
  ogImage?: string;
  canonicalUrl?: string;
  noIndex?: boolean;
}

// ============================================================
// Admin-specific Types
// ============================================================

export type OrderPaymentStatus =
  | "pending"
  | "paid"
  | "failed"
  | "canceled"
  | "refunded";

export type OrderStatusV2 =
  | "pending_payment"
  | "processing"
  | "confirmed"
  | "shipped"
  | "delivered"
  | "cancelled";

export interface AdminStat {
  totalRevenue: number;
  totalOrders: number;
  totalProducts: number;
  totalUsers: number;
  pendingOrders: number;
  lowStock: number;
  growth: number;
}

// --- Admin Analytics & Reporting (Session 41) ---

/** Per-day bucket in the time series (zero-filled â€” no gaps). */
export interface AnalyticsTimePoint {
  /** YYYY-MM-DD (UTC) */
  date: string;
  orders: number;
  revenue: number;
}

/** A ranked row in top-products / top-categories. */
export interface AnalyticsTopRow {
  name: string;
  quantity: number;
  revenue: number;
}

/** Coupon usage statistics across the window. */
export interface AnalyticsCouponStats {
  total: number;
  active: number;
  totalUses: number;
  discountedOrders: number;
  totalDiscount: number;
  topCoupons: Array<{ code: string; uses: number; discount: number }>;
}

/** Supplier payout / earnings summary (all-time ledger, window-independent). */
export interface AnalyticsSupplierStats {
  totalEarnings: number;
  totalPaidOut: number;
  paidOutCount: number;
  pendingPayoutAmount: number;
  pendingPayoutCount: number;
  outstandingBalance: number;
  pendingReserve: number;
}

/** Current status funnel for the window. */
export interface AnalyticsOrderStatusRow {
  status: string;
  label: string;
  count: number;
}

/** GET /api/admin/analytics response. */
export interface AdminAnalytics {
  range: number;
  from: string;
  to: string;
  summary: {
    revenue: number;
    orders: number;
    avgOrderValue: number;
    couponSavings: number;
    newCustomers: number;
  };
  timeSeries: AnalyticsTimePoint[];
  topProducts: AnalyticsTopRow[];
  topCategories: AnalyticsTopRow[];
  couponStats: AnalyticsCouponStats;
  supplierStats: AnalyticsSupplierStats;
  ordersByStatus: AnalyticsOrderStatusRow[];
}

export interface AdminProduct extends FragranceFields {
  _id: string;
  name: string;
  slug: string;
  description?: string;
  /** Session 69 â€” rich Slate JSON; absent on legacy products. Must be mapped
   * into edit-form defaultValues or the editor mounts empty and a save
   * silently replaces the rich structure with plain text. */
  descriptionRich?: RichDescriptionNode[];
  images?: string[];
  brand?: { _id: string; name: string } | string | null;
  tags?: Array<{ _id: string; name: string; slug: string } | string | null>;
  // Session 65 â€” populated relations can be `null` at RUNTIME when the
  // referenced Category/Supplier doc was deleted (Mongoose populate â†’ null)
  // and a raw ObjectId string on legacy/edge payloads. Consumers must
  // normalize (see lib/utils.ts relationId), never assume a populated doc.
  category: { _id: string; name: string } | string | null;
  supplier: { _id: string; businessName: string } | string | null;
  supplierPrice: number;
  price: number;
  /** Session 82 Phase A/B â€” sourcing mode (consignment | purchased). */
  sourcing?: string;
  /** Admin-only stored discount config (absent on pre-discount products). */
  discount?: ProductDiscount | null;
  stock: number;
  hasVariants?: boolean;
  variants?: ProductVariant[];
  isActive: boolean;
  // Session 56 â€” internal best-sellers counter (units paid, non-refunded).
  // Admin/supplier API responses include it; the PUBLIC products API never
  // does (projection exclusion). Only used to power sort=best_selling.
  soldCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface AdminOrderItem {
  product: string;
  supplier: string;
  variantId?: string;
  sku?: string;
  variantLabel?: string;
  image?: string;
  name: string;
  /** Actual effective unit price the customer paid (Session 77 â€” == original when no discount). */
  price: number;
  /** Pre-discount unit price snapshot (Session 77 â€” additive; absent on old orders). */
  originalPrice?: number | null;
  /** Per-unit toman reduction applied at purchase (Session 77 â€” 0/absent when none). */
  discountAmount?: number;
  supplierPrice: number;
  /** Exact weighted FIFO cost consumed at checkout (Session 82 Phase C â€”
   * purchased-sourcing, post-cutover only; absent on consignment/pre-cutover). */
  fifoUnitCost?: number | null;
  quantity: number;
}

/**
 * Shipping fulfillment metadata (Session 57). Additive â€” absent on orders
 * placed before Session 57; renderers must optional-chain. `provider` is the
 * courier name (future courier-integration seam).
 */
export interface OrderShipping {
  provider?: string;
  trackingCode?: string;
  shippedAt?: string | null;
  deliveredAt?: string | null;
  note?: string;
}

export interface AdminOrder {
  _id: string;
  customer: { _id: string; name: string; phone: string };
  items: AdminOrderItem[];
  totalAmount: number;
  /** Pre-discount subtotal (absent on pre-Session-39 orders). */
  subtotalAmount?: number | null;
  /** Applied coupon (absent on pre-Session-39 orders). */
  discount?: OrderDiscount | null;
  shippingAddress?: {
    fullName?: string;
    phone?: string;
    address?: string;
    postalCode?: string;
  };
  /** Shipping fulfillment metadata (Session 57 â€” additive). */
  shipping?: OrderShipping;
  payment: {
    status: OrderPaymentStatus;
    method?: string;
    refId?: string;
    paidAt?: string | null;
  };
  refund?: {
    reason?: string;
    refundedAt?: string;
    refundedBy?: string;
  };
  status: OrderStatusV2;
  statusHistory?: Array<{
    status: string;
    at: string;
    note?: string;
    /** Who performed the transition (Session 46: "customer" for self-cancel). */
    actor?: string;
  }>;
  createdAt: string;
  updatedAt: string;
}

/**
 * POST /api/orders/[id]/cancel â€” customer self-service cancellation (Session 46).
 * Only cancellable while the order is awaiting payment
 * (status `pending_payment` + `payment.status` `pending`).
 */
export interface CancelOrderResponse {
  orderId: string;
  status: "cancelled";
  cancelled: boolean;
}

export interface AdminUser {
  _id: string;
  name: string;
  phone: string;
  role: UserRole;
  isActive: boolean;
  address?: string;
  supplier?: string | null;
  createdAt: string;
  updatedAt: string;
}

// ============================================================
// Supplier Application Types (Session 67)
// ============================================================

export type SupplierApplicationStatus = "pending" | "approved" | "rejected";

/** The applicant's own application (GET /api/supplier-applications/me). */
export interface SupplierApplication {
  _id: string;
  status: SupplierApplicationStatus;
  businessName: string;
  description?: string;
  contactPhone?: string;
  adminNote?: string;
  decidedAt?: string | null;
  createdAt: string;
}

/** Admin queue row (GET /api/admin/supplier-applications). */
export interface AdminSupplierApplication extends SupplierApplication {
  user: {
    _id: string;
    name: string;
    phone: string;
    isActive: boolean;
    role: UserRole;
  } | null;
}

// ============================================================
// Customer Support Conversations (Session 68)
// ============================================================

export type ConversationStatus = "open" | "pending" | "resolved" | "closed";
export type ConversationCategory =
  | "general"
  | "order"
  | "delivery"
  | "product"
  | "refund";
export type ConversationSenderRole = "customer" | "admin" | "supplier";

/** One embedded message in a conversation thread. */
export interface ConversationMessage {
  _id: string;
  sender: { _id: string; name: string } | string;
  /** Server-derived role of the author â€” never trusted from the client. */
  senderRole: ConversationSenderRole;
  text: string;
  createdAt: string;
}

/**
 * A customer-support conversation (one per customer Ã— SupplierOrder).
 * Shared list shape across the customer/admin/supplier surfaces; `messages`
 * is present only on detail responses.
 *
 * NOTE (Session 68 hardening): `customer`/`order`/`supplier` are populated
 * relations â€” Mongoose populate() sets them to `null` at RUNTIME when the
 * referenced document was deleted (e.g. a conversation whose supplier was
 * removed). Consumers must use null-safe access (see
 * src/lib/conversation-relations.ts), never the `typeof x === "object"`
 * idiom (`typeof null === "object"`).
 */
export interface CustomerConversation {
  _id: string;
  customer: { _id: string; name: string; phone: string } | string | null;
  order: { _id: string; totalAmount?: number; status?: string } | string | null;
  supplierOrder: string;
  supplier: { _id: string; businessName: string } | string | null;
  product?: { _id: string; name: string } | string | null;
  category: ConversationCategory;
  subject: string;
  status: ConversationStatus;
  /** Staff replied since the customer last read (flipped on customer detail GET). */
  customerUnread: boolean;
  /** Customer replied since staff last read (staff = admin âˆª the conversation's supplier). */
  staffUnread: boolean;
  lastMessageAt: string | null;
  lastMessagePreview: string;
  lastMessageFrom: ConversationSenderRole | "";
  resolvedBy?: string | null;
  resolvedAt?: string | null;
  closedBy?: string | null;
  closedAt?: string | null;
  messages?: ConversationMessage[];
  createdAt: string;
  updatedAt: string;
}

/** GET /api/conversations/eligible-orders â€” the customer's purchased orders. */
export interface EligibleConversationOrder {
  orderId: string;
  orderShortId: string;
  totalAmount: number;
  createdAt: string;
  suppliers: Array<{
    supplierOrderId: string;
    supplierId: string;
    businessName: string;
    amountOwed: number;
    status: string;
  }>;
}

// ============================================================
// Supplier-specific Types
// ============================================================

/**
 * Admin supplier-management row (Session 66) â€” GET /api/admin/suppliers?all=true.
 * ADMIN-ONLY shape: includes wallet/contact figures + the linked user. These
 * fields must NEVER appear on the PUBLIC supplier endpoints (see PublicSupplier).
 * `user` is null only when the User ref was deleted (Mongoose populate â†’ null).
 */
export interface AdminSupplier {
  _id: string;
  businessName: string;
  logo?: string;
  description?: string;
  contactPhone?: string;
  balance: number;
  pendingReserve: number;
  isActive: boolean;
  createdAt: string;
  updatedAt?: string;
  user: {
    _id: string;
    name: string;
    phone: string;
    isActive: boolean;
    role: UserRole;
  } | null;
}

// --- Supplier Storefront (Session 42) ---

/**
 * Public supplier storefront profile (GET /api/suppliers).
 * STRICT projection whitelist â€” NEVER includes user, contactPhone,
 * bankAccount, telegramChatId, balance or pendingReserve.
 */
export interface PublicSupplier {
  _id: string;
  businessName: string;
  logo: string;
  description: string;
  /** Count of this supplier's ACTIVE + in-stock products (storefront rules). */
  productCount: number;
}

export interface SupplierStat {
  totalProducts: number;
  totalOrders: number;
  pendingOrders: number;
  balance: number;
  totalEarnings: number;
  lowStock: number;
}

export type SupplierProduct = AdminProduct;

export interface SupplierInfo {
  _id: string;
  businessName: string;
  contactPhone: string;
  balance: number;
  bankAccount: {
    cardNumber: string;
    iban: string;
    ownerName: string;
  };
}

export type SupplierOrderItemStatus = "pending" | "confirmed" | "rejected" | "shipped" | "delivered";

export interface SupplierOrderItem {
  product: string;
  variantId?: string | null;
  sku?: string;
  variantLabel?: string;
  image?: string;
  name: string;
  supplierPrice: number;
  quantity: number;
}

export interface SupplierOrder {
  _id: string;
  order: {
    _id: string;
    createdAt: string;
    customer: { name: string; phone: string } | null;
    payment?: { status: string };
    shippingAddress?: {
      fullName?: string;
      phone?: string;
      address?: string;
      postalCode?: string;
    };
  } | null;
  supplier: string;
  items: SupplierOrderItem[];
  amountOwed: number;
  status: SupplierOrderItemStatus;
  confirmedAt?: string | null;
  shippedAt?: string | null;
  deliveredAt?: string | null;
  isPaidOut: boolean;
  createdAt: string;
  updatedAt: string;
}

// --- Session 82 Phase D â€” inventory ledger views ---
export type InventoryMovementType =
  | "opening_balance"
  | "receipt"
  | "sale"
  | "return_restock"
  | "cancellation_restock"
  | "purchase_return"
  | "adjustment"
  // RESERVED in the model enum (no code path produces it today) â€” kept in
  // sync with the model so legacy rows stay type-safe.
  | "sourcing_change";

export interface InventoryMovementView {
  _id: string;
  product: { _id: string; name: string; slug: string } | string;
  variantId?: string | null;
  type: InventoryMovementType;
  /** Signed quantity (+receipt / âˆ’sale). */
  quantity: number;
  unitCost: number;
  totalCost: number;
  sourceRef: string;
  description: string;
  createdBy?: { _id: string; name: string } | string | null;
  createdAt: string;
}

export interface InventoryLayerRow {
  productId: string;
  productName: string;
  slug: string;
  variantId: string | null;
  variantSku: string;
  variantLabel: string;
  qty: number;
  remaining: number;
  unitCost: number;
  value: number;
  acquiredAt: string;
  source: "opening" | "receipt" | "adjustment";
  ref: string;
}

export interface InventoryAdjustmentResponse {
  idempotent: boolean;
  movement: InventoryMovementView;
  product: { _id: string; stock: number };
}

// ============================================================
// Wallet Types
// ============================================================

export type TransactionType = "payout" | "adjustment" | "order_credit";

export type PayoutStatus = "pending" | "approved" | "rejected";

export interface WalletTransaction {
  _id: string;
  supplier: string;
  type: TransactionType;
  amount: number;
  relatedOrder?: string | null;
  note: string;
  balanceAfter: number;
  status?: PayoutStatus;
  reviewedAt?: string | null;
  rejectionReason?: string;
  createdAt: string;
}

export interface WalletInfo {
  balance: number;
  /** Ù…ÙˆØ¬ÙˆØ¯ÛŒ Ú©Ù„ Ù…Ù†Ù‡Ø§ÛŒ Ø±Ø²Ø±Ùˆ Ø¯Ø±Ø®ÙˆØ§Ø³Øªâ€ŒÙ‡Ø§ÛŒ Ø¯Ø± Ø§Ù†ØªØ¸Ø§Ø± ØªØ£ÛŒÛŒØ¯ */
  availableBalance: number;
  /** Ù…Ø¨Ù„Øº Ø±Ø²Ø±Ùˆ Ø´Ø¯Ù‡ Ø¨Ø±Ø§ÛŒ Ø¯Ø±Ø®ÙˆØ§Ø³Øªâ€ŒÙ‡Ø§ÛŒ ØªØ³ÙˆÛŒÙ‡ Ø¯Ø± Ø§Ù†ØªØ¸Ø§Ø± ØªØ£ÛŒÛŒØ¯ */
  pendingReserve: number;
  totalEarnings: number;
  totalPaidOut: number;
  pendingPayouts: number;
  bankAccount: {
    cardNumber: string;
    iban: string;
    ownerName: string;
  };
  businessName: string;
  contactPhone: string;
  recentTransactions: WalletTransaction[];
}

/** Admin payout queue item (GET /api/admin/payouts) */
export interface AdminPayout {
  _id: string;
  supplier: {
    _id: string;
    businessName: string;
    balance: number;
    pendingReserve: number;
    bankAccount?: {
      cardNumber?: string;
      iban?: string;
      ownerName?: string;
    };
    user?: { _id: string; name: string; phone: string };
  };
  type: TransactionType;
  amount: number;
  note: string;
  balanceAfter: number;
  status: PayoutStatus;
  reviewedAt?: string | null;
  rejectionReason?: string;
  createdAt: string;
  updatedAt: string;
}

// ============================================================
// Notifications (Session 36)
// ============================================================

export type NotificationCategory =
  | "order"
  | "payment"
  | "payout"
  | "system"
  | "support";

/** A single inbox item as returned by GET /api/notifications */
export interface NotificationItem {
  _id: string;
  type: string;
  category: NotificationCategory;
  message: string;
  relatedOrder?: string | null;
  link?: string;
  isRead: boolean;
  readAt?: string | null;
  sentToTelegram: boolean;
  createdAt: string;
  updatedAt: string;
}

/** GET /api/notifications â€” paginated inbox + unread badge count */
export interface NotificationsResponse extends PaginatedResponse<NotificationItem> {
  unreadCount: number;
}

/** GET /api/notifications/unread-count */
export interface UnreadCountResponse {
  count: number;
}

/**
 * SSE push event (Session 40) â€” delivered to /api/notifications/stream
 * subscribers immediately after a Notification document is committed.
 * The DB write stays the source of truth; this is a delivery hint that lets
 * the client invalidate its React Query cache for instant UI updates.
 */
export interface NotificationStreamEvent {
  id: string;
  type: string;
  category: NotificationCategory;
  message: string;
  link?: string;
  relatedOrder?: string | null;
  isRead: boolean;
  createdAt: string;
}

// ============================================================
// Homepage CMS (Session 53)
// ============================================================

/** Grouped presentation settings stored on a HomepageSection (Tier 1). */
export interface HomepagePresentation {
  appearance: {
    themeColor: string;
    background: string;
    spacing: string;
    borderRadius: string;
  };
  behavior: {
    autoplay: boolean;
    autoplayInterval: number;
    showArrows: boolean;
    showDots: boolean;
    countdownEnabled: boolean;
    countdownTarget: "end_of_day" | "fixed" | "off";
    countdownEndsAt: string | null;
    maxItems: number;
    layoutVariant: "grid" | "carousel" | "stacked" | "split";
  };
}

/** Admin section row (GET /api/admin/homepage/sections). */
export interface AdminHomepageSection {
  _id: string;
  slug: string;
  component: string;
  title: string;
  subtitle: string;
  enabled: boolean;
  sortOrder: number;
  presentation: HomepagePresentation;
  createdAt: string;
  updatedAt: string;
}

/** Public content row (strict projection). */
export interface PublicHomepageContent {
  _id: string;
  title: string;
  subtitle: string;
  tagline?: string;
  description?: string;
  ctaLabel: string;
  ctaHref: string;
  imageDesktop: string;
  imageMobile: string;
  themeColor: string;
  icon?: string;
}

/** Public section (GET /api/homepage). */
export interface PublicHomepageSection {
  slug: string;
  component: string;
  title: string;
  subtitle: string;
  presentation: HomepagePresentation;
  content: PublicHomepageContent[];
}

/** GET /api/homepage response. */
export interface PublicHomepageComposition {
  sections: PublicHomepageSection[];
}

/** Props every storefront section renderer receives (registry). */
export interface HomepageSectionRendererProps {
  section: PublicHomepageSection;
}

// ============================================================
// Bulk Product CSV Import/Export (Session 51)
// ============================================================

export type ProductImportRowStatus = "created" | "skipped" | "failed";

/** Per-row result of a product CSV import. */
export interface ProductImportRowResult {
  /** 1-based row number in the CSV (header excluded). */
  rowNumber: number;
  name?: string;
  status: ProductImportRowStatus;
  /** Persian reason (only for skipped/failed rows). */
  reason?: string;
}

/** POST /api/admin/products/import and /api/supplier/products/import response. */
export interface ProductImportReport {
  total: number;
  created: number;
  skipped: number;
  failed: number;
  results: ProductImportRowResult[];
}

// ---------------------------------------------------------------------------
// Admin Reports (Session 81) â€” accounting-aware reporting subsystem
// ---------------------------------------------------------------------------

/** Date-range presets understood by the reports API (custom = explicit from/to). */
export type ReportPreset =
  | "today"
  | "yesterday"
  | "week"
  | "month"
  | "lastMonth"
  | "year"
  | "custom";

/** Validated filter inputs for every report endpoint (server-parsed, whitelisted). */
export interface ReportFilters {
  preset: ReportPreset | null;
  /** YYYY-MM-DD (UTC day start) â€” inclusive. */
  from: string | null;
  /** YYYY-MM-DD (UTC day start) â€” inclusive. */
  to: string | null;
  productId?: string;
  categoryId?: string;
  customerId?: string;
  orderStatus?: string;
  /** Purchase status (draft/ordered/â€¦/cancelled) â€” only for the purchases report. */
  purchaseStatus?: string;
  /** Expense status (paid/pending/void) â€” only for the expenses report (Session 82 Phase E). */
  expenseStatus?: string;
  /** Expense category enum â€” only for the expenses report (Session 82 Phase E). */
  expenseCategory?: string;
  /** Profitability trend grouping requested by the report UI. */
  trendGroup?: "day" | "week" | "month";
  paymentStatus?: string;
  paymentMethod?: string;
  coupon?: string;
  q?: string;
  page: number;
  limit: number;
}

/** KPI summary shared by the dashboard, P&L and per-report summary sheets. */
export interface ReportSummary {
  from: string;
  to: string;
  preset: ReportPreset | null;
  orders: number;
  unitsSold: number;
  grossSales: number;
  productDiscount: number;
  couponDiscount: number;
  netSales: number;
  cogs: number;
  grossProfit: number;
  grossMargin: number | null;
  refundedOrders: number;
  refunds: number;
  /** COGS reversed by refunds ISSUED in the window (fifoUnitCost ?? supplierPrice snapshot basis). */
  refundsCogs: number;
  paidAmount: number;
  pendingAmount: number;
  outstandingAmount: number;
  avgOrderValue: number;
  inventoryValue: number;
  inventoryCost: number;
}

/** Generic envelope returned by GET /api/admin/reports/[report]. */
export interface ReportEnvelope<T> {
  report: string;
  filters: ReportFilters;
  summary: ReportSummary;
  rows: T[];
  total: number;
  totals: Record<string, number>;
  page: number;
  limit: number;
  truncated: boolean;
  generatedAt: string;
}

/** Product-level sales line (aggregated from immutable order-item snapshots). */
export interface SalesReportRow {
  productId: string;
  name: string;
  sku: string;
  category: string;
  quantity: number;
  /** Weighted average net unit price (Î£ net / Î£ qty) â€” historical, per order line. */
  avgUnitPrice: number;
  grossSales: number;
  productDiscount: number;
  couponDiscount: number;
  netSales: number;
  cogs: number;
  returnedQuantity: number;
  returnedAmount: number;
  /** COGS of the returned units (historical snapshot basis) â€” sales-window operational column. */
  returnedCogs: number;
  netQuantity: number;
  netSalesAfterReturns: number;
  firstSaleAt: string | null;
  lastSaleAt: string | null;
}

export interface OrdersReportRow {
  _id: string;
  orderNo: string;
  createdAt: string;
  customer: { name: string; phone: string } | null;
  status: string;
  paymentStatus: string;
  paymentMethod: string;
  itemsCount: number;
  grossAmount: number;
  productDiscount: number;
  couponDiscount: number;
  netAmount: number;
  paidAmount: number;
  refundedAmount: number;
  outstandingAmount: number;
}

export interface PaymentsReportRow {
  _id: string;
  orderNo: string;
  createdAt: string;
  paidAt: string | null;
  customer: { name: string; phone: string } | null;
  method: string;
  status: string;
  refId: string;
  authority: string;
  amount: number;
  paidAmount: number;
  refundedAmount: number;
  outstandingAmount: number;
}

export interface RefundsReportRow {
  _id: string;
  orderNo: string;
  createdAt: string;
  refundedAt: string | null;
  customer: { name: string; phone: string } | null;
  products: string;
  refundAmount: number;
  reason: string;
  refundedBy: string;
  paymentRefId: string;
}

export interface CouponReportRow {
  code: string;
  type: string;
  value: number;
  isActive: boolean;
  usedCount: number;
  uses: number;
  orders: number;
  grossSales: number;
  totalDiscount: number;
  netSales: number;
  avgOrderValue: number;
  firstUseAt: string | null;
  lastUseAt: string | null;
  endsAt: string | null;
}

export interface CustomerSalesRow {
  customerId: string;
  name: string;
  phone: string;
  orders: number;
  units: number;
  grossSales: number;
  discounts: number;
  netSales: number;
  refunds: number;
  netRevenue: number;
  avgOrderValue: number;
  firstOrderAt: string | null;
  lastOrderAt: string | null;
}

export interface InventoryReportRow {
  productId: string;
  sku: string;
  name: string;
  category: string;
  currentStock: number;
  salesQuantity: number;
  returnedQuantity: number;
  openingStock: number;
  unitCost: number;
  inventoryValue: number;
  retailValue: number;
  stockStatus: "in_stock" | "low_stock" | "out_of_stock";
  movement: "fast" | "slow" | "no_movement";
  lastSaleAt: string | null;
}

/** One line of the P&L statement (label â†’ amount â†’ %). */
export interface PnlStatementRow {
  key: string;
  label: string;
  amount: number | null;
  /** % of gross sales (top section) or % of net sales (COGS/profit section). */
  percent: number | null;
  /** true when the metric cannot be computed from stored data. */
  unavailable?: boolean;
}

export interface PnlPeriod {
  summary: ReportSummary;
  rows: PnlStatementRow[];
}

export interface ProfitLossReport {
  current: PnlPeriod;
  previous: PnlPeriod | null;
  /** Same-window-vs-previous-window % change for the headline metrics. */
  change: {
    netSales: number | null;
    grossProfit: number | null;
    /** Net profit change (Session 82 Phase E â€” requires the expense ledger). */
    netProfit: number | null;
    orders: number | null;
  };
}

export interface DashboardReport {
  summary: ReportSummary;
  byDay: Array<{ date: string; orders: number; netSales: number }>;
  topProducts: Array<{ name: string; quantity: number; netSales: number }>;
  ordersByStatus: Array<{ status: string; label: string; count: number; amount: number }>;
  paymentsSplit: Array<{ status: string; label: string; count: number; amount: number }>;
  pnl: ProfitLossReport;
  reportLinks: Array<{ report: string; title: string }>;
}

// ============================================================
// Admin Accounting (Session 82 Phase A) â€” cutover + opening inventory
// ============================================================

/** Store-level accounting configuration (singleton doc `accounting`). */
export interface AccountingConfig {
  cutoverDate: string | null;
  valuationMethod: "fifo";
  inventoryInitialized: boolean;
  initializedAt: string | null;
  initializedBy: string | null;
}

/** One FIFO cost layer as returned to the admin UI. */
export interface InventoryCostLayerView {
  qty: number;
  remaining: number;
  unitCost: number;
  acquiredAt: string;
  source: "opening" | "receipt" | "adjustment";
  ref: string;
}

/** A product (or variant) offered for opening-balance initialization. */
export interface OpeningBalanceCandidate {
  productId: string;
  variantId?: string;
  name: string;
  variantLabel?: string;
  stock: number;
  /** Current supplierPrice shown only as a suggested default â€” never silently accepted. */
  suggestedCost: number;
  sourcing: "consignment" | "purchased";
}

/** Payload row for POST /api/admin/accounting/initialize. */
export interface OpeningBalanceItemInput {
  productId: string;
  variantId?: string;
  /** REQUIRED when stock > 0 â€” the admin-confirmed opening unit cost. */
  openingCost?: number;
  /** Optional per-product opening date (defaults to the cutover date). */
  openingDate?: string;
}

/** Response of POST /api/admin/accounting/initialize. */
export interface InitializeAccountingResponse {
  initialized: boolean;
  cutoverDate: string;
  productsInitialized: number;
  layersCreated: number;
  totalValue: number;
  skipped: Array<{ productId: string; reason: string }>;
}

// ============================================================
// Admin Purchases (Session 82 Phase B) â€” procurement
// ============================================================

export type PurchaseStatus =
  | "draft"
  | "ordered"
  | "partially_received"
  | "received"
  | "cancelled";

export type PurchasePaymentStatus = "unpaid" | "partial" | "paid";

export interface PurchaseItemInput {
  product: string;
  variantId?: string;
  quantity: number;
  unitCost: number;
}

/** One received-quantity line of a purchase item (as stored). */
export interface PurchaseItemView {
  id: string;
  product: string;
  variantId: string | null;
  name: string;
  variantLabel: string;
  quantity: number;
  receivedQuantity: number;
  outstanding: number;
  unitCost: number;
  lineTotal: number;
}

export interface PurchaseOrderView {
  id: string;
  number: string;
  supplier: string;
  supplierName?: string;
  purchaseDate: string;
  reference: string;
  notes: string;
  status: PurchaseStatus;
  subtotal: number;
  discount: number;
  additionalCosts: number;
  total: number;
  paymentStatus: PurchasePaymentStatus;
  amountPaid: number;
  amountOutstanding: number;
  items: PurchaseItemView[];
  totalOrdered: number;
  totalReceived: number;
  totalOutstanding: number;
  receipts: Array<{
    key: string;
    items: Array<{ itemId: string; quantity: number }>;
    receivedAt: string;
    receivedBy: string | null;
  }>;
  cancelledAt: string | null;
  cancellationReason: string;
  createdAt: string;
}

/** Row of the purchases report (Session 82 Phase B). */
/** Expense-ledger line (Session 82 Phase E) â€” amounts are exactly what the admin recorded. */
export interface ExpenseReportRow {
  _id: string;
  expenseDate: string;
  category: string;
  categoryLabel: string;
  description: string;
  amount: number;
  paymentMethod: string;
  paymentMethodLabel: string;
  reference: string;
  payee: string;
  status: string;
  statusLabel: string;
  createdByName: string;
  voidedAt: string | null;
  voidedByName: string;
  voidReason: string;
}

export interface PurchasesReportRow {
  purchaseId: string;
  number: string;
  supplierName: string;
  purchaseDate: string;
  status: string;
  paymentStatus: string;
  totalOrdered: number;
  totalReceived: number;
  totalOutstanding: number;
  subtotal: number;
  discount: number;
  additionalCosts: number;
  total: number;
  amountPaid: number;
  amountOutstanding: number;
}

export interface PurchasesReport {
  rows: PurchasesReportRow[];
  summary: ReportSummary;
  page: number;
  totalPages: number;
  total: number;
}

// ============================================================
// Admin Business-SMS Management (Session 90 Phase 1)
// ============================================================

export type SmsMessageType =
  | "order_confirmation"
  | "shipping_update"
  | "tracking_code"
  | "delivery_followup"
  | "custom";

/** Admin template row (GET /api/admin/sms/templates). */
export interface AdminSmsTemplate {
  _id: string;
  name: string;
  type: SmsMessageType;
  /** SMS.ir pattern id (may be empty while the system runs mock-first). */
  providerTemplateId: string;
  /** Provider-side review status of the linked SMS.ir template. */
  providerStatus: "not_submitted" | "pending" | "approved" | "rejected" | "not_found";
  /** Timestamp of the last successful provider verification. */
  providerVerifiedAt: string | null;
  /** Timestamp of the last successful provider check. */
  providerLastCheckedAt: string | null;
  /** Description of the last provider check failure (network / timeout / malformed / 5xx). */
  providerLastCheckError: string;
  /** Provider rejection reason when providerStatus === "rejected". */
  providerRejectionReason: string;
  /** Server-derived from body placeholders â€” never client-declared. */
  variables: string[];
  body: string;
  isActive: boolean;
  createdBy: { _id: string; name: string } | null;
  updatedBy: { _id: string; name: string } | null;
  createdAt: string;
  updatedAt: string;
}

/** One send-attempt row (GET /api/admin/sms/logs). */
export interface AdminSmsLog {
  _id: string;
  recipient: string;
  user: { _id: string; name: string } | null;
  order: string | null;
  template: string | null;
  /** Snapshot of the template name at send time (survives deletion). */
  templateName: string;
  messageType: SmsMessageType;
  provider: "mock" | "smsir" | "none";
  providerMessageId: string;
  status: "sent" | "failed";
  error: string;
  errorMessage: string;
  message: string;
  sentAt: string | null;
  createdBy: { _id: string; name: string } | null;
  createdAt: string;
}

/** GET /api/admin/sms/logs â€” paginated envelope. */
export interface AdminSmsLogsResponse extends PaginatedResponse<AdminSmsLog> {}

/** POST /api/admin/sms/send â€” success payload. */
export interface SmsSendResponse {
  message: string;
  provider: "mock" | "smsir";
  messageId: string;
}

// ============================================================
// SMS.ir Provider Monitoring (Phase 1 â€” read-only)
// ============================================================

/** One provider probe state (health check result). */
export interface AdminSmsStatusProbe {
  state: "unknown" | "ok" | "configured_but_unreachable" | "failed";
  messageFa: string;
}

/** GET /api/admin/sms/status â€” sanitized provider status payload.
 *  Never contains the API key, raw provider bodies, or fabricated values. */
export interface AdminSmsProviderStatus {
  checkedAt: string;
  ok: boolean;
  config: {
    apiKeyConfigured: boolean;
    otpTemplateConfigured: boolean;
    businessSwitchOn: boolean;
    senderLineConfigured: boolean;
    senderLine: string | null;
  };
  credit: {
    value: number | null;
    lastSyncAt: string | null;
    probeState: AdminSmsStatusProbe["state"];
    probeMessageFa: string;
  };
  lines: {
    providerLines: string[];
    lastSyncAt: string | null;
    probeState: AdminSmsStatusProbe["state"];
    probeMessageFa: string;
  };
  senderMismatch: {
    detected: boolean;
    reason: "not_confirmed_by_provider" | "provider_rejects_line" | "missing_provider_lines" | null;
    messageFa: string;
  };
  lastError: {
    kind: string;
    messageFa: string;
    at: string | null;
  } | null;
  lastSyncAt: string | null;
  lastSyncOk: boolean | null;
  capabilities: {
    otpVerify: { available: boolean; configured: boolean; planRestricted: boolean };
    deliveryReports: { available: boolean; pullOnly: boolean };
    textBulk: { available: boolean; reason: string; messageFa: string };
    scheduledSending: { available: boolean; reason: string };
    contacts: { available: boolean; reason: string };
    webhooks: { available: boolean; reason: string };
  };
}



/** A single template parameter as returned by SMS.ir. */
export interface SmsIrTemplateParameter {
  name: string;
  description: string | null;
}

/** A single SMS.ir template as returned by /v1/templates or /v1/templates/:id. */
export interface SmsIrTemplate {
  id: number;
  title: string;
  templateText: string;
  type: number; // 1=OTP, 2=Notification, 3=Order Status, 100=Other
  parameters: SmsIrTemplateParameter[];
  status: number; // 1=pending, 2=approved, 3=rejected
  rejectionReason: string | null;
  creationDateTime: number | null; // UnixTime (UTC)
}

/** SMS.ir template review status as mapped from the provider. */
export type SmsIrTemplateStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "not_found"
  | "unknown"
  | "not_submitted";
