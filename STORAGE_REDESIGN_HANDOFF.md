# Marloo Shop — Storage Security Repair Handoff

**Document type:** engineering handoff — refreshed 2026-12-22 after the five-commit integrated audit and Commit 6 documentation refresh
**Repository:** `amirhossein-k/siteai`
**Worktree:** `D:/New folder/site-image-storage-fix`
**Branch:** `fix/image-storage-public-access`
**Five-commit HEAD audited:** `85ce9ceb0dd53e6175780bcfca6bc460b373f14e` (`test(storage): add safe public delivery verification`)
**Production branch:** `master` (not touched)
**Release status:** **NOT release-ready.** B6 external staging/live verification is still **NOT VERIFIED**. No Production, VPS, SSH, Production MongoDB, real Storage, or staging validation was performed.

This document refresh is a separate documentation-only commit on top of the five-commit Storage implementation history. It does not change code, tests, settings, or runtime behavior. Commit 6 is created only for this handoff refresh; its own SHA is not self-referenced here.

No secret, credential, token, bucket name, signed URL, or private object URL appears in this document. Storage configuration is described by environment-variable names only.

---

## 1. Verified Git history and worktree status

### 1.1 Created commits (verified with read-only Git commands)

| # | SHA | Parent SHA | Message | Files |
|---|---|---|---|---:|
| 1 | `b1ae35cf0a7b7babe668543f050f599278998fb7` | `f41fb2a8e7a9c39c6b7ca7ad428fc7ab2302a6d4` | `feat(storage): secure public and private upload delivery` | 19 |
| 2 | `2732a8cb11a85276fa9b2875e29f5a30c0d98ec7` | `b1ae35cf0a7b7babe668543f050f599278998fb7` | `fix(storage): resolve public image delivery across app` | 27 |
| 3 | `855ec384cab8d1e15054884b0f72884432e599c4` | `2732a8cb11a85276fa9b2875e29f5a30c0d98ec7` | `fix(storage): preserve legacy product and CMS images` | 16 |
| 4 | `63a5e8625ee7c3572970c0fb31b1995931838a67` | `855ec384cab8d1e15054884b0f72884432e599c4` | `feat(storage): add conservative orphan reporting` | 8 |
| 5 | `85ce9ceb0dd53e6175780bcfca6bc460b373f14e` | `63a5e8625ee7c3572970c0fb31b1995931838a67` | `test(storage): add safe public delivery verification` | 2 |

The parent chain is exactly linear and matches the table above.

| Commit | Files | Insertions | Deletions |
|---|---:|---:|---:|
| Commit 1 | 19 | 1978 | 114 |
| Commit 2 | 27 | 835 | 51 |
| Commit 3 | 16 | 1309 | 29 |
| Commit 4 | 8 | 1973 | 22 |
| Commit 5 | 2 | 1247 | 0 |
| **Total** | **72 unique files** | — | — |

The five commits contain **72 unique file paths** with no duplicate path across commits.

**Commit 5 is created and verified.** It contains exactly these two added files:
1. `STORAGE_REDESIGN_HANDOFF.md` — this handoff
2. `scripts/verify-image-public-access.js` — read-only app-mediated public image delivery verifier

No Commit 5 candidate or pending claim applies anymore.

### 1.2 Worktree snapshot after the five-commit audit (time-bound; recheck before any operation)

This snapshot was recorded after Commit 5 was created and verified. It is not a permanent guarantee of worktree state; recheck with Git before any staging or commit decision.

- Branch: `fix/image-storage-public-access`
- HEAD at the five-commit audit: `85ce9ceb0dd53e6175780bcfca6bc460b373f14e`
- Index / staged changes: 0
- Modified tracked files (7, unstaged):
  - `.github/workflows/regression.yml`
  - `scripts/run-regression.js`
  - `src/lib/storage-incident-reconcile.ts`
  - `src/lib/storage-incident.ts`
  - `tests/e2e/product-rich-description.spec.ts`
  - `tests/unit/storage-incident-ownership.test.ts`
  - `tests/unit/storage-incident-reconcile.test.ts`
