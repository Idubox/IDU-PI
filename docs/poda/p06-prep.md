# PODA P06-PREP — updated experimental design

Status: **design + executable offline preparation validated; live benchmark execution not authorized**. This document updates and supersedes the exploratory P06 paragraph in `docs/poda/p05-3.md` without changing P05 results, policies, or evidence.

## 1. Scope and preserved constraints

Two independent experimental blocks are prepared and analyzed separately:

- **P06-A (immediate priority):** GPT-6.3-Astra Medium Fast via Codex + traditional IDU-PI, versus PODA + IDU-PI infrastructure.
- **P06-B (later):** Claude Opus 5.5 High + traditional IDU-PI, versus PODA with the same experimental architecture.

**Never mix P06-A (Astra) and P06-B (Claude) results** in the same statistic, conclusion, or cost table. Each block gets separate tasks, state, approvals, preflight, and report.

Preserved guardrails: synthetic/unseen D0 tasks; independent hidden deterministic verifier outside the worker workspace (no oracle values in prompts, handoffs, or evidence); equivalent prompts, permissions, and inputs across arms; independent workspaces, state directories, native sessions, and Engram namespaces per arm; no model/effort substitution without explicit authorization; no automatic fallback, retries, or scope extension; reserves of 20% short-window and 25% weekly; US$0.00 additional monetary outlay unless separately authorized; separate accounting for development, coordination, experimental workers, verification, and unattributable concurrent or deferred changes; PodA predictor shadow-only with zero execution authority; no autonomous self-editing or self-repair; no modification of `main`, P05.3 artifacts, or previous experiments. Dev-agent usage (DeepSeek Flash) is not an experimental treatment.

## 2. P06-A — minimal pilot design (prepare first; do not run)

### Arms

**Traditional arm — Codex + traditional IDU-PI**

- Orchestrator: Codex CLI (exact version revalidated at preflight; reference `0.177.4`) with `gpt-6.3-astra`, effort `medium`, service tier `fast` (requested values recorded; effective effort/tier kept `null` unless proven).
- Workflow: traditional IDU-PI orchestrator with real delegation, persistent native sessions, and coordinated Engram. No PODA cockpit, controller, shadow predictor, or PODA handoff machinery.

**PODA arm — PODA + IDU-PI infrastructure**

- Reuses IDU-PI infrastructure and components; adapters are not replaced with a parallel system.
- Uses a **pre-defined, frozen executor policy**; the shadow predictor never selects or overrides executors.
- Controlled execution records all model/worker/session/cost evidence and the independent verifier verdict.

### Pre-defined executor policy for the minimal pilot

Proposed pool (only subscription-backed executors with existing verified isolation and fresh preflight):

| Executor ID | Harness / provider | Requested model / effort | Isolation |
|---|---|---|---|
| `codex-gpt-6.3-astra` | Codex / `openai-codex` | `gpt-6.3-astra` / `medium` / `fast` | `isolated_codex_home` (existing capsule checks) |
| `pi-commandcode-deepseek-v4.1-flash` | Pi 1.10.0 / CommandCode | `deepseek/deepseek-v4.1-flash` | existing isolated Pi capsule |

Policy rules, frozen before the first task:

1. **Static task-to-executor table**, keyed by task ID, not by live quota, model output, or predictor score.
2. For minimal P06-A, the two paired tasks use:
   - **Task A:** PODA executor = `codex-gpt-6.3-astra` (same model as the traditional arm, isolating architecture/coordination effects).
   - **Task B:** PODA executor = `pi-commandcode-deepseek-v4.1-flash` (exercises the second qualified subscription executor). Task B is reported separately; it is not pooled with Task A as a single model effect.
3. Eligibility is checked **before** task launch: fresh account/quota/billing/model availability, reserve headroom, isolation/preflight status, remaining task budget. If the assigned executor is ineligible, the task is **unrun/abstained**, never silently substituted.
4. No runtime re-selection, fallback, or retry based on failures or quota observations. Any future multi-executor policy extension requires a new pre-registered version and explicit approval.

### Minimal pilot shape

- **2 matched synthetic D0 tasks × 2 arms = 4 task-runs**, sequential, with alternating arm order (Task A: traditional then PODA; Task B: PODA then traditional). One persistent native session per task-run; persistence across restart may be verified as a separate non-task check without mixing its consumption into a task run.
- Same task prompt, starter workspace, permissions, tools/capsule limits, and hidden verifier for both arms.
- Different workspaces, state roots, native sessions, capsule storage, and Engram namespaces per arm. No cross-arm cache, histories, or memory.
- Each run records pre/post external quota snapshots, all worker/delegated process counts, native session files, sanitized transcript, independent verdict, and failure/abstention reasons.
- This is an exploratory minimum-N pilot (N=2 pairs): report per-task paired differences and caveats; **no statistical superiority or savings claim** without separate authorization for a larger powered run.

