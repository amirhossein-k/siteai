import { Types } from "mongoose";
import { getEffectivePrice, toPublicDiscount, type ProductDiscountInput } from "@/lib/product-pricing";
import { buildPriceStampLabel } from "@/lib/product-price-audit";
import { MAX_RICH_DEPTH, MAX_RICH_NODES, validateRichDescription } from "@/lib/product-description";
import { collectStoredImageUrls } from "@/lib/product-image-preservation";
import { fragranceSchema } from "@/lib/validations/fragrance";
import type { PublicProduct, PublicVariant } from "@/lib/public-products";
import type { RatingSummary, RichDescriptionNode } from "@/types";

const publicFragrance = fragranceSchema.pick({
  gender: true, perfumeType: true, fragranceFamily: true, topNotes: true,
  heartNotes: true, baseNotes: true, longevity: true, sillage: true, season: true,
  occasion: true, countryOfOrigin: true, releaseYear: true, authenticityType: true,
});

export const PUBLIC_PRODUCT_FIELDS = [
  "_id name slug description descriptionRich images price stock isActive hasVariants",
  "category supplier brand tags",
  "discount.type discount.value discount.isActive discount.startsAt discount.endsAt",
  "variants._id variants.sku variants.price variants.stock variants.isActive variants.images",
  "variants.attributes.attributeId variants.attributes.name variants.attributes.value",
  ...Object.keys(publicFragrance.shape),
].join(" ");

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function text(value: unknown) {
  return typeof value === "string" ? value : "";
}

function id(value: unknown) {
  return value instanceof Types.ObjectId ? value.toHexString() : text(value);
}

function date(value: unknown) {
  return value instanceof Date && Number.isFinite(value.getTime()) ? value.toISOString() : text(value);
}

function images(value: unknown) {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function namedReference(value: unknown) {
  if (typeof value === "string" || value instanceof Types.ObjectId) return id(value);
  const ref = record(value);
  return { _id: id(ref._id), name: text(ref.name), slug: text(ref.slug) };
}

function supplierReference(value: unknown) {
  if (value == null) return null;
  if (typeof value === "string" || value instanceof Types.ObjectId) return id(value);
  const ref = record(value);
  return { _id: id(ref._id), businessName: text(ref.businessName), logo: text(ref.logo) };
}

function publicDescription(value: unknown) {
  if (!Array.isArray(value)) return undefined;
  let count = 0;
  const copy = (nodes: unknown[], depth: number): RichDescriptionNode[] => {
    if (depth > MAX_RICH_DEPTH || count + nodes.length > MAX_RICH_NODES) throw new Error("Invalid description");
    count += nodes.length;
    return nodes.map(raw => {
      const node = record(raw);
      const result: RichDescriptionNode = {};
      for (const key of ["type", "text", "url", "target", "align", "listStyleType", "id", "color", "backgroundColor"] as const) {
        if (typeof node[key] === "string") result[key] = node[key];
      }
      for (const key of ["bold", "italic", "underline", "strikethrough", "highlight", "code"] as const) {
        if (typeof node[key] === "boolean") result[key] = node[key];
      }
      for (const key of ["indent", "listStart"] as const) {
        if (typeof node[key] === "number") result[key] = node[key];
      }
      if (Array.isArray(node.children)) result.children = copy(node.children, depth + 1);
      return result;
    });
  };
  try {
    const tree = copy(value, 0);
    // Preserve stored legacy image references under the existing display policy.
    const stored = collectStoredImageUrls({ descriptionRich: tree });
    return validateRichDescription(tree, stored).ok ? tree : undefined;
  } catch {
    return undefined;
  }
}

function publicVariant(value: unknown, discount: ProductDiscountInput, now: Date): PublicVariant {
  const row = record(value);
  const price = typeof row.price === "number" ? row.price : 0;
  return {
    _id: id(row._id), sku: text(row.sku), price,
    effectivePrice: getEffectivePrice(price, discount, now).finalPrice,
    stock: typeof row.stock === "number" ? row.stock : 0,
    isActive: row.isActive !== false, images: images(row.images),
    attributes: Array.isArray(row.attributes) ? row.attributes.map(raw => {
      const attribute = record(raw);
      return { attributeId: id(attribute.attributeId), name: text(attribute.name), value: text(attribute.value) };
    }) : [],
  };
}

// Projection reduces reads. This second boundary also handles unexpected
// fields from populated documents, legacy records and future schema additions.
export function toPublicProduct(
  value: unknown,
  rating?: RatingSummary,
  options: { detail?: boolean; now?: Date } = {}
): PublicProduct {
  const row = record(value);
  const now = options.now ?? new Date();
  const raw = record(row.discount);
  const discount: ProductDiscountInput = {
    type: raw.type === "fixed" ? "fixed" : "percent",
    value: typeof raw.value === "number" ? raw.value : 0,
    isActive: !!row.discount && raw.isActive !== false,
    startsAt: date(raw.startsAt) || null, endsAt: date(raw.endsAt) || null,
  };
  const price = typeof row.price === "number" ? row.price : 0;
  const effective = getEffectivePrice(price, discount, now);
  const fragrance = publicFragrance.safeParse(row);
  const brand = record(row.brand);
  return {
    _id: id(row._id), name: text(row.name), slug: text(row.slug),
    description: text(row.description), descriptionRich: publicDescription(row.descriptionRich),
    price, effectivePrice: effective.finalPrice, discount: toPublicDiscount(effective),
    stock: typeof row.stock === "number" ? row.stock : 0,
    isActive: row.isActive !== false, hasVariants: row.hasVariants === true,
    images: images(row.images), category: namedReference(row.category),
    supplier: supplierReference(row.supplier),
    brand: row.brand == null ? null : typeof row.brand === "string" || row.brand instanceof Types.ObjectId
      ? id(row.brand) : { _id: id(brand._id), name: text(brand.name), slug: text(brand.slug), logo: text(brand.logo) },
    tags: Array.isArray(row.tags) ? row.tags.map(tag => tag == null ? null : namedReference(tag)) : [],
    variants: Array.isArray(row.variants) ? row.variants.map(item => publicVariant(item, discount, now)) : [],
    ratingSummary: { average: rating?.average ?? 0, count: rating?.count ?? 0 },
    ...(fragrance.success ? fragrance.data : {}),
    ...(options.detail ? { priceLastUpdatedLabel: buildPriceStampLabel(row.priceLastUpdatedAt) } : {}),
  };
}
