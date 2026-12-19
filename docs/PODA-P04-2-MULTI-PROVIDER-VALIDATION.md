# PODA P04.2.1 — Definitive Live Multi-Provider Validation Proposal & Pre-Execution Shadow Design

> **Status:** Authoritative Live Pilot Blueprint (`US$0.00` spent so far, `0` live model inferences run in P04.2.1, **NOT executed yet** — awaiting explicit operator authorization).
> **Worktree Branch:** `feat/issue-795-stock-capsule` (`main` untouched at `ca5917bfaa37bedd0013aa87464c6a9f28aa47ab`).
> **Scope:** Evaluates frozen anticipatory shadow predictions (`ShadowLearningRecommendationRecord`) against independent append-only execution deviations (`ShadowDeviationRecord`) across free, subscription, and ultra-cheap metered arms — WITHOUT universal provider bias or autonomous policy self-editing.

---

## 1. Anticipatory Frozen Shadow Circuit (`P04.2.1`)

Before ANY deterministic tool (`R0`), pre-resolver (`structuralPreResolve`), or LLM executor (`R1`/`R2`) runs in `PodaController.handleTurn`:

1. **Freeze & Checksum Pre-Execution (Stage 3.5):**
   - Builds, deep-freezes (`Object.freeze`), SHA-256 checksums (`recordHashSha256`), and appends `ShadowLearningRecommendationRecord` (`frozenBeforeExecution: true`) to `experimental/shadow-recommendations.jsonl`.
   - Captures: `requestAndClassificationSnapshot` (redacted prompt, taskClass, requested/effective `DataClass`, initial classification), `evidenceSummary` (eligible causal/consumption/availability counts available strictly before this run), `providerAndQuotaSnapshot` (auth/availability state + 5h/weekly quota percentages & reset timers), `actualDecision`, `predictorRecommendation`, `uncertaintyAndRisks`, and `predictorPolicyIdentity` (`policyVersion: "p04.2.1"`, `eligibilityPrecedence: "strict_gates_before_economics"`, `requireZdrForPrivate`).
   - Maintains **`shadowOnlyZeroExecutionAuthority: true`** and **`autoApplyForbidden: true`**.
2. **Independent Post-Execution Deviation (`experimental/shadow-deviations.jsonl`):**
   - `finalizeAndPersistTurn` NEVER recalculates or mutates `ShadowLearningRecommendationRecord`.
   - Emits an append-only `ShadowDeviationRecord` linking `linkedShadowId` + `linkedShadowHashSha256` + `linkedExperienceId`, recording `observedOutcome`, numeric errors on non-null observed fields (`newTokensActualMinusPredictedMedian`, `latencyMsActualMinusPredictedMedian`), and preserving counterfactual differences strictly tagged `"unobserved_counterfactual"`.

---

## 2. Offline Investigation: CommandCode (`cmdc 1.96.1`) CLI vs Gateway Access

Verified offline (`US$0.00`, zero inferences, zero modified global configs) from installed `command-code/dist/cli.mjs`, `cmdc mcp list` under isolated `HOME`/`USERPROFILE`, `src/fleets.ts`, `src/worker-capsule.ts`, `src/quota.ts`, and sanitized host configs:

| Access Mode (`buildCommandCodeAccessModeComparison()`) | Transport / Harness | Model Catalog & Endpoint | Capsule Isolation & MCP Control | Quota & Identity Caveats |
| :--- | :--- | :--- | :--- | :--- |
| **`cmdc-host-cli`** | `cmdc 1.96.1` (`--no-skills --no-plugins --safe-mode`) | `134` models via `api.commandcode.ai` (host `config.json` default `tencent/hy4`, per-model `reasoningEffort` up to `max`/`xhigh`) | **`partial`**: host `~/.commandcode/mcp.json` still loads `engram`, **`idu-pi`**, `blender` + `AGENTS.md` | Identity `commandcode:command-code:<model>`; credits metered via `GET https://api.commandcode.ai/alpha/billing/credits` (`5h` + `week`) |
| **`cmdc-isolated-home-cli`** | `cmdc 1.96.1` with dedicated `HOME`/`USERPROFILE` + `COMMAND_CODE_API_KEY` or isolated `auth.json` | `134` models (`api.commandcode.ai`); supports `CMD_ZDR=1` (`X-Command-ZDR` header + `resolveZdrPausedFeatures`) & `CMD_LOCAL_ONLY=1` | **`stock_with_residuals`** when workspace is verified free of `<projectPath>/.mcp.json` (proven offline: `cmdc mcp list` under empty temp `HOME`/`USERPROFILE` returns **`No MCP servers configured`**); falls back to `partial` if project `.mcp.json` exists because `cmdc` lacks `--no-mcp` | Keep identity `commandcode:isolated_home:<model>` distinct from OpenCode gateway |
| **`opencode-commandcode-gateway`** | `opencode v2.5.1` using `provider.commandcode` (`@ai-sdk/openai-compatible`) | `63` OpenAI-compatible models at `https://api.commandcode.ai/provider/v1` (e.g. `deepseek/deepseek-v4.1-flash`, `xiaomi/*`, `Qwen/*`) | **`certified`** via `worker-capsule.ts` XDG capsule (`OPENCODE_CONFIG`), isolating S0 and selective S1 MCPs cleanly without reading `~/.commandcode/mcp.json` | Identity `opencode:commandcode:<model>`; **CRITICAL**: OpenCode headless quota status stays `unknown`, while shared CommandCode credits are tracked on `~/.commandcode/auth.json` (`src/quota.ts`) |
| **`opencode-commandcode-anth-gateway`** | `opencode v2.5.1` (`provider.commandcode-anth`, `@ai-sdk/anthropic`) | `8` Claude models at `https://api.commandcode.ai/provider/v1` | **`incompatible`** — rejected deterministically by `src/fleets.ts:992` (`@ai-sdk/anthropic` incompatible with CommandCode gateway) | Unusable until gateway/SDK incompatibility resolved upstream |
| **`pi-commandcode-gateway`** | `pi` (`~/.pi/agent/models.json`, `api: openai-completions`) | `63` models (`https://api.commandcode.ai/provider/v1`) | `stock_with_residuals` (`PI_CODING_AGENT_DIR` / `--no-extensions`) | Identity `pi:commandcode:<model>`; shared CommandCode account credits |

