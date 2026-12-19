# PODA P07-A — offline preparation runbook

Status: **offline infrastructure only; live P07-A execution is BLOCKED and NOT authorized**. This runbook does not authorize generative execution, quota activation, Claude/Astra usage, autonomous self-improvement, self-editing, self-repair, or modification of global configuration. Main, previous policies, historical artifacts and provider/subscription separation must be preserved.

## 1. Frozen artifacts and paths

| Artifact | Path |
|---|---|
| Frozen policy, profiles, budget, quota/revision gates | `src/poda/p07-policy.ts` |
| Two new D0 task fixtures, external modifications, hidden verifier | `src/poda/p07-tasks.ts` |
| Profile manifests, planner/compiler verification, transition/restoration ledger | `src/poda/p07-ablation.ts` |
| Shadow proposal wrapper and multi-dimensional utility reports | `src/poda/p07-shadow.ts` |
| Offline readiness runner and artifact/report writer | `src/poda/p07-runner.ts` |
| Offline readiness command | `node scripts/poda-p07-prep/run-offline-readiness.mjs` |
| Focused tests | `test/poda-p07-prep.test.ts` |
| Readiness report | `docs/poda/p07-a-readiness.md` |
| Default generated artifacts | `~\poda-runs\p07-a-prep\artifacts\` |
| Prior P07-PREP audit/design | `docs/poda/p07-prep.md` (commit `c188be1`) |

If source changes, rebuild first: `npm run build`. No scripted transport may be used for a live run.

## 2. Offline readiness command

```powershell
node scripts/poda-p07-prep/run-offline-readiness.mjs
```

Optional custom root:

```powershell
node scripts/poda-p07-prep/run-offline-readiness.mjs C:\path\to\p07-a-prep
```

Expected: `offlineReadinessPassed: true`, zero failures, zero experimental generative calls, `readyForLiveAuthorization: false`, `liveExecutionBlocked: true`, 4 task-runs in frozen order, 8 turns total, synthetic scenarios passed, artifacts written under `<root>\artifacts\`.

Focused validation during development:

```powershell
npm run build
$env:PSModulePath = $null
$env:IDU_HOME = Join-Path $env:TEMP "idu-p07-test"
node --test dist/test/poda-p07-prep.test.js
```

The full isolated suite and repository gates must be run before delivery of any source change.

## 3. Frozen policy (`p07a-policy/v1`)

- Block `P07-A`, reserved live RunId `p07-a-live-01`; offline preparation only.
- Executor binding: Pi `1.10.0` + CommandCode provider, endpoint `https://api.commandcode.ai/provider/v1`, requested model alias `deepseek/deepseek-v4.1-flash`, effort `null`, subscription billing.
- Revision policy: `effectiveRevision: null`, `revisionStatus: "unknown"`, `revisionPinningDeclaration: "not_pinned_unknown"`. **Live pilot stays blocked until the CommandCode effective revision limitation is reviewed/resolved with non-generative evidence.**
- Development provider separation: OpenCode Go development identity is separate and excluded from experimental accounting.
- Four frozen runs, never reordered by results:

| Order | Task | Profile | Turns |
|---:|---|---|---:|
| 1 | `p07-task-a` | `I0` | 2 |
| 2 | `p07-task-a` | `I1` | 2 |
| 3 | `p07-task-b` | `I1` | 2 |
| 4 | `p07-task-b` | `I0` | 2 |

- Each task-run uses one fresh persistent session reused only across its own two turns; profiles/tasks never share sessions, workspaces, state, homes, IDU homes or Engram data dirs.
- Runner applies the same external fixture modification to both profiles within a task between turn 1 and turn 2:
  - `p07-task-a`: `fixtures/forced.json`
  - `p07-task-b`: `fixtures/limits.json`

## 4. Intervention profiles and mandatory controls

Profiles are represented by effective axes: context, tools, resolution, specialization, coordination, continuity. I0–I4 are conceptual identifiers, not a universal linear scale.

- **I0:** stock executor with mandatory controls; optional `skill:p07-checked-workflow` explicitly `omit`.
- **I1:** same executor + frozen selective backpack with exactly one optional skill `skill:p07-checked-workflow` (`expose`) materialized in the isolated Pi capsule.
- Both: same Pi built-in tools (`read/edit/write/bash`), base prompt, model/provider/effort, two turns, equivalent external modification, identical mandatory controls and independent deterministic verifier.
- Mandatory controls (never optional/ablatable): `independent_verifier`, `capsule_isolation`, `privacy_security_gates`, `quota_budget_gates`, `session_isolation`, `frozen_shadow_only`. Mandatory capability: `auditor:independent-verifier`.
- Frozen profile manifests:
  - I0 fingerprint `73ec51ed90b9b7277be0d68ea44312bffa7985e431be9aace1af4634159f6cb2`
  - I1 fingerprint `73d757e9a2a101f273969e472a4633878b5045720357c2730a0ff7d3d3fb234c`
- A treatment is rejected if I0/I1 manifests or effective delivered capabilities are not materially different (identical fingerprints/optional sets/axes are failures).

I2 deterministic resolve, I3 specialized assistance and I4 full orchestration are conceptual only for later separate authorization. No new cerebellum, orchestrator or benchmark framework is created; reuse routing-advisor, backpack planner/compiler, prediction-circuit, supervised-learning, controller/sessions, verification reconciliation, P06 instrumentation and the P05.3 quota control plane.

## 5. Frozen budgets (inactive until separate live authorization)

