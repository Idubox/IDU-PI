# PODA P04.0 — Technical Design: Supervised Upward & Downward Learning

> **Status:** Technical design only (`US$0.00`, zero autonomous policy mutation, zero code auto-editing, zero self-repair).
> **Scope:** Defines how PODA evaluates historical runs, recommends configuration and meta-harness adjustments under human supervision, schedules validation/ablation proposals, and compares multi-provider/multi-harness alternatives without overfitting or violating epistemic/security boundaries.

---

## 1. Architectural Boundaries & Design Invariants

PODA P04.0 separates **empirical diagnosis and proposal generation** from **policy activation**:

1. **Zero autonomous activation:** Recommendations emitted by the learning engine stay read-only proposals (`autonomousLearningApplied: false`, `autoEditForbidden: true`) until reviewed and approved by the human operator or validated through a paired offline/online gate.
2. **Hard gates dominate optimization:** Privacy tiers (`D0`–`D3`, verified ZDR / no-training), capsule isolation floors (`certified`, `stock_with_residuals`, `partial`), TCB containment, and budget ceilings run *before* learned cost/quality scoring and cannot be bypassed by statistical uplift.
3. **Unknown stays `null` (`unknown !== 0`):** Missing API equivalents, unknown headless quotas, uncorroborated instructions (`unverifiableDeliveredIds`), and interrupted turns never default to zero cost, zero risk, or pass/fail guesses.
4. **Two orthogonal learning directions:**
   - **Downstream Executor Learning:** Refines worker execution profiles (`allowedMcps`, skills, non-mandatory instructions, reasoning effort, optional auditors, session reuse compatibility).
   - **Upstream PODA Core Learning:** Refines PODA's pre-launch control decisions (`R0`–`R3` route selection, `DeliveryModality` `OMIT | EXPOSE | RESOLVE | SPECIALIZE`, classifier tier bypass/selection, and cross-harness / cross-provider / cross-model dispatch).

---

## 2. Canonical Ledger & Evidence Reuse

P04.0 operates strictly over existing append-only, checksummed records without mutating historical entries:

| Existing Module | Canonical Record | Role in P04.0 |
| :--- | :--- | :--- |
| `src/poda/prediction-circuit.ts` | `PredictionRecord` | Pre-launch baseline (`estimates`, `evidenceSampleSize`, `confidenceGrade`, `plannedCapabilities`, `rejectedAlternatives`, SHA-256). |
| `src/routing-advisor.ts` | `ExperienceRecord` | Post-execution facts (`configuration`, `capabilities.enabled*/used*/unverifiable*`, separated `consumption`, `outcome`, `evidence`). |
| `src/poda/prediction-circuit.ts` | `PredictionDeviationRecord` | Immediate and delayed (`post_completion_delayed`) calibration errors (`actual - predicted`, preserving `null`). |
| `src/poda/prediction-circuit.ts` | `TelemetryCorrectionRecord` | Append-only additive accounting fixes (e.g., Codex resume delta reconciliation, OpenCode reasoning accounting). |
| `src/poda/prediction-circuit.ts` | `HistoricalEvidenceCorrectionRecord` | Non-destructive causal/observability caveats (`prompt_verifier_ambiguity`, `execute_code_mode_telemetry_blindspot`, `workspace_instruction_leak`, `model_failure_interpretation_limit`, `provider_rate_limit_http_429`) that **never** flip historical `FAIL` to `PASS`. |

---

## 3. Core Mechanisms

### 3.1 Provenance & Quality Grading (`EvidenceEligibilityFilter`)
Before any record contributes to parameter estimation or comparative ranking, P04.0 validates:
- **Integrity & Source Isolation:** Verifies SHA-256 integrity (`verifyPredictionRecordIntegrity`, `verifyHistoricalEvidenceCorrectionIntegrity`). Strictly segregates `observed_production` from `simulated_adapter`, `synthetic_dryrun`, and `offline_replay`.
- **Experiment Revision Stratum:** Tags every record by `(experimentRevision, commitRef, corpusVersion, budgetRegimeId)`. Prevents silent pooling across broken boundaries — e.g.:
  - `F2-v1` (`785f207`) vs `F2-v2` (`ac88afb`)
  - Partial `F2-v2` 6-process block (`p03.3-f2v2-ac88afb-20261213-223500`, affected by `codegraph status --path`) vs future `p03.3.1-f2v2.1` after P03.3.1 fixes (`P033_F2V2_REVISION_BOUNDARY`).

