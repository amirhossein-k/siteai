import mongoose from "mongoose";

/**
 * Stored file metadata.
 *
 * Visibility is EXPLICIT. Records created before the public/private split have
 * no `visibility`/`purpose`/`namespace` fields, so the schema defaults them to
 * `"legacy"` — a NON-public value. Old rows must never be reclassified as
 * public just because they happen to be images: promotion is a deliberate,
 * audited migration (see docs in the storage redesign), never a default.
 */
const FileSchema = new mongoose.Schema(
  {
    // Storage URL (object address; private objects are served only by the
    // authenticated /api/files endpoint, never by this URL directly)
    url: {
      type: String,
      required: true,
    },
    // S3 key for retrieval/deletion
    key: {
      type: String,
      required: true,
    },
    // Original file name
    name: {
      type: String,
      required: true,
    },
    // File size in bytes
    size: {
      type: Number,
      required: true,
    },
    // MIME type (metadata only — never a visibility signal)
    mimeType: {
      type: String,
      required: true,
    },
    // Storage category: image | video | document
    category: {
      type: String,
      enum: ["image", "video", "document"],
      required: true,
    },
    // Who may read the object: public | private | legacy (never public)
    visibility: {
      type: String,
      enum: ["public", "private", "legacy"],
      default: "legacy",
      required: true,
      index: true,
    },
    // Explicit business purpose that chose the storage namespace
    purpose: {
      type: String,
      enum: ["product-image", "cms-image", "private-document", "legacy"],
      default: "legacy",
      required: true,
      index: true,
    },
    // Storage namespace the key lives in
    namespace: {
      type: String,
      enum: ["public/images", "public/cms", "private/documents", "legacy", "unknown"],
      default: "legacy",
      required: true,
      index: true,
    },
    // Who uploaded the file (User ID) — ownership for read/delete decisions
    uploadedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    // Optional reference to a product (blocks supplier deletion)
    product: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      default: null,
    },
    // ─── Mark-only tombstone (Phase 2L-C) ───
    // DELETE /api/upload NEVER deletes the object physically; it only records
    // this state (owner-approved contract 2L-B). Both fields are absent when
    // the file is not marked (no schema default — matches the project's
    // optional-field convention, e.g. descriptionRich); `null` and `missing`
    // are both treated as "not marked", and unmark $unsets BOTH atomically.
    deleteMarkedAt: {
      type: Date,
      default: undefined,
    },
    // Who recorded the mark: { id: authenticated user id (string, from the
    // JWT — never taken from the request body), role: "admin" | "supplier" }.
    // Authorization for unmark: admin anywhere; supplier only their own mark.
    deleteMarkActor: {
      type: new mongoose.Schema(
        {
          id: { type: String, required: true },
          role: { type: String, required: true },
        },
        { _id: false }
      ),
      default: undefined,
    },
    // ─── File-owned mark cycle (Option A: file-ownership) ───
    // The FILE document is the single authoritative owner of the mark-cycle
    // lease. Every fenced mutation (mark / release / completion / status
    // update) verifies `fileClaimToken` + `fileClaimGeneration` + a valid
    // `leaseUntil` inside the SAME atomic update — read-backs are never
    // treated as ownership proof. Fields are ABSENT when unclaimed (no
    // schema default — optional-field convention, like deleteMarkedAt).
    // `fileClaimGeneration` is monotonic: $inc on claim/reclaim, NEVER reset
    // by release, completion or unmark (only absent on legacy docs → first
    // claim creates 1). Generation overflow (>int32) is fail-closed: the
    // claim/reclaim filters exclude it, so it escalates to a human.
    fileClaimToken: {
      type: String,
      default: undefined,
    },
    fileClaimGeneration: {
      type: Number,
      default: undefined,
      min: 0,
    },
    leaseUntil: {
      type: Date,
      default: undefined,
    },
    fileClaimedAt: {
      type: Date,
      default: undefined,
    },
    // Single-slot cycle outbox. Created ATOMICALLY with the tombstone in the
    // same mark update. `operationId` is the stable cycle identity across
    // reclaim/retry (a reclaim keeps the SAME operationId). `incidentStatus`
    // is projection bookkeeping ONLY — it never gates release or unmark:
    // Incident delivery failure must never cost the worker its File claim.
    // `cycleComplete` is set by the owner's completion update and is the only
    // File-side condition that authorizes unmark (legacy tombstones created
    // before this schema had NO outbox — unmark keeps working for them via
    // the explicit outbox-absent branch, preserving pre-existing behavior).
    markOutbox: {
      type: new mongoose.Schema(
        {
          operationId: { type: String, required: true },
          generation: { type: Number, required: true, min: 0 },
          incidentStatus: {
            type: String,
            enum: ["pending", "pushed", "failed", "skipped"],
            default: "pending",
          },
          cycleComplete: { type: Boolean, default: false },
          startedAt: { type: Date, required: true },
          resolvedAt: { type: Date, default: null },
          escalatedAt: { type: Date, default: null },
        },
        { _id: false }
      ),
      default: undefined,
    },
  },
  { timestamps: true }
);

// Lookup by key must be fast: every read/delete decision starts from the key.
FileSchema.index({ key: 1 });

export default mongoose.models.File || mongoose.model("File", FileSchema);
