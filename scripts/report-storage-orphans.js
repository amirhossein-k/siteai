#!/usr/bin/env node
/**
 * DB-only Storage Orphan Reporter (Phase C-7-E) — STRICTLY READ-ONLY.
 *
 * Classifies every File record on three independent dimensions:
 *   - registrationStatus: REGISTERED (MongoDB alone can never prove an
 *     unregistered Storage object exists — see the report's
 *     `storageInventory` note).
 *   - referenceStatus: REFERENCED / ORPHAN_CANDIDATE / UNKNOWN (fail-closed;
 *     ORPHAN_CANDIDATE is a candidate ONLY — never a deletion authorization).
 *   - markStatus: MARKED / UNMARKED (independent; a mark is not a deletion).
 *
 * READ-ONLY guarantee: the report path performs one `find` on File (minimal
 * projection) and read queries per unique key through the Phase 2L scanner.
 * It contains NO storage SDK usage, NO write/update/delete calls, and does
 * not touch the Mark fields. See src/lib/storage-orphan-report.ts.
 *
 * Invocation (operator-run only; NEVER runs automatically):
 *   node scripts/report-storage-orphans.js [--out <report.json>]
 *
 *   --out <path>  write the JSON report to a local file. An existing file is
 *                 never overwritten (the run fails instead). Without --out,
 *                 the report is printed to stdout.
 *
 * Requirements: MONGODB_URI in the environment (the application's normal
 * connection; the project defines no read-only DB user — read-only behavior
 * is enforced by this script's code, not by DB permissions).
 *
 * Exit codes: 0 success; 1 failure (including refused overwrite).
 */
"use strict";
// CJS launcher: require() is intentional (plain-node script, not bundled).
/* eslint-disable @typescript-eslint/no-require-imports */

const { spawnSync } = require("node:child_process");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const mainEntry = path.join(__dirname, "orphan-report", "main.mjs");
const registerEntry = path.join(__dirname, "orphan-report", "register.mjs");

const result = spawnSync(
  process.execPath,
  [
    "--experimental-strip-types",
    "--import",
    pathToFileURL(registerEntry).href,
    mainEntry,
    ...process.argv.slice(2),
  ],
  { stdio: "inherit" }
);

process.exitCode = result.status ?? 1;
