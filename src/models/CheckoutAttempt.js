import mongoose from "mongoose";

// The built-in _id index is the only uniqueness dependency. Never expire a
// claim by age: an interrupted worker may already have reserved inventory.
const schema = new mongoose.Schema({
  _id: String,
  version: { type: String, immutable: true },
  customer: { type: mongoose.Schema.Types.ObjectId, required: true, immutable: true },
  order: { type: mongoose.Schema.Types.ObjectId, required: true, immutable: true },
  request: { type: String, required: true, immutable: true },
  intent: { type: String, required: true, immutable: true },
  owner: { type: String, required: true, immutable: true },
  method: { type: String, enum: ["manual", "zarinpal"], required: true, immutable: true },
  plan: { type: mongoose.Schema.Types.Mixed, immutable: true },
  state: { type: String, enum: ["claimed", "applying", "ordering", "sealed", "committed", "abandoning", "abandoned"], required: true },
  recovery: String,
  amount: Number,
}, { autoIndex: false, autoCreate: false, versionKey: false, strict: "throw" });

export default mongoose.models.CheckoutAttempt ||
  mongoose.model("CheckoutAttempt", schema);
