/**
 * Reference scanner for the Mark-only delete contract (Phase 2L-C).
 *
 * Answers ONE question for `DELETE /api/upload`: does any of the seven known
 * collection groups (twelve reference locations) still point at the object
 * identified by `key`?
 *
 * Result is a tri-state, deliberately NOT a boolean:
 *   - "clean"      — no reference found (early-refusal gate passed)
 *   - "referenced" — an exact normalized match was found (→ 409)
 *   - "unknown"    — a query failed, a structure was ambiguous or a traversal
 *                    limit was hit (→ 409, fail closed: NO mark is recorded)
 *
 * HARD CONTRACT (Phase 2L-B §S1/S2):
 *   - A "clean" result is NEVER proof that the object is orphaned and must
 *     never authorize a physical deletion. It is UX/early-refusal only.
 *   - Comparison is exact-normalized (active pair + legacy read pair + raw
 *     key), never unsafe substring matching.
 *   - Every DB failure is "unknown" (fail closed), never "clean".
 */
import Product from "@/models/Product";
import Category from "@/models/Category";
import Supplier from "@/models/Supplier";
import Brand from "@/models/Brand";
import HomepageHeroSlide from "@/models/HomepageHeroSlide";
import HomepageCampaignBanner from "@/models/HomepageCampaignBanner";
import HomepageGiftCollection from "@/models/HomepageGiftCollection";
import { isLegacyReadPair } from "@/lib/upload-purpose";

export type ReferenceScanStatus = "clean" | "referenced" | "unknown";

export interface ReferenceScanResult {
  status: ReferenceScanStatus;
  /** Diagnostics only (logs/tests) — never sent to API clients. */
  location?: string;
}

/**
 * Optional scan tracer (Phase C-7-E) — additive, behavior-preserving.
 * Reports which model-group query backed each of the seven collection groups
 * (twelve reference locations). Default call sites (DELETE route) pass
 * nothing: behavior is byte-identical to the Phase 2L-E scanner.
 */
export interface ReferenceScanOptions {
  onCollectionScan?: (entry: {
    collection: string;
    status: "scanned" | "failed";
  }) => void;
}

type CollectionGroup =
  | "products"
  | "homepageHeroSlides"
  | "homepageCampaignBanners"
  | "homepageGiftCollections"
  | "categories"
  | "suppliers"
  | "brands";

async function scannedQuery<T>(
  collection: CollectionGroup,
  fn: () => Promise<T>,
  options: ReferenceScanOptions
): Promise<T> {
  try {
    const result = await fn();
    options.onCollectionScan?.({ collection, status: "scanned" });
    return result;
  } catch (error) {
    options.onCollectionScan?.({ collection, status: "failed" });
    throw error;
  }
}

interface ActiveStorageContext {
  origin: string;
  bucket: string;
}

/** Active origin+bucket, resolved from the same env vars the uploader uses. */
function activeStorageContext(): ActiveStorageContext | null {
  const endpoint = process.env.LIARA_ENDPOINT || "";
  const bucket = process.env.LIARA_BUCKET_NAME || "";
  if (!endpoint || !bucket) return null;
  try {
    return { origin: new URL(endpoint).origin, bucket };
  } catch {
    return null;
  }
}

type StoredValueVerdict = "match" | "ambiguous" | "none";

/**
 * Classify one stored string against the target key:
 *   - raw key equality (legacy rows may store a bare key),
 *   - active-pair URL (exact origin + bucket),
 *   - legacy read-compat pair URL (Read contract parity — fail closed),
 *   - a known-pair URL with malformed encoding is "ambiguous" (fail closed).
 */
function evaluateStoredValue(
  stored: unknown,
  key: string,
  ctx: ActiveStorageContext | null
): StoredValueVerdict {
  if (typeof stored !== "string") {
    // String-typed schema fields must hold strings; anything else is a
    // corrupted/ambiguous structure → fail closed.
    return stored === undefined || stored === null ? "none" : "ambiguous";
  }
  if (!stored) return "none";
  if (stored === key) return "match";

  let parsed: URL;
  try {
    parsed = new URL(stored);
  } catch {
    return "none"; // not a URL and not the key → not this object
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return "none";
  }

  const segments = parsed.pathname.split("/").filter(Boolean);
  if (segments.length < 2) return "none";
  const [bucket, ...rest] = segments;
  const encodedKey = rest.join("/");

  const isActivePair =
    ctx !== null && parsed.origin === ctx.origin && bucket === ctx.bucket;
  const isLegacyPair = isLegacyReadPair(parsed.hostname, bucket);
  if (!isActivePair && !isLegacyPair) return "none";

  let decoded: string;
  try {
    decoded = decodeURIComponent(encodedKey);
  } catch {
    return "ambiguous"; // known-pair URL with broken encoding → fail closed
  }
  return decoded === key ? "match" : "none";
}

