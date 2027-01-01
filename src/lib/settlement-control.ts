import SettlementControl from "@/models/SettlementControl";
import type { mongo } from "mongoose";

export type Control = {
  state: "disabled" | "draining" | "frozen" | "invalid";
  epoch?: string;
};

// Never bootstrap a control document. Read the raw singleton so schema
// defaults and casting cannot turn malformed data into an admission.
export async function settlementControl(): Promise<Control> {
  const mode = process.env.SETTLEMENT_CONTROL_MODE;
  const epoch = process.env.SETTLEMENT_CONTROL_EPOCH;
  if ((mode === undefined || mode === "disabled") && epoch === undefined) return { state: "disabled" };
  if (mode !== "guarded" || !epoch || !/^[a-zA-Z0-9_-]{1,64}$/.test(epoch)) return { state: "invalid" };
  try {
    const collection = SettlementControl.collection as unknown as mongo.Collection<{
      _id: string; epoch: string; state: Control["state"];
    }>;
    const row = await collection.findOne({ _id: "marketplace" }, {
      maxTimeMS: 1500, readPreference: "primary",
    });
    if (!row || row._id !== "marketplace" || row.epoch !== epoch ||
        Object.keys(row).length !== 3 || !["disabled", "draining", "frozen"].includes(row.state)) {
      return { state: "invalid" };
    }
    return { state: row.state, epoch };
  } catch {
    return { state: "invalid" };
  }
}

// Admission is checked immediately before the first conditional write.
// The admitted operation must finish as a unit of work. Rechecking and
// abandoning it halfway through a debit/ledger pair would strand money.
// A separate control document cannot atomically fence a standalone Mongo
// write. Before declaring frozen: stop intake, stop old workers and jobs,
// drain admitted requests (including compensations), verify every process
// uses the guarded build and exact epoch, then verify the frozen singleton
// and reconcile. Keep intake stopped through epoch changes and rollback.
export async function admitsLegacyWrite(purchasedOnly = false) {
  const { state } = await settlementControl();
  return state === "disabled" || (purchasedOnly && (state === "draining" || state === "frozen"));
}
