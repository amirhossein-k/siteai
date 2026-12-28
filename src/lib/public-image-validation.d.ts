export const MAX_IMAGE_BYTES: number;
export const ALLOWED_IMAGE_MIME_TYPES: readonly [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
];

export interface ImageValidationResult {
  ok: boolean;
  reason?: string;
  format?: string;
  mime?: string;
}

export interface BoundedBodyResult {
  ok: boolean;
  reason?: string;
  body?: Buffer;
}

export function normalizeContentType(value: string | null | undefined): string;
export function isAllowedImageMimeType(value: string | null | undefined): boolean;
export function validateImageBuffer(
  buffer: Uint8Array | ArrayBuffer | Buffer | null | undefined,
  contentType: string | null | undefined
): ImageValidationResult;
export function cancelResponseBody(response: Response): Promise<void>;
export function readBoundedBody(
  response: Response,
  maxBytes: number
): Promise<BoundedBodyResult>;
