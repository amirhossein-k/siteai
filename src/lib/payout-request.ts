export type PayoutRequest = { supplierId: string; request: string; amount: number };
const id = /^[a-f0-9]{24}$/;

function storageKey(supplierId: string) {
  if (!id.test(supplierId)) throw Error("Invalid supplier");
  return "marloo:payout:" + supplierId;
}

export function retainedPayout(storage: Storage, supplierId: string): PayoutRequest | null {
  const raw = storage.getItem(storageKey(supplierId));
  if (raw === null) return null;
  const value = JSON.parse(raw);
  if (!value || value.supplierId !== supplierId || typeof value.request !== "string" ||
      !id.test(value.request) || !Number.isSafeInteger(value.amount) || value.amount <= 0) {
    throw Error("Invalid payout record");
  }
  return { supplierId, request: value.request, amount: value.amount };
}

export function retainPayout(storage: Storage, supplierId: string, amount: number) {
  const existing = retainedPayout(storage, supplierId);
  if (existing) {
    if (existing.amount !== amount) throw Error("Unresolved payout");
    return existing;
  }
  if (!Number.isSafeInteger(amount) || amount <= 0) throw Error("Invalid amount");
  const request = Array.from(crypto.getRandomValues(new Uint8Array(12)), x => x.toString(16).padStart(2, "0")).join("");
  const value = { supplierId, request, amount };
  storage.setItem(storageKey(supplierId), JSON.stringify(value));
  if (retainedPayout(storage, supplierId)?.request !== request) throw Error("Payout storage unavailable");
  return value;
}

export function confirmPayout(storage: Storage, value: PayoutRequest, result: { request: string; status: string }) {
  const retained = retainedPayout(storage, value.supplierId);
  if (retained?.request !== value.request || retained.amount !== value.amount || result.request !== value.request ||
      !["pending", "approved", "rejected"].includes(result.status)) throw Error("Unconfirmed payout");
  storage.removeItem(storageKey(value.supplierId));
}

export const payoutLabels = {
  pending: "در انتظار تأیید مدیر",
  approved: "تأیید مدیر ثبت شده است. کسر از کیف پول نیاز به تطبیق دارد و واریز بانکی تأیید نشده است",
  rejected: "درخواست رد شد",
};
