"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { ArrowLeft, ArrowRight, RotateCcw, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { fragranceFacets, fragranceOptions } from "@/lib/fragrance-labels";
import type { Recommendation } from "@/lib/scent-finder";
import { formatPrice, toLatinDigits } from "@/lib/utils";

const questions = [
  ["fragranceFamily", "کدام خانوادهٔ بویایی را می‌پسندید؟"],
  ["budget", "حداکثر بودجه‌تان چند تومان است؟"],
  ["season", "عطر را برای کدام فصل می‌خواهید؟"],
  ["occasion", "بیشتر کجا از این عطر استفاده می‌کنید؟"],
  ["longevity", "چه میزان ماندگاری را ترجیح می‌دهید؟"],
] as const;

function Results({ items }: { items: Recommendation[] }) {
  return (
    <div className="space-y-4">
      {items.length === 0 ? (
        <p className="leading-8 text-sf-dim">
          عطری با این انتخاب‌ها پیدا نشد. بودجه را بیشتر کنید یا یکی از ترجیحات را حذف کنید.
        </p>
      ) : (
        <ol className="space-y-3">
          {items.map(item => (
            <li key={item.slug} className="rounded-2xl border border-sf-line bg-sf-card p-4">
              <Link
                href={`/products/${encodeURIComponent(item.slug)}`}
                className="flex items-center justify-between gap-3 font-bold text-sf-strong hover:underline"
              >
                <span className="min-w-0 break-words">{item.name}</span>
                <ArrowLeft className="shrink-0" size={18} aria-hidden="true" />
              </Link>
              <p className="mt-2 text-sm text-sf-price">
                {formatPrice(item.price)}{item.variant && ` · ${item.variant}`}
              </p>
              <p className="mt-2 text-sm leading-7 text-sf-dim">
                {item.matches.length ? "هماهنگ با انتخاب شما: " + item.matches.map(({ key, value }) =>
                  `${fragranceFacets.find(([facet]) => facet === key)?.[1]}: ${fragranceOptions(key)[value]}`
                ).join("، ") : "از عطرهای موجود، به ترتیب قیمت"}
              </p>
            </li>
          ))}
        </ol>
      )}
      <Link href="/products" className="inline-block py-2 font-medium text-sf-strong underline underline-offset-4">
        مشاهدهٔ همهٔ محصولات
      </Link>
    </div>
  );
}

export function ScentFinder() {
  const [step, setStep] = useState(0);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [results, setResults] = useState<Recommendation[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const pending = useRef<AbortController | null>(null);
  const [key, question] = questions[step];
  const value = answers[key] ?? "";
  const last = step === questions.length - 1;

  useEffect(() => {
    heading.current?.focus();
  }, [step, results]);

  useEffect(() => () => pending.current?.abort(), []);

  function answer(next: string) {
    setAnswers(previous => ({ ...previous, [key]: next }));
    setError("");
  }

  function restart() {
    setAnswers({});
    setResults(null);
    setError("");
    setStep(0);
  }

  async function advance(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    if (key === "budget" && value && !/^[1-9][0-9]{0,11}$/.test(value)) {
      setError("بودجه را به تومان، با عدد صحیح مثبت و حداکثر ۱۲ رقم وارد کنید.");
      return;
    }
    setError("");
    if (!last) {
      setStep(step + 1);
      return;
    }
    const params = new URLSearchParams();
    for (const [field, choice] of Object.entries(answers)) {
      if (choice) params.set(field, choice);
    }
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    try {
      const response = await fetch(`/api/scent-finder?${params}`, {
        cache: "no-store", credentials: "omit", signal: controller.signal,
      });
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (!controller.signal.aborted) setResults(data.results);
    } catch {
      if (!controller.signal.aborted) setError("پیشنهادها دریافت نشدند. دوباره تلاش کنید.");
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  return (
    <section dir="rtl" className="mx-auto max-w-2xl px-4 py-8 sm:py-14">
      <div className="rounded-3xl border border-sf-line bg-sf-card p-5 shadow-xl sm:p-8">
        <div className="mb-6 flex items-center justify-between gap-2">
          <h1 className="flex items-center gap-2 text-xl font-bold text-sf-strong">
            <Sparkles size={21} aria-hidden="true" /> عطر مناسب من
          </h1>
          <Button type="button" variant="ghost" onClick={restart} disabled={loading}>
            <RotateCcw /> شروع دوباره
          </Button>
        </div>
        {!results && (
          <div className="mb-7">
            <p className="mb-2 text-sm text-sf-dim">
              پرسش {(step + 1).toLocaleString("fa-IR")} از ۵
            </p>
            <progress aria-label="پیشرفت پرسش‌ها" value={step + 1} max={5}
              className="block h-2 w-full overflow-hidden rounded-full accent-blue-600" />
          </div>
        )}
        <h2 ref={heading} tabIndex={-1} className="mb-5 text-lg font-semibold text-sf-strong outline-none">
          {results ? "پیشنهادهای شما" : question}
        </h2>
        {results ? <Results items={results} /> : (
          <form onSubmit={advance}>
            <fieldset disabled={loading}>
              <legend className="sr-only">{question}</legend>
              {key === "budget" ? (
                <div>
                  <label htmlFor="scent-budget" className="mb-2 block text-sm">بودجه به تومان</label>
                  <Input id="scent-budget" inputMode="numeric" autoComplete="off"
                    placeholder="مثلاً ۱۵۰۰۰۰۰" value={value} aria-invalid={!!error}
                    onChange={event => answer(toLatinDigits(event.target.value).trim())} />
                  <p className="mt-2 text-sm text-sf-dim">برای انتخاب بدون سقف قیمت، این قسمت را خالی بگذارید.</p>
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                  {[["", "فرقی ندارد"], ...Object.entries(fragranceOptions(key))].map(([id, label]) => (
                    <label key={id} className="cursor-pointer">
                      <input className="peer sr-only" type="radio" name={key} value={id}
                        checked={value === id} onChange={() => answer(id)} />
                      <span className="flex min-h-12 items-center justify-center rounded-xl border border-sf-line px-2 py-3 text-center text-sm text-sf-strong hover:bg-sf-chip peer-checked:border-blue-500 peer-checked:bg-blue-500/15 peer-checked:font-bold peer-focus-visible:ring-2 peer-focus-visible:ring-blue-500">
                        {label}
                      </span>
                    </label>
                  ))}
                </div>
              )}
            </fieldset>
            {error && <p role="alert" className="mt-4 text-sm text-red-500">{error}</p>}
            <div className="mt-7 flex justify-between gap-2">
              <Button type="button" variant="outline" disabled={!step || loading}
                onClick={() => { setError(""); setStep(step - 1); }}>
                <ArrowRight /> قبلی
              </Button>
              <Button type="submit" loading={loading}>
                {last ? error ? "تلاش دوباره" : "دیدن پیشنهادها" : value ? "بعدی" : "رد کردن و ادامه"} <ArrowLeft />
              </Button>
            </div>
          </form>
        )}
      </div>
    </section>
  );
}