### 3.2 Compromised-Evidence Causal Exclusion
Any `ExperienceRecord` referenced by a `HistoricalEvidenceCorrectionRecord` with `causalInterpretationCompromised === true`:
- Is **excluded** from causal arm comparisons (`A` vs `B` vs `D-L0`) and automatic subtractive pruning scores (for example, `F2-v1` false-negative `deliveredButUnusedIds: ["mcp:codegraph"]` caused by the JS `execute` stream blindspot, or `F2-v1` S0 instruction leaks in `AGENTS.md`).
- Remains **eligible only for meta-observability diagnostics** (detecting telemetry blindspots, prompt/verifier ambiguity, and CLI integration bugs).

### 3.3 Six-Way Failure Attribution Taxonomy
P04.0 separates root causes instead of collapsing every non-zero exit or failure into `model_failure`:

1. **`model`:** Logic, test-authoring, or reasoning errors under clean prompt/tooling (e.g., `F2v2-B2-B-r1` writing `assert.notEqual(computeAdjustedTax(3, 0.21), 0.63)` despite `impactPass=true` and `hiddenPass=true`).
2. **`tool_or_resolver`:** External CLI or local deterministic tool defects (e.g., `codegraph 1.6.7` rejecting `--path` on `status` in `ac88afb`, triggering warning + `analysisComplete=false`).
3. **`controller`:** Harness packaging, isolation leaks, or stream-parser bugs (e.g., `F2-v1` workspace `AGENTS.md` instruction leak or nested `execute` telemetry omission).
4. **`provider_availability`:** Remote quota/rate limits or gateway 429/503 responses (e.g., `FreeUsageLimitError` HTTP `429`, `retryAfterMs=4042000` in `F2v2-B2-B-r1`). Contributes to **availability hazard**, NOT model intellectual failure rate.
5. **`budget_or_quota`:** Clean preventive/reactive controller abort under configured ceilings (where artifacts might already pass functional tests before turn budget exhaustion).
6. **`verifier_or_spec`:** Ambiguous prompts, non-matching ground truths, or numeric precision traps (e.g., `F2-v1` `directCallerFiles` ambiguity or IEEE-754 `0.2155` rounding boundary).

### 3.4 Multi-Dimensional Policy Recommendations & Axis Separation
Recommendations cover `routeClass` (`R0`–`R3`), `DeliveryModality` (`omit`, `expose`, `resolve`, `specialize`), `(harness, provider, model)` selection, `effort`, and `auditLevel`.

Crucially, P04.0 enforces **strict factor separation** across three orthogonal identity axes so experimental validity is never confounded:

| Axis | What Changes | Preserved Invariants / Effects |
| :--- | :--- | :--- |
| **Provider Change** | Gateway / billing endpoint for the **same canonical model** (e.g., `opencode/deepseek-v4.1-flash-free` vs `opencode-go/deepseek-v4.1-flash` vs `openrouter/deepseek/deepseek-v4.1-flash-1017` vs `command-code/deepseek/deepseek-v4.1-flash`). | Changes tariff, rate-limit availability, data retention/ZDR policy, and cache pricing — **same** weights. |
| **Harness Change** | Stock/wrapped CLI runtime (e.g., `opencode` vs `cmdc` (`commandcode`) vs `codex` vs `pi` vs `claude`). | Changes capsule isolation tier (`certified`, `stock_with_residuals`, `partial`), MCP execution mechanism (e.g. OpenCode JS `execute` vs direct tools), system prompt footprint, and native session telemetry format. |
| **Model Change** | Underlying weights/architecture (e.g., `deepseek-v4.1-flash` vs `gpt-6.3-astra` vs `xiaomi/mimo-v2.6-pro`). | Changes reasoning accuracy, tool-use discipline, token generation volume, and cache reuse dynamics. |

### 3.5 Multi-Provider Offline Inventory Integration (Non-OpenCode-Free)
Reusing IDU-PI's existing offline discovery (`discoverFleetCapabilities({ skipLiveEndpoints: true })`, `classifyModelDataPolicy`, `lookupModelPrice`, `readQuotaSnapshots`, `worker-capsule.ts`), the P04.0 inventory on this workstation already spans **10 installed CLIs and 848 discovered candidate tuples**:

