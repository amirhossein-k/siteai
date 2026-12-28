import { z } from "zod";
import { fragranceSchema } from "./fragrance";
import { SLUG_PATTERN } from "@/lib/product-slug";
import { isPublicAssetUrl } from "@/lib/upload-purpose";

/**
 * Product variant validation schema (client-side form validation)
 * Server-side validation in src/lib/product-variants.ts is authoritative.
 */
export const productVariantSchema = z.object({
  sku: z
    .string()
    .min(1, "SKU الزامی است")
    .max(64, "SKU حداکثر ۶۴ کاراکتر"),
  attributes: z
    .array(
      z.object({
        attributeId: z.string().min(1, "ویژگی الزامی است"),
        name: z.string().min(1),
        value: z.string().min(1, "مقدار ویژگی الزامی است"),
      })
    )
    .min(1, "حداقل یک ویژگی لازم است"),
  price: z.coerce
    .number()
    .min(0, "قیمت نمی‌تواند منفی باشد")
    .positive("قیمت باید بیشتر از صفر باشد"),
  supplierPrice: z.coerce
    .number()
    .min(0, "قیمت تأمین نمی‌تواند منفی باشد")
    .positive("قیمت تأمین باید بیشتر از صفر باشد"),
  stock: z.coerce
    .number()
    .int("موجودی باید عدد صحیح باشد")
    .min(0, "موجودی نمی‌تواند منفی باشد"),
  images: z
    .array(z.string())
    .default([])
    .refine((urls) => urls.every((url) => isPublicAssetUrl(url)), {
      message:
        "هر تصویر باید در فضای عمومی مجاز (public/images یا public/cms) باشد",
    }),
  isActive: z.boolean().default(true),
});

export const MAX_VARIANTS = 200;

/**
 * Product form base schema (before superRefine, so .omit() works on it)
 */
const productBaseSchema = z.object({
  name: z
    .string()
    .min(1, "نام محصول الزامی است")
    .max(200, "نام محصول حداکثر ۲۰۰ کاراکتر"),
  // Empty is ALLOWED client-side: when the slug field was left untouched the
  // form auto-generates it from the name (handleNameChange → slugify) and the
  // SERVER re-generates/conflicts-checks (Session 70 autoSlug contract).
  // A non-empty value must still match the pattern (manual slugs are
  // authoritative server-side; uppercase Latin is rejected because the model
  // stores `lowercase: true` → URL mismatch → 404).
  slug: z
    .string()
    .trim()
    .max(200, "اسلاگ حداکثر ۲۰۰ کاراکتر")
    // Session 70 — SEO-first Unicode slugs: Persian/Arabic letters, lowercase
    // Latin and digits are allowed («هدفون-بیسیم-بلوتوثی»). Uppercase Latin is
    // rejected (the model stores `lowercase: true` → URL mismatch → 404).
    .refine((v) => v === "" || SLUG_PATTERN.test(v), {
      message: "اسلاگ فقط شامل حروف فارسی، حروف لاتین کوچک، اعداد و خط تیره است",
    }),
  description: z
    .string()
    .max(2000, "توضیحات حداکثر ۲۰۰۰ کاراکتر")
    .optional()
    .or(z.literal("")),
  // Session 69 — rich description (Slate JSON). Shape-agnostic on the client:
  // the SERVER-side allowlist (src/lib/product-description.ts) is authoritative.
  // Optional so legacy plain-text products round-trip untouched.
  descriptionRich: z.unknown().optional(),
  brand: z.string().optional().or(z.literal("")),
  category: z.string().min(1, "دسته‌بندی الزامی است"),
  supplier: z.string().min(1, "فروشنده الزامی است"),
  price: z.coerce
    .number()
    .min(0, "قیمت نمی‌تواند منفی باشد")
    .positive("قیمت باید بیشتر از صفر باشد"),
  supplierPrice: z.coerce
    .number()
    .min(0, "قیمت تأمین نمی‌تواند منفی باشد")
    .positive("قیمت تأمین باید بیشتر از صفر باشد"),
  stock: z.coerce
    .number()
    .int("موجودی باید عدد صحیح باشد")
    .min(0, "موجودی نمی‌تواند منفی باشد"),
  isActive: z.boolean(),
});

/**
 * Shared refine: rejects variant counts above the sane maximum.
 * (The full variant-list validation lives server-side in product-variants.ts.)
 */
function refineVariants(data: unknown, ctx: z.RefinementCtx) {
  const variants = (data as { variants?: unknown[] }).variants || [];
  if (variants.length > 0 && variants.length > MAX_VARIANTS) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["variants"],
      message: `حداکثر ${MAX_VARIANTS} تنوع مجاز است`,
    });
  }
}

/**
 * Product form validation schema
 */
export const productSchema = productBaseSchema.merge(fragranceSchema).superRefine(refineVariants);

export type ProductFormData = z.infer<typeof productSchema> & {
  images?: string[];
  tags?: string[];
  hasVariants?: boolean;
  // Mirrors VariantDraft (variant-builder) so the form draft (which may hold
  // "" while the admin is typing) round-trips through the form props without a
  // lossy cast; z.coerce + the SERVER-side prepareVariantsForSave remain
  // authoritative for numeric/business validation.
  variants?: Array<{
    key: string;
    sku: string;
    attributes: Array<{ attributeId: string; name: string; value: string }>;
    price: number | "";
    supplierPrice: number | "";
    stock: number | "";
    images?: string[];
    isActive?: boolean;
  }>;
  /** Session 70 — true when the slug was derived from the name (NOT manually
   * edited): a server-side collision then gets a deterministic -2/-3 suffix
   * instead of the manual-slug 409. */
  autoSlug?: boolean;
  /** Product discount (admin-only). Shape-agnostic on the client — the
   * SERVER-side validation (parseProductDiscount in src/lib/product-pricing.ts)
   * is authoritative; optional so legacy products round-trip untouched. */
  discount?: unknown;
};

/**
 * Supplier product form validation schema (no supplier field — auto-set server-side)
 */
export const supplierProductSchema = productBaseSchema
  .omit({ supplier: true })
  .superRefine(refineVariants);

export type SupplierProductFormData = z.infer<typeof supplierProductSchema> & {
  images?: string[];
  tags?: string[];
  hasVariants?: boolean;
  // Mirrors ProductFormData.variants (see above).
  variants?: Array<{
    key: string;
    sku: string;
    attributes: Array<{ attributeId: string; name: string; value: string }>;
    price: number | "";
    supplierPrice: number | "";
    stock: number | "";
    images?: string[];
    isActive?: boolean;
  }>;
  /** Session 70 — same autoSlug marker as the admin form. */
  autoSlug?: boolean;
};
