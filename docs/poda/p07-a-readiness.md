# PODA P07-A — offline readiness report

Status: **offline infrastructure validated; live execution blocked and not authorized**. Policy `p07a-policy/v1`. Base audit/design commit `c188be1`. Offline readiness was exercised with deterministic scripted transports only: **zero experimental generative calls, zero live quota probes, zero Claude/Astra usage, zero experimental workers**.

## 1. Reused components and minimal changes

Reused without creating another cerebellum, orchestrator or benchmark framework:

- `routing-advisor.ts`: hard privacy/security/quota/budget/quality gates and deterministic route selection.
- `backpack-planner.ts` / `backpack-compiler.ts`: `PlannedBackpack`, `DeliveryModality` (`omit`/`expose`/`resolve`/`specialize`), backpacks fingerprints, mandatory-control retention, isolated Pi capsule materialization.
- `controller.ts` + stores: route/backpack execution, immutable session identity/resume, `PredictionRecord`, frozen shadow recommendation, append-only deviations, experience records.
- `prediction-circuit.ts` / `supervised-learning.ts`: delayed-defect deviations, external verification reconciliation, supervised proposals, chronological replay and predictor-vs-fixed-rules audit.
- `p06-instrumentation.ts`: separated activity counters, Pi additive cache semantics, canonical verification summaries with execution counts.
- `p05-3-control-plane.ts` / `p05-3-external-quota.ts`: file-IPC quota control plane, exercised with fresh simulated CommandCode snapshots.
- Existing Pi adapter/capsule/ledger/quota pipeline through `RealStockExecutorAdapter` with a deterministic scripted transport; the wrapper marks the run honestly as `simulated_adapter`, so controller experiences are stored as `synthetic_fixture`.

Minimal generic change: `RouteCandidate` now accepts optional `modelRevision`, and `PodaController` persists it into `ExperienceRecord.configuration.modelRevision`. No active predictor behavior changed. P07-specific additions are limited to frozen policy/profiles/tasks, manifest transition/restoration ledger, shadow proposal wrapper + multi-dimensional utility report, and the offline runner.

## 2. Versioned policy and frozen profiles

- Policy: `p07a-policy/v1` (`P07_A_POLICY`), block `P07-A`, reserved live RunId `p07-a-live-01`; `liveExecutionAuthorized: false`, status `offline_preparation_only`.
- Plans are represented by effective interventions over **context, tools, resolution, specialization, coordination and continuity**, using existing modalities/fingerprints rather than a universal linear scale.
- I2 (deterministic resolve), I3 (specialized assistance) and I4 (full orchestration) are `prepared_not_in_pilot`, require separate authorization, and are not new orchestrators/profiles.

| Profile | Context | Optional capability | Material effect |
|---|---|---|---|
| I0 | `stock_minimal` | none (`skill:p07-checked-workflow` explicitly `omit`) | stock executor + mandatory controls only |
| I1 | `single_selective_skill` | `skill:p07-checked-workflow` (`expose`) | same executor + one frozen skill materialized only in the isolated Pi capsule |

Shared by both profiles: Pi 1.10.0 + CommandCode `deepseek/deepseek-v4.1-flash` (same provider/endpoint/model alias, effort `null`, base prompt/CLI), tools `read/edit/write/bash`, two turns, equivalent external fixture modification, identical mandatory controls and independent deterministic verifier.

Mandatory controls (never removable/ablatable): `independent_verifier`, `capsule_isolation`, `privacy_security_gates`, `quota_budget_gates`, `session_isolation`, `frozen_shadow_only`; mandatory capability: `auditor:independent-verifier`.

Frozen profile manifest fingerprints:

- **I0:** `73ec51ed90b9b7277be0d68ea44312bffa7985e431be9aace1af4634159f6cb2` (optional `[]`)
- **I1:** `73d757e9a2a101f273969e472a4633878b5045720357c2730a0ff7d3d3fb234c` (optional `["skill:p07-checked-workflow"]`, content sha256 `ba3e6b5548c3c5f0cb76a85547b82f96a672a8662bedfbfbca697bb8303e8a5d`)

