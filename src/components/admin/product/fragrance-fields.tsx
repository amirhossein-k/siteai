import { useWatch, type UseFormReturn } from "react-hook-form";
import type { ProductFormData } from "@/lib/validations/product";
import {
  fragranceGroups, fragranceLabels, fragranceScalars, noteLayers,
} from "@/lib/fragrance-labels";
import { Input } from "@/components/ui/input";

const control = "mt-1.5 w-full rounded-md border border-input bg-background px-3 py-2 text-sm";

export function FragranceFields({ form }: { form: UseFormReturn<ProductFormData> }) {
  const { setValue } = form;
  const values = useWatch({ control: form.control });
  const options = { shouldDirty: true, shouldValidate: true };
  return (
    <details dir="rtl" className="rounded-xl border bg-card p-5 text-card-foreground">
      <summary className="cursor-pointer font-semibold">مشخصات عطر و ادکلن (اختیاری)</summary>
      <div className="mt-5 space-y-5 text-sm">
        <fieldset>
          <legend className="font-medium">هرم بویایی</legend>
          <p className="mb-3 text-muted-foreground">نت‌ها را با ویرگول یا خط جدید جدا کنید.</p>
          <div className="grid gap-3 md:grid-cols-3">
            {noteLayers.map(([key, label]) => (
              <label key={key}>
                {label}
                <textarea
                  className={control}
                  rows={3}
                  defaultValue={values[key]?.join("، ")}
                  onChange={(event) => {
                    const notes = event.target.value.split(/[،,\n]/).map(s => s.trim()).filter(Boolean);
                    setValue(key, notes, options);
                  }}
                />
              </label>
            ))}
          </div>
        </fieldset>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {fragranceScalars.map(([key, label]) => (
            <label key={key}>
              {label}
              <select
                className={control}
                value={values[key] ?? ""}
                onChange={event => {
                  const value = event.target.value;
                  if (!value) setValue(key, null, options);
                  else if (Object.hasOwn(fragranceLabels[key], value)) {
                    setValue(key, value as ProductFormData[typeof key], options);
                  }
                }}
              >
                <option value="">انتخاب نشده</option>
                {Object.entries(fragranceLabels[key]).map(([value, name]) => (
                  <option key={value} value={value}>{name}</option>
                ))}
              </select>
            </label>
          ))}
          {([["countryOfOrigin", "کشور سازنده"], ["barcode", "بارکد"]] as const).map(([key, label]) => (
            <label key={key}>
              {label}
              <Input
                className="mt-1.5"
                value={values[key] ?? ""}
                onChange={event => setValue(key, event.target.value || null, options)}
              />
            </label>
          ))}
          <label>
            سال عرضه
            <Input
              className="mt-1.5"
              type="number"
              value={values.releaseYear ?? ""}
              onChange={event => setValue("releaseYear", event.target.value ? event.target.valueAsNumber : null, options)}
            />
          </label>
        </div>
        {fragranceGroups.map(([key, label]) => (
          <fieldset key={key}>
            <legend className="mb-2 font-medium">{label}</legend>
            <div className="flex flex-wrap gap-3">
              {Object.entries(fragranceLabels[key]).map(([value, name]) => {
                const selected: string[] = (values[key] ?? []).filter(item => item !== undefined);
                return (
                  <label key={value} className="flex cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      checked={selected.includes(value)}
                      onChange={event => {
                        const next = event.target.checked
                          ? [...selected, value]
                          : selected.filter(item => item !== value);
                        setValue(key, next as ProductFormData[typeof key], options);
                      }}
                    />
                    {name}
                  </label>
                );
              })}
            </div>
          </fieldset>
        ))}
      </div>
    </details>
  );
}
