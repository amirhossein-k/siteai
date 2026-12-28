/**
 * Session 44 — full sequential regression runner.
 * Runs every verify-*.js suite one at a time (shared-DB discipline) and
 * reports a PASS/SKIP/FAIL status per suite. Exits 1 on any suite failure,
 * 2 if any suite is skipped (missing script), 0 otherwise.
 *
 * verify-db-reconnect (post-Session 44 bugfix guard) is the FIRST suite and
 * is hermetic — needs no dev server and no MongoDB. When the dev server is
 * down, it still runs; the HTTP suites then SKIP and the run exits 1 with a
 * clear note instead of aborting before any suite executes.
 *
 * HERMETICITY (Session 52 regression fix): the shared login rate-limiter keys
 * (`login:<phone>` max 10/15min and `login_ip:<ip>` max 30/15min in the shared
 * `ratelimits` collection) accumulate across suites — every suite performs
 * real NextAuth logins against the same localhost IP, so after ~30 cumulative
 * logins in a 15-minute window the `login_ip` limiter rejects all later
 * logins (401s) even though each suite passes standalone. Before EACH suite we
 * therefore clear those shared login keys so every suite starts with the same
 * clean rate-limit state it has when run standalone. This ONLY resets test
 * state between isolated runs — the production limiter logic is untouched.
 */
