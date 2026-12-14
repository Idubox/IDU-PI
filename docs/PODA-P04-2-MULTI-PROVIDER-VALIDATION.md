# PODA P04.2 — Multi-Provider Validation Matrix, Non-Secret Probes & Recommended Pilot Design

> **Status:** Design & Offline Preparation ONLY (`US$0.00` spent, `0` model inferences executed, `0` experimental quota consumed).
> **Worktree Branch:** `feat/issue-795-stock-capsule` (`main` untouched at `ca5917bfaa37bedd0013aa87464c6a9f28aa47ab`).
> **Scope:** Future controlled multi-provider validation design backed by P04.2 shadow-mode telemetry (`shadow-recommendations.jsonl`) and hardened P04.2 invariants in `src/poda/supervised-learning.ts`. Does NOT execute live models, authorize Phase `3B.1`, or enable autonomous policy mutation.

---

## 1. Verified Offline Multi-Provider Matrix (`buildP042MultiProviderMatrix()`)

Verified locally without inference against installed CLIs (`opencode v2.5.1`, `cmdc 1.96.1`, `codex-cli 0.177.3`) and the offline 848-tuple ecosystem inventory (`2026-12-13T22:51Z`):

| Arm ID | Provider / Harness | Exact Model Identity | Billing Kind & Tariff Ref (per 1M tok) | Observed Host Quota Baseline | Capsule Isolation & Verified Residuals | Privacy / ZDR Max DataClass (Without Extra SLA Override) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `zen-free-baseline` | OpenCode Zen / `opencode v2.5.1` | `opencode/deepseek-v4.1-flash-free` (`low`/`medium`/`high`) | `free` (`$0.00` / `$0.00`) | Unknown (upstream HTTP `429` risk; `1` observed `429` in `F2-v2`) | `certified` (XDG-isolated capsule proven in `P01.3`/`P03.3`) | **`D1`** (`free-private`, experimental ZDR per 2026-12-10 Zen docs; keep synthetic `D0` in pilot) |
| `opencode-go-plan` | OpenCode Go / `opencode v2.5.1` | `opencode-go/muse-ember-1.1-free` (or `opencode-go/deepseek-v4.1-flash`) | `subscription` (`$0.00` free-private / `$0.15` in, `$0.60` out API equiv) | Unknown in headless status | `certified` (XDG-isolated via `opencode`) | **`D1`** for `muse-ember-1.1-free` (no-training, 30-day retention -> NOT ZDR, blocked on `D2`/`D3`); `D0` for `deepseek-v4.1-flash` until upstream privacy override attested (`beam-contributor` rejected on `D1+` as `open`) |
| `openrouter-cheap-api` | OpenRouter / `opencode v2.5.1` | `openrouter/deepseek/deepseek-v4.1-flash-1017` (ref `:tee` `$0.30`/`$1.20`) | `low_cost_api` (`$0.02` in / `$0.20` out) | Metered USD cap (`maxBudgetUsd`) | `certified` (XDG-isolated via `opencode`) | **`D0`** ONLY (positive tariff verified billing ONLY; `noTrainingVerified=false, zdrVerified=false` unless explicit upstream route attestation supplied) |
| `commandcode-subscription` | CommandCode / `cmdc 1.96.1` | `deepseek/deepseek-v4.1-flash` (`high` in host `config.json`, ref `$0.15`/`$0.60` equiv; host default `tencent/hy4`) | `subscription` (`plan`, sunk) | `5h = 100%`, `week = 96.92%` (refresh pre-pilot) | **`partial` FAIL-CLOSED**: `cmdc` supports `--no-skills --no-plugins --safe-mode` & `--local-only`, NO `--no-mcp` CLI flag; host `~/.commandcode/mcp.json` exposes `engram`, **`idu-pi`** (recursive orchestrator!), `blender` + `AGENTS.md` + `config.json` | **`D0`** ONLY & blocked whenever `disallowRecursiveOrchestratorMcp` or `S1` isolation applies unless CommandCode MCP/home isolation is implemented |
| `codex-higher-capacity` | Codex Plus / `codex-cli 0.177.3` | `gpt-6.3-astra` (`medium` effort, requested `fast` tier) | `subscription` (`plus`, sunk) | `5h = 100%`, `week = 93%` (`reserve 20% / 25%`) | `stock_with_residuals` (`isolated_codex_home`, `--sandbox workspace-write --ask-for-approval never`) | **`D0`** ONLY until explicit enterprise/ZDR override (`openai-codex` paid plan billing != automatic ZDR) |

### Key P04.2 Invariants Enforced in `supervised-learning.ts`

1. **Tariff vs. Privacy (`billingAndTariffVerified` vs. `privacyGuarantees`):** Positive API prices (`$0.02`/`$0.20`) or paid subscription plans set `billingAndTariffVerified: true` ONLY — they NEVER assert `noTrainingVerified` or `zdrVerified` (`attestedFrom: "tariff_only_unproven"`).
2. **Reachability vs. Local-Only Egress (`liveEndpointQueried`):** `liveEndpointQueried: true` on `ollama` / `local` NEVER satisfies local-only privacy. Explicit `localOnlyEgressVerified` attestation via `verifiedLocalEgressProviders` is required; otherwise Stage 2 blocks with `LIVE_ENDPOINT_QUERIED_NOT_LOCAL_PROOF`.
3. **CommandCode Isolation Gate:** `inspectCommandCodeResiduals()` checks host `~/.commandcode/mcp.json` server names (redacting all secret values), `AGENTS.md`, and `config.json` presence. While `idu-pi` remains present and `cmdc` lacks MCP suppression flags, CommandCode fails closed at Stage 5 (`COMMANDCODE_RESIDUAL_MCP_EXPOSURE`) whenever worker MCP isolation is active.
4. **4-Axis Experience Eligibility (`quality`, `consumption`, `availability`, `causal`):** Compromised `F2-v1` stays `consumptionEligible: true, causalEligible: false`; `HTTP 429` stays `availabilityEligible: true` and `false` on `quality`/`consumption`/`causal`; synthetic fixtures stay `false` on all 4 axes.
5. **Chronological Tie-Safety:** Replay at step `t` uses strictly earlier priors (`Date.parse(p.recordedAt) < curMs`) and excludes delayed corrections whose `recordedAt >= curMs` or whose target experiences are not strictly in `priorIds`.

