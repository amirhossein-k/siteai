import { describe, it, expect, vi, afterEach } from "vitest";
import {
  DEFAULT_STOREFRONT_THEME,
  STOREFRONT_THEME_ATTRIBUTE,
  STOREFRONT_THEME_INIT_SCRIPT,
  STOREFRONT_THEME_STORAGE_KEY,
  applyStorefrontTheme,
  getStorefrontThemeServerSnapshot,
  isStorefrontTheme,
  readStorefrontThemeFromDom,
  readStoredStorefrontTheme,
} from "@/lib/storefront-theme";

/**
 * Session 93 — storefront dual-theme module.
 *
 * These tests pin the CONTRACT the CSS depends on: the <html> attribute name,
 * the persistence key, the light default, and the no-DOM safety of every
 * helper (the module is imported by the root Server Component, so it must never
 * touch `window`/`document` at import time).
 */
describe("storefront theme", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([null, "", "invalid", "system", "light", "dark", "blocked"])(
    "initializes and reads saved preference %s using the same fallback",
    (saved) => {
      const getItem = () => {
        if (saved === "blocked") throw new Error("storage blocked");
        return saved;
      };
      let applied = "";
      const documentMock = {
        documentElement: {
          setAttribute: (key: string, value: string) => {
            expect(key).toBe(STOREFRONT_THEME_ATTRIBUTE);
            applied = value;
          },
          getAttribute: () => saved,
        },
      };
      // Execute the actual head script, without browser globals or OS probing.
      new Function("localStorage", "document", STOREFRONT_THEME_INIT_SCRIPT)(
        { getItem }, documentMock
      );
      const expected = saved === "dark" ? "dark" : "light";
      expect(applied).toBe(expected);
      vi.stubGlobal("window", { localStorage: { getItem } });
      vi.stubGlobal("document", documentMock);
      expect(readStoredStorefrontTheme()).toBe(expected);
      expect(readStorefrontThemeFromDom()).toBe(expected);
    }
  );
  it("exposes a stable attribute + storage key", () => {
    expect(STOREFRONT_THEME_ATTRIBUTE).toBe("data-sf-theme");
    expect(STOREFRONT_THEME_STORAGE_KEY).toBe("marloo-storefront-theme");
  });

  it("defaults to light even during SSR", () => {
    expect(DEFAULT_STOREFRONT_THEME).toBe("light");
    expect(getStorefrontThemeServerSnapshot()).toBe("light");
  });

  it("only accepts the two supported themes", () => {
    expect(isStorefrontTheme("dark")).toBe(true);
    expect(isStorefrontTheme("light")).toBe(true);
    expect(isStorefrontTheme("system")).toBe(false);
    expect(isStorefrontTheme("")).toBe(false);
    expect(isStorefrontTheme(null)).toBe(false);
    expect(isStorefrontTheme(undefined)).toBe(false);
    expect(isStorefrontTheme(1)).toBe(false);
  });

  it("ships a render-blocking init script that applies the attribute", () => {
    // Self-invoking, so it can be injected as a bare <script> before paint.
    expect(STOREFRONT_THEME_INIT_SCRIPT.startsWith("(function(){")).toBe(true);
    expect(STOREFRONT_THEME_INIT_SCRIPT.trimEnd().endsWith("})();")).toBe(true);

    // Reads the persisted preference…
    expect(STOREFRONT_THEME_INIT_SCRIPT).toContain(STOREFRONT_THEME_STORAGE_KEY);
    expect(STOREFRONT_THEME_INIT_SCRIPT).toContain("localStorage.getItem");
    // …writes it onto <html>…
    expect(STOREFRONT_THEME_INIT_SCRIPT).toContain(
      "document.documentElement.setAttribute"
    );
    expect(STOREFRONT_THEME_INIT_SCRIPT).toContain(STOREFRONT_THEME_ATTRIBUTE);
    // …validates the stored value…
    expect(STOREFRONT_THEME_INIT_SCRIPT).toContain('t!=="light"');
    expect(STOREFRONT_THEME_INIT_SCRIPT).toContain('t!=="dark"');
    // …falls back to light, and can never throw on blocked storage.
    expect(STOREFRONT_THEME_INIT_SCRIPT).toContain("catch");
    expect(STOREFRONT_THEME_INIT_SCRIPT).toContain('"dark"');
  });

  it("is a pure no-op without a DOM (Node / server render)", () => {
    expect(typeof document).toBe("undefined");
    expect(readStorefrontThemeFromDom()).toBe("light");
    expect(readStoredStorefrontTheme()).toBe("light");
    expect(() => applyStorefrontTheme("light")).not.toThrow();
  });
});