/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS script entry; repository convention for node scripts. */
// Invocation-boundary capture: read the gate value BEFORE any local
// environment-file processing (.env.local). This immutable original value is
// the only source of the real-Storage gate decision.
const INVOCATION_REAL_STORAGE = process.env.REGRESSION_REAL_STORAGE;
const { execSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const {
  getSuiteGateDecision,
  createRealStorageChildEnv,
} = require("./lib/regression-gating");

// Frozen gate environment built only from the invocation-boundary value.
const invocationGateEnv = Object.freeze({
  REGRESSION_REAL_STORAGE: INVOCATION_REAL_STORAGE,
});

const scriptsDir = path.resolve(__dirname);
const suites = [
  "verify-db-reconnect", // hermetic — runs first, needs no server/DB
  "verify-health", // Session 89 — /api/health readiness probe (unauthenticated 200, closed payload shape, no-store, DB "up" cross-checked against a DB-backed route, no secret leakage); production deployment path is covered separately by scripts/verify-deployment.js (needs a build + its own port)
  "verify-notifications",
  "verify-sse",
  "verify-supplier-replies",
  "verify-wishlist-cart",
  "verify-reviews",
  "verify-wishlist",
  "verify-refund",
  "verify-order-cancel",
  "verify-payment-retry",
  "verify-variant-polish",
  "verify-facets",
  "verify-attribute-facets",
  "verify-search",
  "verify-search-suggest",
  "verify-pagination",
  "verify-variants",
  "verify-upload-repro",
  "verify-variants-e2e",
  "verify-upload-formats",
  "verify-concurrency",
  "verify-coupons",
  "verify-payouts",
  "verify-analytics",
  "verify-suppliers",
  "verify-suppliers-onboarding", // Session 66 — admin supplier management (create/promote/deactivate + session revocation + public-surface hiding)
  "verify-supplier-applications", // Session 67 — public supplier application + admin approval queue (customer submit 201/409, admin approve seeds Supplier from application + tokenVersion revoke, reject keeps role, re-apply, notifications)
  "verify-customer-support", // Session 68 — order-linked customer support conversations (create for own paid order / 409 dedupe / cross-customer 404 / cross-supplier 404 / status machine / close+reopen / unread flips / per-message notification dedupe / rate limits)
  "verify-product-discounts", // Session 77 — product discounts / sale pricing (admin create/update 201, supplier strip, invalid 400, effectivePrice + no config leak, discounted=true excludes future/expired/disabled/out-of-stock/inactive, checkout 409 on stale/manipulated price, coupon on discounted subtotal, immutable order snapshot, homepage section)
  "verify-rich-description", // Session 69 — Plate rich product description (authz 401/403, valid rich create + round-trip, unsafe link/image/property rejection, depth/node/size/leaf caps, 2000-char projection, legacy plain-text preserved on rich-less PUT, supplier auto-ownership + same gate, public storefront exposure, derived-description search)
  "verify-variant-wishlist",
  "verify-product-import-export", // Session 51 (before coupons-marketing: creates users/suppliers/products, cleans its own PREFIX'd rows)
  "verify-price-stamp", // Session 93 — price-update indicator (creation-time stamp on admin/supplier/CSV creates, stamp moves ONLY on a pricing-revision change, bounded CAS token 0→n with no unconditional fallback, internal priceVersion/priceLastUpdatedAt never leak, public detail renders the Jalali date+time label only; self-cleaning PREFIX'd fixtures)
  "verify-coupons-marketing",
  "verify-coupon-eligibility", // Session 55 — private/targeted coupons (audience), runs AFTER coupons-marketing (shared-collection wipes)
  "verify-best-sellers", // Session 56 — Product.soldCount ranking, leak scans, refund reversal, CMS block (cleans its own PREFIX'd rows)
  "verify-order-management", // Session 57 — order lifecycle state machine, claim-based transitions, shipping metadata, actor audit, list sort (cleans its own PREFIX'd rows)
  "verify-homepage-cms", // Session 53 — admin CRUD + public composition + visibility rules
  "verify-otp", // Session 62 — SMS OTP auth (REQUIRES the dev server started with SMS_MOCK=1; hermetic otherwise — fails with a clear setup message)
  "verify-password-reset", // Session 84 — password recovery (purpose-scoped reset OTP, closed cooldown oracle, atomic single-use resetToken, tokenVersion revocation, outstanding-OTP invalidation, rate limits)
  "verify-logout", // Session 63 — logout/session termination (real API: signout redirect, session clear, re-login; creates + deletes one customer)
  "verify-session-security", // Session 64 — tokenVersion enforcement (change-password / logout-all / admin revoke; requires SMS_MOCK=1 for the OTP-registered user)
  "verify-telegram-alerts",
  "verify-reports", // Session 81 — accounting-ready reports subsystem (dashboard/sales/orders/payments/refunds/coupons/customers/inventory/P&L + styled multi-sheet xlsx exports; self-cleaning PREFIX'd fixtures)
  "verify-accounting", // Session 82 Phase A — accounting cutover + opening-balance FIFO initialization (consignment→purchased conversion, confirmed opening cost layers + movements, idempotency, authz, rate limits)
  "verify-purchases", // Session 82 Phase B — procurement (PurchaseOrder CRUD, order/receive/pay/cancel, partial+full receiving, exact FIFO cost layers + receipt movements, over-receive 409, idempotent retries, consignment rejection, purchases report)
  "verify-fifo", // Session 82 Phase C — FIFO checkout integration (fifoUnitCost snapshots, purchased-vs-consignment payout safety, rollback/refund/cancel layer restoration, concurrency, variant isolation, fail-safe, report COGS + layer-based inventory valuation)
  "verify-inventory", // Session 82 Phase D — inventory adjustments + movement ledger (positive/negative adjustment FIFO layer semantics, exactly-once idempotency, concurrent no-oversell, variant isolation, consignment stock-only, movement/layer APIs, post-cutover direct-stock-edit enforcement, reconciliation)
  "verify-expenses", // Session 82 Phase E — expense ledger (audited void with required reason, non-void totals, expense report + P&L net profit = grossProfit − operatingExpenses, rate limits)
  "verify-accounting-excel", // Session 82 Phase F — accounting Excel V2 (17-sheet Persian workbook, XLSX parse + reconciliation: Σ COGS rows = P&L COGS, net = gross + discounts, FIFO layer value = inventory value, voided-expense exclusion, authz, export rate limit)
  "verify-sms", // Session 90 — admin business-SMS management (template CRUD + server-derived variables, manual send → SmsLog lifecycle with the mock provider, RBAC 401/403, inactive-template refusal, variable fail-closed validation, send rate limit, logs filters/pagination, OTP isolation: otpcodes untouched; requires SMS_MOCK=1)
];

// Same env-loading convention as the verify suites (no dotenv dependency):
// parse .env.local into plain target env if present. The real-Storage gate key
// is excluded case-insensitively — only the invocation environment counts.
function loadLocalEnvFile(envPath, targetEnv = process.env) {
  if (!fs.existsSync(envPath)) return;
  const envContent = fs.readFileSync(envPath, "utf-8");
  for (const line of envContent.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const value = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, "");
    // Case-insensitive exact key match (Windows env names are case-insensitive).
    if (key.toUpperCase() === "REGRESSION_REAL_STORAGE") continue;
    if (!targetEnv[key]) targetEnv[key] = value;
  }
}

function buildSuiteChildEnv(gateEnv = invocationGateEnv, baseEnv = process.env) {
  // Default gate source is the immutable invocation snapshot. An explicit
  // gateEnv is an intentional programmatic override.
  return createRealStorageChildEnv(baseEnv, gateEnv);
}

// Clear the shared login rate-limit keys (same dbName the server uses via
// src/lib/dbConnect.js). Fail-safe: if the DB is unreachable we only warn —
// the HTTP suites report their own connectivity errors and the hermetic
// verify-db-reconnect suite remains runnable when the server is down.
async function clearLoginRateLimits() {
  try {
    await mongoose.connect(process.env.MONGODB_URI, { dbName: "marlooai" });
    // Session 52 keys + Session 62 OTP keys (verify-otp burns the per-IP OTP
    // budget inside its own suite, so later suites must start clean).
    const res = await mongoose.connection.db
      .collection("ratelimits")
      .deleteMany({
        _id: { $regex: "^rl:(login|login_ip|otp_request|otp_request_ip|otp_verify|password_reset_complete|conversation-create|conversation-msg|accounting-init|accounting-config):" },
      });
    console.log(`  [clean] login/OTP rate-limit state cleared (${res.deletedCount} docs)`);
    await mongoose.disconnect();
  } catch (err) {
    console.warn(`  [clean] WARNING: could not clear login rate-limit state — ${err.message}`);
    try { await mongoose.disconnect(); } catch {}
  }
}

