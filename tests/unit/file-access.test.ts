/**
 * Private file read/delete authorization matrix.
 *
 * Proves:
 *  10. private retrieval requires authentication AND ownership/admin rights
 *  11. a user cannot delete another user's object (known key or not)
 *  12. admin deletion follows the documented contract
 *
 * Pure functions only — no database, no storage, no network.
 */
import { describe, expect, it } from "vitest";

import {
  canDeleteFile,
  canDeleteOrphanedKey,
  canReadFile,
  fileAccessErrorMessage,
} from "@/lib/file-access";

const OWNER = { id: "owner-1", role: "supplier" as const };
const OTHER = { id: "other-2", role: "supplier" as const };
const ADMIN = { id: "admin-3", role: "admin" as const };
const CUSTOMER = { id: "cust-4", role: "customer" as const };

const PRIVATE_KEY = "private/documents/2026/11/13/receipt.pdf";
const PRODUCT_KEY = "public/images/2026/11/13/photo.png";
const CMS_KEY = "public/cms/2026/11/13/banner.png";
const LEGACY_KEY = "uploads/image/2026/01/01/legacy.png";

describe("10. private file retrieval authorization", () => {
  it("rejects an unauthenticated caller", () => {
    expect(canReadFile(null, { key: PRIVATE_KEY, uploadedBy: OWNER.id })).toEqual({
      allowed: false,
      reason: "unauthenticated",
    });
    expect(canReadFile(undefined, { key: PRIVATE_KEY })).toEqual({
      allowed: false,
      reason: "unauthenticated",
    });
  });

  it("allows the uploader of a private document", () => {
    expect(
      canReadFile(OWNER, { key: PRIVATE_KEY, uploadedBy: OWNER.id })
    ).toEqual({ allowed: true });
  });

  it("denies another supplier (ownership is required)", () => {
    expect(
      canReadFile(OTHER, { key: PRIVATE_KEY, uploadedBy: OWNER.id })
    ).toEqual({ allowed: false, reason: "not_owner" });
  });

  it("denies a record with no owner to non-admins", () => {
    expect(canReadFile(OWNER, { key: PRIVATE_KEY, uploadedBy: null })).toEqual({
      allowed: false,
      reason: "not_owner",
    });
  });

  it("allows an admin to read any private/legacy object", () => {
    expect(canReadFile(ADMIN, { key: PRIVATE_KEY, uploadedBy: null })).toEqual({
      allowed: true,
    });
    expect(canReadFile(ADMIN, { key: LEGACY_KEY, uploadedBy: OWNER.id })).toEqual(
      { allowed: true }
    );
  });

  it("denies customers outright", () => {
    expect(canReadFile(CUSTOMER, { key: PRIVATE_KEY, uploadedBy: CUSTOMER.id }))
      .toEqual({ allowed: false, reason: "role_not_allowed" });
  });

  it("never serves public namespaces (no general-purpose proxy)", () => {
    expect(canReadFile(ADMIN, { key: PRODUCT_KEY })).toEqual({
      allowed: false,
      reason: "namespace_not_allowed",
    });
    expect(canReadFile(OWNER, { key: CMS_KEY, uploadedBy: OWNER.id })).toEqual({
      allowed: false,
      reason: "namespace_not_allowed",
    });
  });

  it("rejects malformed / unknown keys", () => {
    for (const key of [
      "",
      "/etc/passwd",
      "public/images/../../private/documents/x.pdf",
      "random/file.png",
      "private/documents/../x.pdf",
    ]) {
      expect(canReadFile(ADMIN, { key })).toEqual({
        allowed: false,
        reason: "invalid_key",
      });
    }
  });
});