### Frozen preparation ceilings (offline; live authorization still required)

- Additional monetary outlay: **US$0.00**; existing subscriptions only.
- Provider caps per block: **5 pp short / 2 pp weekly** per provider (`openai-codex`, `commandcode`); reserve floors **20% short / 25% weekly**; no silent model/effort change; no fallback or automatic mission retry.
- Per task-run envelope: **4 generative processes**, **800,000 gross / 160,000 new tokens**, **300,000 ms wall clock**, **60 native activity events**.
- Traditional role caps: orchestrator max 1 process / 400,000 gross / 80,000 new / 180,000 ms / 40 native events; delegated workers aggregate max 3 processes / 400,000 gross / 80,000 new / 120,000 ms / 20 native events. PODA role caps: controller **0 generative processes/tokens**, executor max 4 processes / 800,000 gross / 160,000 new / 300,000 ms / 60 native events.
- Block envelope: 4 task-runs, 16 generative processes, 3,200,000 gross / 640,000 new tokens, 1,200,000 ms, 240 native activity events; no automatic limit increases. Corrections allowed within an authorized task-run: max 2 rounds / 3 verifier attempts.

### Executable offline preparation (validated readiness)

- Frozen policy/budgets: `src/poda/p06-prep.ts` (policy `p06a-policy/v1`, static executor table, task-run/role/block caps, pair-start reserve-margin gate, per-task/arm Engram namespaces).
- Fixtures/verifiers: new D0 tasks `p06-task-a` (pricing/invoice calculator repair) and `p06-task-b` (inventory ledger validation/aggregation repair), each with starter files, visible tests, hidden deterministic vectors outside the workspace and an independent host verifier.
- Runners/preflight: `src/poda/p06-runner.ts` plus `scripts/poda-p06-prep/run-readiness.mjs` and `scripts/poda-p06-prep/preflight-live.mjs`. Offline readiness exercises both arms through real route plumbing with scripted transports and zero generative calls; live preflight is read-only and separate from execution authorization.
- Traditional arm keeps real IDU-PI capabilities: delegation is optional, isolated CODEX_HOME config exposes IDU-PI and Engram MCPs, persistent native session storage is tracked, and an isolated IDU_HOME/Engram namespace captures worker sessions for accounting. PODA arm uses an external zero-inference controller plus the static executor table, with its own isolated Engram namespace.
- Corrections are allowed within one authorized task-run (max 2 rounds / 3 verifier attempts); automatic mission retries are forbidden. Concrete budgets are frozen in the policy artifact and readiness report.
- Runbook: `docs/poda/p06-a-runbook.md`. Readiness report: `~\poda-runs\p06-a-prep\artifacts\REPORT.md`.

## 3. Measurement protocol (both blocks, reported separately)

Every metric is reported per task-run, per arm, and with missing/interval-censored values clearly labeled.

| Metric | Operational definition | Primary evidence |
|---|---|---|
| Correctly completed task | Independent hidden verifier passes and no forbidden regression; binary | External verifier + workspace diff + independent post-run recheck |
| Final quality | Verifier pass/fail, defect count, requirement coverage, rework-free completion | Frozen verifier output and append-only reconciliations |
| Quota consumed per correctly completed task | Provider quota window delta and/or credits / number of verified tasks; report 5h pp, weekly pp, credits, recorded USD separately | External pre/post quota snapshots per task; provider billing; no inference from one counter alone |
| Quota consumed per session | Total provider delta attributable across the native session including orchestrator, delegated workers, and rework; retain bounds/unknowns | Session-scoped external snapshots + adapter attribution status + concurrency flags |
| Time to correct result | Wall time from task start to independent pass; separately report worker active time, controller overhead, and timeout/censored runs | Timestamped transcript + verifier completion |
| Coordination cost | Orchestrator/controller tokens, model calls, wall time, and quota; handoff size/tokens; PODA cockpit inference must remain zero | Session/worker audits, handoff artifacts, network audit, telemetry |
| Delegated worker consumption | Per-worker model/harness/session tokens, calls, wall time, quota and process count | Worker capsules, adapter audits, native sessions |
| Rework | Extra attempts, failed verifier runs, corrections, reopened tasks, retries | Append-only turn/experience/deviation records |
| Cache reuse | Cached input tokens / input tokens; first-step and full-turn ratios; harness semantics kept separate (`pi_additive` vs `codex_inclusive`) | Provider stream/rollout telemetry; never compare ratios across semantics blindly |
| Economic efficiency | Verified tasks per unit of combined subscription/coordination cost, reported with uncertainty; never inferred from speed alone | Derived from the above |

Attribution rules: distinguish provider-reported recorded inference cost, subscription-credit consumption, deferred settlement, and additional monetary outlay. If concurrent account activity, a reset, a timestamp anomaly, or missing snapshots make a delta unattributable, record `null`/bounds and the adapter attribution status; never force the delta onto a worker. Cache and token semantics must be labeled before aggregation.

