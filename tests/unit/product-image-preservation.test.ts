import { describe, expect, it } from "vitest";
import {
  collectStoredImageUrls,
  filterSubmittedProductImages,
  isPreservedStoredImage,
  sameImageReferences,
  StaleProductImageSnapshotError,
  STALE_IMAGE_SNAPSHOT_ERROR,
} from "@/lib/product-image-preservation";

const LEGACY = "https://c589564.parspack.net/c589564/uploads/legacy.jpg";
const LEGACY_RAW = "uploads/legacy-raw.jpg";
const STORED_RELATIVE = "/public/images/already-stored.jpg";

describe("collectStoredImageUrls", () => {
  it("collects top-level, variant and rich-description image references", () => {
    const urls = collectStoredImageUrls({
      images: [LEGACY, LEGACY_RAW],
      variants: [{ images: ["/public/images/variant.jpg"] }, { images: [] }],
      descriptionRich: [
        {
          type: "p",
          children: [
            { type: "img", url: "https://old.example.com/inline.jpg" },
            {
              type: "ul",
              children: [
                {
                  type: "li",
                  children: [{ type: "img", url: "/public/cms/inline.png" }],
                },
              ],
            },
          ],
        },
      ],
    });

    expect([...urls].sort()).toEqual(
      [
        LEGACY,
        LEGACY_RAW,
        "/public/images/variant.jpg",
        "https://old.example.com/inline.jpg",
        "/public/cms/inline.png",
      ].sort()
    );
  });

  it("ignores malformed sources and non-string members", () => {
    expect(collectStoredImageUrls(null).size).toBe(0);
    expect(collectStoredImageUrls(undefined).size).toBe(0);
    expect(
      collectStoredImageUrls({
        images: [42, null, "", "  "] as unknown[],
        variants: "not-an-array",
        descriptionRich: { not: "an-array" },
      }).size
    ).toBe(0);
  });

  it("does not collect non-image rich nodes", () => {
    const urls = collectStoredImageUrls({
      descriptionRich: [
        { type: "p", children: [{ text: "hello" }] },
        { type: "img", url: "/public/images/x.png" },
      ],
    });
    expect([...urls]).toEqual(["/public/images/x.png"]);
  });
});

describe("isPreservedStoredImage", () => {
  it("matches only exact strings present in the stored set", () => {
    const stored = new Set([LEGACY]);
    expect(isPreservedStoredImage(LEGACY, stored)).toBe(true);
    expect(isPreservedStoredImage(`${LEGACY}?v=2`, stored)).toBe(false);
    expect(isPreservedStoredImage(42, stored)).toBe(false);
    expect(isPreservedStoredImage(LEGACY, undefined)).toBe(false);
  });
});

describe("filterSubmittedProductImages", () => {
  it("preserves an unchanged stored legacy reference", () => {
    expect(
      filterSubmittedProductImages([LEGACY, LEGACY_RAW], new Set([LEGACY, LEGACY_RAW]))
    ).toEqual([LEGACY, LEGACY_RAW]);
  });

  it("drops a reference the product does not already store (no legacy bypass)", () => {
    expect(
      filterSubmittedProductImages(
        [LEGACY, "uploads/arbitrary.jpg", "https://evil.example.com/x.jpg"],
        new Set([LEGACY])
      )
    ).toEqual([LEGACY]);
  });

  it("applies explicit removal by omission", () => {
    expect(
      filterSubmittedProductImages(["/public/images/kept.jpg"], new Set([LEGACY]))
    ).toEqual(["/public/images/kept.jpg"]);
    expect(filterSubmittedProductImages([], new Set([LEGACY]))).toEqual([]);
  });

  it("accepts a valid new public reference and rejects non-strings", () => {
    expect(
      filterSubmittedProductImages(
        ["/public/images/new.jpg", 42, null, STORED_RELATIVE],
        new Set([STORED_RELATIVE])
      )
    ).toEqual(["/public/images/new.jpg", STORED_RELATIVE]);
  });

  it("returns undefined when the field was omitted", () => {
    expect(filterSubmittedProductImages(undefined, new Set([LEGACY]))).toBeUndefined();
    expect(filterSubmittedProductImages("nope", new Set([LEGACY]))).toBeUndefined();
  });
});

describe("sameImageReferences (H4 concurrency guard)", () => {
  it("is true only for identical reference sets", () => {
    expect(
      sameImageReferences(new Set([LEGACY, STORED_RELATIVE]), new Set([STORED_RELATIVE, LEGACY]))
    ).toBe(true);
    expect(sameImageReferences(new Set(), new Set())).toBe(true);
  });

  it("is false when a reference was added or removed", () => {
    expect(
      sameImageReferences(new Set([LEGACY]), new Set([LEGACY, STORED_RELATIVE]))
    ).toBe(false);
    expect(
      sameImageReferences(new Set([LEGACY, STORED_RELATIVE]), new Set([LEGACY]))
    ).toBe(false);
    expect(sameImageReferences(new Set([LEGACY]), new Set([STORED_RELATIVE]))).toBe(
      false
    );
  });
});

describe("StaleProductImageSnapshotError", () => {
  it("is identifiable by class and carries no internal write state", () => {
    const error = new StaleProductImageSnapshotError();
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("StaleProductImageSnapshotError");
    expect(STALE_IMAGE_SNAPSHOT_ERROR).toContain("بازخوانی");
  });
});