Budget file: `artifacts/budget.json` and `P07_A_BUDGET`. `activationStatus: frozen_inactive_until_separate_live_authorization`.

- Per task-run: 2 turns, 3 generative processes, 300,000 gross tokens, 60,000 new tokens, 180,000 ms, 20 native harness activity events, US$0 additional.
- Block: 4 task-runs, 8 turns, 12 generative processes, 1,200,000 gross tokens, 240,000 new tokens, 720,000 ms, 80 native events.
- CommandCode caps: 5 pp short window / 2 pp weekly; reserves 20% short / 25% weekly; US$0 extra.
- No automatic retry/amplification; `control_failure` requires new explicit operator authorization and a new RunId before any subsequent generative execution.

## 6. Controlled ablation and verifiable restoration

Frozen manifests identify exactly which optional capability is added/removed. The arm ledger (`P07ArmManifestLedger`) writes checksummed local state via existing atomic JSON integrity helpers.

Rules:

1. Only optional capabilities in the frozen P07-A scope may change; one optional skill at a time in this pilot.
2. Mandatory controls/capabilities are never eligible; any manifest removing/changing them is rejected before state mutation.
3. Every transition requires an authorization reference and exact `authorizedAdds` / `authorizedRemoves`; mismatches are rejected.
4. Config read-back must verify the active fingerprint after transition and restoration.
5. Restoration of the previous manifest must be followed by capsule verification: expected delivered IDs, expected materialized skill files/hash, zero unexpected residual capabilities, mandatory controls intact.
6. Arm ledgers are independent per arm directory; one arm's transition cannot mutate another arm.

Offline readiness exercises I1 -> I0 (remove skill, zero residuals) -> restore I1 (skill materialized again), plus mandatory-removal and unauthorized-modification rejection.

## 7. Shadow proposals and marginal utility

- Reuse existing frozen `ShadowLearningRecommendationRecord` and supervised proposals; never alter active predictor behavior.
- Each P07 proposal is frozen and integrity hashed before execution with source shadow ID/hash, evidence sample size, confidence/uncertainty, configuration, model revision and reasons.
- Proposal actions: `keep_stock`, `keep_assistance`, `withdraw_optional_capability`, `expand_assistance`, `abstain_insufficient_evidence`.
- Guarantees: `shadowOnlyZeroExecutionAuthority: true`, `autoApplyForbidden: true`, `preservesMandatoryControls: true`, `activePredictorBehaviorModified: false`.
- No unobserved counterfactual may be presented as measured savings. Marginal utility is multi-dimensional (verified quality, new/cached/gross tokens, time, quota, coordination, verifications, rework, late defects); no arbitrary scalar cross-provider cost function.
- Offline synthetic experiences are excluded by existing chronological replay from causal history; no real efficiency conclusions may be drawn from offline synthetic values.

## 8. Offline verification coverage

Readiness exercises both profiles on both new D0 tasks through real existing routes with deterministic scripted transport: capsule compilation/isolation, effective manifests, two-turn session persistence, P06-separated activity/cache instrumentation, controller + external verifier counts, fresh simulated quota control plane, frozen shadow proposals, external verification reconciliation, late-defect deviation, and reversion.

Required cases:

- Assistance helps (Task A I0 fails / I1 passes, synthetic).
- Assistance hurts (Task B I1 fails / I0 passes, synthetic).
- Insufficient evidence (all 8 pre-execution proposals abstain).
- Late defect (post-completion delayed deviation appended; original experience unchanged).
- Mandatory capability removal attempt rejected.
- Unauthorized modification rejected (covered by focused tests/readiness evidence).
- Model revision change: frozen unknown blocked; synthetic mismatch/turn-change rejected; synthetic exact match allowed in gate test only.
- Materially identical profiles rejected.

## 9. Live execution gate (requires separate explicit authorization)

Live P07-A must not run until all below are satisfied:

1. CommandCode effective model revision limitation reviewed/resolved and recorded from non-generative evidence; if still unknown, keep blocked and do not declare pinned. Verify exact effective revision across both turns and fail closed on mismatch/unknown.
2. New explicit operator authorization for P07-A / RunId `p07-a-live-01` or a newly designated RunId; activate a separately versioned live budget (the current frozen budget is inactive).
3. Fresh non-generative preflight: Pi CLI version/login, CommandCode billing/model catalog/quota, quota headroom for caps + reserves, exact provider/endpoint/model/account binding, experimental worker env isolated from OpenCode Go credentials, no fallback/substitution.
4. Independent sessions/workspaces/state/homes/IDU homes/Engram dirs per task-run; scripted test transport disabled; real executor/capsule/ledger/quota path only; hidden verifier/oracle outside worker workspaces.
5. No model/effort/provider substitution, no automatic retry, no silent fallback; `control_failure` stops block and requires new authorization/RunId.
6. Preserve all artifacts/results, including unfavorable ones; never repeat old P05/P06 benchmarks as P07 evidence; report N=4 exploratory limits honestly.

No live P07-A runner command is authorized or provided by this offline preparation. Request separate authorization before any generative experimental execution.

## 10. Stop and preservation conditions

Stop affected work on preflight/security/isolation/quota/revision mismatch, budget exhaustion, missing accounting, or quality regression; preserve state and findings. Do not auto-edit configuration, apply shadow recommendations, delete historical evidence, alter previous P06 policies/artifacts, or modify global provider settings. Commit work units independently; main remains preserved.
