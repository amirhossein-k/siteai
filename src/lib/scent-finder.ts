import { fragranceLabels, noteLayers } from "@/lib/fragrance-labels";
import { getEffectivePrice, type ProductDiscountInput } from "@/lib/product-pricing";
import type { FragranceFields } from "@/types";

export const scentWeights = {
  fragranceFamily: 4,
  occasion: 3,
  season: 2,
  longevity: 1,
} as const;
export type ScentKey = keyof typeof scentWeights;
export type Preferences = Partial<Record<ScentKey, string>> & { budget?: number };
export const scentKeys = Object.keys(scentWeights) as ScentKey[];
export const MAX_CANDIDATES = 4096;

export function parsePreferences(query: string): Preferences | null {
  if (query.length > 256 || /^\??&|&&|&$/.test(query)) return null;
  const preferences: Preferences = {};
  for (const [key, value] of new URLSearchParams(query)) {
    if (Object.hasOwn(preferences, key)) return null;
    if (key === "budget") {
      if (!/^[1-9][0-9]{0,11}$/.test(value)) return null;
      preferences.budget = Number(value);
    } else {
      if (!Object.hasOwn(scentWeights, key)) return null;
      const facet = key as ScentKey;
      if (!Object.hasOwn(fragranceLabels[facet], value)) return null;
      preferences[facet] = value;
    }
  }
  return preferences;
}

type Offer = {
  price: number;
  stock: number;
  isActive: boolean;
  attributes?: { name: string; value: string }[];
};
export type Candidate = Offer & FragranceFields & {
  name: string;
  slug: string;
  discount?: ProductDiscountInput;
  hasVariants?: boolean;
  variants?: Offer[];
};

export type Recommendation = {
  name: string;
  slug: string;
  price: number;
  variant: string | null;
  matches: { key: ScentKey; value: string }[];
};

function hasScentEvidence(product: Candidate) {
  const type = product.perfumeType;
  if (type && Object.hasOwn(fragranceLabels.perfumeType, type)) return true;
  if (noteLayers.some(([key]) => {
    const notes = product[key];
    return Array.isArray(notes) && notes.some(note => typeof note === "string" && note.trim());
  })) return true;
  return ([...scentKeys, "sillage"] as const).some(key => {
    const raw = product[key];
    const values = key === "season" || key === "occasion"
      ? Array.isArray(raw) ? raw : []
      : [raw];
    return values.some(value => typeof value === "string" && Object.hasOwn(fragranceLabels[key], value));
  });
}

function cheapestOffer(product: Candidate, now: Date) {
  const offers = product.hasVariants ? product.variants ?? [] : [product];
  let best: { price: number; variant: string | null } | undefined;
  for (const offer of offers) {
    if (offer.isActive !== true || !Number.isInteger(offer.stock) || offer.stock < 1) continue;
    if (!Number.isSafeInteger(offer.price) || offer.price <= 0) continue;
    const price = getEffectivePrice(offer.price, product.discount, now).finalPrice;
    if (!Number.isSafeInteger(price) || price < 0) continue;
    if (best && best.price <= price) continue;
    const variant = product.hasVariants
      ? offer.attributes?.map(({ name, value }) => `${name}: ${value}`).join("، ") || null
      : null;
    best = { price, variant };
  }
  return best;
}

export async function recommend(
  candidates: AsyncIterable<Candidate> | Iterable<Candidate>,
  preferences: Preferences,
  now = new Date(),
  signal?: AbortSignal
): Promise<Recommendation[]> {
  const requested = scentKeys.filter(key => preferences[key]);
  const best: { score: number; item: Recommendation }[] = [];
  let scanned = 0;
  for await (const product of candidates) {
    signal?.throwIfAborted();
    if (++scanned > MAX_CANDIDATES) throw new Error("Candidate limit exceeded");
    if (product.variants && product.variants.length > 200) throw new Error("Too many variants");
    if (product.isActive !== true || !Number.isInteger(product.stock) || product.stock < 1) continue;
    if (!product.slug || !hasScentEvidence(product)) continue;
    const offer = cheapestOffer(product, now);
    if (!offer || offer.price > (preferences.budget ?? Infinity)) continue;
    const matches: Recommendation["matches"] = [];
    let score = 0;
    for (const key of requested) {
      const value = preferences[key];
      if (!value) continue;
      const actual = product[key];
      const matched = key === "season" || key === "occasion"
        ? Array.isArray(actual) && actual.some(entry => entry === value)
        : actual === value;
      if (matched) {
        score += scentWeights[key];
        matches.push({ key, value });
      }
    }
    if (requested.length && score === 0) continue;
    const item = { name: product.name, slug: product.slug, price: offer.price, variant: offer.variant, matches };
    // A cursor can revisit a document during concurrent updates.
    if (best.some(entry => entry.item.slug === item.slug)) continue;
    best.push({ score, item });
    best.sort((a, b) => b.score - a.score || a.item.price - b.item.price ||
      (a.item.slug < b.item.slug ? -1 : a.item.slug > b.item.slug ? 1 : 0));
    if (best.length > 3) best.pop();
  }
  signal?.throwIfAborted();
  return best.map(({ item }) => item);
}