/** Recursively collect every string in a JSON tree (bounded). */
function collectTreeStrings(
  node: unknown,
  out: string[],
  depth: number
): boolean {
  if (out.length > 50_000 || depth > 48) return false;
  if (typeof node === "string") {
    out.push(node);
    return true;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      if (!collectTreeStrings(item, out, depth + 1)) return false;
    }
    return true;
  }
  if (node !== null && typeof node === "object") {
    for (const value of Object.values(node as Record<string, unknown>)) {
      if (!collectTreeStrings(value, out, depth + 1)) return false;
    }
  }
  return true;
}

function stringsFromRichDescription(
  tree: unknown
): { strings: string[]; complete: boolean } {
  const strings: string[] = [];
  const complete = collectTreeStrings(tree, strings, 0);
  return { strings, complete };
}

/** Escape a literal for use inside a RegExp (never unsafe substring logic). */
function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Charset whose percent-encoding coverage IS provably complete.
 *
 * Derived from the key-producing code (NOT guessed):
 *   - safeBaseName:      [a-zA-Z0-9._-]  (upload-purpose.ts)
 *   - SAFE_RANDOM:       [A-Za-z0-9-]    (upload-purpose.ts)
 *   - dateSegments:      [0-9/]          (upload-purpose.ts)
 *   - namespace + ext:   [a-z0-9/]
 * Every standard percent-encoder (RFC 3986 unreserved + path separators)
 * leaves these raw, so the raw-key pattern matches ANY stored form.
 *
 * `isSafeStorageKey` additionally allows ~ ! $ & ' ( ) * + , ; = : @ % —
 * for those, foreign producers may percent-encode (fully, partially, or
 * not at all; e.g. ~ → %7E), which the prefilter cannot enumerate without
 * guessing → Phase 2L-E (D-1): such keys FAIL CLOSED (scan → "unknown",
 * no mark) instead of risking a false "clean".
 */
export const PROVABLY_RAW_KEY_CHARS = /^[A-Za-z0-9._/-]+$/;

/**
 * Prefilter patterns for DB-side candidate lookup: the raw key plus its
 * percent-encoded forms (upper- and lowercase hex). Candidates are ALWAYS
 * re-verified exactly in JS, so the prefilter may over-match — it must never
 * under-match for keys valid per `isSafeStorageKey` (ASCII charset only).
 */
function prefilterPattern(key: string): RegExp | null {
  const alternatives = new Set<string>([escapeRegExp(key)]);
  const encoded = encodeURIComponent(key);
  if (encoded !== key) {
    alternatives.add(escapeRegExp(encoded));
    const encodedLower = encoded.replace(
      /%[0-9A-F]{2}/g,
      (m) => m.toLowerCase()
    );
    if (encodedLower !== encoded) alternatives.add(escapeRegExp(encodedLower));
  }
  const source = [...alternatives].join("|");
  try {
    return new RegExp(source);
  } catch {
    return null; // unbuildable pattern → unknown (fail closed)
  }
}

function verdictFromGroups(
  groups: (readonly unknown[])[],
  key: string,
  ctx: ActiveStorageContext | null
): StoredValueVerdict {
  let worst: StoredValueVerdict = "none";
  for (const group of groups) {
    if (!Array.isArray(group)) {
      if (group === undefined || group === null) continue;
      return "ambiguous";
    }
    for (const value of group) {
      const verdict = evaluateStoredValue(value, key, ctx);
      if (verdict === "match") return "match";
      if (verdict === "ambiguous") worst = "ambiguous";
    }
  }
  return worst;
}

function verdictFromSingle(
  values: readonly unknown[],
  key: string,
  ctx: ActiveStorageContext | null
): StoredValueVerdict {
  let worst: StoredValueVerdict = "none";
  for (const value of values) {
    const verdict = evaluateStoredValue(value, key, ctx);
    if (verdict === "match") return "match";
    if (verdict === "ambiguous") worst = "ambiguous";
  }
  return worst;
}

/**
 * Scan all seven known collection groups (twelve reference locations) for
 * `key`. Any query error, non-string structure or traversal-limit breach yields
 * "unknown" (fail closed — the caller must NOT record a mark).
 */
