import { NextRequest, NextResponse } from "next/server";
import { requireRoleOrError } from "@/lib/auth-utils";
import { dbConnect } from "@/lib/dbConnect";
import { liveRequested } from "@/lib/settlement-live";
import { registerDestination, registerOwned } from "@/lib/settlement-intake";
import { financialReview } from "@/lib/settlement-order-lifecycle";

export async function POST(req: NextRequest) {
  const { token, error } = await requireRoleOrError(req, ["admin"]);
  if (error) return error;
  const hold = () => NextResponse.json({ error: financialReview }, { status: 409 });
  if (!token || !liveRequested()) return hold();
  try {
    const { action, input } = await req.json();
    if (action !== "owned" && action !== "destination") return hold();
    const { connection: { db } } = await dbConnect();
    const result = await (action === "owned" ? registerOwned : registerDestination)(db, token.id, input);
    return NextResponse.json(result, { status: 201, headers: { "Cache-Control": "private, no-store" } });
  } catch { return hold(); }
}
