// Node module-registration hook for the orphan reporter (Phase C-7-E).
// Resolves the repo's "@/..." path aliases and forces ESM parsing for the
// ESM-syntax .js model files under src/ (the package itself is CommonJS).
// Standard Node mechanism only — no dependencies, no build artifacts.
import { register } from "node:module";
register("./resolve-hook.mjs", import.meta.url);
