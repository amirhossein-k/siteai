/**
 * B5 — one strict public-image verification contract for both the app probe
 * and the read-only verifier script.
 *
 * All responses are synthetic in-memory objects; no real Storage, Staging,
 * Production, network, or database is touched.
 */
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { MAX_IMAGE_BYTES } from "@/lib/public-image-validation";
import { verifyPublicDeliveryAccess } from "@/lib/upload-public-access";

const require = createRequire(import.meta.url);
const verifier = require("../../scripts/verify-image-public-access.js") as {
  MAX_IMAGE_BYTES: number;
  probePublicDelivery: (
    url: string,
    options?: {
      timeoutMs?: number;
      fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
    }
  ) => Promise<{ ok: boolean; reason?: string; status?: number; contentType?: string }>;
};

const APP_URL = "https://marloo.test";
const PUBLIC_URL = `${APP_URL}/public/images/2025/01/02/contract.png`;

/** Build a structurally valid PNG of an exact byte length. */
function makeValidPng(size = 67): Uint8Array {
  const signature = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write("IHDR", 4);
  ihdr.writeUInt32BE(1, 8);
  ihdr.writeUInt32BE(1, 12);
  ihdr[16] = 8;
  ihdr[17] = 6;
  const idatLength = size - 57;
  const idat = Buffer.alloc(12 + idatLength);
  idat.writeUInt32BE(idatLength, 0);
  idat.write("IDAT", 4);
  const iend = Buffer.alloc(12);
  iend.writeUInt32BE(0, 0);
  iend.write("IEND", 4);
  return Buffer.concat([signature, ihdr, idat, iend]);
}

const VALID_PNG = makeValidPng();
const MAX_VALID_PNG = makeValidPng(MAX_IMAGE_BYTES);

function imageResponse(
  body: Uint8Array,
  contentType = "image/png",
  status = 200,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(body as unknown as BodyInit, {
    status,
    headers: { "content-type": contentType, ...extraHeaders },
  });
}

type Probe = (fetchImpl: (input: string, init?: RequestInit) => Promise<Response>) =>
  Promise<{ ok: boolean; reason?: string; status?: number }>;

const probes: Array<{ label: string; run: Probe }> = [
  {
    label: "app probe",
    run: (fetchImpl) =>
      verifyPublicDeliveryAccess(PUBLIC_URL, { appUrl: APP_URL, fetchImpl }),
  },
  {
    label: "verifier script",
    run: (fetchImpl) => verifier.probePublicDelivery(PUBLIC_URL, { fetchImpl }),
  },
];

describe("B5 public-image verification contract — shared probe and verifier", () => {
  it("uses the application 10 MiB image limit for both", () => {
    expect(MAX_IMAGE_BYTES).toBe(10 * 1024 * 1024);
    expect(verifier.MAX_IMAGE_BYTES).toBe(MAX_IMAGE_BYTES);
  });

  it.each(probes)("$label accepts HTTP 200 with a valid supported image using a full GET", async ({ run }) => {
    const fetchImpl = vi.fn(async () => imageResponse(VALID_PNG));
    const result = await run(fetchImpl);
    expect(result.ok).toBe(true);
    const init = (fetchImpl.mock.calls[0] as unknown[])[1] as RequestInit;
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("manual");
    expect((init.headers as Record<string, string>).Range).toBeUndefined();
  });

  it.each(probes)("$label rejects HTTP 206 Partial Content", async ({ run }) => {
    const result = await run(async () => imageResponse(VALID_PNG, "image/png", 206));
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("http_partial_content_not_allowed");
  });

  it.each(probes)("$label rejects redirects without following them", async ({ run }) => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://elsewhere.test/x.png" },
        })
    );
    const result = await run(fetchImpl);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("redirect_not_allowed");
    expect((fetchImpl.mock.calls[0] as unknown[])[1]).toMatchObject({
      redirect: "manual",
    });
  });

  it.each(probes)("$label rejects an unsupported MIME type", async ({ run }) => {
    for (const contentType of ["text/html", "application/xml", "image/svg+xml"]) {
      const result = await run(async () => imageResponse(VALID_PNG, contentType));
      expect(result.ok).toBe(false);
      expect(result.reason).toBe("invalid_content_type");
    }
  });

  it.each(probes)("$label rejects MIME/signature mismatch", async ({ run }) => {
    const result = await run(async () => imageResponse(VALID_PNG, "image/jpeg"));
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("mime_signature_mismatch");
  });

  it.each(probes)("$label rejects empty and truncated image content", async ({ run }) => {
    const empty = await run(async () => imageResponse(new Uint8Array(0)));
    expect(empty.ok).toBe(false);
    expect(empty.reason).toBe("empty_body");

    const truncated = await run(async () =>
      imageResponse(VALID_PNG.slice(0, 40))
    );
    expect(truncated.ok).toBe(false);
    expect(truncated.reason).toBe("malformed_image");
  });

  it.each(probes)("$label rejects a response with Content-Length above 10 MiB before reading", async ({ run }) => {
    const getReader = vi.fn(() => {
      throw new Error("body must not be read");
    });
    const cancel = vi.fn(async () => {});
    const response = {
      status: 200,
      headers: new Headers({
        "content-type": "image/png",
        "content-length": String(MAX_IMAGE_BYTES + 1),
      }),
      body: { getReader, cancel },
    } as unknown as Response;
    const result = await run(async () => response);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("size_limit_exceeded");
    expect(getReader).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each(probes)("$label stops streaming as soon as the body exceeds 10 MiB", async ({ run }) => {
    const chunk = new Uint8Array(1024 * 1024);
    let reads = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads += 1;
        controller.enqueue(chunk.slice());
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = new Response(stream, {
      status: 200,
      headers: { "content-type": "image/png" },
    });
    const result = await run(async () => response);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("size_limit_exceeded");
    expect(cancelled).toBe(true);
    // At most the 10 MiB limit plus one in-flight chunk (and stream prefetch).
    expect(reads).toBeLessThanOrEqual(12);
  });

  it.each(probes)("$label accepts a valid image at exactly 10 MiB", async ({ run }) => {
    const result = await run(async () => imageResponse(MAX_VALID_PNG));
    expect(result.ok).toBe(true);
  });
});
