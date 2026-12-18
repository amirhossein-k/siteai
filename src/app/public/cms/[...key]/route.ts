import type { NextRequest } from "next/server";
import { servePublicObjectFile } from "@/lib/public-delivery";

/**
 * GET/HEAD /public/cms/<key...> — app-mediated PUBLIC CMS image delivery.
 * Same contract as /public/images (src/lib/public-delivery.ts); the mount
 * prefix pins the namespace to `public/cms`. GET and HEAD are the ONLY
 * methods.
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
    namespace: "public/cms",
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
    namespace: "public/cms",
    method: "HEAD",
  });
}
