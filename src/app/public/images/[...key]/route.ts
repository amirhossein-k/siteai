import type { NextRequest } from "next/server";
import { servePublicObjectFile } from "@/lib/public-delivery";

/**
 * GET/HEAD /public/images/<key...> — app-mediated PUBLIC image delivery.
 *
 * Serves `public/images/*` objects that have a public `File` record, streamed
 * from storage with the SERVER credentials (no provider bucket-policy change,
 * no signed URL, no anonymous provider access). Contract details:
 * src/lib/public-delivery.ts. GET and HEAD are the ONLY methods.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ key?: string[] }> }
) {
  const { key: segments } = await context.params;
  return servePublicObjectFile({
    segments,
    namespace: "public/images",
    method: "GET",
  });
}

export async function HEAD(
  _req: NextRequest,
  context: { params: Promise<{ key?: string[] }> }
) {
  const { key: segments } = await context.params;
  return servePublicObjectFile({
    segments,
    namespace: "public/images",
    method: "HEAD",
  });
}
