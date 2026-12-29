import type { FragranceFields } from "@/types";

type Choice<T> = T extends (infer Item)[] ? Item : T;
type Labels = {
  [K in keyof FragranceFields]?: Record<Choice<NonNullable<FragranceFields[K]>> & string, string>;
};

export const fragranceLabels = {
  gender: { men: "مردانه", women: "زنانه", unisex: "مشترک" },
  perfumeType: {
    parfum: "پرفیوم", edp: "ادو پرفیوم", edt: "ادو تویلت", edc: "ادو کلن",
    cologne: "کلن", body_spray: "اسپری بدن",
  },
  fragranceFamily: {
    woody: "چوبی", floral: "گلی", fresh: "تازه", oriental: "شرقی",
    aromatic: "معطر", fougere: "فوژه", chypre: "شیپغ", gourmand: "گورماند",
  },
  longevity: { weak: "کم", moderate: "متوسط", long: "زیاد", very_long: "بسیار زیاد" },
  sillage: { intimate: "نزدیک به پوست", moderate: "متوسط", strong: "قوی", enormous: "بسیار قوی" },
  season: { spring: "بهار", summer: "تابستان", autumn: "پاییز", winter: "زمستان" },
  occasion: {
    daily: "روزمره", evening: "شب", formal: "رسمی", party: "مهمانی",
    office: "محل کار", romantic: "قرار عاشقانه",
  },
  authenticityType: { original: "اصل", tester: "تستر", decant: "دکانت", sample: "نمونه" },
} satisfies Labels;

export const noteLayers = [
  ["topNotes", "نت‌های اولیه"],
  ["heartNotes", "نت‌های میانی"],
  ["baseNotes", "نت‌های پایه"],
] as const;

export const fragranceScalars = [
  ["fragranceFamily", "خانواده بویایی"],
  ["perfumeType", "نوع و غلظت"],
  ["longevity", "ماندگاری"],
  ["sillage", "پخش بو"],
  ["authenticityType", "نوع اصالت"],
  ["gender", "مناسب برای"],
] as const;

export const fragranceGroups = [
  ["season", "فصل"],
  ["occasion", "موقعیت"],
] as const;

export const fragranceFacets = [
  ...fragranceScalars.filter(([key]) => key !== "authenticityType"),
  ...fragranceGroups,
] as const;

export type FragranceFacet = (typeof fragranceFacets)[number][0];
export type FragranceFilters = Partial<Record<FragranceFacet, string>>;

export function fragranceOptions(key: FragranceFacet): Record<string, string> {
  return fragranceLabels[key];
}

// Only known keys and exact enum values reach MongoDB. A scalar equality
// also matches a member of the season and occasion arrays.
export function parseFragranceFilters(params: URLSearchParams): FragranceFilters | null {
  const filters: FragranceFilters = {};
  const seen = new Set<string>();
  for (const [key, value] of params) {
    const facet = fragranceFacets.find(([name]) => name === key);
    if (!facet) continue;
    if (seen.has(key)) return null;
    seen.add(key);
    if (!value) continue;
    if (!Object.hasOwn(fragranceOptions(facet[0]), value)) return null;
    filters[facet[0]] = value;
  }
  return filters;
}