| Category | Verified Harness / Provider Examples | Tariff / Subscription / Quota Snapshot | Privacy / Isolation Notes |
| :--- | :--- | :--- | :--- |
| **Free Zero-Retention Gateway** | `opencode` (`deepseek-v4.1-flash-free`, `hy4-flash-free`, `muse-ember-1.1-free`) | `$0.00 / $0.00` nominal; headless quota `unknown`; hit HTTP `429` (`retryAfterMs=4042000`) after ~147.6k new / 1.07M gross tokens in pilot | `free-private` (no training; OpenCode Zen endpoint `https://opencode.ai/inference/openai/v1`); capsule `certified` |
| **Flat Subscription Plans** | `commandcode` (`cmdc`: `deepseek/deepseek-v4.1-flash`, `xiaomi/mimo-v2.6-pro`, `tencent/hy4`) | Plan credits: **100% 5h / 96.92% week remaining** (`api.commandcode.ai`; API eq `$0.15/$0.60` for DeepSeek v4.1 Flash) | `paid`; **caveat:** `worker-capsule.ts` marks `commandcode` as `partial` isolation (fail-closed on `S1`) |
| **Flat Subscription Plans** | `opencode-go` (`deepseek-v4.1-flash`, `mimo-v2.6-flash`, `glm-5.3-flash`, `gpt-6-luna`, `kimi-k3.1-pro`) | Plan tier (API eq `$0.10–$0.60` / `$0.50` range on fast models); headless quota `unknown` | `paid`; OpenCode isolated capsule `certified` |
| **Flat Subscription Plans** | `codex` (`gpt-6-astra`, `gpt-6.3-astra`), `antigravity` (`gemini-4-*`, `claude-opus-5-5`), `claude` (`opus`, `sonnet`) | Codex Plus: **100% 5h / 93% week**; Antigravity: **56% 5h / 40% week Gemini**, **23% week Claude/GPT**; Claude CLI quota `unknown` | `paid`; Codex runs `stock_with_residuals` or optional `isolated_codex_home` |
| **Ultra-Cheap Metered APIs** | `openrouter/deepseek/deepseek-v4.1-flash-1017`, `:tee`, `xiaomi/mimo-v2.6-flash`; `alibaba/deepseek-v4.1-flash`; `nan` (`mimo-v2.6-flash` at `https://api.nan.builders/v1`) | `$0.02 / $0.20` per 1M (`openrouter` 1017), `$0.30 / $1.20` (`:tee`), `$0.14 / $0.28` (`mimo-flash`), `$0.197 / $0.393` (`nan/mimo`) | `openrouter` & `nan` classified `paid`; `alibaba/deepseek-v4.1-flash` currently `unverified` in `data-tiers.ts` |

**Economic implication for PODA's selector:** A `$0.00` nominal model is **not** automatically the lowest total-cost option. When public free tiers impose 67-minute `429` availability stalls (`F2v2-B2-B-r1`), a `<$0.03`-per-run metered API (`$0.02/$0.20`) or idle sunk subscription quota (`CommandCode` `96.92%` week, `Codex` `93%` week) dominates expected cost-per-verified-completion once retry delays, incomplete runs, and verification overhead are priced in.

### 3.6 Uncertainty-Aware Consumption & Availability Estimation
- **Never report bare point averages at low N:** Maintain `(sampleSize, min, p50, p90, max)` plus Clopper-Pearson / Wilson bounds on `verifiedPass` rates.
- **Explicit Availability & SLA Term:** Model effective completion cost as:
  `ExpectedCost = LocalR0Cost + MeteredOrSunkAllocation + CoordinationCost + ExpectedReworkCost(reworkProb, P(provider_429 | recentWindow))`
  keeping `meteredCostUsd` strictly separate from `apiEquivalentUsd` and `quotaDeltaByAccount`.
- **Two-component modality check (`OMIT` vs `EXPOSE` vs `RESOLVE`):** Wait for paired evidence across task complexity tiers before recommending a permanent default. (As observed in F2-v2 `ac88afb`, `D-L0-RESOLVE` saved `20.5%` new tokens vs `D-L0-EXPOSE` on `holdout_1` but saved `<1%` vs `B` on simpler `f2v2_base` while carrying higher gross tokens.)

