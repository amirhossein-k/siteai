import { NextResponse, NextRequest } from "next/server";
import { Types } from "mongoose";
import { z } from "zod";
import type { EligibleConversationOrder } from "@/types";
import { dbConnect } from "@/lib/dbConnect";
import { requireRoleOrError, serverError } from "@/lib/auth-utils";
import Order from "@/models/Order";
import SupplierOrder from "@/models/SupplierOrder";

const id = z.union([
  z.instanceof(Types.ObjectId).transform(value => value.toHexString()),
  z.string().regex(/^[a-f0-9]{24}$/i),
]);
const orderFields = z.object({
  _id: id,
  totalAmount: z.number().finite(),
  createdAt: z.date().transform(value => value.toISOString()),
});
const supplierFields = z.object({
  _id: id,
  order: z.union([id, z.object({ _id: id }).transform(ref => ref._id)]),
  supplier: z.union([
    z.object({ _id: id, businessName: z.string().min(1).catch("فروشنده") }),
    id.transform(_id => ({ _id, businessName: "فروشنده" })),
  ]).nullable(),
  status: z.enum(["pending", "confirmed", "rejected", "shipped", "delivered"]).catch("pending"),
});

/**
 * GET /api/conversations/eligible-orders — customer-only.
 *
 * Returns the customer's PURCHASED orders (payment.status ∈ paid/refunded —
 * the Session 68 eligibility rule) with their supplier-orders, so the
 * conversation-creation picker can offer exactly the (order, supplier)
 * combinations the server will accept. Server-authoritative: the create route
 * re-validates everything; this endpoint only shapes the picker.
 */
export async function GET(req: NextRequest) {
  const { token, error } = await requireRoleOrError(req, ["customer"]);
  if (error) return error;

  try {
    await dbConnect();

    const orders = await Order.find({
      customer: token!.id,
      "payment.status": { $in: ["paid", "refunded"] },
    })
      .select("_id totalAmount createdAt")
      .sort({ createdAt: -1 })
      .limit(50)
      .lean<unknown[]>();

    const eligible = orders.map(order => orderFields.parse(order));
    if (eligible.length === 0) {
      return NextResponse.json([]);
    }

    const supplierOrders = await SupplierOrder.find({
      order: { $in: eligible.map(order => order._id) },
    })
      .select("_id order supplier status")
      .populate("supplier", "businessName")
      .lean<unknown[]>();

    const byOrder = new Map<string, EligibleConversationOrder["suppliers"]>();
    for (const row of supplierOrders) {
      const parsed = supplierFields.safeParse(row);
      if (!parsed.success) continue;
      const so = parsed.data;
      const suppliers = byOrder.get(so.order) ?? [];
      suppliers.push({
        supplierOrderId: so._id,
        supplierId: so.supplier?._id ?? "",
        businessName: so.supplier?.businessName ?? "فروشنده",
        status: so.status,
      });
      byOrder.set(so.order, suppliers);
    }

    const rows: EligibleConversationOrder[] = eligible
      .filter((o) => byOrder.has(o._id))
      .map((o) => ({
        orderId: o._id,
        orderShortId: o._id.slice(-8),
        totalAmount: o.totalAmount,
        createdAt: o.createdAt,
        suppliers: byOrder.get(o._id) ?? [],
      }));

    return NextResponse.json(rows);
  } catch (error) {
    console.error("Error fetching eligible orders:", error);
    return serverError();
  }
}
