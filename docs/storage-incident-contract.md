# Storage Serving Incident — Tier 1 Contract (Incident Design V3–V6)

This document is the operational contract for the Tier 1 incident layer
implemented under the Incident Design reviews V3–V6. It states what the
system GUARANTEES and — equally important — what it does NOT.

## 1. Components

| File | Responsibility |
|---|---|
| `src/models/StorageServingIncident.js` | Durable incident record; unique partial index on `incidentKey`; NO TTL |
| `src/lib/storage-incident.ts` | Dual-write recording (independent DB/log outcomes), state machine, resolution contract |
| `src/lib/storage-incident-reconcile.ts` | Atomic claim, exact-key read probe, fail-closed reference scan, seven-condition re-mark |
| `src/app/api/storage-incidents/reconcile/route.ts` | MANUAL admin-only reconciliation trigger (no cron, no webhook) |
| `src/app/api/upload/route.ts` (reject path) | Incident creation with the same `correlationId`; independent persistence outcome in the 502 body |

## 2. Dual-write durability matrix

The DB write and the console write have INDEPENDENT outcomes
(`dbWriteStatus` / `logWriteStatus`), reported separately in the 502 body.
**Console success is never proof of durability.**
**Attempt-history semantics (F-3):** `logWriteStatus` is written into the row
WITHIN the same atomic `create()` — there is no second update. On a duplicate
(`incidentKey` conflict) the EXISTING row is returned unchanged: the returned
`logWriteStatus`/result reflects the CURRENT call, the row keeps the FIRST
attempt's values, and no overwrite happens. On an unknown DB outcome the one
re-read may return a row whose `logWriteStatus` belongs to the first attempt —
explicit and non-overwriting.

| # | dbWrite | logWrite | Durable? | Recovery |
|---|---|---|---|---|
| 1 | succeeded | any | **yes** (relative, see §3) | reconciliation / manual |
| 2 | failed | succeeded | **no** | console only; re-read on next pass |
| 3 | unknown | any | **undetermined** | re-read by `incidentKey` decides; NO blind retry |
| 4 | failed/unknown + both Mongo and sink unavailable | — | **no guarantee** | event may be lost; `persistenceLimitation` records this |

A MongoDB outbox CANNOT cover a MongoDB outage — this limitation is explicit
and permanent for Tier 1.

## 3. Durability truth table

| Axis | Status | Basis |
|---|---|---|
| `processCrashDurability` | **proven (relative)** | With a MongoDB ack, an application process crash alone does not remove the row. NOTE: the connection uses the driver DEFAULT write concern — `src/lib/dbConnect.js` passes only `dbName` + `bufferCommands: false`; no explicit writeConcern exists in the source. |
| `primaryFailoverDurability` | **not proven** | No replica-set/topology evidence exists in the repository. |
| `infrastructureFailureDurability` | **not proven** | No backup/infrastructure evidence exists in the repository. |
| MongoDB unavailable | **not provable in Tier 1** | Only console output remains. |
| Console/sink unavailable | **best-effort only** | Never durable. |

## 4. Resolution contract

- `originIncidentResolved` = `"true"` iff `originServingBlocked === "true"` AND
  `cleanupResolved === "true"` (cleanup proof = exact-key `NoSuchKey/NotFound`
  probe; HTTP 2xx of DeleteObject is `delete_2xx_unverified` and never resolves).
- `endUserExposureResolved` = `"unknown"` in the current architecture: external
  cache evidence (reverse proxy / CDN / browser) does not exist in the source
  and has not been verified operationally. Risk acceptance NEVER flips it.
- `resolutionScope` = `"origin_only"` while end-user exposure is unknown.
  `incidentResolved=true` may never be displayed without `resolutionScope`,
  `endUserExposureResolved` and `residualRisk`.
