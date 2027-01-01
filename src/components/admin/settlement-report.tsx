"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { formatPrice } from "@/lib/utils";
import type { reconcileWallet } from "@/lib/settlement-reconciliation";

type Report = ReturnType<typeof reconcileWallet> & { epoch: string; cutoff: string; next: string | null };
export function SettlementReport() {
  const [report, setReport] = useState<Report>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const read = async (previous?: Report) => {
    setLoading(true);
    setError(false);
    try {
      const query = previous?.next ? "?" + new URLSearchParams({
        after: previous.next, cutoff: previous.cutoff, epoch: previous.epoch,
      }).toString() : "";
      const response = await fetch("/api/admin/settlement/reconciliation" + query, { cache: "no-store" });
      const result = await response.json();
      if (!response.ok || !result.history || !result.supplier) throw Error("Incomplete report");
      setReport(result);
    } catch {
      setReport(undefined);
      setError(true);
    } finally { setLoading(false); }
  };
  const amount = (value: number | null) => value === null ? "نامشخص" : formatPrice(value);
  return (
    <section dir="rtl" className="space-y-2 text-sm">
      <Button variant="outline" disabled={loading} onClick={() => read()}>گزارش تطبیق مالی در وضعیت توقف</Button>
      {error && <p role="alert">گزارش در دسترس نیست. توقف عملیات و شناسه دوره را بررسی کنید.</p>}
      {report && (
        <div className="space-y-2 rounded-lg border p-4">
          <p role="status">{report.status === "incomplete" ? "سابقه ناقص است" : "نیازمند بررسی مالی"} · مانده آغازین تأیید نشده است</p>
          <p>فروشنده <bdi>{report.supplier}</bdi> · دوره <bdi>{report.epoch}</bdi> · <bdi>{report.cutoff}</bdi></p>
          <p>مانده ثبت‌شده {amount(report.history.balance)} · رزرو {amount(report.history.reserve)} · قابل برداشت {amount(report.history.available)}</p>
          <p>مانده آغازین ثبت‌شده {amount(report.history.recordedOpening)} · ردیف‌های دفتر {report.history.ledger.length}</p>
          {report.history.activeReceipt && <p>رسید باز در کیف پول</p>}
          {report.history.held.map((item, index) => <p key={index}>عملیات متوقف <bdi>{item.id ?? item.kind} / {item.phase}</bdi> · {amount(item.amount)}</p>)}
          {report.history.reservations.map(item => <p key={item.id}>درخواست <bdi>{item.id}</bdi> · {amount(item.amount)} {item.uncertain && "· نیازمند بررسی"}</p>)}
          <p>موارد بررسی <bdi>{report.discrepancies.join("، ")}</bdi></p>
          <p className="break-all">اثر انگشت سابقه <bdi>{report.history.digest}</bdi></p>
          {report.next && <Button disabled={loading} variant="outline" onClick={() => read(report)}>فروشنده بعدی</Button>}
        </div>
      )}
    </section>
  );
}
