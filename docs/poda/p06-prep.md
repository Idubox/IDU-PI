# PODA P06-PREP — updated experimental design

Status: **design only; no benchmark execution authorized**. This document updates and supersedes the exploratory P06 paragraph in `docs/poda/p05-3.md` without changing P05 results, policies, or evidence.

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

### Proposed ceilings (pending specific operator authorization)

- Additional monetary outlay: **US$0.00**; existing subscriptions only.
- Inherited safety floors/caps are not relaxed: reserve 20% short / 25% weekly; maximum 5 pp short / 2 pp weekly per provider per block; no silent model/effort change; no fallback/retries.
- Token, wall-clock, process, and native-activity ceilings must be frozen in the per-block preflight authorization before launch. No benchmark execution is authorized by this design.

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

## 4. Economic evidence from seven CommandCode records

Operator-provided aggregate (raw, not yet request-level verified):

- Input tokens: `16,190`
- Output tokens: `747`
- Completed requests: `7`
- Accumulated elapsed: `10.626 seconds`
- Recorded cost: `US$0.001409`
- Four requests at 11:46 sum: `US$0.000577`

Reconciliation protocol before attributing these records to any execution:

1. Normalize timestamps and timezone (operator reports 11:46 Chile; verify offset/date against UTC records).
2. Require request identifiers or provider ledger rows; join on timestamp window, model/provider, input/output token counts, request count, elapsed time, and cost.
3. Reconcile against local transcripts, native session/rollout files, CommandCode billing snapshots, and any deferred settlement ledger. Record a confidence/status per row: verified, aggregate-only, ambiguous, rejected.
4. Keep four cost categories distinct: recorded per-inference USD, subscription credits/window percentage points, deferred settlements, and additional out-of-pocket spend. Do not sum them into one price.

Initial cross-check against existing evidence (no attribution asserted): P05.3-LIVE `p053-live-01` Pi turn occurred around 11:46 Chile (`14:46:48Z`–`14:46:55Z` UTC) with 4 `pi_turn_end` events, 6,830 ms worker latency, and 7,730 gross / 2,866 new tokens. The operator aggregate mentions 7 requests, 16,190 input tokens, 747 output tokens, 10.626 s, and four 11:46 requests for US$0.000577. Temporal proximity is suggestive but request/token counts do not match 1:1, no request identifiers are provided, and other activity could overlap. Status: **unresolved — do not attribute to P05.3-LIVE or any worker**; request-level ledger/ID evidence is required. Every future P06 run must capture request IDs, timestamps, and billing snapshots at capture time to make this join possible.

## 5. P06-B — prepared for later (Claude quota)

- Traditional arm: **Claude Opus 5.5 High** + traditional IDU-PI (real delegation, persistent native sessions, coordinated Engram).
- PODA arm: same experimental architecture and frozen executor policy schema as P06-A, with tasks equivalent in difficulty/format but fresh (not reused from P06-A) and independent state/sessions/Engram/time window.
- Trigger: prepare now; run only after Claude quota renews at **20:00 Chile time** as reported by the operator, after a fresh preflight and a separate explicit authorization. The reported ~CLP 20,000/month and ~4 days of habitual weekly quota are observational references only, not per-task prices or evidence of savings.
- Never mix P06-B results with P06-A; apply the same metric table, attribution rules, preserved safety policies, and no-fallback/no-retry rules.

## 6. Execution gates (none met now)

1. Operator approves design and specific per-block ceilings/tasks (not granted by this document).
2. Freeze task fixtures, hidden verifiers, executor policy table, budgets, and Engram namespaces offline.
3. Fresh preflight for the block: versions, accounts, models, billing, quota headroom, isolation, network audit, IPC containment/ACL, old-response rejection, session/Engram separation; stop before first worker on any failure.
4. Generate a block/run-specific authorization; execute sequentially with external quota snapshots before/after each task and zero cockpit inference where PODA cockpit is used.
5. Preserve sanitized transcript, native sessions, handoff/verifier audit, cost/quota evidence, failures/abstentions, and append-only reconciliations; record continuity in Engram/idu_decide.

No benchmark calls, no P06 worker execution, and no P06 claims are made here.
