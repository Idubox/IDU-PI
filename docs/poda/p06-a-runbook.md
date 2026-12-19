# PODA P06-A — executable preparation runbook

Status: offline preparation only. **No live P06-A/P06-B task has run and no live execution is authorized by this document.** Next operator step is reviewing the readiness report and granting a separate, explicit live authorization after fresh preflight.

## 1. Frozen artifacts and paths

| Artifact | Path |
|---|---|
| Policy, budgets, fixtures, verifiers, Engram namespaces | `src/poda/p06-prep.ts` |
| Offline runners + live preflight evaluator/collector | `src/poda/p06-runner.ts` |
| Offline readiness command | `node scripts/poda-p06-prep/run-readiness.mjs` |
| Read-only live preflight command | `node scripts/poda-p06-prep/preflight-live.mjs` |
| Readiness report | `~\poda-runs\p06-a-prep\artifacts\REPORT.md` |
| Readiness summary / frozen policy / Engram audit | `~\poda-runs\p06-a-prep\artifacts\readiness-summary.json`, `frozen-policy.json`, `engram-isolation.json` |
| Live preflight artifact (when run) | `~\poda-runs\p06-a-prep\artifacts\live-preflight.json` |
| Readiness runs (offline simulated) | `~\poda-runs\p06-a-prep\readiness\runs\<task>-<arm>\` |
| P06 design | `docs/poda/p06-prep.md` |

If source changed, build first (`npm run build`); otherwise do not repeat a full suite for documentation-only changes.

## 2. Task fixtures and independent verifiers

New D0 synthetic corpora (not reused from P05.3), identical starter workspace for both arms per task, visible tests plus hidden deterministic vectors kept only in the host module:

- **`p06-task-a`** (explores architecture/coordination): pricing/invoice ESM project (`src/money.js`, `src/discount.js`, `src/invoice.js`, `bin/report.js`, `test/visible.test.mjs`), rules for cents rounding, discount tiers (>=100 / >=250), tax 19%, shipping threshold on discounted taxable amount, exact JSON report fields.
- **`p06-task-b`** (evaluates full economic system): inventory ledger ESM project (`src/validate.js`, `src/ledger.js`, `src/report.js`, `bin/report.js`, `test/visible.test.mjs`), rules for SKU normalization, ordered validation error codes, aggregation, sorting, low-stock boundary, rounded values and totals.

`verifyP06TaskDetailed` runs visible tests and hidden vectors by invoking the workspace CLI with hidden input files in a temp directory outside the workspace; it returns pass/fail, defect count and mismatch paths only (no oracle values). `applyP06ReferenceSolution` exists only for scripted offline transports and is never placed in the task workspace.

## 3. Frozen P06-A policy (`p06a-policy/v1`)

- Order: **Task A both arms before any Task B arm**.
- Arm pairing:

| Task | Traditional arm | PODA arm |
|---|---|---|
| `p06-task-a` | Codex `gpt-6.3-astra` Medium/Fast + traditional IDU-PI | external zero-inference controller + Codex `gpt-6.3-astra` Medium/Fast |
| `p06-task-b` | Codex `gpt-6.3-astra` Medium/Fast + traditional IDU-PI | external zero-inference controller + Pi/CommandCode `deepseek/deepseek-v4.1-flash` |

- Executor policy is a static frozen task table; no predictor/live-quota re-selection, no fallback/substitution. Ineligible assigned executor -> task unrun.
- Traditional arm: real IDU-PI capabilities allowed; delegation is **optional** (not forced), persistent native sessions, coordinated Engram; isolated CODEX_HOME with IDU-PI + Engram MCP entries; isolated `IDU_HOME` for delegated worker session accounting; `ENGRAM_DATA_DIR`/`ENGRAM_PROJECT` unique per task/arm; safe `sandbox_mode=workspace-write`, `approval_policy=never`, no `--dangerously-bypass-approvals-and-sandbox`.
- PODA arm: external deterministic controller consumes zero tokens; executor adapter/capsule/ledger/quota injection/verifier reused; shadow predictor frozen before execution with zero execution authority.
- Corrections allowed within one authorized task-run: max 2 correction rounds, max 3 verifier attempts; automatic mission retry forbidden.
- Results for Task A and Task B reported separately; never pool them as one model/architecture effect.

## 4. Frozen budgets

- Provider cap per block (both tasks, both arms summed): **5 pp short / 2 pp weekly** for `openai-codex`; **5 pp short / 2 pp weekly** for `commandcode`; reserve floors **20% short / 25% weekly**; **US$0.00** additional outlay. No automatic limit increase.
- Per task-run envelope: **4 generative processes**, **800,000 gross / 160,000 new tokens**, **300,000 ms wall clock**, **60 native activity events**.
- Traditional role subcaps: orchestrator max 1 process / 400,000 gross / 80,000 new / 180,000 ms / 40 native events; delegated workers aggregate max 3 processes / 400,000 gross / 80,000 new / 120,000 ms / 20 native events.
- PODA role subcaps: controller **0 generative processes / 0 tokens**; executor max 4 processes / 800,000 gross / 160,000 new / 300,000 ms / 60 native events.
- Block envelope: 4 task-runs, 16 generative processes, 3,200,000 gross / 640,000 new tokens, 1,200,000 ms, 240 native activity events.
- Pair-start gate (`evaluateP06PairStart`): fails closed on stale/unknown quota, insufficient reserve margin for the remaining block allowance, cap already reached, Task B before Task A both arms complete, any additional USD, or block caps reached. **Do not start a pair without margin for both arms.**

## 5. Offline readiness command (executed for this preparation)

```powershell
node scripts/poda-p06-prep/run-readiness.mjs
```

It validates (zero generative calls, zero real quota probes):

1. Fixture starter fails and reference solution passes visible + hidden verifier vectors; hidden values never appear in workspace.
2. Frozen policy/executor table/budgets and unit gates for role/block caps, Task A priority, reserve margins, unknown/stale fail-closed, $0 outlay.
3. Engram namespaces: 4 unique data dirs/project IDs inside run root, outside real Engram store.
4. Task A traditional then PODA, then Task B traditional then PODA:
   - traditional route through isolated CODEX_HOME config (IDU-PI + Engram MCP, model/effort/tier/sandbox/approval), persistent session file, scripted Codex stream, independent verifier, budget check, isolated IDU_HOME/Engram;
   - PODA route through real external `PodaController` + existing stock adapter/capsule/ledger with fresh simulated injected quota, scripted Pi/Codex transport, independent verifier, frozen shadow recommendation with zero authority, budget check, isolated Engram namespace.

Expected result: `readyForAuthorization: true`, 4 runs pass, `experimentalGenerativeCalls: 0`. It writes `artifacts/REPORT.md`, `readiness-summary.json`, `frozen-policy.json`, `engram-isolation.json`, and `run-<task>-<arm>.json`.

## 6. Live preflight command (read-only; not a live run)

Run only after the operator authorizes preparing the live corridor/run; it calls no model and starts no worker:

```powershell
node scripts/poda-p06-prep/preflight-live.mjs
```

It checks/fails closed on: Pi `1.10.0`, Codex `0.177.4`, ChatGPT login; CommandCode billing safe/purchasedCredits=0/window-limited, active subscription, exact `deepseek/deepseek-v4.1-flash` in model catalog; Codex plan plus, fresh quota, wham zero extra credits, auth token >=30 min and no API key; model cache exact `gpt-6.3-astra` with `medium` + `fast`; bound account labels; reserve/block headroom for **both** providers (5 pp short / 2 pp weekly + 20%/25% reserves); Task A pair gate with fresh quota. Writes `artifacts/live-preflight.json`. Any failure stops before any worker.

## 7. Live execution gate (not authorized here)

Required before any live task-run:

1. Separate operator authorization referencing the readiness report and fresh `live-preflight.json`.
2. Freeze run ID/workspaces/state/Engram namespaces; ensure no `testOnlySimulatedTransport`/scripted transport in live config; isolated CODEX_HOME auth wiring for traditional arm; no shared state/Engram/cache across arms.
3. Execute **Task A** first:
   - traditional arm: Codex Astra Medium/Fast + IDU-PI; delegation optional; count orchestrator + any delegated workers from isolated `IDU_HOME` sessions/processes; verify Task A independent oracle;
   - PODA arm: external controller + Codex Astra; count controller 0 inference + executor; verify oracle.
   - After each task-run, kill/record all processes, verify independent oracle, budget usage, quota snapshots; before starting Task B verify Task A both arms terminal and pair-start gate passes with fresh quota.
4. Execute **Task B** in the same manner (PODA executor Pi/CommandCode DeepSeek V4.1 Flash).
5. On preflight/eligibility/budget/reserve failure: stop before spawning the next worker; no fallback, no automatic mission retry, no limit increase, no model/effort substitution.
6. Preserve sanitized transcript, all native sessions/rollouts, verifier audits, token/quota/billing evidence, limitations, failures/abstentions and append-only reconciliations.

Measurement capture for every arm/task-run: orchestrator/controller tokens+time+calls, delegated workers tokens/time/processes, total end-to-end time, quality/defects, rework/corrections, cache reuse (harness semantics separated), provider window pp/credits/recorded USD, coordination/handoff cost. Development OpenCode Go consumption is separate and never charged to P06-A.

## 8. Economic evidence status (updated)

Four CommandCode requests at 11:46: **7,437 input + 293 output = 7,730 gross tokens**, **3.825 s** accumulated, **US$0.000577** recorded cost. This is a **strong aggregate match** with P05.3-LIVE `p053-live-01` Turn 1 Pi worker (local: 2,573 input + 4,864 cache read = 7,437 input; 293 output; 7,730 gross; 4 `pi_turn_end` events; same model; 11:46 Chile/14:46 UTC window). **Pending individual confirmation via request identifiers**; not definitive attribution. Remaining 3 of the 7-record aggregate (8,753 input, 454 output, 6.801 s, US$0.000832 derived) remain unallocated. Keep provider-recorded inference cost, subscription credits, deferred settlement and additional out-of-pocket outlay separate.
