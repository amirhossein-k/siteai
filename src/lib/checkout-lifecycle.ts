import { bankVerifier } from "./settlement-live";
import { createHash, randomUUID } from "node:crypto";
import { Types, type mongo } from "mongoose";
import { checkoutAttempts, validAttempt, type Attempt } from "./checkout-attempt";
import { checkoutEffects, planBinding } from "./checkout-effects";
import { cancellationFence, confirmedPaymentProof, isolatedSettlement, liveSettlement, mongoStore, paymentBinding, paymentEvidence, type Store } from "./supplier-settlement";
import { requestPayment, verifyPayment } from "./zarinpal";
import { paidFields } from "./settlement-order-lifecycle";

const pending = { status: "pending" } as const;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const read = { readPreference: "primary" as const, maxTimeMS: 1500 };
const ref = (value: unknown) => typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
type Actor = { id: string; role: "admin" | "customer" };
type Evidence = { order: string; amount: number; currency: "IRT"; reference: string };
export type IssueRequest = { order: string; customer: string; sale: string; amount: number; currency: "IRT";
  method: "zarinpal"; token: string; binding: string };
export type CheckoutAuthority = {
  actor?: Actor;
  verify?: (request: IssueRequest & { authority: string; verificationClaim: string }) => Promise<unknown>;
  signature?: string;
  bank?: (action: "manual" | "refund", input: Evidence) => Promise<boolean>;
};
type Disposition = { action: "cancel" | "refund"; order: string; customer: string; attempt: string;
  sale: string; amount: number; currency: "IRT"; actor: string; role: string; reference: string;
  payment: string; owner: string; binding: string };
type Parent = mongo.Document;
function requireMatch(value: unknown): asserts value {
  if (!value) throw new Error("Checkout requires reconciliation");
}
function issued(claim: Attempt, order: Parent) {
  const record = order.settlement.issuance;
  requireMatch(record && validAttempt(record.token) && ref(record.authority) && record.authority === order.payment.authority);
  const request = issueRequest(claim, order, record.token);
  requireMatch(hash(record) === hash({ ...request, authority: record.authority,
    issuedBinding: hash([request.binding, record.authority]) }));
  return record as IssueRequest & { authority: string };
}
function issueRequest(claim: Attempt, order: Parent, token: string): IssueRequest {
  const request = { order: String(claim.order), customer: String(claim.customer), sale: order.settlement.saleHash,
    amount: claim.plan.total, currency: "IRT" as const, method: "zarinpal" as const, token };
  return { ...request, binding: hash([claim.intent, request]) };
}

export function isolatedCheckoutLifecycle() {
  const attempts = checkoutAttempts();
  requireMatch(attempts && !attempts.live && process.env.NODE_ENV === "test");
  return lifecycle(attempts, mongoStore(attempts.db)).api;
}

export async function liveCheckoutLifecycle() {
  const attempts = checkoutAttempts();
  requireMatch(attempts?.live && attempts.scoped());
  const core = lifecycle(attempts);
  const { store, service } = await liveSettlement(attempts.db, core.link);
  requireMatch(store.version === attempts.version);
  return core.connect(store, service);
}

