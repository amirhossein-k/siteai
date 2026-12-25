// Resolve hook: "@/x" → <repo>/src/x(.ts|.js); forces "module" format for
// the ESM-syntax .js model files under src/. Standard Node loader hook.
import { pathToFileURL, fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import path from "node:path";

const SRC = fileURLToPath(new URL("../../src/", import.meta.url));
const CANDIDATES = ["", ".ts", ".tsx", ".js", "/index.ts", "/index.js"];

export async function resolve(specifier, context, next) {
  if (specifier.startsWith("@/")) {
    const base = path.join(SRC, specifier.slice(2));
    for (const ext of CANDIDATES) {
      const candidate = base + ext;
      if (existsSync(candidate) && !candidate.endsWith("/")) {
        const url = pathToFileURL(candidate).href;
        if (candidate.endsWith(".js")) {
          return { url, format: "module", shortCircuit: true };
        }
        return { url, shortCircuit: true };
      }
    }
  }
  return next(specifier, context);
}
