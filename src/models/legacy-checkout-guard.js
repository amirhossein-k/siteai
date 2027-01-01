// All Mongoose writers are legacy. Isolated checkout uses the native driver
// with its own exact scope and receipt predicates. This also covers the
// findByIdAndUpdate / findByIdAndDelete aliases.
export const legacyCheckoutOnly = {
  checkoutScope: { $exists: false },
  checkoutReceipt: { $exists: false },
};

export function guardLegacyCheckout(schema) {
  schema.pre(["findOneAndUpdate", "findOneAndDelete", "updateOne", "updateMany", "deleteOne", "deleteMany"],
    function () {
      this.setQuery({ ...this.getFilter(), ...legacyCheckoutOnly });
    });
  schema.pre("save", function () {
    if (!this.isNew) this.$where = { ...this.$where, ...legacyCheckoutOnly };
  });
}