function lifecycle(attempts: NonNullable<ReturnType<typeof checkoutAttempts>>, initial?: Store) {
  const db = attempts.db;
  const version = attempts.version;
  let store = initial!;
  const effects = checkoutEffects(db);
  const orders = db.collection("orders");
  const groups = db.collection("supplierorders");

  // The coordinator can recover by order ID. Its authority comes from the
  // scoped checkout context and persisted evidence, never a supplied actor.
  const link: Parameters<typeof liveSettlement>[1] = {
    assertScope: () => requireMatch(attempts.scoped() && checkoutAttempts() === attempts),
    evidence: async order => {
      requireMatch(attempts.scoped() && checkoutAttempts() === attempts && (await db.command({ buildInfo: 1 })).versionArray?.[0] === 7);
      const claim = await attempts.loadOrder(order._id, order.checkoutAttempt!);
      requireMatch(claim && claim.version === attempts.live?.version && claim.customer.equals(order.customer) && validAttempt(claim.owner) &&
        claim.state === (claim.method === "manual" ? "committed" : "sealed") && !claim.recovery &&
        claim.amount === claim.plan.total && claim.intent === planBinding(claim) && claim.method === order.payment.method &&
        order.settlement.fence === undefined && order.settlement.disposition === undefined &&
        order.settlement.worker === undefined && order.settlement.nonpayment === undefined &&
        order.payment.retryToken === undefined && order.payment.issuance === undefined &&
        order.payment.unpaidProof === undefined && !order.payment.cardPan &&
        await attempts.evidence(claim, order, true));
      if (order.payment.status === "paid") {
        const proof = await paidProof(claim, order);
        requireMatch(order.settlement.salesProof === proof);
        await effects.sales(claim, proof, undefined, true);
      } else {
        unpaid(order);
        if (claim.method === "zarinpal") issued(claim, order);
        else requireMatch(order.payment.authority === "" && order.settlement.issuance === undefined);
      }
    },
  };
  let settlement!: ReturnType<typeof isolatedSettlement>;
  if (initial) settlement = isolatedSettlement(db, "isolated-test", link);

  async function load(key: string, customer: string, disposition = false) {
    requireMatch(attempts.scoped() && checkoutAttempts() === attempts && (await db.command({ buildInfo: 1 })).versionArray?.[0] === 7);
    const claim = attempts.live && !validAttempt(key) ? await attempts.loadBound(key, customer) :
      await attempts.load(key, customer);
    requireMatch(claim && claim.version === attempts.live?.version && claim.customer.equals(customer) && validAttempt(claim.owner) &&
      claim.state === (claim.method === "manual" ? "committed" : "sealed") &&
      claim.amount === claim.plan.total && claim.intent === planBinding(claim) && !claim.recovery);
    const order = await orders.findOne({ _id: claim.order, checkoutAttempt: claim.intent, customer: claim.customer,
      "settlement.version": version, "settlement.saleHash": { $exists: true } }, read);
    requireMatch(order && order.settlement.saleHash === order.settlement.manifestHash &&
      order.payment.method === claim.method && order.settlement.fulfillment === undefined &&
      !order.payment.cardPan && order.payment.retryToken === undefined && (disposition || !order.settlement.disposition) &&
      order.payment.issuance === undefined && order.payment.unpaidProof === undefined &&
      (order.settlement.fence === undefined || ref(order.settlement.fence)) &&
      (order.settlement.disposition === undefined || !!order.settlement.disposition) &&
      (order.settlement.worker === undefined || validAttempt(order.settlement.worker)) &&
      (order.settlement.issuance === undefined || !!order.settlement.issuance) &&
      (order.settlement.nonpayment === undefined || !!order.settlement.nonpayment) &&
      (order.settlement.paymentProof === undefined || !!order.settlement.paymentProof) &&
      await attempts!.evidence(claim, order, true));
    return { claim, order };
  }

  function parentCAS(claim: Attempt, order: Parent) {
    return { ...cancellationFence(String(claim.order), true, version), checkoutAttempt: claim.intent,
      customer: claim.customer, totalAmount: claim.plan.total, status: order.status, stockRestored: false,
      items: order.items, discount: order.discount ?? null, subtotalAmount: order.subtotalAmount,
      "settlement.saleHash": order.settlement.saleHash, "settlement.manifestHash": order.settlement.saleHash,
      "settlement.groups": order.settlement.groups, "settlement.disposition": { $exists: false },
      "settlement.worker": order.settlement.worker ?? { $exists: false },
      "payment.status": order.payment.status, "payment.method": claim.method, "payment.authority": order.payment.authority,
      "payment.refId": order.payment.refId, "payment.paidAt": order.payment.paidAt,
      "payment.retryToken": { $exists: false }, "payment.issuance": { $exists: false },
      "payment.unpaidProof": { $exists: false }, "refund.refundedAt": null, "refund.refundedBy": null,
      "settlement.issuance": order.settlement.issuance ?? { $exists: false },
      "settlement.nonpayment": order.settlement.nonpayment ?? { $exists: false },
      "settlement.paymentProof": order.settlement.paymentProof ?? { $exists: false },
      "settlement.salesProof": order.settlement.salesProof ?? { $exists: false } };
  }
  function unpaid(order: Parent) {
    requireMatch(order.status === "pending_payment" && order.stockRestored === false &&
      order.payment.status === "pending" && order.payment.refId === "" && order.payment.paidAt === null &&
      !order.settlement.paymentProof && !order.settlement.nonpayment && !order.settlement.salesProof &&
      !order.refund?.refundedAt && !order.refund?.refundedBy);
  }
  async function issue(key: string, customer: string) {
    try {
      const { claim, order } = await load(key, customer);
      unpaid(order);
      requireMatch(claim.method === "zarinpal" && claim.plan.total > 0 && claim.plan.total <= 100_000_000 &&
        !order.settlement.fence && (attempts.live || attempts.mockGateway));
      if (order.settlement.issuance) return { status: "issued" as const, authority: issued(claim, order).authority };
      requireMatch(order.payment.authority === "");
      const request = issueRequest(claim, order, randomUUID());
      const base = parentCAS(claim, order);
      requireMatch(await store.change("orders", base, { $set: { "settlement.fence": request.binding,
        "settlement.issuance": request } }));
      const held = await orders.findOne({ ...base, "settlement.fence": request.binding, "settlement.issuance": request }, read);
      requireMatch(held && hash(held.settlement.issuance) === hash(request));
      const provider = attempts.live ? await requestPayment(request.amount, "Marloo " + request.order, request.order) : null;
      const result = provider?.outcome === "issued"
        ? { ...request, outcome: "issued", authority: provider.authority }
        : await attempts.mockGateway?.({ ...request }) as { outcome: string; authority: string };
      requireMatch(result?.outcome === "issued" && ref(result.authority) &&
        hash(result) === hash({ ...request, outcome: "issued", authority: result.authority }));
      const record = { ...request, authority: result.authority, issuedBinding: hash([request.binding, result.authority]) };
      requireMatch(await store.change("orders", { ...base, "settlement.fence": request.binding,
        "settlement.issuance": request }, { $set: { "payment.authority": record.authority, "settlement.issuance": record },
        $unset: { "settlement.fence": "" } }));
      const saved = await load(key, customer);
      requireMatch(!saved.order.settlement.fence && hash(issued(saved.claim, saved.order)) === hash(record));
      return { status: "issued" as const, authority: record.authority,
        ...(provider?.outcome === "issued" ? { redirectUrl: provider.redirectUrl } : {}) };
    } catch { return pending; }
  }

  async function actor(admin: boolean, customer: string) {
    const session = attempts!.trusted?.actor;
    requireMatch(session && /^[a-f0-9]{24}$/.test(session.id) &&
      (session.role === "admin" || (!admin && session.role === "customer" && session.id === customer)));
    const user = await store.read<{ role: string; isActive: boolean }>("users", new Types.ObjectId(session.id));
    requireMatch(user?.isActive === true && user.role === session.role);
    return session;
  }
  async function bank(claim: Attempt, action: "manual" | "refund", input: Evidence) {
    const admin = await actor(true, String(claim.customer));
    const verify = attempts.live ? bankVerifier(attempts.live, admin.id, attempts.trusted?.signature) : attempts.trusted?.bank;
    requireMatch(input.order === String(claim.order) && input.currency === "IRT" &&
      input.amount === claim.plan.total && ref(input.reference) && await verify?.(action, { ...input }) === true);
    return admin;
  }

  async function paidProof(claim: Attempt, order: Parent, refunded = false) {
    requireMatch(!order.settlement.nonpayment);
    if (claim.method === "zarinpal") issued(claim, order);
    else requireMatch(order.settlement.issuance === undefined);
    if (attempts.live) {
      const proof = order.settlement.paymentProof;
      const saved = await db.collection<mongo.Document & { _id: string }>("settlementproofs").findOne({
        _id: hash(["payment", claim.method, proof?.reference]), version, order: claim.order,
        amount: claim.plan.total, reference: proof?.reference,
        ...(claim.method === "manual" ? { admin: proof?.admin } :
          { authority: order.payment.authority, verificationClaim: proof?.verificationClaim }),
      }, read);
      requireMatch(saved);
      if (claim.method === "manual") {
        requireMatch(await bankVerifier(attempts.live, String(proof.admin), saved.signature)("manual", {
          order: String(claim.order), amount: claim.plan.total, currency: "IRT", reference: proof.reference,
        }));
      }
    }
    const parent = order as Parameters<typeof paymentEvidence>[1];
    if (!refunded) return paymentEvidence(store, parent);
    requireMatch(order.status === "cancelled" && order.stockRestored === true && order.payment.status === "refunded" &&
      order.refund?.refundedAt instanceof Date && order.refund.refundedBy);
    return confirmedPaymentProof(store, parent);
  }

  async function finalizePaid(key: string, customer: string, claim: Attempt, order: Parent) {
    const proof = await paidProof(claim, order);
    requireMatch(order.settlement.fence === proof && validAttempt(order.settlement.worker) && !order.settlement.salesProof);
    await effects.sales(claim, proof);
    await effects.sales(claim, proof, undefined, true);
    requireMatch(await store.change("orders", { ...parentCAS(claim, order), "settlement.fence": proof },
      { $set: { "settlement.salesProof": proof }, $unset: { "settlement.fence": "", "settlement.worker": "" } }));
    const saved = await load(key, customer);
    requireMatch(!saved.order.settlement.fence && saved.order.settlement.salesProof === proof &&
      await paidProof(saved.claim, saved.order) === proof);
    // Payment is final even if a seller is held. A trusted worker can replay
    // dispatch from the same sealed order after a crash or lost response.
    if (saved.order.settlement.groups.length) {
      try { await settlement.recoverPaid(String(claim.order)); } catch { /* reconciliation required */ }
    }
    return { status: "paid" as const };
  }

  async function confirm(key: string, customer: string, claim: Attempt, order: Parent, reference: string,
    admin?: Actor, verificationClaim?: string) {
    if (attempts.live) {
      // The reference is consumed once, even when the subsequent parent CAS
      // loses. Never reuse a receipt for another order or compensate a hold.
      const id = hash(["payment", claim.method, reference]);
      const evidence = { _id: id, order: claim.order, amount: claim.plan.total, version, reference,
        ...(admin ? { admin: new Types.ObjectId(admin.id), signature: attempts.trusted?.signature } :
          { authority: order.payment.authority, verificationClaim }) };
      const inserted = await db.collection<mongo.Document & { _id: string }>("settlementproofs").insertOne(evidence, { writeConcern: { w: 1, j: true } });
      requireMatch(inserted.acknowledged && inserted.insertedId === id);
    }
    const paidAt = new Date();
    const evidence = { amount: claim.plan.total, currency: "IRT", reference, paidAt,
      ...(admin ? { admin: new Types.ObjectId(admin.id), role: "admin" } :
        { authority: order.payment.authority, verificationClaim }) };
    const binding = paymentBinding(String(claim.order), order.settlement.saleHash, claim.method, evidence);
    const filter = parentCAS(claim, order);
    requireMatch(await store.change("orders", { ...filter, ...(verificationClaim ? { "settlement.fence": verificationClaim } : {}) },
      { $set: { ...paidFields(reference, paidAt), "settlement.paymentProof": { ...evidence, binding },
        "settlement.fence": binding, "settlement.worker": randomUUID(), status: "processing" } }));
    const saved = await load(key, customer);
    requireMatch(saved.order.settlement.paymentProof?.binding === binding);
    return finalizePaid(key, customer, saved.claim, saved.order);
  }

  async function manual(key: string, customer: string, input: Evidence) {
    try {
      const { claim, order } = await load(key, customer);
      requireMatch(claim.method === "manual" && order.payment.authority === "" && !order.settlement.issuance);
      const admin = await bank(claim, "manual", input);
      if (order.payment.status === "paid") {
        const proof = await paidProof(claim, order);
        requireMatch(!order.settlement.fence && order.settlement.salesProof === proof &&
          order.payment.refId === input.reference && String(order.settlement.paymentProof.admin) === admin.id);
        await effects.sales(claim, proof, undefined, true);
        return { status: "paid" as const };
      }
      unpaid(order);
      return await confirm(key, customer, claim, order, input.reference, admin);
    } catch { return pending; }
  }

  async function verify(key: string, customer: string, authority: string) {
    try {
      const { claim, order } = await load(key, customer);
      requireMatch(claim.method === "zarinpal" && issued(claim, order).authority === authority && !order.settlement.fence);
      if (order.payment.status === "paid") {
        const proof = await paidProof(claim, order);
        requireMatch(order.settlement.salesProof === proof);
        await effects.sales(claim, proof, undefined, true);
        return { status: "paid" as const };
      }
      if (order.payment.status === "failed") {
        requireMatch(!order.settlement.paymentProof && !order.settlement.salesProof &&
          order.payment.refId === "" && order.payment.paidAt === null && nonpayment(claim, order));
        return { status: "unpaid" as const };
      }
      unpaid(order);
      const verifier = attempts!.trusted?.verify;
      requireMatch(attempts.live || verifier);
      const verificationClaim = "verify-" + randomUUID();
      const request = { ...issued(claim, order), verificationClaim };
      const filter = parentCAS(claim, order);
      requireMatch(await store.change("orders", filter, { $set: { "settlement.fence": verificationClaim } }));
      requireMatch(await orders.findOne({ ...filter, "settlement.fence": verificationClaim }, read));
      const provider = attempts.live ? await verifyPayment(request.amount, request.authority) : null;
      const result = provider ? { ...request, outcome: provider.outcome,
        reference: provider.outcome === "paid" ? String(provider.refId) :
          provider.outcome === "unpaid" ? "verified-unpaid" : "" }
        : await verifier!({ ...request }) as { outcome: string; reference: string };
      requireMatch(result && ref(result.reference) && hash(result) === hash({ ...request, outcome: result.outcome,
        reference: result.reference }));
      if (result.outcome === "unpaid") {
        const proof = { ...request, reference: result.reference, binding: hash([claim.intent, request, result.reference]) };
        requireMatch(await store.change("orders", { ...filter, "settlement.fence": verificationClaim },
          { $set: { "payment.status": "failed", "settlement.nonpayment": proof }, $unset: { "settlement.fence": "" } }));
        const saved = await load(key, customer);
        requireMatch(nonpayment(saved.claim, saved.order));
        return { status: "unpaid" as const };
      }
      requireMatch(result.outcome === "paid" && /^[1-9]\d*$/.test(result.reference) &&
        Number.isSafeInteger(Number(result.reference)));
      return await confirm(key, customer, claim, order, result.reference, undefined, verificationClaim);
    } catch { return pending; }
  }

  function nonpayment(claim: Attempt, order: Parent) {
    const proof = order.settlement.nonpayment;
    if (!proof || !ref(proof.reference) || !/^verify-[a-f0-9-]{36}$/.test(proof.verificationClaim)) return false;
    const request = { ...issued(claim, order), verificationClaim: proof.verificationClaim };
    return hash(proof) === hash({ ...request, reference: proof.reference,
      binding: hash([claim.intent, request, proof.reference]) });
  }

  async function finishDisposition(key: string, customer: string, claim: Attempt, order: Parent, disposition: Disposition) {
    const refund = disposition.action === "refund";
    const binding = disposition.binding;
    const owner = order.settlement.worker;
    requireMatch(order.settlement.fence === binding && validAttempt(owner) && !order.stockRestored);
    if (refund) {
      const paid = await paidProof(claim, order);
      requireMatch(order.settlement.salesProof === paid && paid === disposition.payment);
      await effects.sales(claim, paid, binding);
    } else {
      requireMatch(!order.settlement.paymentProof && !order.settlement.salesProof &&
        order.payment.refId === "" && order.payment.paidAt === null &&
        (claim.method === "manual" ? order.payment.status === "pending" && !order.settlement.issuance &&
          !order.settlement.nonpayment && order.payment.authority === ""
          : order.payment.status === "failed" && nonpayment(claim, order)));
    }
    await effects.reverseOrder(claim, binding, refund);
    const saved = await store.groups(claim.order);
    for (const group of saved) {
      const filter = { _id: group._id, order: claim.order, supplier: group.supplier, items: group.items,
        amountOwed: group.amountOwed, isPaidOut: false, settlementVersion: version,
        settlementManifest: order.settlement.saleHash, deliveredAt: null };
      const done = { status: "cancelled", settlementDisposition: binding };
      if (!await groups.findOne({ ...filter, ...done }, read)) {
        requireMatch(await store.change("supplierorders", { ...filter, status: "pending",
          settlementDisposition: { $exists: false } }, { $set: done }));
      }
      requireMatch(await groups.findOne({ ...filter, ...done }, read));
    }
    requireMatch(await attempts!.evidence(claim, order, true));
    await effects.reverseOrder(claim, binding, refund, true);
    if (refund) await effects.sales(claim, disposition.payment, binding, true);
    const now = new Date();
    const update = { status: "cancelled", stockRestored: true, "payment.status": refund ? "refunded" : "canceled",
      ...(refund ? { "refund.refundedAt": now, "refund.refundedBy": new Types.ObjectId(disposition.actor) }
        : claim.plan.coupon ? { "discount.released": true } : {}) };
    requireMatch(await store.change("orders", { ...parentCAS(claim, order), "settlement.fence": binding,
      "settlement.worker": owner, "settlement.disposition": disposition }, {
      $set: update, $unset: { "settlement.fence": "", "settlement.worker": "" },
    }));
    const finalized = await load(key, customer, true);
    requireMatch(finalized.order.stockRestored === true && finalized.order.status === "cancelled" &&
      finalized.order.payment.status === update["payment.status"] &&
      hash(finalized.order.settlement.disposition) === hash(disposition) && !finalized.order.settlement.fence &&
      !finalized.order.settlement.worker && (!refund || (finalized.order.refund?.refundedAt?.getTime() === now.getTime() &&
        String(finalized.order.refund.refundedBy) === disposition.actor)));
    return { status: refund ? "refunded" as const : "cancelled" as const };
  }

  async function dispose(key: string, customer: string, action: "cancel" | "refund", input: Evidence) {
    try {
      const { claim, order } = await load(key, customer, true);
      requireMatch(["cancel", "refund"].includes(action) && input.order === String(claim.order) &&
        input.amount === claim.plan.total && input.currency === "IRT" && ref(input.reference));
      const refund = action === "refund";
      const session = refund ? await bank(claim, "refund", input) : await actor(false, customer);
      const prior = order.settlement.disposition as Disposition | undefined;
      const payment = order.settlement.paymentProof?.binding ?? order.settlement.nonpayment?.binding ?? "";
      const data = { action, order: input.order, customer, attempt: claim.intent, sale: order.settlement.saleHash,
        amount: input.amount, currency: input.currency, actor: session.id, role: session.role,
        reference: input.reference, payment, owner: prior?.owner ?? randomUUID() };
      const disposition = { ...data, binding: hash(data) };
      if (prior) {
        if (refund && attempts.live) {
          requireMatch(await db.collection<mongo.Document & { _id: string }>("settlementproofs").findOne({
            _id: hash(["refund", input.reference]), version, order: claim.order, amount: input.amount,
            reference: input.reference, admin: new Types.ObjectId(session.id), signature: attempts.trusted?.signature,
          }, read));
        }
        requireMatch(hash(prior) === hash(disposition) && !order.settlement.fence && !order.settlement.worker &&
          order.status === "cancelled" && order.stockRestored === true &&
          order.payment.status === (refund ? "refunded" : "canceled"));
        await effects.reverseOrder(claim, disposition.binding, refund, true);
        if (refund) {
          requireMatch(order.refund?.refundedAt instanceof Date && Number.isFinite(order.refund.refundedAt.getTime()) &&
            String(order.refund.refundedBy) === disposition.actor && order.settlement.salesProof === payment &&
            await paidProof(claim, order, true) === payment);
          await effects.sales(claim, payment, disposition.binding, true);
        } else {
          requireMatch(!order.refund?.refundedAt && !order.refund?.refundedBy && !order.settlement.paymentProof &&
            !order.settlement.salesProof && order.payment.refId === "" && order.payment.paidAt === null &&
            (claim.method === "manual" ? !order.settlement.issuance && !order.settlement.nonpayment &&
              order.payment.authority === "" : nonpayment(claim, order)));
        }
        return { status: refund ? "refunded" as const : "cancelled" as const };
      }
      requireMatch(!order.settlement.fence && !order.settlement.worker && !order.stockRestored &&
        !order.refund?.refundedAt && !order.refund?.refundedBy);
      if (refund) {
        requireMatch(order.status === "processing" && await paidProof(claim, order) === payment &&
          order.settlement.salesProof === payment && !order.settlement.nonpayment);
        if (claim.method === "zarinpal") issued(claim, order);
      } else {
        requireMatch(order.status === "pending_payment" && !order.settlement.paymentProof && !order.settlement.salesProof &&
          order.payment.refId === "" && order.payment.paidAt === null);
        if (claim.method === "manual") {
          unpaid(order);
          requireMatch(order.payment.authority === "" && !order.settlement.issuance);
        } else requireMatch(order.payment.status === "failed" && nonpayment(claim, order));
      }
      const sellerGroups = await store.groups(claim.order);
      requireMatch(sellerGroups.every(group => group.status === "pending" && !group.isPaidOut && !group.deliveredAt));
      if (refund) await effects.sales(claim, payment, undefined, true);
      for (const group of sellerGroups) {
        requireMatch(!await store.read("settlementoperations", "credit:" + String(group._id)));
      }
      if (refund && attempts.live) {
        const id = hash(["refund", input.reference]);
        const inserted = await db.collection<mongo.Document & { _id: string }>("settlementproofs").insertOne({ _id: id, version, order: claim.order,
          reference: input.reference, amount: input.amount, admin: new Types.ObjectId(session.id),
          signature: attempts.trusted?.signature }, { writeConcern: { w: 1, j: true } });
        requireMatch(inserted.acknowledged && inserted.insertedId === id);
      }
      requireMatch(await store.change("orders", parentCAS(claim, order), { $set: {
        "settlement.fence": disposition.binding, "settlement.worker": disposition.owner,
        "settlement.disposition": disposition,
      } }));
      const saved = await load(key, customer, true);
      requireMatch(hash(saved.order.settlement.disposition) === hash(disposition));
      return await finishDisposition(key, customer, saved.claim, saved.order, disposition);
    } catch { return pending; }
  }

  // An interrupted authority or verification is never reissued. Only a
  // durable paid proof or an exact disposition can resume after a drain.
  async function resume(key: string, customer: string, previous: string) {
    try {
      const { claim, order } = await load(key, customer, true);
      const disposition = order.settlement.disposition as Disposition | undefined;
      const fence = order.settlement.fence;
      requireMatch(validAttempt(previous) && order.settlement.worker === previous && fence &&
        (disposition ? disposition.binding === fence : order.settlement.paymentProof?.binding === fence));
      if (disposition) {
        const { binding, ...data } = disposition;
        requireMatch(hash(data) === binding && disposition.attempt === claim.intent && disposition.order === String(claim.order) &&
          disposition.customer === customer && disposition.amount === claim.plan.total && disposition.sale === order.settlement.saleHash);
      }
      requireMatch(!attempts.live);
      const proof = attempts!.confirmDrain?.({ attempt: claim._id, customer, order: String(claim.order),
        owner: previous, disposition: "resume" });
      requireMatch(proof?.terminated === true && proof.drained === true);
      const worker = randomUUID();
      requireMatch(await store.change("orders", { ...parentCAS(claim, order), "settlement.worker": previous,
        "settlement.fence": fence, "settlement.disposition": disposition ?? { $exists: false } },
        { $set: { "settlement.worker": worker } }));
      const current = await load(key, customer, true);
      requireMatch(current.order.settlement.worker === worker);
      return disposition ? await finishDisposition(key, customer, current.claim, current.order, disposition)
        : await finalizePaid(key, customer, current.claim, current.order);
    } catch { return pending; }
  }
  async function advance(key: string, customer: string, next: string, shipping?: { provider: string; trackingCode: string }) {
    try {
      const { claim, order } = await load(key, customer);
      await actor(true, customer);
      const previous: Record<string, string> = { confirmed: "processing", shipped: "confirmed", delivered: "shipped" };
      requireMatch(attempts.live && Object.hasOwn(previous, next) && previous[next] === order.status &&
        !order.settlement.fence && !order.settlement.worker);
      const proof = await paidProof(claim, order);
      requireMatch(proof === order.settlement.salesProof);
      await effects.sales(claim, proof, undefined, true);
      const groups = await store.groups(claim.order);
      if (next === "delivered") requireMatch(groups.every(g => g.status === "delivered" &&
        (g.amountOwed === 0 || order.settlement.credited[String(g._id)] === "credit:" + String(g._id))));
      const now = new Date();
      const fields: Record<string, unknown> = { status: next };
      if (next === "shipped") {
        fields["shipping.shippedAt"] = now;
        if (shipping) {
          fields["shipping.provider"] = shipping.provider;
          fields["shipping.trackingCode"] = shipping.trackingCode;
        }
      }
      if (next === "delivered") fields["shipping.deliveredAt"] = now;
      // Preserve credit markers. The parent status CAS competes with the
      // same fulfillment, refund and payment fences as the other writers.
      const filter = { ...parentCAS(claim, order), "settlement.credited": order.settlement.credited,
        "settlement.claims": {} };
      const history = db.collection<{ statusHistory: { status: string; actor: string; at: Date }[] }>("orders");
      const saved = await history.updateOne(filter, { $set: fields,
        $push: { statusHistory: { status: next, actor: "admin", at: now } } },
      { writeConcern: { w: 1, j: true } });
      requireMatch(saved.acknowledged && saved.modifiedCount === 1);
      return { status: next };
    } catch { return pending; }
  }

  const api = { issue, manual, verify, dispose, resume, settlement, advance };
  return { link, api, connect(native: Store, service: typeof settlement) {
    store = native;
    settlement = service;
    return { ...api, settlement };
  } };
}
