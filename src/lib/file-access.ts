/**
 * File read/delete authorization matrix (pure, no mongoose, no I/O).
 *
 * Storage namespaces decide WHERE a file lives; this module decides WHO may
 * read or delete it. Keeping the matrix pure makes the contract unit-testable
 * and keeps it identical between the API routes and the tests.
 *
 * Read contract
 * -------------
 *   public/images/* , public/cms/*  → NOT served by the file endpoint at all
 *                                    (public objects are fetched directly by
 *                                    the browser; the endpoint must never
 *                                    become a public proxy)
 *   private/documents/* , uploads/* → admin, or the uploading user
 *
 * Delete contract
 * ---------------
 *   admin    → any key in a known namespace (legacy cleanup preserved)
 *   supplier → only objects they uploaded, and only in namespaces they may
 *              write (public/images, private/documents). CMS artwork and
 *              product-referenced files stay admin-only.
 *   customer → never
 */

import {
  classifyStorageKey,
  isKnownStorageKey,
  type StorageRole,
} from "./upload-purpose";

export interface FileAccessActor {
  id: string;
  role: StorageRole;
}

export interface FileAccessRecord {
  key: string;
  uploadedBy?: string | null;
  /** Set when the file is attached to a product (reference check). */
  product?: unknown;
}

export type FileAccessDenyReason =
  | "unauthenticated"
  | "role_not_allowed"
  | "not_owner"
  | "namespace_not_allowed"
  | "referenced"
  | "invalid_key";

export type FileAccessDecision =
  | { allowed: true }
  | { allowed: false; reason: FileAccessDenyReason };

const ALLOW: FileAccessDecision = { allowed: true };

function deny(reason: FileAccessDenyReason): FileAccessDecision {
  return { allowed: false, reason };
}

function sameId(a: unknown, b: string): boolean {
  if (a === undefined || a === null) return false;
  return String(a) === String(b);
}

/** May this actor read the stored object's BYTES through the app? */
export function canReadFile(
  actor: FileAccessActor | null | undefined,
  record: FileAccessRecord
): FileAccessDecision {
  if (!actor?.id) return deny("unauthenticated");

  const keyClass = classifyStorageKey(record.key);
  if (keyClass === "unknown") return deny("invalid_key");
  // Public objects are readable directly; serving them here would create a
  // general-purpose proxy for the whole public namespace.
  if (keyClass === "public/images" || keyClass === "public/cms") {
    return deny("namespace_not_allowed");
  }

  if (actor.role === "admin") return ALLOW;
  if (actor.role !== "supplier") return deny("role_not_allowed");
  if (!sameId(record.uploadedBy, actor.id)) return deny("not_owner");
  return ALLOW;
}

/** May this actor delete the object (storage + DB record)? */
export function canDeleteFile(
  actor: FileAccessActor | null | undefined,
  record: FileAccessRecord
): FileAccessDecision {
  if (!actor?.id) return deny("unauthenticated");

  const keyClass = classifyStorageKey(record.key);
  if (keyClass === "unknown") return deny("invalid_key");

  if (actor.role === "admin") return ALLOW;
  if (actor.role !== "supplier") return deny("role_not_allowed");

  // Suppliers may only touch their own uploads, and never CMS artwork.
  if (keyClass === "public/cms") return deny("namespace_not_allowed");
  if (!sameId(record.uploadedBy, actor.id)) return deny("not_owner");
  // A file still referenced by a product record must be detached first
  // (admins may force-delete).
  if (record.product) return deny("referenced");
  return ALLOW;
}

/**
 * Deleting a key with no `File` record (orphaned object). Without a record
 * there is no ownership proof, so only an admin may do it — and only inside a
 * namespace this application actually writes/owns.
 */
export function canDeleteOrphanedKey(
  actor: FileAccessActor | null | undefined,
  key: unknown
): FileAccessDecision {
  if (!actor?.id) return deny("unauthenticated");
  if (!isKnownStorageKey(key)) return deny("invalid_key");
  if (actor.role !== "admin") return deny("not_owner");
  return ALLOW;
}

/** Human-readable (Persian) refusal — carries no storage details. */
export function fileAccessErrorMessage(reason: FileAccessDenyReason): string {
  switch (reason) {
    case "unauthenticated":
      return "برای دسترسی به این فایل باید وارد شوید.";
    case "role_not_allowed":
      return "شما مجاز به دسترسی به این فایل نیستید.";
    case "not_owner":
      return "این فایل متعلق به شما نیست.";
    case "namespace_not_allowed":
      return "این فایل از طریق این مسیر قابل دسترسی نیست.";
    case "referenced":
      return "این فایل به یک محصول متصل است و قابل حذف نیست.";
    case "invalid_key":
      return "مسیر فایل نامعتبر است.";
    default:
      return "دسترسی به فایل مجاز نیست.";
  }
}
