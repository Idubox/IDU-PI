# PODA P06-B — independent Task B block runbook

Status: offline preparation only. **No Task B live task-run, no Task A repetition, no P06-B and no Claude execution are authorized by this document.** Starting any generative run requires a new explicit separate operator authorization for block `P06-B` (RunId `p06-b-live-01`), fresh preflight and the frozen budget below. The historical P06-A-LIVE block is not reused or expanded.

## 1. Frozen artifacts and paths

| Artifact | Path |
|---|---|
| Shared fixtures, verifier, provider bindings, Task B policy/budget | `src/poda/p06-prep.ts` |
| Corrected activity, cache and verification instrumentation helpers | `src/poda/p06-instrumentation.ts` |
| Offline runners, Task B readiness, Task B preflight evaluator, append-only historical corrections | `src/poda/p06-runner.ts` |
| Offline Task B readiness command | `node scripts/poda-p06-prep/run-task-b-readiness.mjs` |
| Task B read-only live preflight command | `node scripts/poda-p06-prep/preflight-task-b.mjs` |
| Task B prep artifacts (default root) | `~\poda-runs\p06-b-prep\artifacts\` |
| Historical append-only corrections | `~\poda-runs\p06-b-prep\artifacts\historical-corrections.appendonly.jsonl` |
| Prepared Task B control runner (not executed) | `~\poda-runs\p06-b-prep\control\run-live.mjs` (new RunId `p06-b-live-01`, corrected instrumentation/gates; historical P06-A runner left untouched) |
| Historical P06-A artifacts | left untouched under `~\poda-runs\p06-a-live-01\`, `~\poda-runs\p06-a-live-02\` |

If source changed, build first (`npm run build`); otherwise do not repeat a full suite for documentation-only changes.

## 2. Reused Task B fixture and verifier

Reuse the existing frozen Task B fixture and independent deterministic verifier from `p06-prep.ts`:

- `p06-task-b` inventory ledger fixture (`src/validate.js`, `src/ledger.js`, `src/report.js`, `bin/report.js`, `test/visible.test.mjs`) with the original task prompt.
- `verifyP06TaskDetailed("p06-task-b", workspace)` and `createP06IndependentVerifier`: visible tests plus hidden deterministic vectors kept only in the host module, outside worker workspaces. Verifier ID `p06-independent-deterministic-verifier`; zero model inference.
- Canonical verdict domain: `PASS` | `FAIL` | `NOT_RUN` | `UNKNOWN`. Every executed verification is counted separately (controller verifier and external runner verifier are distinct executions).

## 3. Frozen P06-B policy (`p06b-policy/v1`)

- Independent block `P06-B`, live RunId `p06-b-live-01`. New authorization, new budget, new preflight; P06-A-LIVE authorization and budget are not reusable.
- Fixed order (never reordered by results):

| Step | Task | Arm | Executor |
|---:|---|---|---|
| 1 | `p06-task-b` | PODA | external zero-inference controller + Pi / CommandCode `deepseek/deepseek-v4.1-flash` |
| 2 | `p06-task-b` | traditional | IDU-PI + Codex `gpt-6.3-astra` Medium / Fast |

- Traditional delegation is optional and fully available (real IDU-PI MCP capabilities, persistent native sessions, coordinated isolated Engram, isolated `IDU_HOME` worker accounting). PODA predictor remains shadow-only with zero execution authority.
- Executor policy is a static frozen task table; no predictor/live-quota re-selection, no fallback or substitution. Ineligible assigned executor -> task unrun.
- Corrections allowed within one authorized task-run: max 2 correction rounds, max 3 verifier attempts. Automatic mission retries are forbidden.

## 4. Frozen budgets (independent block, two task-runs)

- Provider cap per new block: **5 pp short / 2 pp weekly per provider** (`openai-codex` and `commandcode` separately); reserves **20% short / 25% weekly**; **US$0.00** additional outlay. No automatic limit increase and no reuse of the P06-A block usage.
- Per task-run envelope (unchanged): **4 generative processes**, **800,000 gross / 160,000 new tokens**, **300,000 ms** wall clock, **60 native harness turn events**.
- Role subcaps unchanged: traditional orchestrator max 1 process / 400,000 gross / 80,000 new / 180,000 ms / 40 native events; delegated workers aggregate max 3 processes / 400,000 gross / 80,000 new / 120,000 ms / 20 native events; PODA controller 0 generative processes / 0 tokens; PODA executor max 4 processes / 800,000 gross / 160,000 new / 300,000 ms / 60 native events.
- Cumulative block envelope for two task-runs: **2 task-runs, 8 generative processes, 1,600,000 gross / 320,000 new tokens, 600,000 ms, 120 native harness turn events**.
- `nativeActivityEvents` now means **harness-native turn-completion events only** (Codex `turn.completed`, Pi `turn_end`). CLI stream lines, model calls and tool calls are separate counters and are never mixed into cumulative budgets.

## 5. Instrumentation contract (P06-A.1 corrections)

- Model calls are counted from native evidence where available: Codex rollout deduplicated `token_usage_record` / `token_count` frames. Where only aggregate turn events are available (Pi/CommandCode), evidence certainty is recorded explicitly and not presented as exact per-call counts.
- Activity counters are kept separate: CLI events, `turn.completed` events, `turn_end` events, native turn-completion events, observed model calls, observed tool calls.
- Cache accounting records first call, subsequent calls, cached input, new/uncached input, output and reasoning; separates initialization, execution and continuity phases; records per-call cache reuse evolution.
- Provider cache semantics are never assumed equivalent: Codex `codex_inclusive` and Pi/CommandCode `pi_additive` are recorded with their own semantics. No generative warmups without separate authorization.
- Verification representation is unified and every verification execution is counted (PODA is expected to show two deterministic executions in live runs: controller verifier + external runner verifier; traditional one).
- Postflight presentation separates external runner artifacts from repository modifications; no contradictory double-negative boolean wording.
- **control_failure rule:** any `control_failure` requires a new explicit operator authorization (and new RunId for the continued block) before any subsequent generative execution. It is never reported as zero retries; preserve the failed attempt and its consumption.
- Historical P06-A artifacts remain untouched. Corrections are applied via `historical-corrections.appendonly.jsonl` (append-only records).

## 6. Provider, account and subscription separation

- Development orchestrator: DeepSeek V4.1 Flash 1017 Max via **OpenCode Go**, independent subscription. Its consumption is development-only and always separate from experimental block results.
- Experimental Task B PODA worker: **Pi + CommandCode**, model `deepseek/deepseek-v4.1-flash`, endpoint `https://api.commandcode.ai/provider/v1`, account label prefix `cc-`. Another subscription.
- Experimental Task B traditional worker: **IDU-PI + Codex**, model `gpt-6.3-astra`, endpoint `https://chatgpt.com/backend-api/codex/responses`, account label prefix `cx-`.
- Never infer provider/account identity from the model name. Preflight verifies effective provider, exact endpoint, exact requested model id, sanitized account and subscription labels, distinct accounts, no provider/account cross-binding, no silent provider fallback, and experimental worker environment isolated from OpenCode Go credential variables. Keys, secrets and auth tokens are never recorded.
- Preflight fails closed on any cross-binding, missing/unknown labels, provider mismatch or non-isolated worker env.