describe("11. a user cannot delete another user's object", () => {
  it("denies a supplier deleting someone else's key", () => {
    expect(
      canDeleteFile(OTHER, { key: PRIVATE_KEY, uploadedBy: OWNER.id })
    ).toEqual({ allowed: false, reason: "not_owner" });
    expect(
      canDeleteFile(OTHER, { key: PRODUCT_KEY, uploadedBy: OWNER.id })
    ).toEqual({ allowed: false, reason: "not_owner" });
  });

  it("denies a supplier deleting an ownerless record", () => {
    expect(canDeleteFile(OWNER, { key: PRODUCT_KEY, uploadedBy: null })).toEqual({
      allowed: false,
      reason: "not_owner",
    });
  });

  it("denies suppliers deleting CMS artwork even when they own the record", () => {
    expect(canDeleteFile(OWNER, { key: CMS_KEY, uploadedBy: OWNER.id })).toEqual({
      allowed: false,
      reason: "namespace_not_allowed",
    });
  });

  it("denies deleting a product-referenced file (reference check)", () => {
    expect(
      canDeleteFile(OWNER, {
        key: PRODUCT_KEY,
        uploadedBy: OWNER.id,
        product: "product-1",
      })
    ).toEqual({ allowed: false, reason: "referenced" });
  });

  it("denies customers and unauthenticated callers", () => {
    expect(
      canDeleteFile(CUSTOMER, { key: PRODUCT_KEY, uploadedBy: CUSTOMER.id })
    ).toEqual({ allowed: false, reason: "role_not_allowed" });
    expect(canDeleteFile(null, { key: PRODUCT_KEY })).toEqual({
      allowed: false,
      reason: "unauthenticated",
    });
  });

  it("rejects traversal keys before any ownership check", () => {
    expect(
      canDeleteFile(OWNER, {
        key: "private/documents/../../etc/passwd",
        uploadedBy: OWNER.id,
      })
    ).toEqual({ allowed: false, reason: "invalid_key" });
  });

  it("allows a supplier to delete their own product image and private document", () => {
    expect(
      canDeleteFile(OWNER, { key: PRODUCT_KEY, uploadedBy: OWNER.id })
    ).toEqual({ allowed: true });
    expect(
      canDeleteFile(OWNER, { key: PRIVATE_KEY, uploadedBy: OWNER.id })
    ).toEqual({ allowed: true });
  });

  it("an orphaned key (no File record) is admin-only", () => {
    expect(canDeleteOrphanedKey(OWNER, PRODUCT_KEY)).toEqual({
      allowed: false,
      reason: "not_owner",
    });
    expect(canDeleteOrphanedKey(ADMIN, PRODUCT_KEY)).toEqual({ allowed: true });
    expect(canDeleteOrphanedKey(ADMIN, "random/unknown.png")).toEqual({
      allowed: false,
      reason: "invalid_key",
    });
  });
});

describe("12. admin deletion contract", () => {
  it("may delete any known namespace, including legacy and referenced files", () => {
    for (const key of [PRIVATE_KEY, PRODUCT_KEY, CMS_KEY, LEGACY_KEY]) {
      expect(canDeleteFile(ADMIN, { key, uploadedBy: OWNER.id })).toEqual({
        allowed: true,
      });
    }
    expect(
      canDeleteFile(ADMIN, {
        key: PRODUCT_KEY,
        uploadedBy: OWNER.id,
        product: "product-1",
      })
    ).toEqual({ allowed: true });
  });

  it("is still bound by key validation", () => {
    expect(canDeleteFile(ADMIN, { key: "/abs/path.png" })).toEqual({
      allowed: false,
      reason: "invalid_key",
    });
  });

  it("refusals are user-facing and leak no storage detail", () => {
    for (const reason of [
      "unauthenticated",
      "role_not_allowed",
      "not_owner",
      "namespace_not_allowed",
      "referenced",
      "invalid_key",
    ] as const) {
      const message = fileAccessErrorMessage(reason);
      expect(message.length).toBeGreaterThan(5);
      expect(message).not.toContain("parspack");
      expect(message).not.toContain("bucket");
    }
  });
});
