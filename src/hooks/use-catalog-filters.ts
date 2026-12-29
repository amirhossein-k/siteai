"use client";

import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { parsePageParam } from "@/lib/pagination";
import {
  fragranceFacets,
  parseFragranceFilters,
  type FragranceFacet,
} from "@/lib/fragrance-labels";

export function fragranceFilterHref(
  current: URLSearchParams,
  facet: FragranceFacet,
  value: string
) {
  const next = new URLSearchParams(current);
  next.delete("page");
  if (value) next.set(facet, value);
  else next.delete(facet);
  const qs = next.toString();
  return qs ? `/products?${qs}` : "/products";
}

export interface CatalogFilterValues {
  search?: string;
  category?: string;
  brand?: string;
  tag?: string;
  sort: string;
  /**
   * Attribute facet selections (Session 47 extension): the KEY is the nested
   * query-param name `attributes[<slug>]`, consumed by the generic
   * buildQueryString without any data-flow changes — the Session 47 seam.
   */
  [key: string]: string | number | undefined;
}

/**
 * Shared catalog filter state (Session 47).
 *
 * Owns the filter state for the storefront catalog page and maps it to the
 * query params consumed by usePublicProducts. Centralizes the concerns that
 * the page previously duplicated per filter:
 *   - filter state (useState — filters stay LOCAL state, per locked design)
 *   - PAGE state (Session 76 — URL-DRIVEN: derived from `?page=` via
 *     useSearchParams; the URL is the single source of truth so pagination
 *     links are real crawlable <a> elements, back/forward works, and direct
 *     URL loading lands on the right page)
 *   - page reset whenever any filter changes (strips `?page` from the URL)
 *   - active filter count + query-param mapping
 *
 * Session 47 extension: attribute facets are stored as a `selectedAttributes`
 * slug → value map and serialized into `attributes[<slug>]=<value>` params.
 * Adding a future facet = one more state field + one entry in queryParams +
 * one FilterChipGroup in the page. No flow rewrite.
 */