- Untracked actual files (8):
  - `docs/storage-incident-contract.md`
  - `scripts/lib/regression-gating.js`
  - `scripts/lib/storage-cleanup.d.ts`
  - `scripts/lib/storage-cleanup.js`
  - `tests/unit/file-ownership.test.ts`
  - `tests/unit/regression-storage-cleanup.test.ts`
  - `tests/unit/storage-incident.test.ts`
  - `tests/unit/upload-api-route.test.ts`
- `git diff --check`: exit 0

`git status --short` collapses `docs/` and `scripts/lib/` as directories; the actual untracked file count is 8, as listed above.

All committed Storage implementation changes are in Commits 1–5 (72 unique files). The seven modified tracked files and eight untracked files above are residual local work from separate workstreams; they are preserved and unstaged. Commit 6 changes only this Handoff document as a separate documentation commit on top of the five-commit history.

**Historical snapshot note (pre-Commit-5; superseded):** an earlier 2026-12-22 snapshot recorded HEAD `63a5e8625ee7c3572970c0fb31b1995931838a67` with 70 committed files in Commits 1–4, 7 modified tracked files, and 10 untracked entries including the two then-uncommitted Commit 5 candidate files. That state is historical; Commit 5 and this refresh supersede it.

### 1.3 Excluded workstreams preserved outside the Storage commits

- **Tier 1 incident/ownership:** `src/lib/storage-incident.ts`, `src/lib/storage-incident-reconcile.ts`, `docs/storage-incident-contract.md`, `tests/unit/storage-incident.test.ts`, `tests/unit/storage-incident-ownership.test.ts`, `tests/unit/storage-incident-reconcile.test.ts`.
- **Phase S3/regression cleanup:** `.github/workflows/regression.yml`, `scripts/lib/regression-gating.js`, `scripts/lib/storage-cleanup.js`, `scripts/lib/storage-cleanup.d.ts`, `scripts/run-regression.js`, `tests/e2e/product-rich-description.spec.ts`, `tests/unit/regression-storage-cleanup.test.ts`.
- **Excluded mixed-layer tests:** `tests/unit/upload-api-route.test.ts`, `tests/unit/file-ownership.test.ts`.

These paths are not part of the 72 committed Storage files and were not included in Commits 1–5.

### 1.4 PR #44 status

PR #44 state was **not rechecked** because no authorized read-only GitHub source was available in this environment. It was not modified. The branch must not be treated as merged, and PR #44 must remain Draft and unmerged until all release gates are satisfied. Local Git evidence cannot prove its current GitHub state.

---

## 2. Architecture and security invariants

### 2.1 Namespaces and purposes

Upload purposes are a closed enum and choose the storage namespace; visibility is not inferred from MIME type.

| Namespace | Visibility | Delivery |
|---|---|---|
| `public/images/` | Public | App-mediated public delivery (`/public/images/...`) |
| `public/cms/` | Public | App-mediated public delivery (`/public/cms/...`) |
| `private/documents/` | Private | Authenticated private delivery (`/api/files/...`) |
| Legacy `uploads/*` | Legacy, treated as private | Private delivery only; never newly written or made public |

- Public delivery is **app-mediated**: the app streams public objects from storage with server credentials. No bucket policy/ACL change, no public-provider-read requirement, and no signed URL is introduced.
- Private delivery remains authenticated and ownership-controlled. Private and legacy objects are not reachable through the public delivery routes.
- Legacy `uploads/*` read compatibility for historical records is intentional; new writes reject legacy/private references.
- Upload deletion is mark-only (reversible tombstone); orphan reporting is read-only and never authorizes or performs deletion. No object deletion or migration is authorized by this work.

### 2.2 Public asset helpers

In `src/lib/upload-purpose.ts`:
- `isPublicAssetReference` — READ/display validator; accepts the active public storage pair or the exact legacy read-compat pair, public namespaces only.
- `isPublicAssetUrl` — STRICT WRITE/persistence validator; rejects the legacy host+bucket pair.
- `isAllowedImageSrc` — delegates to `isPublicAssetReference`.
- `publicKeyFromStorageUrl` — extracts a public storage key defensively and returns `null` for private/legacy keys.
- Both `publicKeyFromStorageUrl` and `isPublicAssetReference` reject userinfo (`parsed.username`/`parsed.password`); `isPublicAssetUrl` and `isAllowedImageSrc` inherit that rejection.

### 2.3 Public delivery single-decode contract