Material difference verification passed: fingerprints differ, optional capability sets differ, effective axes differ, expected selected capability sets differ, and mandatory controls/capabilities are identical. Identical profiles are rejected.

## 3. Two new D0 tasks and deterministic verification

Both tasks are new P07 fixtures with two turns, equivalent external fixture modification between turns, visible tests and hidden deterministic verifier vectors kept in the host module:

- **p07-task-a — feature flag rollouts:** turn 1 evaluates enabled/allow/deny/deterministic-bucket rules; runner externally adds `fixtures/forced.json`; turn 2 applies forceOn/forceOff overrides (`forceOff` wins) through the CLI.
- **p07-task-b — shift schedule validation:** turn 1 validates, normalizes, sorts and summarizes assignments; runner externally adds `fixtures/limits.json` (`maxHoursPerWorker: 8`); turn 2 reports sorted `overLimitWorkers`.

## 4. Offline results (synthetic scripted outcomes, real routes)

Order is frozen: Task A `I0 -> I1`, Task B `I1 -> I0`; four task-runs, two turns each. Every session is independent per task-run and persisted across the two turns; no session is shared across profiles or tasks. External modification hashes match between I0/I1 within each task.

| Task | Profile | Order | Turns | Session reused | Skill delivered | Hidden verifier (synthetic scenario) | Gross/New tokens | Native events |
|---|---|---:|---:|---|---|---|---|---:|
| p07-task-a | I0 | 1 | 2 | yes | no | FAIL (`assistance_helps`) | 3280 / 2580 | 2 |
| p07-task-a | I1 | 2 | 2 | yes | yes | PASS (`assistance_helps`) | 3280 / 2580 | 2 |
| p07-task-b | I1 | 3 | 2 | yes | yes | FAIL (`assistance_hurts`) | 3280 / 2580 | 2 |
| p07-task-b | I0 | 4 | 2 | yes | no | PASS (`assistance_hurts`) | 3280 / 2580 | 2 |

Effective delivered capability sets:

- I0 on both tasks: `["auditor:independent-verifier"]`
- I1 on both tasks: `["auditor:independent-verifier", "skill:p07-checked-workflow"]`

The scripted transport reads the actual isolated capsule skill materialization: the skill file/hash is present only for I1. The synthetic outcomes deliberately exercise both assistance-helps and assistance-hurts; **they are not real efficiency or quality evidence**.

Required scenario checks all passed:

- **Assistance helps / hurts:** paired synthetic scenario labels `assistance_helps` and `assistance_hurts`; no scalar cost function; `realEfficiencyEvidence: false`.
- **Insufficient evidence:** 8 frozen pre-execution shadow proposals (2 turns x 4 runs), all `abstain_insufficient_evidence`, all integrity-valid, zero execution authority/auto-apply forbidden.
- **Late defect:** after Task A I1 passed, a synthetic late edit caused hidden verification to fail; controller appended a `post_completion_delayed` deviation, original experience hash remained unchanged, append-only.
- **Mandatory capability removal:** rejected; no state mutation.
- **Unauthorized optional modification:** rejected when authorized add/remove sets did not match the actual diff; no state mutation.
- **Model revision change:** frozen policy revision is unknown and blocked; synthetic tests confirmed a known match is allowed, while mismatch and turn-to-turn revision change are rejected. No actual CommandCode revision is claimed or declared pinned.
- **Materially identical profiles:** rejected with explicit reasons.
- **Isolation:** workspaces, state roots, homes, IDU homes and Engram data dirs are unique and under the readiness root; unique sessions/native sessions across task-runs; each session reused only within its task-run.

## 5. Frozen budget and quota control plane

Budget `P07_A_BUDGET` is frozen and **inactive until separate live authorization**:

- Per task-run: 2 turns, 3 generative processes, 300,000 gross / 60,000 new tokens, 180,000 ms, 20 native activity events, US$0.
- Block: 4 task-runs, 8 turns, 12 generative processes, 1,200,000 gross / 240,000 new tokens, 720,000 ms, 80 native events.
- CommandCode caps: 5 percentage points short window / 2 pp weekly; reserves 20% / 25%; additional US$0.