export function useCatalogFilters() {
  const [searchQuery, setSearchQuery] = useState("");
  // Session 48: 300ms search debounce. The input value stays immediate
  // (searchQuery), but the term is only pushed into queryParams after a quiet
  // pause, so every keystroke no longer triggers a network request. Keeps the
  // useState architecture — no useSearchParams migration.
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [selectedCategory, setSelectedCategory] = useState<string>("");
  const [selectedBrand, setSelectedBrand] = useState<string>("");
  const [selectedTag, setSelectedTag] = useState<string>("");
  const [selectedAttributes, setSelectedAttributes] = useState<
    Record<string, string>
  >({});
  const [sortBy, setSortBy] = useState("newest");
  const [minPrice, setMinPrice] = useState("");
  const [maxPrice, setMaxPrice] = useState("");
  // Rating filter: "" = any, otherwise "1".."5" (approved-review average >= n).
  const [minRating, setMinRating] = useState("");
  const [urlSeeded, setUrlSeeded] = useState(false);

  // Session 76 — URL-driven page. Derived from `?page=` (parsePageParam
  // coerces missing/malformed values to 1); the URL is the single source of
  // truth for the page, so the real <a> pagination links + back/forward +
  // direct loads all work natively.
  const searchParams = useSearchParams();
  const router = useRouter();
  const page = parsePageParam(searchParams.get("page"));
  // Session 79 — discounted catalog lens. URL-DERIVED (like `page`): only the
  // exact string "true" activates the lens; absent / false / 1 = the normal
  // full catalog. Deliberately NOT local state and NOT in the one-time seed
  // effect below — the URL is the single source of truth for the lens, so
  // direct loads, back/forward and the homepage rail link all work natively.
  const isDiscounted = searchParams.get("discounted") === "true";
  // URL-backed like the discounted lens: direct links, pagination and
  // back/forward all use the same selection, including on the first request.
  const selectedFragrance = useMemo(
    () => parseFragranceFilters(searchParams) ?? {},
    [searchParams]
  );
  const setFragrance = useCallback((key: FragranceFacet, value: string) => {
    router.replace(fragranceFilterHref(searchParams, key, value), { scroll: false });
  }, [router, searchParams]);

  // Debounce the search term (Session 48): commit the query value 300ms after
  // the last keystroke (timer effect — the async commit in the callback is
  // the legitimate effect use). An empty term is cleared synchronously below
  // via a guarded render-phase adjustment, not in the effect body.
  useEffect(() => {
    if (!searchQuery) return;
    const timer = setTimeout(() => setDebouncedSearch(searchQuery), 300);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  // Clear the committed (debounced) term the moment the input empties — the
  // React-documented "adjust state during render" pattern (guarded, so it only
  // fires when they actually differ; compliant with set-state-in-effect).
  if (!searchQuery && debouncedSearch !== "") {
    setDebouncedSearch("");
  }

  // Session 50 — one-time URL param seed. Links from the homepage
  // (/products?category=…&brand=…&search=…&sort=…) pre-filter the catalog on
  // first mount. With no params present this changes nothing — the state
  // architecture stays untouched (useState remains the source of truth).
  // Session 50 — one-time URL param seed.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (typeof window === "undefined") return;

    const params = new URLSearchParams(window.location.search);
    setUrlSeeded(true);
    const category = params.get("category");
    const brand = params.get("brand");
    const tag = params.get("tag");
    const search = params.get("search");
    const sort = params.get("sort");
    const min = params.get("minPrice");
    const max = params.get("maxPrice");
    const rating = params.get("minRating");

    if (min && /^\d+$/.test(min)) setMinPrice(min);
    if (max && /^\d+$/.test(max)) setMaxPrice(max);
    if (category) setSelectedCategory(category);
    if (rating && /^[1-5]$/.test(rating)) setMinRating(rating);
    if (brand) setSelectedBrand(brand);
    if (tag) setSelectedTag(tag);
    if (search) setSearchQuery(search);

    if (
      sort &&
      [
        "newest",
        "best_selling",
        "price_asc",
        "price_desc",
        "name",
        "oldest",
        "rating_desc",
      ].includes(sort)
    ) {
      setSortBy(sort);
    }
  }, []);
  /* eslint-enable react-hooks/set-state-in-effect */

  // Reset to page 1 whenever any filter changes. Page is DERIVED from the
  // URL. Record the first fingerprint after hydration so a direct filtered
  // page keeps its page number. Only later edits strip the page parameter.
  const filterFingerprint =
    searchQuery +
    "|" +
    selectedCategory +
    "|" +
    selectedBrand +
    "|" +
    selectedTag +
    "|" +
    JSON.stringify(selectedAttributes) +
    "|" +
    sortBy + "|" + minPrice + "|" + maxPrice + "|" + minRating;
  const prevFingerprintRef = useRef<string | null>(null);
  useEffect(() => {
    // The initial URL seed is not a user edit, even on a filtered page 2+.
    if (!urlSeeded) return;
    if (prevFingerprintRef.current === filterFingerprint) return;
    const initial = prevFingerprintRef.current === null;
    prevFingerprintRef.current = filterFingerprint;
    if (initial) return;
    if (searchParams.get("page") !== null) {
      const next = new URLSearchParams(searchParams.toString());
      next.delete("page");
      const qs = next.toString();
      router.replace(qs ? `/products?${qs}` : "/products", { scroll: false });
    }
  }, [filterFingerprint, searchParams, router, urlSeeded]);

  const activeFilterCount = useMemo(() => {
    let count = 0;
    if (searchQuery) count++;
    if (selectedCategory) count++;
    if (selectedBrand) count++;
    if (selectedTag) count++;
    count += Object.keys(selectedAttributes).length;
    count += Object.keys(selectedFragrance).length;
    if (sortBy !== "newest") count++;
    if (minPrice || maxPrice) count++;
    if (minRating) count++;
    return count;
  }, [
    searchQuery,
    selectedCategory,
    selectedBrand,
    selectedTag,
    selectedAttributes,
    selectedFragrance,
    sortBy,
    minPrice, maxPrice,
    minRating,
  ]);

  const queryParams = useMemo<CatalogFilterValues>(() => {
    const params: CatalogFilterValues = {
      ...selectedFragrance,
      search: debouncedSearch || undefined,
      category: selectedCategory || undefined,
      brand: selectedBrand || undefined,
      tag: selectedTag || undefined,
      sort: sortBy,
      minPrice: minPrice || undefined,
      maxPrice: maxPrice || undefined,
      minRating: minRating || undefined,
    };
    // Session 79 — forward the URL-derived discounted lens to the API (the
    // server stays authoritative for active-window membership).
    if (isDiscounted) params.discounted = "true";
    // Attribute facets serialize as nested attributes[<slug>]=<value> params.
    for (const [slug, value] of Object.entries(selectedAttributes)) {
      if (value) params[`attributes[${slug}]`] = value;
    }
    return params;
  }, [
    debouncedSearch,
    selectedCategory,
    selectedBrand,
    selectedTag,
    selectedAttributes,
    selectedFragrance,
    sortBy,
    isDiscounted,
    minPrice, maxPrice,
    minRating,
  ]);

  /** Set/clear one attribute value (empty value clears the selection). */
  const setAttribute = useCallback((slug: string, value: string) => {
    setSelectedAttributes((prev) => {
      const next = { ...prev };
      if (value) next[slug] = value;
      else delete next[slug];
      return next;
    });
  }, []);

  const clearFilters = useCallback(() => {
    setSearchQuery("");
    setDebouncedSearch("");
    setSelectedCategory("");
    setSelectedBrand("");
    setSelectedTag("");
    setSelectedAttributes({});
    setSortBy("newest");
    setMinPrice("");
    setMaxPrice("");
    setMinRating("");
    // Clear-all owns this navigation. Avoid a second page reset based on
    // the old URL while the router is still replacing it.
    if (isDiscounted || searchParams.has("page") || fragranceFacets.some(([key]) => searchParams.has(key))) {
      prevFingerprintRef.current = null;
      router.replace("/products", { scroll: false });
    }
  }, [searchParams, router, isDiscounted]);

  /**
   * Session 76 — build the real `<a>` href for a catalog page number,
   * preserving every current URL param (seed params like category/brand/
   * search/sort survive paging). The catalog component stays mounted across
   * the client-side navigation, so the local filter state survives too.
   */
  const pageHref = useCallback(
    (n: number) => {
      const next = new URLSearchParams(searchParams.toString());
      // Page 1 → the CLEAN /products URL (never a ?page=1 that would duplicate
      // the canonical form); page 2+ carry ?page=N.
      if (n === 1) next.delete("page");
      else next.set("page", String(n));
      const qs = next.toString();
      return qs ? `/products?${qs}` : "/products";
    },
    [searchParams]
  );

  return {
    searchQuery,
    setSearchQuery,
    selectedCategory,
    setSelectedCategory,
    selectedBrand,
    setSelectedBrand,
    selectedTag,
    setSelectedTag,
    selectedAttributes,
    setAttribute,
    selectedFragrance,
    setFragrance,
    sortBy,
    setSortBy,
    page,
    pageHref,
    isDiscounted,
    minPrice, maxPrice, setMinPrice, setMaxPrice,
    minRating, setMinRating,
    activeFilterCount,
    queryParams,
    clearFilters,
  };
}
