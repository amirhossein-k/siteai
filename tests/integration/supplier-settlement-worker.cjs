// The CI worker is a standalone CommonJS entry point on Node 20.
/* eslint-disable @typescript-eslint/no-require-imports */
const { Types, mongo } = require("mongoose");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");

// Shared synthetic inputs for both suites. No database or environment access.
function fixtures(core, amount = 20) {
  const id = () => new Types.ObjectId();
  const supplier = {
    _id: id(), user: id(), isActive: true, businessName: "Synthetic", contactPhone: "000",
    balance: 100, pendingReserve: 0,
    settlement: {
      version: core.VERSION, revision: 0, reservations: {},
      opening: { id: id().toString(), balance: 100, reserve: 0, revision: 0 },
    },
  };
  const admin = { _id: id(), role: "admin", isActive: true };
  const item = { product: id(), variantId: id(), quantity: 2, supplierPrice: amount / 2, name: "Synthetic" };
  const parent = {
    _id: id(), customer: id(), totalAmount: 200, status: "processing", stockRestored: false,
    payment: { status: "paid", method: "zarinpal", authority: "synthetic", refId: "ref", paidAt: new Date() },
    items: [
      { ...item, price: 50, supplier: supplier._id, saleSourcing: "consignment", fifoUnitCost: null },
      { ...item, product: id(), price: 50, supplier: supplier._id, saleSourcing: "purchased", fifoUnitCost: 0 },
    ],
  };
  const group = {
    _id: id(), order: parent._id, supplier: supplier._id, amountOwed: amount, items: [item],
    settlementVersion: core.VERSION, status: "delivered", deliveredAt: new Date(), isPaidOut: false,
  };
  parent.settlement = {
    version: core.VERSION, credited: {}, ...core.sealSale(parent, [group]),
    paymentProof: { amount: 200, reference: "ref" },
  };
  const seller = supplier._id.toString();
  const credit = {
    kind: "credit", supplier: seller, amount, order: parent._id.toString(), suborder: group._id.toString(),
  };
  const reserve = { kind: "reserve", supplier: seller, request: id().toString(), amount: 40 };
  const approve = { ...reserve, kind: "approve", admin: admin._id.toString() };
  return { supplier, admin, parent, group, credit, reserve, approve, reject: { ...approve, kind: "reject" } };
}
module.exports = { fixtures };

async function run({ database, command, barrier, lostAck }) {
  if (process.env.NODE_ENV !== "test" || !/^it_settlement_[a-z0-9]+$/.test(database) || !process.send) {
    throw new Error("invalid worker invocation");
  }
  // Node 20 in CI cannot load TypeScript directly. Compile only the scoped core
  // in memory using the existing TypeScript dependency.
  const ts = require("typescript");
  const source = readFileSync(resolve(__dirname, "../../src/lib/supplier-settlement.ts"), "utf8");
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const core = {};
  new Function("exports", "require", js)(core, require);
  const client = new mongo.MongoClient("mongodb://127.0.0.1:27018/" + database, {
    directConnection: true, serverSelectionTimeoutMS: 5000,
  });
  try {
    const store = core.mongoStore(client.db());
    await client.connect();
    let writes = 0;
    for (const method of ["insert", "change"]) {
      const original = store[method];
      store[method] = async (...args) => {
        const index = ++writes;
        const stop = async stage => {
          if (barrier !== stage + ":" + index) return;
          const resume = new Promise(resolve => process.once("message", resolve));
          process.send({ stage, index, collection: args[0], pid: process.pid });
          await resume;
        };
        await stop("before");
        const result = await original(...args);
        if (result === false && (lostAck === index || barrier === "after:" + index)) {
          throw new Error("targeted worker update matched no document");
        }
        if (lostAck === index) throw new Error("lost acknowledgement");
        await stop("after");
        return result;
      };
    }
    const result = await core.settle(store, command);
    return { result, writes };
  } finally {
    await client.close();
  }
}

if (require.main === module) {
  process.once("message", async input => {
    try {
      process.send(await run(input));
    } catch (error) {
      process.send({ error: error.message, name: error.name });
    } finally {
      process.disconnect();
    }
  });
}