### 3.7 Insufficient-Evidence Abstention
P04.0 emits `recommendationStatus: "insufficient_evidence"` (no tuning proposal) whenever any of the following hold:
- Eligible uncompromised sample size `n < minSampleSizePerArm` (default `n < 5` paired blocks per task family).
- Empirical confidence intervals overlap across competing arms/models, or observed effect magnitude is smaller than measurement variance.
- Provider quota/pricing or stream capability telemetry is `unknown` (`unverifiableDeliveredIds` non-empty).
- Factor changes are confounded across `(harness, provider, model)` in historical runs.

### 3.8 Structured Validation & Ablation Proposals
When evidence indicates a plausible hypothesis (e.g., `D-L0-RESOLVE` saving tokens on multi-file aliasing or OpenRouter `$0.02/1M` outperforming zen-free availability), P04.0 outputs an executable **experiment design proposal** rather than flipping defaults:
- Counterbalanced block order (`B -> EXPOSE -> RESOLVE`, etc.), pinned single-factor contrast, explicit external deterministic verifier, explicit failure-mode separation, and frozen token/USD/quota circuit breakers.
- Requires explicit operator authorization before execution.

### 3.9 Mandatory Controls & Low-Frequency Capability Guard
P04.0 explicitly distinguishes **`usageFrequency`** from **`demonstratedBenefit`**:
- Capabilities tagged `obligatoriness: "mandatory"` or `"unknown"`, security/privacy validators, independent verifiers, or `unverifiableDeliveredIds` (instructions/skills without observable invocation traces) are **exempt from subtractive elimination**.
- Low invocation frequency alone (e.g., specialized security auditor used only on `D2`/`D3` or high-risk diffs) never produces a removal proposal unless paired ablation demonstrates non-inferiority across safety and quality gates.

---

## 4. Evaluating Recommendations Offline Without Counterfactual Fabrication (`offline-replay.ts`)

P04.0 connects its proposal generator to `src/offline-replay.ts` strictly obeying the epistemic labels `EpistemicStatus = "observed" | "estimated" | "unobserved_counterfactual"`:

1. **Observed Policy Subset (`observed`):** Replay tests whether a proposed routing rule would have honored privacy gates (`D0`–`D3`), prevented known defects (e.g., abstaining when `codegraph` telemetry or isolation violates policy), or chosen an **already-observed** arm in the same paired block (`B` vs `EXPOSE` vs `RESOLVE` on identical fixture + prompt).
2. **Deterministic Local Cost Bounds (`estimated`):** Only deterministic R0 steps (`resolveStructuralImpact`, `git status`), capsule materialization byte deltas, and schema sizes can be re-evaluated deterministically offline at `$0.00` without an LLM.
3. **Cross-Model / Cross-Harness Counterfactuals (`unobserved_counterfactual`):** Switching from `opencode/deepseek-v4.1-flash-free` to `commandcode/deepseek/deepseek-v4.1-flash`, `openrouter/deepseek/deepseek-v4.1-flash-1017`, or `codex/gpt-6.3-astra` CANNOT claim simulated pass rates or token savings as historical fact in replay. Offline replay marks such cells `unobserved_counterfactual`, checks only static eligibility (privacy policy, quota headroom, isolation level, pricing tariff), and compiles the delta as a **candidate A/B validation experiment** under Section 3.8.

---

## 5. Planned Verification Path for Future `P04.1` Implementation

1. Implement read-only `SupervisedProposalEngine` in `src/poda/` producing versioned `LearningRecommendationRecord` artifacts (`autoApply: false`).
2. Backfill replay unit tests using sanitized records from `P01`, `P02`, `P03.2` (`F2-v1`), and `P03.3` (`F2-v2` 6-process partial block) verifying:
   - Compromised `F2-v1` records are excluded from causal uplift claims.
   - `F2v2-B2-B-r1` HTTP `429` adjusts availability hazard without tainting model functional capability metrics or masking the generated-test defect.
   - Low-frequency mandatory controls and `unverifiableDeliveredIds` never trigger pruning proposals.
   - Cross-provider/harness switches stay tagged `unobserved_counterfactual` until tested in paired trials.