---

## 2. Non-Secret Multi-Provider Probe Procedure (`probeMultiProviderReadiness`)

Before ANY live pilot run, execute ONLY non-secret read-only checks (implemented structurally in `probeMultiProviderReadiness`, guaranteed `secretsRedacted: true`):

1. **CLI Version Check:** Confirm exact installed binaries (`opencode --version` = `2.5.1`, `cmdc --version` = `1.96.1`, `codex --version` = `0.177.3`). Abort on mismatch or missing binary.
2. **Credential Presence Check (Boolean Only):** Verify auth file/session status (`authConfigured: true | false`) WITHOUT reading, printing, hashing, or storing bearer tokens, API keys, or cookies. Confirm `opencode/openai` expired OAuth and `commandcode-anth` gateway incompatibility remain excluded.
3. **Host Residual Check (`inspectCommandCodeResiduals`):** Inspect server key names in `~/.commandcode/mcp.json` (`engram`, `idu-pi`, `blender`) before allowing `commandcode` on any isolated arm.
4. **Quota & Reserve Check:** Capture pre-turn `5h` and `week` quota percentages on `codex` and `cmdc` (`>= 20%` / `>= 25%` reserve floor; `unknown` handled explicitly, never coerced to `0`).
5. **Single Non-Inference Availability Probe:** Perform 1 lightweight models/status endpoint query per active arm (`httpStatus`: `200` vs `429`).

---

## 3. Degraded HTTP `429` Provider-Unavailable Scenario (No Bypass)

- When `opencode` Zen (`opencode/deepseek-v4.1-flash-free`) returns `HTTP 429`:
  1. The experience is classified under `providerRateLimited429: true` -> `availabilityEligible: true`, **`qualityEligible: false`**, **`causalEligible: false`**, preserving historical quality estimates intact.
  2. **No automatic retries, credential rotation, header spoofing, or fallback to unapproved paid routes.**
  3. **Shadow mode (`PodaController`):** Logs a counterfactual `ShadowLearningRecommendationRecord` flagging `rateLimit429Count >= 1` and recommending the highest economic utility alternative that passes ALL 5 stages (`openrouter/deepseek/deepseek-v4.1-flash-1017` within hard USD cap OR `codex/gpt-6.3-astra` within quota reserve, skipping `commandcode` if `mcp.json` residuals block isolation), keeping `shadowOnlyZeroExecutionAuthority: true`.

---

## 4. Recommended Future Multi-Provider Pilot Budget (Pending Explicit Operator Authorization)

> **Not authorized yet — zero live executions performed in P04.2.**

To test shadow counterfactuals empirically without premature Phase `3B.1` expansion:

- **Tasks:** 2 frozen synthetic `D0` tasks (`F1` single-file bugfix + `F2` multi-module structural edit) with existing deterministic verifiers.
- **Candidate Arms (single-axis controlled pairs):**
  1. **Arm A (`opencode` Zen baseline):** `opencode/deepseek-v4.1-flash-free` (`2` processes, `US$0.00`).
  2. **Arm B (`openrouter` cheap API):** `openrouter/deepseek/deepseek-v4.1-flash-1017` (`2` processes, hard reactive USD cap **`US$0.05`** total across the 2 runs — expected `$0.002`–`$0.01` at ~25k new tokens/run).
  3. **Arm C (`codex` higher-capacity `isolated_codex_home`):** `gpt-6.3-astra` `medium` (`2` processes, `US$0.00` additional spend, hard quota cap **`5 pp` 5h / `2 pp` weekly**).
  4. **Arm D (`opencode-go` bounded retention):** `opencode-go/muse-ember-1.1-free` OR `opencode-go/deepseek-v4.1-flash` (`2` processes, plan quota only / `US$0.00` additional metered spend).
  - *Excluded unless isolated first:* `commandcode` (`cmdc 1.96.1`) stays **excluded** from `S0`/`S1` worker execution until either `cmdc` gains `--no-mcp` suppression or a verified clean home capsule eliminates `idu-pi` / `engram` leakage.
- **Total Proposed Maximum:** **`<= 8` agent processes**, **`<= US$0.05` total metered OpenRouter cap**, **`<= 5 pp` 5h / `<= 2 pp` weekly Codex quota**, `0` automatic fallbacks, `D0` synthetic data only.
- **Success / Analysis Criteria:** Compare verified pass rate, total end-to-end latency, HTTP 429 availability disruptions, metered spend, quota delta, and shadow predictor discrepancy accuracy via `evaluatePredictorVsFixedRules()` — explicitly keeping `calibrationStatus: "uncalibrated_low_sample_exploratory"` while `N < 15`.