export async function scanFileReferences(
  key: string,
  options: ReferenceScanOptions = {}
): Promise<ReferenceScanResult> {
  const ctx = activeStorageContext();
  const pattern = prefilterPattern(key);
  if (!pattern) return { status: "unknown", location: "prefilter" };

  // D-1 (Phase 2L-E): keys whose stored-encoding forms we cannot enumerate
  // provably must NEVER yield a false "clean" — fail closed instead.
  if (!PROVABLY_RAW_KEY_CHARS.test(key)) {
    return { status: "unknown", location: "prefilter" };
  }

  try {
    // ─── 1–3. Product.images / variants[].images / descriptionRich ───
    const products = (await scannedQuery("products", () =>
      Product.find(
      {
        $or: [
          { images: pattern },
          { "variants.images": pattern },
          { descriptionRich: { $exists: true, $ne: null } },
        ],
      },
      { images: 1, "variants.images": 1, descriptionRich: 1 }
    )
      .lean(), options)) as Array<Record<string, unknown>>;

    for (const doc of products) {
      // 1. Product.images (array of strings)
      const imagesVerdict = verdictFromGroups(
        [doc.images as readonly unknown[]],
        key,
        ctx
      );
      if (imagesVerdict === "match") {
        return { status: "referenced", location: "Product.images" };
      }
      if (imagesVerdict === "ambiguous") {
        return { status: "unknown", location: "Product.images" };
      }

      // 2. variants is an array of subdocuments, each with an images array —
      // subdocs themselves are NOT values; only their `images` arrays are.
      if (Array.isArray(doc.variants)) {
        for (const variant of doc.variants as Array<Record<string, unknown>>) {
          const verdict = verdictFromGroups(
            [variant?.images as readonly unknown[]],
            key,
            ctx
          );
          if (verdict === "match") {
            return { status: "referenced", location: "Product.variants[].images" };
          }
          if (verdict === "ambiguous") {
            return {
              status: "unknown",
              location: "Product.variants[].images",
            };
          }
        }
      } else if (doc.variants !== undefined && doc.variants !== null) {
        return { status: "unknown", location: "Product.variants" };
      }

      // 3. descriptionRich — Mixed JSON tree; DB-side regex cannot traverse
      // it, so every product with a rich description is verified in JS.
      if (doc.descriptionRich !== undefined && doc.descriptionRich !== null) {
        const { strings, complete } = stringsFromRichDescription(
          doc.descriptionRich
        );
        if (!complete) {
          return { status: "unknown", location: "Product.descriptionRich" };
        }
        for (const value of strings) {
          const verdict = evaluateStoredValue(value, key, ctx);
          if (verdict === "match") {
            return { status: "referenced", location: "Product.descriptionRich" };
          }
          if (verdict === "ambiguous") {
            return { status: "unknown", location: "Product.descriptionRich" };
          }
        }
      }
    }

    // ─── 4. CMS imageDesktop/imageMobile (hero-slide, campaign-banner, gift) ───
    const cmsModels = [
      {
        model: HomepageHeroSlide,
        collection: "homepageHeroSlides",
        locationPrefix: "HomepageHeroSlide",
      },
      {
        model: HomepageCampaignBanner,
        collection: "homepageCampaignBanners",
        locationPrefix: "HomepageCampaignBanner",
      },
      {
        model: HomepageGiftCollection,
        collection: "homepageGiftCollections",
        locationPrefix: "HomepageGiftCollection",
      },
    ] as const;
    for (const { model, collection, locationPrefix } of cmsModels) {
      const docs = (await scannedQuery(
        collection,
        () =>
          model.find(
            { $or: [{ imageDesktop: pattern }, { imageMobile: pattern }] },
            { imageDesktop: 1, imageMobile: 1 }
          ).lean(),
        options
      )) as Array<Record<string, unknown>>;
      for (const doc of docs) {
        let ambiguousLocation: string | undefined;
        for (const { prop, value } of [
          { prop: "imageDesktop", value: doc.imageDesktop },
          { prop: "imageMobile", value: doc.imageMobile },
        ] as const) {
          const location = `${locationPrefix}.${prop}`;
          const verdict = evaluateStoredValue(value, key, ctx);
          if (verdict === "match") return { status: "referenced", location };
          if (verdict === "ambiguous" && !ambiguousLocation) {
            ambiguousLocation = location;
          }
        }
        if (ambiguousLocation) {
          return { status: "unknown", location: ambiguousLocation };
        }
      }
    }

    // ─── 5–7. Category.image / Supplier.logo / Brand.logo ───
    const singleFieldModels = [
      { model: Category, field: "image", location: "Category.image" },
      { model: Supplier, field: "logo", location: "Supplier.logo" },
      { model: Brand, field: "logo", location: "Brand.logo" },
    ] as const;
    for (const { model, field, location } of singleFieldModels) {
      const docs = (await scannedQuery(
        field === "image"
          ? "categories"
          : field === "logo" && model === Supplier
            ? "suppliers"
            : "brands",
        () =>
          model.find({ [field]: pattern } as never, { [field]: 1 }).lean(),
        options
      )) as Array<Record<string, unknown>>;
      for (const doc of docs) {
        const verdict = verdictFromSingle([doc[field]], key, ctx);
        if (verdict === "match") return { status: "referenced", location };
        if (verdict === "ambiguous") return { status: "unknown", location };
      }
    }

    return { status: "clean" };
  } catch (error) {
    // Fail closed: an incomplete scan must never allow a mark, and the mark
    // must never be mistaken for a deletion authorization (Phase 2L-B).
    console.error("[ReferenceScan] scan failed — failing closed:", error);
    return { status: "unknown", location: "query" };
  }
}
