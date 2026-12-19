# PODA v0.1 — LIVE 001 diagnosis and corrective fix

Status: **preventive infrastructure cancellation, not a model quality failure**. No real inference succeeded or failed at the model layer: the billing gate cancelled before any turn (`turns=0`, `realProviderCalls=0`, `tokens=0`, `$0 additional`). LIVE 002 is prepared but **not executed**; the operator runs it personally after reviewing this correction.

## 1. LIVE 001 evidence preserved

- RunId: `poda-live-run-20261215-070149`
- Original evidence (untouched): `C:\Users\elmas\.idu\poda\missions\poda-live-minimal-d0-1797329116395-45bd07`
- Preserved copy + manifest: `C:\Users\elmas\poda-runs\p07-5\live-001\mission` and `C:\Users\elmas\poda-runs\p07-5\live-001\live-001-evidence-summary.json` (18 files, SHA-256 per file; copy verified byte-identical).
- Observed: `status=cancelled`, `reason=billing_gate`, `durationMs=12051`, `turns=0`, `realProviderCalls=0`, `tokens=0`, `additionalUsd=0`, quota 5h `100%`, weekly `96.83%`, `purchasedCredits=0`, `monthlyCredits=36.3300349008`, `belowThreshold=false`, `windowLimitsLimited=true`.
- Cleanup recorded in journal/result: broker `containerRemoved=true`, `networkRemoved=true`, `leftoversFound=false`, `leftoverIds=[]`; token revocation probe `401 capability token revoked`. No worker container was created because the mission aborted before `turn_started`.

## 2. Root cause

Two independent defects combined:

### 2.1 Billing false negative for an unavailable 5h reset timestamp

- `createCommandCodeQuotaReaderFromKey` calls `GET https://api.commandcode.ai/v1/billing/credits` and parses `windowLimits.fiveHour` / `windowLimits.weekly` through `parseCmdcCreditsPayload` (`src/quota.ts`). Percentages use `used`/`cap`; `resetAt` is optional and remains `null` when absent, zero, or invalid. Weekly `resetAt` is epoch **milliseconds**; precision is preserved to ISO milliseconds.
- Real observed evidence from the same experimental account:
  - P053 preflight (`C:\Users\elmas\poda-runs\p053-live-01\artifacts\preflight-attestation.json`) already recorded the CommandCode snapshot `5h: { remainingPercent: 100, resetsAt: null }`, `week: { remainingPercent: 96.86, resetsAt: "2026-12-19T14:20:06.299Z" }`.
  - LIVE 001 baseline/final (`mission-result.json`) recorded `5h` remaining `100` with `resetsAt5h: null`, weekly remaining `96.83` with `resetsAtWeekly: "2026-12-19T14:20:06.299Z"`.
  - The CommandCode statusline module reads the same `windowLimits.fiveHour/weekly` shape with optional `resetAt` (`~/.commandcode/mods/cmdc-statusline-plus.ts`).
- P05/P053 readers succeeded because the billing gate used percentages/used/cap and did not require reset-window IDs. `readPodaQuotaWindows` correctly returned `resetsAt5h: null` and the valid weekly timestamp. The P07.5 `deltaStep` in `p07-5-live-billing.ts` then unconditionally rejected **both** windows when either timestamp was missing/unparseable:
  - `pre-turn-delta: quota reset windows missing/unparseable`
  - `final-delta: quota reset windows missing/unparseable`
- No reset date was invented: the 5h identifier is genuinely unavailable in the observed response; only the weekly identifier is available.

### 2.2 Cleanup misclassification when the worker was never created

`evaluatePodaMinimalLiveAcceptance` required `r.containers.length > 0` for cleanup success. When the pre-turn billing gate cancelled LIVE 001, no Pi worker container was ever created (`turns=0`, `containers=[]`), while the broker container and networks were created and fully removed. The acceptance therefore reported `cleanup=false` even though `broker.cleanup` and the journal proved successful cleanup. Absence of a resource that was never created is not a cleanup failure; unknown or non-removed resources must still fail closed.

## 3. Minimal correction

### 3.1 Billing window validation (`src/poda/p07-5-live-billing.ts`)