// Pre-flight: the dev server must be up for the HTTP verify suites.
// Uses Node's global fetch (same as the verify suites) — no curl dependency.
async function serverUp() {
  try {
    const res = await fetch("http://localhost:3000/api/auth/csrf", {
      signal: AbortSignal.timeout(5000),
    });
    return res.status === 200;
  } catch {
    return false;
  }
}

if (require.main === module) {
  // CLI-only local env loading: importing this module from tests must not read
  // the repository's real .env.local. The gate snapshot is already captured.
  loadLocalEnvFile(path.resolve(__dirname, "..", ".env.local"));
  serverUp().then((up) => {
    if (up) {
      console.log("Dev server reachable — running " + suites.length + " suites sequentially.\n");
    } else {
      console.warn("WARNING: dev server not reachable at http://localhost:3000 — the hermetic");
      console.warn("verify-db-reconnect suite will still run; all HTTP suites will be skipped.\n");
    }
    runAll(up).then((summary) => {
      if (summary.exitCode !== 0) process.exit(summary.exitCode);
    });
  });
}

async function runAll(serverUp, options = {}) {
const suitesToRun = Array.isArray(options.suites) ? options.suites : suites;
// Default gate source is the immutable invocation snapshot. An explicit
// options.env is an intentional programmatic override used by tests.
const env = options.env || invocationGateEnv;
const log = options.log || console.log;
const write = options.write || ((text) => process.stdout.write(text));
const execSuite =
  options.execSuite ||
  ((name) =>
    execSync(`node scripts/${name}.js`, {
      cwd: path.resolve(__dirname, ".."),
      env: buildSuiteChildEnv(env, process.env),
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 600000,
    }).toString());
const clearRateLimits = options.clearLoginRateLimits || clearLoginRateLimits;

const results = [];
for (const name of suitesToRun) {
  // Phase S3 — fail-closed real-Storage gate, checked BEFORE the suite script
  // is resolved, imported or spawned. A gated suite never executes.
  const gate = getSuiteGateDecision(name, env);
  if (gate.gated) {
    log(`=== ${name} ===\n  SKIP (gated — real-Storage suite disabled; ${gate.reason})\n`);
    results.push({ name, ok: false, skipped: false, gated: true });
    continue;
  }
  const script = path.join(scriptsDir, name + ".js");
  if (!fs.existsSync(script)) {
    console.log(`=== ${name} ===\n  SKIP (missing script)`);
    results.push({ name, ok: false, skipped: true });
    continue;
  }
  if (!serverUp && name !== "verify-db-reconnect") {
    console.log(`=== ${name} ===\n  SKIP (dev server not reachable — HTTP suite)`);
    results.push({ name, ok: false, skipped: true });
    continue;
  }
  // Hermeticity: reset shared login rate-limit state before each suite so a
  // suite never inherits accumulated login counters from earlier suites.
  await clearRateLimits();
  write(`=== ${name} ===\n`);
  try {
    const out = execSuite(name);
    // Summarize the tail: last 6 lines (results block)
    const lines = out.trim().split("\n");
    const tail = lines.slice(-6).join(" | ");
    log(`  PASS (${name})\n  tail: ${tail}\n`);
    results.push({ name, ok: true });
  } catch (err) {
    const out = (err.stdout ? err.stdout.toString() : "") + (err.stderr ? err.stderr.toString() : "");
    const lines = out.trim().split("\n");
    const tail = lines.slice(-15).join("\n  ");
    log(`  FAIL (${name})\n  tail:\n  ${tail}\n`);
    results.push({ name, ok: false });
  }
}

log("==================================================================");
log("  REGRESSION RESULTS");
log("==================================================================");
for (const r of results) {
  const tag = r.gated ? "SKIP (gated)" : r.skipped ? "SKIP" : r.ok ? "PASS" : "FAIL";
  log(`  ${tag}  ${r.name}`);
}
const skipped = results.filter((r) => r.skipped);
const gated = results.filter((r) => r.gated);
const failed = results.filter((r) => !r.ok && !r.skipped && !r.gated);
const passed = results.length - failed.length - skipped.length - gated.length;
log(`\n  Total: ${results.length}  Passed: ${passed}  Failed: ${failed.length}  Skipped: ${skipped.length}  Gated: ${gated.length}`);
log("==================================================================");
let exitCode = 0;
if (failed.length > 0) {
  exitCode = 1;
} else if (!serverUp && skipped.length > 0) {
  log("Dev server was not reachable — only the hermetic suite ran; full regression incomplete (exit 1).");
  exitCode = 1;
} else if (skipped.length > 0) {
  exitCode = 2;
}
return { results, passed, failed, skipped, gated, exitCode };
}

module.exports = { runAll, suites, loadLocalEnvFile, buildSuiteChildEnv };