`src/app/public/images/[...key]/route.ts` and `src/app/public/cms/[...key]/route.ts` call `servePublicObjectFile` in `src/lib/public-delivery.ts`. The rule is:
- Incoming catch-all route segments are already decoded once by the installed Next.js route matcher and are never decoded again.
- `validateDecodedStorageKeySegments` rejects non-strings, empty segments, `.`, `..`, `/`, `\`, NUL, and any surviving `%` (ambiguous/double-encoded input).
- The key is rebuilt under the mounted namespace and re-checked with `isSafeStorageKey` and `classifyStorageKey(key) === namespace`.
- Validation happens before `dbConnect`, `File` lookup, or any storage call.
- Exact public purpose/namespace pairs are required: `product-image` ↔ `public/images`, `cms-image` ↔ `public/cms`.
- A `File` record must exist with `visibility: "public"`, matching purpose/namespace, no `deleteMarkedAt`, and an allowlisted image MIME type; otherwise the route returns a uniform 404.
- GET uses `GetObject`; HEAD uses metadata-only `HeadObject`. Private `private/documents/*` and legacy `uploads/*` are unreachable from these routes.

### 2.4 CMS legacy image preservation

`validateCmsImageField` remains strict for creation and replacements: only `isPublicAssetUrl` (or empty string) is accepted. Update-only preservation accepts a legacy field only when the submitted value exactly equals the same row's stored value (`imageDesktop` / `imageMobile`). A client cannot introduce an arbitrary legacy URL, move a legacy URL to another field, or weaken POST creation validation. Display-time rendering compatibility for stored legacy CMS content is unchanged.

### 2.5 Orphan report coverage and reference inventory

`src/lib/storage-orphan-report.ts` is DB-only, read-only, deterministic, and never deletes objects. It inventories **12 reference locations across 7 collection groups**:

1. `Product.images`
2. `Product.variants[].images`
3. `Product.descriptionRich`
4. `HomepageHeroSlide.imageDesktop`
5. `HomepageHeroSlide.imageMobile`
6. `HomepageCampaignBanner.imageDesktop`
7. `HomepageCampaignBanner.imageMobile`
8. `HomepageGiftCollection.imageDesktop`
9. `HomepageGiftCollection.imageMobile`
10. `Category.image`
11. `Supplier.logo`
12. `Brand.logo`

Collection groups: `products`, `homepageHeroSlides`, `homepageCampaignBanners`, `homepageGiftCollections`, `categories`, `suppliers`, `brands`. Failed or incomplete scans produce unhealthy aggregates (`allCollectionsHealthy: false`) and preserve `UNKNOWN` semantics; such references are never safe orphan candidates. The reporter is a conservative reporting tool and does not authorize deletion.

### 2.6 Read-only app-delivery verification script

`scripts/verify-image-public-access.js` is an opt-in, read-only public image delivery check. It replaces the earlier write-then-delete design and is committed in Commit 5.

Usage:
- Opt-in: `VERIFY_LIVE_STORAGE_ACCESS=1`
- Application origin: `NEXT_PUBLIC_APP_URL`
- Existing key: `VERIFY_PUBLIC_IMAGE_KEY=public/images/...`

Behavior:
- Does **NOT** import Storage SDKs, upload/write/overwrite/delete objects, touch MongoDB or `File` records, or invoke incident-reconciliation/cleanup workflows. There is no cleanup step because it performs no writes.
- Validates the app URL: https (or http only on loopback), no userinfo, no query/fragment, origin only, no non-default/non-loopback port, malformed URLs fail closed.
- Rejects known Production hostnames `marloo.shop`, `www.marloo.shop`, and `.marloo.shop` subdomains. Hostname matching is a defence-in-depth guard; operator environment isolation is still required. There is no Production/default URL fallback.
- Validates the key as an exact `public/images/<path>` key. Rejects `private/documents/*`, `public/cms/*`, legacy `uploads/*`, traversal, dot/empty segments, backslashes, NUL/control chars, percent-encoding/encoded separators, malformed encoding, query strings, and fragments.
- Builds the canonical app URL with each key segment encoded once: `<origin>/public/images/<encoded-key>`.
- Sends one anonymous full GET with `credentials: "omit"`, `redirect: "manual"`, a bounded timeout, and no Range request. Redirects are never followed. Requires HTTP 200; 206 Partial Content (invalid for this full GET), 3xx, 4xx, and 5xx are rejected.
- Bounds the response to 2 MiB: rejects excessive or invalid `Content-Length` before reading, enforces the same limit while streaming, cancels the reader when exceeded, and treats stream errors, incomplete reads, and empty bodies as failures.
- Validates an allowlisted image Content-Type (`image/jpeg`, `image/png`, `image/webp`, `image/gif`, `image/avif`) and checks the response bytes against the matching structural signature: PNG signature/IHDR/IDAT/IEND, JPEG SOI/SOF/SOS/EOI, GIF87a/GIF89a structure, WebP RIFF/WEBP chunk sizes, and AVIF ftyp `avif`/`avis` brand. Wrong signatures, MIME/signature mismatches, truncated data, and malformed data fail.
- Output prints no environment values, credentials, URLs, or response bodies. It reports distinct categories: config, timeout, network/stream, HTTP, content-type, malformed-image, size-limit, and empty-body failures. Nonzero exit for any failed required check; opt-in absent exits 0 with `SKIPPED` and no network access.
- Image validation is **signature/structure validation only**, not a full decoder-level check. It does **not** verify pixel-level decodability or the full storage contract: no bucket policy, no provider anonymous read, no private document delivery, no legacy `uploads/*` denial, no upload flow, no File record creation. A PASS only proves app-route delivery for one existing public key.

---

## 3. Batch 1 through Batch 5 status

| Batch | Scope | State |
|---|---|---|
| Batch 1 | Purpose/namespace contract, public/private/legacy validation and delivery hardening | Implemented and committed within Commits 1–4 |
| Batch 2 | Storage upload/delete/cleanup and reference-handling hardening | Implemented and committed within Commits 1–4 |
| Batch 3 | Single-pass private storage-key validation and route hardening | Implemented and committed within Commits 1–4 |
| Batch 4 | Admin/Supplier preview guards and regression coverage | Implemented and committed within Commits 1–4 |
| Batch 5 | B1 userinfo rejection; B2 public single-decode; B3 orphan coverage/health; P2 CMS legacy preservation; P3 script lint errors; handoff refresh | Storage repairs implemented and committed within Commits 1–4; Commit 5 adds the read-only verification script and this handoff |

The separate Tier 1 incident/ownership and Phase S3 changes were not folded into the Storage commits.

---

## 4. Validation evidence and limitations

### 4.1 Validation recorded before the five-commit audit (local only; historical)

These results are the local validation record from the Batch 5 / pre-commit work. They were not all re-run during this documentation refresh, and they are not CI evidence.

| Check | Recorded result |
|---|---|
| Focused storage tests (7 files) | 7 files, 177 tests passed |
| Full unit suite at that time | 86 files, 1,823 tests passed |
| TypeScript `npx tsc --noEmit` at that time | Exit 0 |
| Batch 5 source/test ESLint | 0 errors, 1 standing warning |
| Configured CI lint `npx eslint src/lib tests/unit tests/e2e` | 0 errors, 9 warnings |
| All changed/new source+test ESLint | 3 pre-existing `react-hooks/set-state-in-effect` errors, exit 123; not introduced by Storage edits |
| Production build (`npm run build`, including memory retry) | Failed in this local environment due Turbopack/Node worker OOM; **not** a passed build |

### 4.2 Checks recorded during the earlier 2026-12-22 verification-script repair (historical local only)

- `node --check scripts/verify-image-public-access.js` → exit 0.
- `npx eslint scripts/verify-image-public-access.js` → exit 0.
- CLI config checks (no network): opt-in absent → `SKIPPED`, exit 0; missing config → exit 2; Production hostname → exit 2.
- Focused existing storage tests: `npx vitest run --no-cache tests/unit/public-file-delivery.test.ts tests/unit/upload-public-access.test.ts --reporter=dot` → 2 files passed, 73 tests passed, exit 0.
- One-off inline checks (not a persistent suite) covered the final read-only full-GET design: no Range header, HTTP 200 only (206/404/redirect rejected), 2 MiB size limit by header and stream, stream error/incomplete read, empty body, timeout/network failure, opt-in without network, MIME/signature mismatch, malformed/truncated data, and structural validation of PNG, JPEG, GIF, WebP, and AVIF.
- `git diff --check` → exit 0.

No TypeScript production dependency changed in this documentation refresh; `tsc` was not run for the handoff update.

### 4.3 Not run / not verified

- No real endpoint was contacted by the verification script; no MongoDB, real Storage, staging, or Production check was performed.
- No MongoDB integration test, Playwright E2E, live/provider Storage probe, staging deployment, or Production validation was run.
- No dedicated persistent test file was added for the script because the earlier repair scope allowed only the two target files; the script's helpers were checked with one-off inline read-only assertions plus static/lint checks.
- CI status is not verified. A passing CI run alone would not prove real Storage Provider behavior.
- The local production build remains unvalidated on this host.

---

## 5. Commit 5 created scope

Commit 5 is created and verified at `85ce9ceb0dd53e6175780bcfca6bc460b373f14e` (parent `63a5e8625ee7c3572970c0fb31b1995931838a67`). It contains exactly two added files:
1. `STORAGE_REDESIGN_HANDOFF.md` — this handoff
2. `scripts/verify-image-public-access.js` — read-only app-mediated public image delivery verifier

Commit 5 adds 2 files and 1247 insertions. It contains no Commit 1–4 content, Tier 1, Phase S3, or excluded mixed-layer test.

This document refresh is a separate documentation-only Commit 6 on top of Commit 5; it changes only this Handoff file and does not alter code, tests, settings, or runtime behavior.

---

## 6. Unresolved B6 — external staging/live verification gate

B6 is **NOT VERIFIED** and remains an external gate. None of the following was performed in the repair or documentation work:

1. Deploy the branch to an isolated staging environment with a dedicated staging bucket/database/test data; never use Production or the legacy endpoint/bucket.
2. Verify provider bucket policy/ACLs without recording secrets or provider configuration in docs.
3. Run real HTTP/staging integration flows for upload → storefront image GET/HEAD, public CMS images, private document authenticated delivery, unauthorized/cross-user denial, delete mark/cleanup, and rejection paths.
4. Exercise the single-decode matrix through the real Next.js routing stack on staging (valid percent, double-encoded/traversal/separator cases, GET/HEAD, zero-storage-call rejection).
5. Verify CMS legacy rows are preserved on unrelated edits, strict replacement/create validation works, and legacy `uploads/*` remains private.
6. Verify provider/CDN response headers, caching, Range/HEAD behavior, and error responses on staging.
7. Run staging MongoDB integration/reference-scan/orphan-report dry-run against the staging database (read-only) and confirm the 7 collection groups / 12 reference locations report healthy coverage; do not run deletion or mark operations as validation.
8. Run the read-only verification script against an isolated staging origin with an existing public key to prove app-mediated anonymous delivery.
9. Record actual staging results and provider limitations; only after B6 passes may release readiness be reconsidered.

---

## 7. Remaining risks and limitations

- **No live provider or Production validation:** public anonymous app delivery, bucket policy scoping, CDN/cache behavior, and HTTP integration remain unverified until B6 staging validation.
- **Script is intentionally narrow:** it validates only one existing `public/images` key through the app route. It does not test upload, private delivery, legacy denial, or full storage contract. The Production hostname guard is defence-in-depth, not a substitute for environment isolation.
- **Legacy read compatibility is intentional:** historical legacy URLs still render through the read path; they remain rejected for new writes and are not made public.
- **Pre-existing lint errors:** 3 `react-hooks/set-state-in-effect` errors outside the Storage scope still make all-changed-files ESLint exit 123; deliberately not fixed here.
- **GitHub PR #44 state unknown:** not rechecked; remains unmerged and must remain Draft until release gates pass; no PR change attempted.
- **Build unvalidated locally:** `npm run build` previously failed from local worker/OOM exhaustion; not reported as passed.
- **No object deletion or migration authorized:** orphan reporting is conservative reporting only and never authorizes deletion; upload deletion remains mark-only.
- **CI alone is insufficient:** a passing CI run does not by itself prove real Storage Provider behavior or satisfy B6.
- **Commit 5 is created:** Commit 5 contains exactly `STORAGE_REDESIGN_HANDOFF.md` and `scripts/verify-image-public-access.js`; this documentation refresh is the separate Commit 6 on top of it.

**B6 remains the external gate. This document does not declare release readiness.**
