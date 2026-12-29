import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { fragranceFacets, fragranceOptions, parseFragranceFilters } from "@/lib/fragrance-labels";
import { fragranceSchema } from "@/lib/validations/fragrance";
import { useCatalogFilters } from "@/hooks/use-catalog-filters";
import { buildQueryString, publicProductKeys } from "@/hooks/use-public-products";
import { buildCatalogMetadata } from "@/lib/catalog-seo";

const navigation = vi.hoisted(() => ({ params: new URLSearchParams(), replace: vi.fn() }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => navigation.params,
  useRouter: () => ({ replace: navigation.replace }),
}));

function catalog(query: string) {
  navigation.params = new URLSearchParams(query);
  let state!: ReturnType<typeof useCatalogFilters>;
  function Probe() {
    state = useCatalogFilters();
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return state;
}

describe("fragrance catalog filters", () => {
  it.each(fragranceFacets)("accepts only canonical %s choices", (key) => {
    const schema = fragranceSchema.shape[key];
    for (const value of Object.keys(fragranceOptions(key))) {
      expect(schema.safeParse(key === "season" || key === "occasion" ? [value] : value).success).toBe(true);
      expect(parseFragranceFilters(new URLSearchParams({ [key]: value }))).toEqual({ [key]: value });
    }
    expect(parseFragranceFilters(new URLSearchParams({ [key]: "invalid" }))).toBeNull();
    expect(parseFragranceFilters(new URLSearchParams(`${key}=&${key}=`))).toBeNull();
  });

  it("hydrates selections, counts them and isolates the actual list request and key", () => {
    const state = catalog("page=2&gender=women&occasion=daily&discounted=true");
    expect(state.activeFilterCount).toBe(2);
    expect(state.page).toBe(2);
    expect(state.pageHref(3)).toBe("/products?page=3&gender=women&occasion=daily&discounted=true");
    const params = { ...state.queryParams, page: state.page };
    expect(Object.fromEntries(new URLSearchParams(buildQueryString(params)))).toEqual({
      page: "2", gender: "women", occasion: "daily", discounted: "true", sort: "newest",
    });
    expect(publicProductKeys.list(params)).not.toEqual(publicProductKeys.list({ ...params, gender: "men" }));
    const unfiltered = catalog("page=2&discounted=true");
    expect(publicProductKeys.list(params)).not.toEqual(
      publicProductKeys.list({ ...unfiltered.queryParams, page: unfiltered.page })
    );
  });

  it("resets pagination, preserves other filters and clears one or all", () => {
    const state = catalog("page=4&season=summer&brand=b&discounted=true");
    state.setFragrance("season", "winter");
    expect(navigation.replace).toHaveBeenLastCalledWith("/products?season=winter&brand=b&discounted=true", { scroll: false });
    state.setFragrance("season", "");
    expect(navigation.replace).toHaveBeenLastCalledWith("/products?brand=b&discounted=true", { scroll: false });
    state.clearFilters();
    expect(navigation.replace).toHaveBeenLastCalledWith("/products", { scroll: false });
    expect(catalog("").activeFilterCount).toBe(0);
  });

  it("keeps the clean canonical indexable and every fragrance URL noindex, follow", () => {
    const clean = buildCatalogMetadata({});
    expect(clean.robots).toEqual({ index: true, follow: true });
    for (const [key] of fragranceFacets) {
      const meta = buildCatalogMetadata({ [key]: Object.keys(fragranceOptions(key))[0], page: "2" });
      expect(meta.robots).toEqual({ index: false, follow: true });
      expect(meta.alternates).toEqual(clean.alternates);
    }
  });
});
