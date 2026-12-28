/**
 * H4 — preserving existing image references on a product UPDATE.
 *
 * The write validator (`isPublicAssetUrl`) only accepts the ACTIVE public
 * contract. A product created before the storage redesign still stores legacy
 * references (`uploads/*`, the legacy host+bucket pair); the admin/supplier
 * edit forms echo those values back verbatim, so re-validating them like a
 * NEW upload silently dropped them (`filterPublicImageUrls`) or rejected the
 * whole save (variant images, rich-description `img` nodes).
 *
 * The rule implemented here is deliberately narrow:
 *   - a submitted reference is accepted when it is BYTE-IDENTICAL to a
 *     reference already persisted for THIS product, or when it satisfies the
 *     current public contract;
 *   - anything else is not accepted (no blanket legacy bypass, and the
 *     request can never introduce a URL it did not already find in the DB);
 *   - an explicit removal still works, because a removed URL is simply absent
 *     from the submitted array.
 *
 * Nothing here promotes a legacy/private reference to public: preserved URLs
 * are written back unchanged (they remain private/legacy in storage terms).
 */
import { isPublicAssetUrl, type PublicAssetUrlOptions } from "@/lib/upload-purpose";

/** The stored fields that can carry image references for one product. */
export interface StoredProductImageSource {
  images?: unknown;
  variants?: unknown;
  descriptionRich?: unknown;
}

const MAX_WALKED_NODES = 5000;

function addString(target: Set<string>, value: unknown): void {
  if (typeof value === "string" && value.trim() !== "") target.add(value);
}

/**
 * Collect every image reference currently persisted for a product:
 * top-level `images`, `variants[].images`, and `descriptionRich` `img` nodes.
 * Only exact stored strings are collected — no normalization, no rewriting.
 */
export function collectStoredImageUrls(
  source: StoredProductImageSource | null | undefined
): Set<string> {
  const urls = new Set<string>();
  if (!source || typeof source !== "object") return urls;

  if (Array.isArray(source.images)) {
    for (const image of source.images) addString(urls, image);
  }

  if (Array.isArray(source.variants)) {
    for (const variant of source.variants) {
      const images = (variant as { images?: unknown } | null)?.images;
      if (Array.isArray(images)) {
        for (const image of images) addString(urls, image);
      }
    }
  }

  collectRichDescriptionImageUrls(source.descriptionRich, urls);
  return urls;
}

function collectRichDescriptionImageUrls(
  value: unknown,
  target: Set<string>
): void {
  if (!Array.isArray(value)) return;
  let visited = 0;
  const stack: unknown[] = [...value];
  while (stack.length > 0) {
    if (visited++ > MAX_WALKED_NODES) return;
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    const record = node as { type?: unknown; url?: unknown; children?: unknown };
    if (record.type === "img") addString(target, record.url);
    if (Array.isArray(record.children)) {
      for (const child of record.children) stack.push(child);
    }
  }
}

/**
 * True only when the submitted value is one of the references already stored
 * for this product. This is the single condition that lets a legacy/private
 * reference survive an update; it cannot be satisfied by a client-made URL.
 */
export function isPreservedStoredImage(
  value: unknown,
  storedImageUrls: ReadonlySet<string> | undefined
): boolean {
  return (
    typeof value === "string" &&
    storedImageUrls !== undefined &&
    storedImageUrls.has(value)
  );
}

/**
 * Preservation-aware replacement for `filterPublicImageUrls` on UPDATE paths.
 * New references must still pass the public contract; stored references are
 * carried through unchanged. Returns `undefined` when the caller omitted the
 * field (so the stored array is preserved by the update builder, as before).
 */
export function filterSubmittedProductImages(
  value: unknown,
  storedImageUrls: ReadonlySet<string> | undefined,
  options: PublicAssetUrlOptions = {}
): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter(
    (item): item is string =>
      typeof item === "string" &&
      (isPreservedStoredImage(item, storedImageUrls) ||
        isPublicAssetUrl(item, options))
  );
}

/**
 * H4 concurrency guard — thrown when the stored product's image references
 * changed between the snapshot read and the conditional write. The submitted
 * image array no longer describes the product it would overwrite, so the
 * request is answered 409 instead of being retried with stale data.
 */
export class StaleProductImageSnapshotError extends Error {
  constructor() {
    super(
      "Product image references changed after this request read them; refusing to overwrite them with a stale snapshot."
    );
    this.name = "StaleProductImageSnapshotError";
  }
}

/** Persian message for the 409 answered by both PUT routes. */
export const STALE_IMAGE_SNAPSHOT_ERROR =
  "تصاویر محصول هم‌زمان توسط ویرایش دیگری تغییر کرده است؛ صفحه را بازخوانی کنید و دوباره ذخیره کنید.";

/**
 * True when two reference sets hold exactly the same strings. Used to tell a
 * concurrent IMAGE change (never retried) from a price/stock-only conflict
 * (retried normally, with the same still-valid image snapshot).
 */
export function sameImageReferences(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>
): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}
