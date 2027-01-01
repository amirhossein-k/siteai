import { NextRequest, NextResponse } from "next/server";
import { requireRoleOrError } from "@/lib/auth-utils";
import { dbConnect } from "@/lib/dbConnect";
import { reconciliationPage } from "@/lib/settlement-reconciliation";
import { financialPreflight } from "@/lib/settlement-preflight";
import User from "@/models/User";

export async function GET(req: NextRequest) {
  const { token, error } = await requireRoleOrError(req, ["admin"]);
  if (error) return error;
  const headers = { "Cache-Control": "private, no-store" };
  try {
    const connection = await dbConnect();
    if (!token || !await User.exists({ _id: token.id, role: "admin", isActive: true })) {
      return NextResponse.json({ error: "دسترسی مجاز نیست" }, { status: 403, headers });
    }
    const query = req.nextUrl.searchParams;
    const after = query.get("after") ?? "";
    const raw = query.get("cutoff");
    const epoch = query.get("epoch");
    const cutoff = raw ? new Date(raw) : new Date();
    if ([...query.keys()].some(key => !["after", "cutoff", "epoch", "summary"].includes(key) || query.getAll(key).length !== 1) ||
        (query.has("summary") && (query.get("summary") !== "1" || query.has("after"))) ||
        (query.has("after") && (!/^[0-9a-f]{24}$/.test(after) || !raw || !epoch)) ||
        (query.has("epoch") && (!epoch || !/^[a-zA-Z0-9_-]{1,64}$/.test(epoch))) ||
        (query.has("cutoff") && (!raw || !Number.isFinite(cutoff.getTime()) || raw !== cutoff.toISOString() ||
          cutoff.getTime() > Date.now()))) {
      return NextResponse.json({ error: "پارامتر گزارش نامعتبر است" }, { status: 400, headers });
    }
    const result = query.has("summary")
      ? await financialPreflight(connection.connection.db, cutoff)
      : await reconciliationPage(connection.connection.db, after, cutoff);
    if (epoch && "epoch" in result && result.epoch !== epoch) {
      return NextResponse.json({ status: "incomplete", reason: "epoch_changed" }, { status: 409, headers });
    }
    return NextResponse.json(result, { headers });
  } catch {
    return NextResponse.json({ status: "incomplete", reason: "read_failed" }, { status: 503, headers });
  }
}
