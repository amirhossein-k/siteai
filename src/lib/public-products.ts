import mongoose from "mongoose";
import { dbConnect } from "@/lib/dbConnect";
import Product from "@/models/Product";
import Review from "@/models/Review";
import type { PublicDiscountMetadata } from "@/lib/product-pricing";
import { PUBLIC_PRODUCT_FIELDS, toPublicProduct } from "@/lib/public-product-dto";
import type {
  RatingSummary,
  RichDescriptionNode,
  ProductVariant,
  FragranceFields,
} from "@/types";

/**
 * Public product detail loader (Session 71) — the SINGLE implementation of
 * the public product shape, shared by GET /api/products (id/slug detail path)
 * and the product page Server Component (SSR metadata + JSON-LD).
 *
 * The detail response uses the following rules:
 *   - `isActive`-only filter — the LIST path additionally requires stock > 0,
 *     the DETAIL path intentionally does not (out-of-stock pages are valid
 *     and indexable; the page renders «ناموجود»),
 *   - `soldCount` excluded (internal best-sellers counter — never public),
 *   - category/supplier/brand/tags populated with the same projections,
 *   - `ratingSummary` computed from APPROVED reviews only.
 *
 * A JSON round-trip produces exactly the shape NextResponse.json emits
 * (ObjectIds → hex strings, Dates → ISO strings) — which also makes the value
 * safe to pass as a Server-Component prop across the RSC boundary.
 */

export type PublicVariant = Omit<ProductVariant, "supplierPrice" | "stockVersion">;

export interface PublicProduct extends Omit<FragranceFields, "barcode"> {
  _id: string;
  name: string;
  slug: string;
  description: string;
  descriptionRich?: RichDescriptionNode[];
  /** Original/base price — NEVER overwritten by a discount. */
  price: number;
  /** Server-computed effective (post-discount) price — equals price when no discount is active. */
  effectivePrice: number;
  /** Active-only discount summary — null when no discount is live
   *  (future/expired/disabled config never leaks to public consumers). */
  discount: PublicDiscountMetadata | null;
  images: string[];
  category: string | { _id: string; name: string; slug?: string };
  stock: number;
  isActive: boolean;
  brand?:
    | string
    | { _id: string; name: string; slug?: string; logo?: string }
    | null;
  supplier?:
    | string
    | { _id: string; businessName: string; logo?: string }
    | null;
  tags?: Array<{ _id: string; name: string; slug: string } | string | null>;
  hasVariants?: boolean;
  variants?: PublicVariant[];
  /**
   * Session 93 — DETAIL-ONLY stamp: «آخرین تغییر تنظیمات قیمت و تخفیف: ۲۵ آبان
   * ۱۴۰۳ ساعت ۰۳:۳۰» for the product's pricing configuration, or `null` when the
   * product has no stamp at all (a LEGACY document created before the field
   * existed — there is no backfill; every product created since is stamped at
   * creation time).
   * The raw timestamp behind it (`priceLastUpdatedAt`) and the CAS token
   * (`priceVersion`) are INTERNAL — they never leave the server.
   */
  priceLastUpdatedLabel?: string | null;
  ratingSummary: RatingSummary;
}

/** Approved-reviews aggregate (average rounded to 1 decimal + count). */
export async function computeRatingSummary(
  productId: unknown
): Promise<RatingSummary> {
  const aggregate = await Review.aggregate([
    {
      $match: {
        product: new mongoose.Types.ObjectId(String(productId)),
        status: "approved",
      },
    },
    { $group: { _id: null, average: { $avg: "$rating" }, count: { $sum: 1 } } },
  ]);
  return aggregate.length > 0
    ? {
        average: Math.round(aggregate[0].average * 10) / 10,
        count: aggregate[0].count,
      }
    : { average: 0, count: 0 };
}

async function queryPublicProduct(
  filter: Record<string, unknown>
): Promise<PublicProduct | null> {
  await dbConnect();
  const product = await Product.findOne(filter)
    // Detail alone reads the price stamp to render a public label.
    .select(PUBLIC_PRODUCT_FIELDS + " priceLastUpdatedAt")
    .populate("category", "name slug")
    .populate("supplier", "_id businessName logo")
    .populate("brand", "name slug logo")
    .populate("tags", "name slug")
    .lean<{ _id: unknown }>();
  if (!product) return null;
  const rating = await computeRatingSummary(product._id);
  return toPublicProduct(product, rating, { detail: true });
}

/** Detail by slug (public product page). */
export function getPublicProductBySlug(
  slug: string
): Promise<PublicProduct | null> {
  return queryPublicProduct({ slug, isActive: true });
}

/** Detail by id — callers must guard malformed ids (CastError → 500). */
export function getPublicProductById(
  id: string
): Promise<PublicProduct | null> {
  return queryPublicProduct({ _id: id, isActive: true });
}
