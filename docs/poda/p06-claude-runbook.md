# PODA P06-CLAUDE — offline preparation runbook

Status: offline preparation only. **No live Claude inference, no live preflight, no automatic execution on Claude quota renewal (20:00 Chile time), and no P06-CLAUDE live task-run are authorized by this document.** A fresh read-only preflight and a separate explicit operator authorization are required before any generative experimental inference. P06-CLAUDE is conceptually distinct from `p06-b-live-01` (Task B comparison against Codex Astra); prior results and artifacts are preserved and never mixed.

## 1. Frozen artifacts and paths

| Artifact | Path |
|---|---|
| Mission fixture, hidden verifier, tracks, policy, budgets | `src/poda/p06-claude-prep.ts` |
| Offline readiness runner and preflight evaluator | `src/poda/p06-claude-runner.ts` |
| Shared corrected instrumentation | `src/poda/p06-instrumentation.ts` |
| Offline readiness command | `node scripts/poda-p06-prep/run-claude-readiness.mjs` |
| Prep artifacts (default root) | `~\poda-runs\p06-claude-prep\artifacts\` |
| Runbook | `docs/poda/p06-claude-runbook.md` |
| Prior Task B live block (untouched) | `~\poda-runs\p06-b-live-01\` |

If source changed, build first (`npm run build`). Preparation creates no benchmark framework and reuses existing IDU-PI/PODA fixture, policy, capsule, verifier and instrumentation patterns.

## 2. Representative D0 multi-turn mission (`p06-claude-mission`)

- New synthetic D0 cloud usage credit ledger project: `src/normalize.js`, `src/ledger.js`, `src/report.js`, `bin/report.js`, `config/overrides.json`, `test/visible.test.mjs`, `docs/INCIDENT.md` (created by external modification), `README.md`.
- Three turns, identical prompts, starter workspace, permissions, external modifications and hidden verifier for both arms:
  1. **Turn 1:** multi-module analysis + base implementation (account normalization, ordered validation errors, transaction aggregation, fee tiers, CLI JSON schema).
  2. **External modification 1 (after Turn 1):** operator writes `config/overrides.json` (`preferredAccounts`, `feeCapCents`) and updates visible tests; **Turn 2** requires runtime overrides, decision/continuity recovery, preserving prior behavior.
  3. **External modification 2 (after Turn 2):** operator writes `docs/INCIDENT.md` and updates visible tests with half-cent/threshold/refund boundary cases; **Turn 3** requires defect correction without changing test expectations.
- Legitimate opportunities: multi-module analysis, implementation, optional delegation/specialization, persistent session continuity, decision recovery after external changes, external modifications, independent verification and defect correction. Traditional delegation is optional and fully available, never forced; the mission does not artificially favor PODA.
- Hidden deterministic verifier `p06-claude-independent-deterministic-verifier` (`verifyP06ClaudeMissionDetailed`) runs visible tests plus four hidden vectors kept only in the host module, outside worker workspaces.

## 3. Frozen policy (`p06-claude-policy/v1`)

- Conceptual block `P06-CLAUDE`; proposed live RunId `p06-claude-live-01` (separate from p06-b-live-01; no prior authorization/budget reuse).
- **Track 1 (priority 1, minimal pilot): architecture comparison with same main model.**
  - Traditional: Claude Opus 5.5 High (`claude-opus-5-5-high`) + IDU-PI traditional, optional real delegation, persistent native sessions, coordinated isolated Engram.
  - PODA: external zero-inference controller + existing IDU-PI infrastructure + frozen executor table selecting Claude Opus 5.5 High.
  - Same main model isolates architecture/coordination/continuity/cache effects; equivalent prompts/info/permissions/opportunities; count all processes, sessions, workers, orchestrator and delegated activity.
- **Track 2 (prepared only, not minimal pilot): economic comparison with different executors.** Traditional Claude Opus 5.5 High vs PODA frozen executor table selecting an existing qualified secondary executor (`pi-commandcode-deepseek-v4.1-flash` proposed; requires separate authorization and budget). Never pooled with Track 1 as a same-model architecture effect.
- **Minimal pilot:** 1 mission × 2 arms = **2 task-runs × 3 turns**; frozen arm order **traditional → PODA**; one pair only to limit Claude quota. A counterbalanced second pair (`PODA → traditional`) is prepared but **not authorized/executed**. No generative warmups.
- Predictor remains shadow-only with zero execution authority; no autonomous learning, auto-edit or self-repair; no new adaptive policy; existing session-switch economics mechanisms reused.

## 4. Conservative frozen budgets

- Additional monetary outlay: **US$0.00**; existing subscriptions only; no overage/credit purchase or cap amplification.
- Provider caps per block: Claude **5 pp short / 2 pp weekly**; Codex **5 / 2**; CommandCode **5 / 2**. Reserves **20% short / 25% weekly**. Unknown/unavailable provider quota fails closed.
- Per task-run (3-turn mission): **3 turns**, **4 generative processes**, **400,000 gross / 80,000 new tokens**, **240,000 ms**, **30 native harness turn events**.
- Minimal block (2 task-runs): **2 task-runs**, **6 turns**, **8 processes**, **800,000 gross / 160,000 new tokens**, **480,000 ms**, **60 native harness turn events**.
- Role subcaps: traditional orchestrator max 1 process / 200k gross / 40k new / 120s / 15 events; delegated workers aggregate max 3 processes / 200k gross / 40k new / 120s / 15 events; PODA controller 0 processes/tokens; PODA executor max 4 / 400k / 80k / 240s / 30 events.
- Corrections: max 2 correction rounds, max 3 verifier attempts per task-run; automatic mission retries forbidden.

## 5. Economic separation and provider attestation

- Four independent accounts/subscriptions, never mixed: **OpenCode Go** (development, DeepSeek V4.1 Flash 1017 Max), **CommandCode** (Pi experimental workers, DeepSeek V4.1 Flash), **Codex Plus** (Astra experimental, GPT-6.3-Astra), **Claude** (Opus experimental, Claude Opus 5.5 High).
- Claude binding: provider `anthropic`, endpoint `claude-code-oauth-subscription`, exact requested model `claude-opus-5-5-high` (Claude Opus 5.5 High), effort `high`, sanitized account label prefix `claude-`, billing subscription; OAuth/keychain session preserved, no API-key fallback/custom endpoint fallback.
- Preflight must verify effective provider, endpoint, credential/auth mode, account and subscription sanitized identities, exact model/effort; no keys/tokens recorded; no provider/account cross-binding; no silent provider fallback; experimental worker env isolated from OpenCode Go/CommandCode/Codex credentials; real MCP IDU-PI and Engram for traditional arm; hidden oracle outside workspaces; no simulated transport; descendant controls active; clean worktree/main intact; corrected instrumentation active.
- Traditional orchestrator and any delegated worker activity, tokens, time, quota and processes are fully recorded; no cross-provider cache or quota equivalence assumed.

## 6. Cache, continuity and renewal

- Reuse corrected instrumentation: first call and initial cache state, subsequent calls, continuity, cached/new input, output, reasoning, transfer cost and executor changes; separate initialization/execution/continuity phases; keep provider cache semantics distinct.
- Counterbalance order when applicable; minimal pilot records one frozen order; second counterbalanced pair is prepared only. No generative pre-warms; never assume new sessions have cold caches.
- **Claude quota renewal at 20:00 Chile time: do not auto-execute or schedule execution on renewal.** Fresh read-only preflight and a separate explicit operator authorization are required after renewal.

## 7. Stop conditions and authorization

- Any mandatory preflight failure stops before the first worker.
- Any `control_failure` stops and requires a new explicit operator authorization and new RunId before any subsequent generative execution; do not repair/relaunch the runner under the same authorization.
- No fallback, automatic retry, budget/reserve amplification, or model/effort/provider/executor substitution without explicit authorization.
- Missing/unknown provider/endpoint/account/subscription/model/credential isolation fails closed; provider/account cross-binding, OpenCode Go credential in experimental worker env, simulated transport or hidden-oracle exposure stops.
- Ambiguous/concurrent quota deltas are recorded unknown/never charged to an arm; preserve all results including unfavorable ones.
- No Task A repetition, no modification of P06-A/P06-B historical artifacts or prior results, no Claude/Opus inference before authorization, no other benchmark execution; main and global configs remain untouched.

## 8. Offline readiness command

```powershell
node scripts/poda-p06-prep/run-claude-readiness.mjs
```

Expected: `readyForAuthorization: true`, `conceptualName: P06-CLAUDE`, `policyVersion: p06-claude-policy/v1`, `targetBlockRunId: p06-claude-live-01`, zero experimental generative calls and zero Claude inference, both arms pass starter-fail → external modifications → reference-solution verification (visible + 4 hidden vectors), frozen policy/budget/readiness report written under `~\poda-runs\p06-claude-prep\artifacts\`.

**Next step is not execution:** review the readiness report, then grant a separate explicit authorization after a fresh read-only preflight (including Claude quota headroom and account identity). The 20:00 Chile renewal alone never authorizes a run.
