import { NextRequest, NextResponse } from "next/server";
import { requireRoleOrError } from "@/lib/auth-utils";
import { dbConnect } from "@/lib/dbConnect";
import { liveOrderAction } from "@/lib/settlement-live-actions";
import { financialReview } from "@/lib/settlement-order-lifecycle";
import { liveRequested } from "@/lib/settlement-live";

export async function POST(req: NextRequest) {
  const { token, error } = await requireRoleOrError(req, ["admin"]);
  if (error) return error;
  const hold = () => NextResponse.json({ error: financialReview }, { status: 409 });
  if (!liveRequested() || !token) return hold();
  try {
    const body = await req.json();
    if (typeof body?.orderId !== "string" || !["manual", "dispatch"].includes(body.action)) return hold();
    const actor = { id: token.id, role: "admin" as const };
    const connection = await dbConnect();
    const result = await liveOrderAction(connection.connection.db, body.orderId, body.action === "manual"
      ? { kind: "manual", actor, amount: body.amount, signature: body.signature, reference: body.reference }
      : { kind: "dispatch", actor });
    if (result.status !== "paid" && result.status !== "reviewed") return hold();
    return NextResponse.json({ status: result.status }, { headers: { "Cache-Control": "no-store" } });
  } catch { return hold(); }
}
