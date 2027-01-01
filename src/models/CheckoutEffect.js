import mongoose from "mongoose";

// Only the isolated adapter inserts these permanent records. The built-in
// _id index identifies the effect, including a distinct reversal identity.
const schema = new mongoose.Schema({
  _id: String,
  attempt: { type: String, required: true, immutable: true },
  binding: { type: String, required: true, immutable: true },
  receipt: { type: mongoose.Schema.Types.Mixed, required: true, immutable: true },
  proof: { type: String, required: true, immutable: true },
}, { autoCreate: false, autoIndex: false, versionKey: false, strict: "throw" });

export default mongoose.models.CheckoutEffect || mongoose.model("CheckoutEffect", schema);