---

## 3. Strict Privacy & Eligibility Precedence Confirmed

Matches original `DEFAULT_ADVISOR_POLICY.requireZdrForPrivate = true` across `routing-advisor.ts` and `supervised-learning.ts`:

- **Private Code (`D1` & `D2`):** Both require contractual **`noTrainingVerified: true`** AND **`zdrVerified: true`** (`requireZdrForPrivate` defaults `true`).
- **Tariff/Plan/Internal Catalog != Privacy:** Neither positive API pricing, nor paid subscription plans (`codex`, `commandcode`, `opencode-go`), nor internal `data-tiers.ts` catalog comments satisfy ZDR/no-training (`allowInternalCatalogPrivacyInference: false` by default). Explicit `verifiedPrivacyOverrides` SLA attestation is mandatory for `D1`/`D2`.
- **Local-Only Egress:** `liveEndpointQueried: true` alone is rejected (`LIVE_ENDPOINT_QUERIED_NOT_LOCAL_PROOF`); explicit `localOnlyEgressVerified` is required.
- **Eligibility Preempts Economics:** Stage 1–5 gates ALWAYS run strictly before `evaluateEconomicCandidateScore`; any gated candidate retains `expectedScore: null` and cannot re-enter `orderedCompatible` regardless of low cost or high prior pass rate.

---

## 4. Definitive Live Multi-Provider Pilot Design & Budget (Awaiting Authorization)

### Controlled Matrix (`D0` Synthetic Tasks Only, Pre-Execution Shadow Logged On Every Turn)

| Arm ID | Harness / Provider | Exact Model Identity | Billing Class & Ceiling | Isolation Mode | Baseline Quota / SLA Note |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Arm A (Free Ref)** | `opencode v2.5.1` / `opencode` | `opencode/deepseek-v4.1-flash-free` | Free (`US$0.00`), max `2` processes | `certified` XDG S0 | Subject to upstream HTTP `429` |
| **Arm B (Cheap API)** | `opencode v2.5.1` / `openrouter` | `openrouter/deepseek/deepseek-v4.1-flash-1017` | Metered `$0.02`/`$0.20` per 1M, **hard cap `US$0.05` total**, max `2` processes | `certified` XDG S0 | Tariff known; `D0` only |
| **Arm C (Codex Plus)** | `codex 0.177.3` / `openai-codex` | `gpt-6.3-astra` (`medium`) | Subscription (`US$0.00` extra), **max `5 pp` 5h / `2 pp` weekly**, reserve `20%`/`25%`, max `2` processes | `isolated_codex_home` (`workspace-write` + `never`) | Host baseline `5h=100%`, `week=93%` (refresh pre-run) |
| **Arm D (OpenCode Go)** | `opencode v2.5.1` / `opencode-go` | `opencode-go/deepseek-v4.1-flash` (or `muse-ember-1.1-free`) | Subscription (`US$0.00` extra metered), max `2` processes | `certified` XDG S0 | `30d` retention on `muse-ember-1.1-free`; `D0` synthetic only |
| **Arm E (CommandCode — Opt-In Gateway or Clean Home)** | `opencode v2.5.1` (`commandcode` `@ai-sdk/openai-compatible`) **OR** `cmdc 1.96.1` (`isolated_commandcode_home`) | `deepseek/deepseek-v4.1-flash` (`commandcode/deepseek/deepseek-v4.1-flash` via gateway) | Subscription (`US$0.00` extra), **max `5 pp` 5h / `2 pp` weekly**, max `2` processes | Gateway `certified` XDG **or** `HOME`/`USERPROFILE` isolated with verified `0` `.mcp.json` | Host baseline `5h=100%`, `week=96.92%`; compare gateway vs CLI as distinct identities |

### Proposed Maximum Budget (`10` Agent Processes Total Across 2 Frozen Synthetic `D0` Tasks)
- **Tasks:** `F1` (localized single-file edit) and `F2` (multi-module edit), deterministic verifiers unchanged.
- **Process / Spend / Quota Caps:** Maximum **`<= 10` agent processes** (`2` per arm across Arms A–E, or `<= 8` excluding Arm E if operator omits CommandCode initially), **`<= US$0.05` total OpenRouter metered cap**, **`<= 5 pp` 5h / `<= 2 pp` weekly** Codex quota, **`<= 5 pp` 5h / `<= 2 pp` weekly** CommandCode credits, `0` automatic fallbacks, `0` automatic retries on HTTP `429`.

### Metrics & Epistemic Rules
- **Collected per turn:** verified pass/fail, new/gross/cached tokens, end-to-end latency (`ms`), 5h/weekly quota deltas, HTTP `429` availability events, metered spend vs API equivalent, frozen uncertainty warning, and `ShadowDeviationRecord` errors (`newTokensActualMinusPredictedMedian`, `latencyMsActualMinusPredictedMedian`).
- **Observed vs. Counterfactual separation:** Executed outcomes remain `"observed"`; unexecuted shadow alternatives stay `"unobserved_counterfactual"`. Exploratory statistics (`N < 15`) stay labeled `uncalibrated_low_sample_exploratory`.
