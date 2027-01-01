import { createPublicKey, verify } from "node:crypto";
import { settlementControl } from "./settlement-control";
import { reconciliationPage } from "./settlement-reconciliation";
import type { mongo } from "mongoose";

// Supplied by an independent operator, never from HTTP, dotenv or the DB.
// The signed inventory must enumerate instances, including retired workers.
type Policy = {
  epoch: string; artifact: string; cutoff: string; run: string;
  supervisorKey: string; reviewerKey: string;
  processes: readonly { id: string; key: string }[];
  suppliers: readonly string[];
};
type Signed = { signature: string; at: number };
type Process = Signed & {
  id: string; artifact: string; mode: "guarded"; epoch: string; stopped: boolean; drained: boolean;
};
type Approval = Signed & { supplier: string; opening: number; digest: string };
type Evidence = {
  intake: Signed & { stopped: boolean; terminated: boolean; drained: boolean };
  processes: readonly Process[];
  approvals: readonly Approval[];
};

// The deployed build has no pinned operator roster or approved public keys.
// Never use a packet's own keys as its trust root. The admin report remains
// available independently and always labels an opening as unverified.
export const liveSettlementAdapter = Object.freeze({
  mode: "disabled" as const,
  inspect: async () => ({ state: "held", live: false } as const),
  admit: () => false as const,
});

function signed(key: string, value: Signed, fields: unknown[], now: number) {
  if (!Number.isSafeInteger(value.at) || value.at > now || now - value.at > 60_000 ||
      typeof value.signature !== "string" || !/^[a-f0-9]{128}$/.test(value.signature)) return false;
  const publicKey = createPublicKey(key);
  return publicKey.asymmetricKeyType === "ed25519" && verify(null,
    Buffer.from(JSON.stringify([...fields, value.at])), publicKey, Buffer.from(value.signature, "hex"));
}

// Rehearse the signed protocol against an independently supplied test policy.
// There is no live path from an arbitrary policy to a verified review.
export async function inspectCutover(db: mongo.Db, policy: Policy, evidence: Evidence) {
  const hold = { state: "held", live: false } as const;
  if (process.env.NODE_ENV !== "test") return hold;
  try {
    const now = Date.now();
    const control = await settlementControl();
    const { intake, processes, approvals } = evidence;
    const { epoch, artifact, cutoff, run } = policy;
    const stamp = ["marloo-settlement-v1", epoch, artifact, cutoff, run];
    const identities = [policy.supervisorKey, policy.reviewerKey, ...policy.processes.map(p => p.key)]
      .map(key => createPublicKey(key).export({ type: "spki", format: "der" }).toString("hex"));
    if (control.state !== "frozen" || control.epoch !== epoch || !/^[a-f0-9]{64}$/.test(artifact) ||
        !/^[a-f0-9]{64}$/.test(run) || new Date(cutoff).toISOString() !== cutoff ||
        Date.parse(cutoff) > now || now - Date.parse(cutoff) > 60_000 ||
        !policy.processes.length || !policy.suppliers.length || policy.processes.length > 500 ||
        policy.suppliers.length > 500 || processes.length !== policy.processes.length ||
        approvals.length !== policy.suppliers.length ||
        new Set(policy.processes.map(p => p.id)).size !== processes.length ||
        new Set(policy.suppliers).size !== approvals.length ||
        new Set(identities).size !== processes.length + 2 ||
        policy.processes.some(p => typeof p.id !== "string" || !/^[a-zA-Z0-9._:-]{1,128}$/.test(p.id)) ||
        !Array.isArray(processes) || !Array.isArray(approvals) ||
        intake.at < Date.parse(cutoff) ||
        intake.stopped !== true || intake.terminated !== true || intake.drained !== true ||
        !signed(policy.supervisorKey, intake, [...stamp, "intake", true, true, true,
          policy.processes.map(p => p.id), policy.suppliers], now)) return hold;
    for (const expected of policy.processes) {
      const process = processes.find(p => p.id === expected.id);
      if (!process || !expected.id || process.mode !== "guarded" || process.epoch !== epoch ||
          process.artifact !== artifact || process.stopped !== true || process.drained !== true ||
          process.at < Date.parse(cutoff) || process.at > intake.at || !signed(expected.key, process,
            [...stamp, "process", process.id, process.mode, true, true], now)) return hold;
    }
    const verified = [];
    let after = "";
    for (const supplier of policy.suppliers) {
      if (Date.now() - now > 1500) return hold;
      const report = await reconciliationPage(db, after, new Date(cutoff));
      const approval = approvals.find(row => row.supplier === supplier);
      if (!/^[a-f0-9]{24}$/.test(supplier) || !("history" in report) || report.supplier !== supplier ||
          !approval || report.status !== "held" ||
          report.epoch !== epoch || report.cutoff !== cutoff || approval.at < intake.at ||
          !Number.isSafeInteger(approval.opening) || approval.opening < 0 ||
          (report.history.recordedOpening !== null && report.history.recordedOpening !== approval.opening) ||
          (report.history.recordedOpening === null && approval.opening !==
            (report.history.ledger.length ? report.history.firstBalance : report.history.balance)) ||
          !/^[a-f0-9]{64}$/.test(approval.digest) || approval.digest !== report.history.digest ||
          !signed(policy.reviewerKey, approval, [...stamp, "opening", supplier, approval.opening, approval.digest], now)) {
        return hold;
      }
      if (report.next !== (verified.length + 1 < policy.suppliers.length ? supplier : null)) return hold;
      after = supplier;
      verified.push({ supplier, opening: approval.opening, digest: approval.digest,
        reservations: report.history.reservations, holds: report.discrepancies.filter(issue => issue !== "opening_unverified") });
    }
    const end = await settlementControl();
    if (end.state !== "frozen" || end.epoch !== epoch || Date.now() - now > 1500) return hold;
    return { state: verified.some(row => row.holds.length) ? "held" : "review", live: false, verified } as const;
  } catch { return hold; }
}
