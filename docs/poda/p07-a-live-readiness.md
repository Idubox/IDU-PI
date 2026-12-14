# PODA P07.2 — LIVE readiness report (prepared, not executed)

Status: **offline preparation and non-generative checks only**. P07-A LIVE was **not executed**. Active `p07a-policy/v1` remains blocked; `p07a-policy/v2-proposal` is inactive and requires independent review and authorization. No Claude/Astra usage, no experimental inference, no autonomous self-improvement/self-edit/self-repair, no active predictor behavior change, no budget activation.

## 1. Model identity result

See `docs/poda/p07-model-identity-report.md`. CommandCode official catalog/docs/CLI metadata expose **no verifiable revision/checkpoint field or request selector**; `created` is volatile catalog refresh time; DeepSeek's public 1214 announcement applies to DeepSeek channels and is not proof of CommandCode's effective revision. Effective CommandCode revision remains **unknown, not pinned**. `p07a-policy/v2-proposal` is prepared as an inactive bounded service-identity-window proposal preserving v1, exact budget, controls, profiles and order.

## 2. Skill exposure result

See `docs/poda/p07-a-skill-audit.md`. Fixed two real issues:

1. Skill frontmatter description now quoted (previous unquoted `: ` caused Pi v1.10.0 to load 0 skills). Corrected hash `5aadce85…`; updated I1 manifest fingerprint `6e818bb7…`; historical P07.1 artifacts preserved.
2. Pi launch now injects explicit `--skill <capsule file>` for compiled I1 skill while retaining `--no-skills` to block host `~/.agents/skills` auto-discovery. Real Pi v1.10.0 loader probe loaded exactly the selected skill (1 skill, no diagnostics). I0 has zero materialization, zero explicit skill args, zero settings skill references and zero residuals.

Lifecycle recorded separately: materialized → exposed → consulted (tool-call path evidence only; unknown if session unavailable) → applied (not inferred) → benefit observed (paired independent verification only, never single-turn inference; consultation not forced).

## 3. Prepared LIVE runner (not executed)

Source: `src/poda/p07-live-runner.ts`, plus `src/poda/p07-service-identity.ts` and `src/poda/p07-skill-audit.ts`.

Operational plan `planP07LiveBlock()`:

- Frozen order: Task A `I0 → I1`, Task B `I1 → I0`; 4 task-runs × 2 turns; independent persistent session per task-run; equivalent external fixture modification between turns; independent hidden deterministic verifier; frozen shadow predictions; effective skill-usage lifecycle; P06 cache initialization/continuity accounting; per-provider/session accounting; hidden oracle remains in host module outside workspaces.
- Reuses P07.1 tasks/manifests/shadow/quota/controller, real `RealStockExecutorAdapter` Pi path, existing capsules/ledger/instrumentation, and P05.3 external file-IPC quota control plane.
- **Simulated transport forbidden:** `runP07LiveBlock` accepts no transport override; runtime gate requires `RealStockExecutorAdapter` with harness `pi` and rejects any wrapper or `testCommandOverride` (`usesTestCommandOverride()`). `buildP07LiveExecutorConfig` has no override parameter.
- **Metadata checks:** official non-generative catalog GET is compared before and after every task-run; stable model metadata hash (excluding volatile `created`) plus provider/endpoint/account/subscription/alias/harness/version/config/effort/announced revision/observed revision/fallback flags are compared. Any observable change or fallback stops the block and requires new authorization. Silent unobservable upstream update caveat is recorded explicitly.
- **Failure classification:** a verified functional task failure is a valid experimental result; no hiding, artificial correction, automatic retry, or order change. Pair partner may complete only if all control/security/quota/identity/isolation/accounting/budget invariants are clean. Any control failure, security/quota/identity/isolation/accounting failure, or budget stop halts the block and requires new authorization.
- **Isolation limits:** Pi capsule configuration isolation is `stock_with_residuals`, **not** OS kernel sandboxing (`osKernelSandboxActive: false`); per-run workspaces/state/homes/IDU homes/Engram dirs are distinct; verifier oracle stays outside worker workspace. Existing safety controls are not weakened.

Gate behavior tested:

- Default/current gate refuses with reasons (no authorization/active policy/budget activation).
- v1 active policy refused: `p07a-policy/v1` remains blocked by unknown revision.
- v2-proposal refused: inactive, requires review/activation.
- Synthetic future active policy with explicit authorization, budget activation, preserved budget/controls/order and unknown-revision window can pass pure gate evaluation only in tests; no live run was invoked.
- `runP07LiveBlock(null)` and v1/proposal options return `blocked_before_execution`, `liveExecutionPerformed: false`, and create no artifacts/workspaces.

## 4. Preserved budget and policy

Budget remains exactly P07.1 (`P07_A_BUDGET`), still **inactive**:

- Per task-run: 2 turns, 3 processes, 300k gross / 60k new tokens, 180 s, 20 native events, US$0.
- Block: 4 task-runs, 8 turns, 12 processes, 1.2M gross / 240k new / 720 s / 80 native events.
- CommandCode: 5 pp short / 2 pp weekly; reserves 20% / 25%; US$0 extra.

## 5. Pending conditions before any LIVE authorization

1. Independent review/decision on `p07a-policy/v2-proposal` and creation of a new active versioned policy if approved; v1 unchanged.
2. Explicit separate operator authorization and RunId; separate explicit budget activation.
3. Fresh non-generative preflight (Pi 1.10.0, CommandCode auth/billing/catalog, quota headroom with reserves, provider/endpoint/account/subscription attestation, credential isolation, no fallback). Note: CommandCode CLI `--version` may self-update and must be handled by preflight policy; P07.2 audit observed 1.96.1→1.96.2 and no longer invokes it in scripts.
4. External quota control plane running and serving fresh snapshots; worker env free of OpenCode Go development credentials.
5. Real transport only; confirm no testCommandOverride/simulated adapter; confirm capsule vs OS sandbox limitations accepted.
6. Explicit acceptance that pre/post metadata equality cannot exclude silent unobservable updates, and service-window experiences cannot be evidence of a specific revision or promote active policies.

## 6. Validation and artifacts

- Build PASS; focused P07.1 + P07.2 tests PASS (including real Pi loader probe); full isolated suite and repo gates run before commit.
- P07.2 artifacts: `C:\Users\elmas\poda-runs\p07-a-live-prep\artifacts\`:
  - `model-identity-evidence.json`
  - `skill-exposure-audit.json`
  - `live-runner-prep-gate.json`
  - `live-prep-summary.json`
- Scripts: `scripts/poda-p07-prep/run-live-prep-audit.mjs` (non-generative); `scripts/poda-p07-prep/run-offline-readiness.mjs` remains offline-only.

**No LIVE execution or policy activation is authorized by this report. Separate explicit authorization is requested before activating any policy or running generative experimental work.**