- `operationallyClosed` requires `originIncidentResolved=true` +
  `humanAcknowledged` + a COMPLETE `residualRiskAcceptance` (real actor,
  timestamp, scope, evidence, review date, explicit non-mitigation
  acknowledgement) **+ `alertDeliveryStatus === "confirmed"`** (FINAL POLICY
  ALIGNMENT). Tier 1 has NO sink → the honest value is `not_configured` and
  closure is IMPOSSIBLE with reason `alert_delivery_not_configured`; a plain
  `unknown` also blocks closure (`alert_delivery_unknown`).
  **`unknown_with_limit_reached` NEVER satisfies the gate — even with a
  complete attempt-evidence bundle** (reason
  `alert_delivery_never_confirmed`): reaching the attempt limit proves
  delivery FAILED, not delivered, and risk acceptance cannot bypass this
  gate. The evidence bundle fields (`alertAttemptCount`, `alertAttemptLimit`,
  `alertLastAttemptAt`, `alertLastErrorCode`, `alertDeliveryEvidence`) stay
  null/`not_configured` until a real sink exists and are reserved for future
  sink diagnostics only.
- `permanently_failed` means ONLY "no further automated attempts" — never
  "failure proven"; reopen is human-only with fresh evidence.

## 5. Recovery safety (reconciliation)

- ONE worker per incident via an atomic conditional claim; stale claims are
  reclaimable after 5 minutes (crashed workers cannot wedge the incident).
- NEVER claims `escalated` / `permanently_failed` / `resolved`.
- Storage interaction is READ-ONLY (exact-key `GetObject` probe) except the
  atomic conditional MARK, allowed only under the seven V3 conditions:
  exact key, provenance, exact `recordId`, record key/purpose/namespace match,
  complete reference scan, no active reference, atomic `deleteMarkedAt: null`
  update, race handling by re-read, actor + `recoveryOperationId` recorded.
- NO physical deletion, NO auto-unmark, NO prefix/bulk operations — ever.
- Every operation lands in `recoveryOps[]` with an independent operation id.
- **Claim ownership (F-2):** the claim token (`reconcile:<operationId>`) is
  the ownership identity. EVERY state/audit write is ownership-filtered
  (`claimedBy` = the current worker's token); the FINAL update additionally
  pins `status:"retrying"`. A stale worker whose claim was reclaimed gets
  `matchedCount: 0` → `ownership_lost`, performs NO state change, NO blind
  retry; it re-reads to report the current owner. A fresh claim can never be
  taken away (the atomic `$or: claimedAt null/<cutoff` filter), while a
  crashed worker's stale claim is always reclaimable (`retrying` is in the
  claimable set for exactly this reason).
- Any `unknown` → no domain change; `outcome_unknown` (failed read) or
  `escalated` (record missing, active reference, lost race).

## 6. Privacy

- `recordId` is DB-only: never in logs, never in responses.
- `key` appears in the server-side operator log and admin-only reconciliation
  responses — it is required for manual recovery and is not a credential;
  never in client-facing upload responses.
- `lastErrorCode` and `recoveryOps[].detail` are short sanitized codes only.
- No secrets, signed URLs, provider endpoints or raw error messages anywhere.

## 7. Retention

No TTL index; no automatic deletion. Incidents are audit records (same policy
as `SmsLog`). Human/owner decisions on long-term retention are future work.

## 8. Known limitations (honest)

1. No external alert sink → delivery/acknowledgement is a future owner decision.
2. No scheduler/cron → reconciliation runs only when an admin invokes it.
3. MongoDB outage durability is NOT covered (§2 row 4).
4. Parspack-specific behaviors (delete-of-missing-key idempotency, AbortSignal
   behavior, exact `NoSuchKey` surfacing) are UNVERIFIED — the contract treats
   ambiguous outcomes as `unknown` everywhere.
5. The driver-default write concern means failover/infrastructure durability
   is unproven; a stronger per-operation writeConcern is a Phase-2 owner
   decision and must never be equated with backup/infrastructure durability.