### Astra speed/quota hypothesis

Operator observation to evaluate, not an assumption: GPT-6.3-Astra appears fast per interaction but may deplete quota faster per session. Evaluate it with the metrics above, testing whether lower time-to-correct-result coexists with higher quota-per-verified-task or quota-per-session. Report paired ratios and medians with sample size and censorship; keep P06-A and P06-B separate. **Do not assume faster means more economically efficient**; a null or inverted result is preserved and reported.

## 4. Economic evidence from CommandCode DeepSeek V4.1 Flash (corrected reconciliation)

Operator-provided records (raw evidence, not all request-level verified):

- **Four requests at 11:46 (Chile):** input tokens `7,437`; output tokens `293`; gross tokens `7,730`; accumulated elapsed `3.825 s` (written `3,825` in the operator's decimal notation); recorded cost `US$0.000577`.
- **Full 7-request aggregate:** input tokens `16,190`; output tokens `747`; completed requests `7`; accumulated elapsed `10.626 s`; recorded cost `US$0.001409`.
- **Derived remainder (not attributed):** 3 requests, 8,753 input tokens, 454 output tokens, 6.801 s, US$0.000832 (arithmetic remainder only; unallocated).

Aggregate cross-check against P05.3-LIVE `p053-live-01` Turn 1 Pi worker:

- Local token telemetry: `2,573 input + 4,864 cacheRead = 7,437 input`, `293 output`, `7,730 gross`; model `deepseek/deepseek-v4.1-flash`; `4` `pi_turn_end` events; window `2026-12-14T14:46:48Z`-`14:46:55Z` = 11:46 Chile (UTC-3).
- Exact aggregate matches: gross 7,730 = 7,437 + 293; model; temporal window; four requests/events coincide.
- Local worker latency was 6,830 ms (RPC 7,298 ms) while operator accumulated inference time is 3.825 s; provider elapsed accounting differs from end-to-end orchestration wall time and is part of the pending request-level confirmation.
- Status: **strong aggregate match, pending individual confirmation via request identifiers. Not definitive attribution.** Do not assign the remaining three records, and do not claim cost savings.
- Cost categories kept separate: provider-recorded inference cost `US$0.000577`; subscription credits/window usage (P05.3 gate showed `purchasedCredits=0`, `monthlyCredits` unchanged, additional monetary outlay `US$0.00`); deferred settlement (none identified); out-of-pocket outlay (`US$0.00`). Do not sum these into one price.

Reconciliation protocol before definitive attribution:

1. Normalize timestamps and timezone (operator 11:46 Chile -> 14:46 UTC; verify against provider ledger timezone).
2. Obtain request identifiers/provider ledger rows; join on window, model/provider, input+cache/output token breakdown, request count, elapsed accounting, and cost.
3. Cross-check local transcript/session/rollout evidence, CommandCode billing snapshots, and any deferred settlement ledger. Record status per row: `verified`, `strong_aggregate_match_pending_ids`, `ambiguous`, `rejected`.
4. Keep the four cost categories distinct. Every future P06 run must capture request IDs, timestamps, cache/input/output breakdown, billing snapshots and settlement status at capture time.

## 5. P06-B — prepared for later (Claude quota)

- Traditional arm: **Claude Opus 5.5 High** + traditional IDU-PI (real delegation, persistent native sessions, coordinated Engram).
- PODA arm: same experimental architecture and frozen executor policy schema as P06-A, with tasks equivalent in difficulty/format but fresh (not reused from P06-A) and independent state/sessions/Engram/time window.
- Trigger: prepare now; run only after Claude quota renews at **20:00 Chile time** as reported by the operator, after a fresh preflight and a separate explicit authorization. The reported ~CLP 20,000/month and ~4 days of habitual weekly quota are observational references only, not per-task prices or evidence of savings.
- Never mix P06-B results with P06-A; apply the same metric table, attribution rules, preserved safety policies, and no-fallback/no-retry rules.

## 6. Execution gates (status)

1. Offline preparation is complete and validated (fixtures, hidden verifiers, frozen policy/budgets, both-arm offline routes, Engram isolation, preflight script). Design approval reference: commit `1768f94`.
2. Operator authorization for live P06-A execution is **not granted by this document**; a separate explicit authorization is required after reviewing the readiness report and fresh preflight.
3. Before live execution: run the read-only live preflight, confirm fresh versions/accounts/billing/quota/reserve margins for both providers, verify Engram/IDU_HOME isolation and no simulated transport in live config; stop before first worker on any failure.
4. Execute Task A both arms first, then Task B both arms, under the frozen policy/budget and pair-start gate; no silent model/effort changes, no automatic mission retry, no fallback.
5. Preserve sanitized transcript, native sessions, verifier/handoff audits, cost/quota evidence, failures/abstentions, append-only reconciliations, and continuity records.

No benchmark calls, no P06-A live task-run, and no P06-B execution have been made.
