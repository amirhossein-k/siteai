import mongoose from "mongoose";

// Operator-provisioned singleton. The application never writes this document.
const schema = new mongoose.Schema({
  _id: String,
  epoch: { type: String, required: true },
  artifact: String, evidence: String, bank: String, signature: String,
  state: { type: String, enum: ["disabled", "draining", "frozen", "live"], required: true },
}, { autoCreate: false, autoIndex: false, versionKey: false, strict: "throw" });

export default mongoose.models.SettlementControl ||
  mongoose.model("SettlementControl", schema);
