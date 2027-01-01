import { createHash, createPublicKey, verify } from "node:crypto";
import { Types, type mongo } from "mongoose";
import SettlementControl from "@/models/SettlementControl";

const hex = /^[a-f0-9]{64}$/;
const read = { readPreference: "primary" as const, maxTimeMS: 1500 };
export const liveRequested = () => process.env.SETTLEMENT_CONTROL_MODE === "live";
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function verifySignature(key: string, fields: unknown[], signature: unknown) {
  if (typeof signature !== "string" || !/^[a-f0-9]{128}$/.test(signature)) return false;
  const publicKey = createPublicKey({ key: Buffer.from(key, "hex"), format: "der", type: "spki" });
  return publicKey.asymmetricKeyType === "ed25519" && verify(null,
    Buffer.from(JSON.stringify(fields)), publicKey, Buffer.from(signature, "hex"));
}

// Only an operator can provision the singleton. The signed release is
// bound to the exact epoch, build, evidence digest and independent bank key.
// A release attests an external drain. This read cannot enforce a drain.
export async function liveAdmission(db: mongo.Db) {
  const epoch = process.env.SETTLEMENT_CONTROL_EPOCH;
  const artifact = process.env.SETTLEMENT_LIVE_ARTIFACT;
  const operator = process.env.SETTLEMENT_LIVE_OPERATOR_KEY;
  const bank = process.env.SETTLEMENT_LIVE_BANK_KEY;
  const key = /^302a300506032b6570032100[a-f0-9]{64}$/;
  if (!liveRequested() || process.env.NODE_ENV !== "production" || db.databaseName !== "marlooai" ||
      !epoch || !hex.test(epoch) || !artifact || !hex.test(artifact) || !operator || !bank ||
      !key.test(operator) || !key.test(bank) || bank === operator || process.env.ZARINPAL_MOCK === "1") {
    throw Error("Live settlement unavailable");
  }
  const controls = db.collection<mongo.Document & { _id: string }>(SettlementControl.collection.name);
  const control = await controls.findOne({ _id: "marketplace" }, read);
  if (!control || control._id !== "marketplace" || Object.keys(control).length !== 7 || control.state !== "live" || control.epoch !== epoch ||
      control.artifact !== artifact || typeof control.evidence !== "string" || !hex.test(control.evidence) ||
      control.bank !== bank || !verifySignature(operator,
        ["marloo-live-v1", db.databaseName, epoch, artifact, control.evidence, bank, "drained", "new-only"],
        control.signature) || (await db.command({ buildInfo: 1 })).versionArray?.[0] !== 7) {
    throw Error("Invalid settlement release");
  }
  return { version: "live-settlement-v1:" + epoch, scope: "live-checkout-v1:" + epoch, bank };
}

export type LiveAdmission = Awaited<ReturnType<typeof liveAdmission>>;
export function openingId(version: string, supplier: string, user: string) {
  return hash(["new-supplier", version, supplier, user]).slice(0, 24);
}

export async function newSupplierOpening(db: mongo.Db, supplier: Types.ObjectId, user: Types.ObjectId) {
  const { version } = await liveAdmission(db);
  const conflict = await Promise.all([
    db.collection("settlementopenings").findOne({ $or: [{ _id: supplier }, { user }] }, read),
    db.collection("suppliers").findOne({ $or: [{ _id: supplier }, { user }] }, read),
    db.collection("users").findOne({ $or: [{ _id: user }, { supplier }] }, read),
    db.collection("transactions").findOne({ supplier }, read),
    db.collection("settlementoperations").findOne({ supplier }, read),
    db.collection("supplierorders").findOne({ supplier }, read),
    db.collection("orders").findOne({ "items.supplier": supplier }, read),
    db.collection("products").findOne({ supplier }, read),
  ]);
  if (conflict.some(Boolean)) throw Error("Existing supplier history");
  return { version, opening: { id: openingId(version, String(supplier), String(user)),
    balance: 0, reserve: 0, revision: 0 }, revision: 0, reservations: {} };
}

// The signer is independent of the admin. A signed statement cannot be
// reused on a different order, amount, action, actor or release.
export function bankVerifier(live: LiveAdmission, actor: string, signature: unknown) {
  return async (action: "manual" | "refund", input: { order: string; amount: number; currency: "IRT"; reference: string }) =>
    verifySignature(live.bank, ["marloo-bank-v1", live.version, actor, action, input.order,
      input.currency, input.amount, input.reference], signature);
}

export async function verifyOpening(db: mongo.Db, supplier: Types.ObjectId, user: Types.ObjectId, version: string) {
  const opening = await db.collection("settlementopenings").findOne({
    _id: supplier, user, version, id: openingId(version, String(supplier), String(user)),
    balance: 0, reserve: 0, revision: 0, origin: "new-supplier",
  }, read);
  if (!opening || !(opening.admin instanceof Types.ObjectId) || !(opening.createdAt instanceof Date) ||
      !Number.isFinite(opening.createdAt.getTime())) throw Error("Missing zero opening evidence");
}

export async function liveProductScope(db: mongo.Db, supplier: string, actor: string, role: "supplier" | "admin") {
  const { version, scope } = await liveAdmission(db);
  const seller = await db.collection("suppliers").findOne({ _id: new Types.ObjectId(supplier),
    isActive: true, "settlement.version": version }, read);
  if (!seller || !(seller.user instanceof Types.ObjectId) ||
      seller.settlement.opening?.id !== openingId(version, supplier, String(seller.user)) ||
      seller.settlement.opening.balance !== 0 || seller.settlement.receipt !== undefined ||
      (role === "supplier" && !seller.user.equals(actor)) ||
      !await db.collection("users").findOne({ _id: seller.user, role: "supplier", isActive: true, supplier: seller._id }, read) ||
      !await db.collection("users").findOne({ _id: new Types.ObjectId(actor), role, isActive: true }, read)) {
    throw Error("Ineligible live product");
  }
  await verifyOpening(db, seller._id, seller.user, version);
  return { checkoutScope: scope, sourcing: "consignment" as const };
}
