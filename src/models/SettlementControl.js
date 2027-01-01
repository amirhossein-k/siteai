import mongoose from "mongoose";

// Operator-provisioned singleton. C2 has no writer, enrollment or activation path.
const schema = new mongoose.Schema({
  _id: String,
  epoch: { type: String, required: true },
  state: { type: String, enum: ["disabled", "draining", "frozen"], required: true },
}, { autoCreate: false, autoIndex: false, versionKey: false, strict: "throw" });

export default mongoose.models.SettlementControl ||
  mongoose.model("SettlementControl", schema);