## 7. Cache policy and prepared Task A repeat (not executed)

- Record initial cache state and its evolution per call; separate initialization, execution and continuity costs.
- Do not assume provider caches are economically equivalent.
- Task A counterbalanced repeat is **prepared but not executed**: plan `p06-a-repeat-counterbalanced`, proposed order PODA then traditional (opposite of original), separate authorization required, documented initial and per-call cache state, no generative warm-up without authorization. Existing PODA session-switch economics mechanisms are reused; no new adaptive policy is implemented.

## 8. Offline readiness and live preflight commands

Offline readiness (zero generative calls, zero quota probes, scripted transports):

```powershell
node scripts/poda-p06-prep/run-task-b-readiness.mjs
```

Expected: `readyForAuthorization: true`, two runs (Task B PODA then Task B traditional), zero experimental generative calls, frozen policy/budget and append-only historical corrections written under `~\poda-runs\p06-b-prep\artifacts\`.

Read-only Task B live preflight (run only under separate authorization; makes no model inference and starts no worker):

```powershell
node scripts/poda-p06-prep/preflight-task-b.mjs
```

It checks/fails closed on: Pi `1.10.0`, Codex `0.177.4`, ChatGPT login; CommandCode billing safe/purchasedCredits=0/window-limited, active subscription, exact `deepseek/deepseek-v4.1-flash`; Codex plan plus, fresh quota, wham zero extra credits, auth token expiry, model catalog exact medium/fast; provider/endpoint/model/account/subscription attestations and credential isolation; reserves/block headroom for both providers; Task B fixed-order block gate. It does not authorize live execution.

## 9. Live execution gate (requires a new explicit authorization)

Required before any Task B live task-run:

1. New explicit operator authorization for block `P06-B` / RunId `p06-b-live-01`, referencing the readiness report and fresh Task B `live-preflight.json`.
2. Freeze run ID, workspaces, state and Engram namespaces (`p06-b-...`); ensure no simulated transport in live config; isolated CODEX_HOME/auth for traditional, isolated Pi agent dir/CommandCode credentials for PODA; no shared state/Engram/cache across arms.
3. Execute **Task B PODA first**, then **Task B traditional**; never reorder based on results. After each task-run kill/record all processes, verify independent oracle, budget usage and quota snapshots.
4. On preflight/eligibility/budget/reserve/provider-cross failure: stop before spawning the next worker; no fallback, no automatic mission retry, no limit increase, no model/effort/provider substitution.
5. On any `control_failure`: stop; preserve failed attempt and consumption; a new explicit operator authorization is required before any subsequent generative execution.
6. Preserve sanitized transcripts (including PODA relevant events), native sessions/rollouts, verifier audits, token/cache/quota/billing evidence and limitations.
