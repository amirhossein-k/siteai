import type { FragranceFields } from "@/types";
import {
  fragranceGroups, fragranceLabels, fragranceScalars, noteLayers,
} from "@/lib/fragrance-labels";

function labelFor(labels: Record<string, string>, value: unknown) {
  return typeof value === "string" && Object.hasOwn(labels, value) ? labels[value] : "";
}

export function FragranceProfile({ product }: { product: FragranceFields }) {
  const layers = noteLayers.map(([key, label]) => {
    const raw = product[key];
    const notes = Array.isArray(raw)
      ? raw.filter(note => typeof note === "string").map(note => note.trim()).filter(Boolean)
      : [];
    return { label, notes };
  }).filter(layer => layer.notes.length);

  const facts = [
    ...fragranceScalars.map(([key, label]) => ({
      label, value: labelFor(fragranceLabels[key], product[key]),
    })),
    ...fragranceGroups.map(([key, label]) => {
      const values = product[key];
      return {
        label,
        value: Array.isArray(values)
          ? values.map(value => labelFor(fragranceLabels[key], value)).filter(Boolean).join("، ")
          : "",
      };
    }),
    { label: "کشور سازنده", value: product.countryOfOrigin?.trim() },
    { label: "سال عرضه", value: product.releaseYear?.toLocaleString("fa-IR", { useGrouping: false }) },
  ].filter(fact => fact.value);

  if (!layers.length && !facts.length) return null;

  return (
    <section dir="rtl" aria-label="پروفایل عطر" className="mt-10 rounded-2xl border border-sf-line bg-sf-card/60 p-5 sm:p-7">
      <h2 className="mb-5 text-lg font-bold">پروفایل عطر</h2>
      <div className={layers.length && facts.length ? "grid gap-7 lg:grid-cols-2" : "space-y-5"}>
        {layers.length > 0 && (
          <div className="space-y-2 text-center">
            <h3 className="mb-3 text-sm font-medium text-muted-foreground">هرم بویایی</h3>
            {layers.map(({ label, notes }, index) => (
              <div
                key={label}
                className="mx-auto rounded-xl border border-primary/15 bg-primary/5 px-3 py-3"
                style={{ width: `${100 - (layers.length - index - 1) * 15}%` }}
              >
                <h4 className="text-sm font-bold text-primary">{label}</h4>
                <p className="mt-1 break-words text-sm leading-7">{notes.join("، ")}</p>
              </div>
            ))}
          </div>
        )}
        {facts.length > 0 && (
          <dl className="grid content-start gap-x-5 gap-y-3 sm:grid-cols-2">
            {facts.map(({ label, value }) => (
              <div key={label} className="border-b border-sf-line pb-3">
                <dt className="text-xs text-muted-foreground">{label}</dt>
                <dd className="mt-1 break-words text-sm font-medium">{value}</dd>
              </div>
            ))}
          </dl>
        )}
      </div>
    </section>
  );
}