Simulated block usage observed: 4 task-runs, 8 turns, 8 processes, 13,120 gross / 10,320 new tokens, 7,358 ms, 8 native events, US$0, no budget violations. Quota snapshots were served fresh through the existing file-IPC control plane (`80%` short / `85%` weekly simulated), with zero network probes. Order, duplicate-run, stale-quota, reserve, cap and `control_failure` gates are covered by focused tests.

## 6. Controlled ablation and verifiable restoration

The arm ledger stores checksummed manifest state through existing atomic JSON integrity helpers. Verified flow (separate from run arms):

1. Install frozen I1 in arm `p07-arm-I1`; compile capsule: delivered `[auditor:independent-verifier, skill:p07-checked-workflow]`, one materialized skill file with matching hash.
2. Authorized transition to I0 removes exactly `skill:p07-checked-workflow`; config read-back matches I0 fingerprint; mandatory controls preserved; compiled I0 capsule delivers only `auditor:independent-verifier`, materializes 0 skill files and has 0 residual capabilities.
3. Restore previous manifest: active fingerprint returns exactly to I1 `73d757…`; config read-back verified; compiled I1 capsule again materializes 1 skill file.
4. Mandatory-capability removal manifest rejected; unauthorized transition with mismatched authorized removals rejected; a second arm ledger remains on I0, proving arm state isolation.

Evidence is in `reversion-evidence.json` and the generated report. No global configuration is touched.

## 7. Shadow proposals and marginal utility

Existing frozen shadow recommendations were reused. Each pre-execution P07 proposal records source shadow ID/hash, existing supervised proposal IDs, evidence sample size, confidence/uncertainty, configuration, model revision (`null`/unknown here), reasons, and `frozenBeforeExecution`, `shadowOnlyZeroExecutionAuthority`, `autoApplyForbidden`, `preservesMandatoryControls`.

Supported proposal kinds: `keep_stock`, `keep_assistance`, `withdraw_optional_capability`, `expand_assistance`, `abstain_insufficient_evidence`. In this new-task offline block, all proposals correctly abstain for insufficient evidence; unit tests cover the other four action mappings without changing active behavior.

Marginal utility is recorded as separate dimensions: verified quality, new/cached/gross tokens, wall-clock time, quota, coordination, verifications, rework and late defects. No scalar cross-provider cost function is introduced; unobserved counterfactual records explicitly state `measuredSavingsClaimed: false`. Existing chronological replay excludes the synthetic fixtures from causal history (`observedMatchedSteps: 0`), and the audit is recorded.

## 8. Limitations and live blockers

- **CommandCode effective model revision remains unknown** from non-generative catalog evidence. `P07_EXECUTOR` records `effectiveRevision: null`, `revisionStatus: "unknown"`, `revisionPinningDeclaration: "not_pinned_unknown"`. The live pilot stays **blocked** until that limitation is reviewed/resolved.
- No live P07-A runner/authorization is activated by this work; separate explicit operator authorization and fresh preflight are required.
- I2/I3/I4 remain conceptual only; no additional specialist/orchestrator was created.
- No autonomous self-improvement, auto-edit or self-repair exists. Shadow proposals never apply.
- Offline metrics are scripted synthetic values, N=4, with no statistical or real efficiency claim.

## 9. Artifacts and runbook

Generated local artifacts (`~\poda-runs\p07-a-prep\artifacts\`):

- `frozen-policy.json`, `intervention-manifests.json`, `intervention-manifests/I0.json`, `I1.json`
- `effective-manifests/<task>-<profile>.json`, `runs/<task>-<profile>.json`
- `reversion-evidence.json`, `budget.json`, `late-defect-scenario.json`, `chronological-replay-audit.json`
- `shadow-proposals.jsonl` (8 frozen records), `readiness-summary.json`, `REPORT.md`

Runbook: `docs/poda/p07-a-runbook.md`.

**Explicit authorization is requested before any generative experimental execution or activation of the frozen P07-A budget.**
