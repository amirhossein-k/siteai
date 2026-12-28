import { z } from "zod";
import type { FragranceFields } from "@/types";

const GENDER_VALUES = ["men", "women", "unisex"] as const;
const PERFUME_TYPE_VALUES = ["parfum", "edp", "edt", "edc", "cologne", "body_spray"] as const;
const FRAGRANCE_FAMILY_VALUES = ["woody", "floral", "fresh", "oriental", "aromatic", "fougere", "chypre", "gourmand"] as const;
const LONGEVITY_VALUES = ["weak", "moderate", "long", "very_long"] as const;
const SILLAGE_VALUES = ["intimate", "moderate", "strong", "enormous"] as const;
const SEASON_VALUES = ["spring", "summer", "autumn", "winter"] as const;
const OCCASION_VALUES = ["daily", "evening", "formal", "party", "office", "romantic"] as const;
const AUTHENTICITY_TYPE_VALUES = ["original", "tester", "decant", "sample"] as const;

// Shared by admin POST, PUT and the form. Keep omitted, null and [] distinct.
export const fragranceSchema = z.object({
  gender: z.enum(GENDER_VALUES).nullable().optional(),
  perfumeType: z.enum(PERFUME_TYPE_VALUES).nullable().optional(),
  fragranceFamily: z.enum(FRAGRANCE_FAMILY_VALUES).nullable().optional(),
  topNotes: z.array(z.string()).nullable().optional(),
  heartNotes: z.array(z.string()).nullable().optional(),
  baseNotes: z.array(z.string()).nullable().optional(),
  longevity: z.enum(LONGEVITY_VALUES).nullable().optional(),
  sillage: z.enum(SILLAGE_VALUES).nullable().optional(),
  season: z.array(z.enum(SEASON_VALUES)).nullable().optional(),
  occasion: z.array(z.enum(OCCASION_VALUES)).nullable().optional(),
  countryOfOrigin: z.string().nullable().optional(),
  releaseYear: z.number().nullable().optional(),
  barcode: z.string().nullable().optional(),
  authenticityType: z.enum(AUTHENTICITY_TYPE_VALUES).nullable().optional(),
});

export const fragranceKeys = fragranceSchema.keyof().options;

export function normalizeFragranceInput(body: Record<string, unknown>) {
  const normalized = { ...body };
  for (const key of fragranceKeys) {
    if (normalized[key] === "") delete normalized[key];
  }
  return normalized;
}

export function pickFragranceFields(product: FragranceFields) {
  const fields: FragranceFields = {};
  for (const key of fragranceKeys) {
    if (product[key] !== undefined) Object.assign(fields, { [key]: product[key] });
  }
  return fields;
}

/** Strip untouched profile values from the form payload, including legacy nulls. */
export function omitUntouchedFragrance<T extends FragranceFields>(
  data: T,
  dirty: Partial<Record<keyof FragranceFields, unknown>>
) {
  const payload = { ...data };
  for (const key of fragranceKeys) {
    if (!dirty[key]) delete payload[key];
  }
  return payload;
}
