import { Types, type mongo } from "mongoose";
import { z } from "zod";
import Product from "@/models/Product";
import { liveAdmission, liveProductScope, verifySignature } from "./settlement-live";

const id = z.string().regex(/^[a-f0-9]{24}$/);
const signature = z.string().regex(/^[a-f0-9]{128}$/);
const safe = z.number().int().safe().nonnegative();
const read = { readPreference: "primary" as const, maxTimeMS: 1500 };
const durable = { writeConcern: { w: 1 as const, j: true } };
const stock = z.object({
  supplier: id, product: id, category: id, slug: z.string().regex(/^[a-z0-9-]{1,80}$/),
  name: z.string().trim().min(1).max(128), price: safe.positive(), signature,
  lots: z.array(z.object({ ref: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/), quantity: safe.positive(),
    cost: safe, acquiredAt: z.string().datetime() }).strict()).min(1).max(128),
}).strict();

const destination = z.object({
  supplier: id, iban: z.string().regex(/^IR[0-9]{24}$/), ownerName: z.string().trim().min(1).max(100), signature,
}).strict();

function check(valid: unknown): asserts valid {
  if (!valid) throw Error("Intake requires financial review");
}

// Only a new product can be opened. Existing stock is never retagged.
// Reserve each independently attested receipt before publishing inventory.
export async function registerOwned(db: mongo.Db, admin: string, input: unknown) {
  const { supplier, product, slug, name, category, price, lots, signature } = stock.parse(input);
  const live = await liveAdmission(db);
  const scope = await liveProductScope(db, supplier, admin, "admin");
  check(scope.checkoutScope === live.scope);
  const entries = lots.map(lot => [lot.ref, lot.quantity, lot.cost, lot.acquiredAt]);
  check(verifySignature(live.bank, ["marloo-owned-v1", live.version, admin, supplier, product,
    category, slug, name, price, "IRT", entries], signature));
  const productId = new Types.ObjectId(product);
  const supplierId = new Types.ObjectId(supplier);
  const qty = lots.reduce((n, lot) => n + lot.quantity, 0);
  check(Number.isSafeInteger(qty) && Number.isSafeInteger(lots.reduce((n, lot) => n + lot.quantity * lot.cost, 0)));
  check(new Set(lots.map(lot => lot.ref)).size === lots.length &&
    lots.every((lot, i) => Date.parse(lot.acquiredAt) <= Date.now() &&
      (!i || Date.parse(lot.acquiredAt) >= Date.parse(lots[i - 1].acquiredAt))));
  const doc = new Product({ _id: productId, slug, name, category, supplier: supplierId, price, supplierPrice: 0,
    stock: qty, checkoutScope: live.scope, sourcing: "purchased", isActive: true, hasVariants: false,
    variants: [], costLayers: lots.map(lot => ({ ref: lot.ref, qty: lot.quantity, remaining: lot.quantity,
      acquiredAt: new Date(lot.acquiredAt), unitCost: lot.cost, source: "receipt" })) });
  await doc.validate();
  check(!await db.collection("products").findOne({ $or: [{ _id: productId }, { slug }] }, read));
  check(!await db.collection("inventorymovements").findOne({ product: productId }, read));
  const receipts = db.collection<mongo.Document & { _id: string }>("settlementstockreceipts");
  for (const lot of lots) {
    const proof = { _id: lot.ref, product: productId, supplier: supplierId, version: live.version,
      admin: new Types.ObjectId(admin), signature, lot, entries };
    const result = await receipts.insertOne(proof, durable);
    check(result.acknowledged && result.insertedId === lot.ref && await receipts.findOne(proof, read));
  }
  for (const lot of lots) {
    const row = { _id: new Types.ObjectId(), product: productId, variantId: null, type: "receipt",
      quantity: lot.quantity, unitCost: lot.cost, totalCost: lot.quantity * lot.cost,
      sourceRef: lot.ref, createdAt: new Date(), createdBy: new Types.ObjectId(admin) };
    const result = await db.collection("inventorymovements").insertOne(row, durable);
    check(result.acknowledged && row._id.equals(result.insertedId) &&
      await db.collection("inventorymovements").findOne(row, read));
  }
  // An interrupted intake retains its unique receipt claims for review.
  // Never publish the SKU before all cost and movement records are durable.
  await doc.save(durable);
  check(await db.collection("products").findOne({ _id: productId, supplier: supplierId,
    checkoutScope: live.scope, sourcing: "purchased", stock: qty, isActive: true }, read));
  return { product, stock: qty };
}

export async function registerDestination(db: mongo.Db, admin: string, input: unknown) {
  const { supplier, iban, ownerName, signature } = destination.parse(input);
  const live = await liveAdmission(db);
  const scope = await liveProductScope(db, supplier, admin, "admin");
  check(scope.checkoutScope === live.scope && verifySignature(live.bank,
    ["marloo-destination-v1", live.version, admin, supplier, iban, ownerName], signature));
  const account = { iban, ownerName, cardNumber: "" };
  const filter = { _id: new Types.ObjectId(supplier), "settlement.version": live.version,
    "settlement.receipt": { $exists: false }, isActive: true };
  const result = await db.collection("suppliers").updateOne({ ...filter,
    "bankAccount.iban": "", "bankAccount.cardNumber": "", "bankAccount.ownerName": "",
    payoutDestination: { $exists: false } }, {
    $set: { bankAccount: account, payoutDestination: { admin, signature }, updatedAt: new Date() },
  }, durable);
  check(result.acknowledged && result.modifiedCount === 1 &&
    await db.collection("suppliers").findOne({ ...filter, bankAccount: account,
      payoutDestination: { admin, signature } }, read));
  return { status: "registered" };
}

export async function verifyDestination(db: mongo.Db, supplier: string) {
  const live = await liveAdmission(db);
  const row = await db.collection("suppliers").findOne({
    _id: new Types.ObjectId(supplier), "settlement.version": live.version, isActive: true,
  }, read);
  const account = row?.bankAccount;
  const proof = row?.payoutDestination;
  check(account && proof && id.safeParse(proof.admin).success && account.cardNumber === "" &&
    destination.safeParse({ supplier, iban: account.iban, ownerName: account.ownerName, signature: proof.signature }).success &&
    verifySignature(live.bank, ["marloo-destination-v1", live.version, proof.admin, supplier,
      account.iban, account.ownerName], proof.signature));
  return { iban: account.iban, ownerName: account.ownerName, cardNumber: "" };
}
