import mongoose from "mongoose";

// The collection's built-in _id index is the only uniqueness dependency.
const schema = new mongoose.Schema({
  _id: String,
  kind: { type: String, enum: ["credit", "reserve", "approve", "reject"], immutable: true },
  supplier: { type: mongoose.Schema.Types.ObjectId, immutable: true },
  amount: { type: Number, immutable: true },
  binding: { type: String, immutable: true },
  openingId: { type: String, immutable: true },
  payload: {
    type: new mongoose.Schema({
      order: String, suborder: String, request: String, admin: String,
      evidence: String, reason: String,
    }, { _id: false, strict: "throw" }),
    immutable: true,
  },
  phase: { type: String, enum: ["intent", "applied", "ledger", "marked", "complete"] },
  result: {
    type: new mongoose.Schema({
      operation: String, revision: Number, balance: Number, reserve: Number,
    }, { _id: false }),
    default: undefined,
  },
}, { autoIndex: false, autoCreate: false, versionKey: false, strict: "throw" });

export default mongoose.models.SettlementOperation ||
  mongoose.model("SettlementOperation", schema);
