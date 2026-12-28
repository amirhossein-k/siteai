import path from "node:path";
import { defineConfig } from "vitest/config";

/**
 * MARLOO — real-MongoDB integration test configuration (separate from unit).
 *
 * This config is deliberately NOT referenced by `npm test` (which runs the
 * default `vitest.config.ts`, whose include covers only tests/unit), so the
 * unit suite stays 100% database-free.
 *
 * Real-DB tests only run with an explicit opt-in:
 *
 *   INTEGRATION_MONGO=1 npx vitest run --config vitest.integration.config.ts
 *
 * Without `INTEGRATION_MONGO=1` the globalSetup starts nothing and every
 * integration suite is skipped (`describe.skipIf`).
 *
 * Isolation contract (enforced by tests/integration/mongo-harness.ts):
 *   - the harness starts its OWN temporary `mongod` on 127.0.0.1:27018 only;
 *   - it never reads MONGODB_URI / .env.local and never connects to 27017;
 *   - each test file uses its own throwaway `it_<...>` database.
 *
 * Serial execution: one real mongod instance is shared by the run, and the
 * tests assert single-document atomicity/concurrency, so file parallelism is
 * disabled. The pool stays `forks` (Windows-safe, same as unit tests).
 */
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/integration/**/*.test.ts"],
    pool: "forks",
    fileParallelism: false,
    // Real mongod startup + index builds + concurrency assertions.
    testTimeout: 60_000,
    hookTimeout: 180_000,
    globalSetup: ["tests/integration/mongo-harness.ts"],
  },
  resolve: {
    alias: {
      "@": path.resolve(process.cwd(), "src"),
    },
  },
});
