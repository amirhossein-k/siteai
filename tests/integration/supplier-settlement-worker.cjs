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

function loadModules(withLifecycle) {
  // Node 20 in CI cannot load TypeScript directly. Compile the scoped
  // implementation and its explicit model dependencies in memory.
  const ts = require("typescript");
  function compile(file, imports = {}) {
    const source = readFileSync(resolve(__dirname, "../../src", file), "utf8");
    const js = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText;
    const moduleExports = {};
    new Function("exports", "require", js)(moduleExports, name => {
      if (Object.hasOwn(imports, name)) return imports[name];
      if (name === "mongoose" || name === "node:crypto") return require(name);
      throw new Error("unexpected worker dependency");
    });
    return moduleExports;
  }
  const live = compile("lib/settlement-live.ts", {
    "@/models/SettlementControl": compile("models/SettlementControl.js"),
  });
  const core = compile("lib/supplier-settlement.ts", { "./settlement-live": live,
    "./settlement-intake": { verifyDestination: () => { throw Error("Live payout forbidden"); } } });
  const lifecycle = withLifecycle ? compile("lib/settlement-order-lifecycle.ts", {
    "@/models/Order": compile("models/Order.js"),
    "@/models/SupplierOrder": compile("models/SupplierOrder.js"),
    "@/lib/product-pricing": compile("lib/product-pricing.ts"),
    "./supplier-settlement": core,
  }) : undefined;
  return { core, lifecycle, live };
}
module.exports.loadModules = loadModules;

async function run({ database, command, barrier, lostAck }) {
  if (process.env.NODE_ENV !== "test" || !/^it_settlement_[a-z0-9]+$/.test(database) || !process.send) {
    throw new Error("invalid worker invocation");
  }
  const { core, lifecycle } = loadModules(command.kind === "gateway" || command.kind === "conflict");
  const client = new mongo.MongoClient("mongodb://127.0.0.1:27018/" + database, {
    directConnection: true, serverSelectionTimeoutMS: 5000,
  });
  try {
    const db = client.db();
    const store = core.mongoStore(db);
    await client.connect();
    let writes = 0;
    // Both the original core and B2 construct their own stores. Intercept
    // only this client's real writes, keeping the driver and its acknowledgements.
    const collection = db.collection.bind(db);
    db.collection = (name, ...options) => {
      const target = collection(name, ...options);
      for (const method of ["insertOne", "updateOne"]) {
        const original = target[method].bind(target);
        target[method] = async (...args) => {
          const index = ++writes;
          const stop = async stage => {
            if (barrier !== stage + ":" + index) return;
            const resume = new Promise(resolve => process.once("message", resolve));
            process.send({ stage, index, collection: name, pid: process.pid });
            await resume;
          };
          await stop("before");
          const result = await original(...args);
          if ((!result.acknowledged || result.matchedCount === 0) &&
              (lostAck === index || barrier === "after:" + index)) {
            throw new Error("targeted worker write was not acknowledged");
          }
          if (lostAck === index) throw new Error("lost acknowledgement");
          await stop("after");
          return result;
        };
      }
      return target;
    };
    let result;
    if (command.kind === "gateway" || command.kind === "conflict") {
      const adapter = lifecycle.isolatedOrderLifecycle(db);
      if (command.kind === "gateway") {
        result = await adapter.verifyAndDispatch(command.order, command.authority,
          async () => ({ outcome: "paid", refId: 456, cardPan: "", message: "" }));
      } else {
        result = await adapter.claimConflict(command.order, command.action);
      }
    } else if (command.kind === "recover") {
      result = await core.isolatedSettlement(db, "isolated-test").recoverPaid(command.order);
    } else if (command.kind === "deliver" || command.kind === "requestPayout" || command.kind === "decidePayout") {
      const service = core.isolatedSettlement(db, "isolated-test");
      if (command.kind === "deliver") {
        result = await service.transition(command.session, command.suborder, "delivered");
      } else if (command.kind === "requestPayout") {
        result = await service.requestPayout(command.session, command.input);
      } else {
        result = await service.decidePayout(command.session, command.input);
      }
    } else {
      result = await core.settle(store, command);
    }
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