- Weekly reset timestamp is mandatory: must parse to a finite future instant, remain unchanged between readings, and the snapshot fails closed if missing/unparseable/past/changed.
- 5h reset timestamp is optional because observed CommandCode exposes valid percentages without it:
  - `null` stays `null`; no fabricated date and no replacement by zero.
  - When present, it must parse to a finite future instant and remain unchanged.
  - A first appearance (`null -> valid future timestamp`) is accepted only when remaining percent did not increase; a disappearance or changed value fails closed as ambiguous reset.
- The existing percent-monotonicity guard remains: any increase in remaining percentage between probes fails as an ambiguous reset even while the 5h timestamp is unavailable.
- Billing gate, freshness, reserves 20%/25%, cumulative caps 1pp/0.5pp, `purchasedCredits===0`, `belowThreshold===false`, `monthlyCredits>=5` and `windowLimitsLimited===true` are unchanged.

### 3.2 Cleanup classification (`src/poda/p07-5-live-acceptance.ts`, `p07-5-mission-runtime.ts`)

`classifyPodaLiveCleanup` now distinguishes four states per resource:

- `not_created`
- `created_and_removed`
- `created_not_removed`
- `unknown`

The runtime records `brokerStarted` and `turnsDispatched`, classifies broker and worker resources, persists top-level `cleanup` evidence and passes it to `live_acceptance`. Cleanup is effective only when broker/worker are `not_created` or `created_and_removed`, no leftovers are reported, and isolation leftovers are false. Non-removed or unknown states fail closed; effective failures are never hidden. LIVE 001's shape (`broker=created_and_removed`, `worker=not_created`, `leftovers=false`) is classified effective.

## 4. Tests and offline proof

Focused tests:

- `test/quota.test.ts`: observed CommandCode shape with absent/null/zero 5h `resetAt` keeps 5h reset `null`/unknown and parses weekly epoch-ms reset with millisecond precision.
- `test/poda-p07-5-b1-b6-controls.test.ts`:
  - B3 cycle positive with observed shape (5h reset `null`, weekly valid) and negative cases: missing weekly reset, unparseable 5h reset, 5h remaining increase with missing reset, weekly reset change, first observed 5h timestamp.
  - Cleanup classification matrix plus live acceptance with LIVE 001 pre-turn cancelled shape (`cleanup=true`, mission still fails for not completing) and worker `created_not_removed` failure.
- Offline CLI path (`node dist/src/cli.js poda mission run` + fake credential stdin + observed-shape fixture): `scripts/poda-p07-5/run-b1-b6-offline.mjs`; report at `C:\Users\elmas\poda-runs\p07-5\live-001-fix\offline\b1-b6-offline-report.json`.

## 5. LIVE 002 preparation (not executed)

- Budget preserved exactly: 1 turn, 1 process, 20,000 gross, 8,000 new, 180 s, 20 native events, `$0` additional, CommandCode caps 1pp 5h / 0.5pp weekly, reserves 20% / 25%.
- New prepared contract/nonce and activation template against the corrected clean HEAD: `C:\Users\elmas\poda-runs\p07-5\live-002\prepared\poda-live-minimal-d0.mission.json` and `.activation-template.json`.
- New RunId for operator procedure: `poda-live-run-20261215-live002`; operator `operator`; authorization reference `PODA-LIVE-MINIMAL-LIVE-002`.
- The real one-time authorization file is created by the operator's personal `Read-Host -AsSecureString` + `create-live-authorization.mjs` invocation at execution time because it requires the experimental credential on stdin and a fresh live quota/billing preflight. No credential is recovered or stored here; no authorization file is pre-forged.
- Default host registry only (`C:\Users\elmas\.idu\poda\live-authorization-registry.json`); do not pass `--authorization-registry`. The consumed LIVE 001 entry is preserved; the new spec hash/RunId/authorizationId are distinct, so the old authorization cannot be reused.
- Offline rehearsal of the corrected path passes; no real inference was run.

## 6. Remaining self-development backlog (preserved)

- Authorization registry is not configurable/immutable in real-provider mode (the override-ignore hardening remains pending; this phase uses the default registry only and does not change the scope).
- Observer verifier protocol hardening (candidate shares process with harness; human diff review still required for observer mission).
- Additional usage normalization based on real provider evidence (DeepSeek-style usage fields still to be confirmed against a real successful stream).
- Advanced Engram and cerebelo integration.

`service_window_unpinned` remains in force; no model revision (e.g. 1214) is attributed. No P07-A, autonomy, main/global-config changes.
