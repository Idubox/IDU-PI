# PODA P04.3-A — Reduced Multi-Provider Anticipatory Shadow Pilot Protocol

> **Objective:** Demonstrate empirically that PODA generates, deep-freezes, SHA-256 checksums, and persists a pre-execution anticipatory prediction (`ShadowLearningRecommendationRecord`), then contrasts observed multi-provider execution outcomes via append-only `ShadowDeviationRecord` without retrospective alteration or execution authority.
> **Common Harness:** `opencode v2.5.1` (`certified` XDG capsule, `0` optional MCPs exposed). `Codex` and `OpenRouter` remain excluded from this phase.

---

## 1. Frozen Experimental Matrix & Order (`A1 -> A2 -> B1 -> B2`)

| Arm | Provider / Gateway | Exact Model Identity | Modality | Max Quotas / Budget Cap |
| :--- | :--- | :--- | :--- | :--- |
| **`A1`** | `commandcode` (via `opencode v2.5.1`) | `commandcode/deepseek/deepseek-v4.1-flash` | Stock `S0` | `<= 5 pp` 5h / `<= 2 pp` week (reserves `20%` / `25%`), `$0.00` extra |
| **`A2`** | `commandcode` (via `opencode v2.5.1`) | `commandcode/deepseek/deepseek-v4.1-flash` | PODA `RESOLVE` (`R0+R1` `ast_only`) | Shared CommandCode cap, `$0.00` extra |
| **`B1`** | `opencode-go` (via `opencode v2.5.1`) | `opencode-go/deepseek-v4.1-flash` | Stock `S0` | Execute **ONLY** if verifiable budget & no-overage lock exists |
| **`B2`** | `opencode-go` (via `opencode v2.5.1`) | `opencode-go/deepseek-v4.1-flash` | PODA `RESOLVE` (`R0+R1` `ast_only`) | Execute **ONLY** if verifiable budget & no-overage lock exists |

- **Per-turn limits:** `400,000` gross tokens, `80,000` new tokens, `22` `step_finish` events, `150` seconds wall clock.
- **Accumulated limits:** `4` agent processes max, `1,600,000` gross tokens, `320,000` new tokens, `88` events, `600` seconds wall clock, `US$0.00` additional monetary spend. Zero fallback, zero automatic retries, zero substitutions.

---

## 2. Frozen D0 Synthetic Corpus & Independent Verifier

- **Corpus (`createFrozenP043AD0StructuralCorpus`):** 8-file D0 TypeScript workspace (`src/tax.ts`, `src/invoice.ts`, `src/reporter.ts`, `src/auditTypes.ts`, `src/barrel.ts`, `src/index.ts`, `package.json`, `tsconfig.json`) with unambiguous definitions separating `directCallers` (`src/invoice.ts`), `transitiveCallers` (`src/index.ts`, `src/reporter.ts`), `reExportOnly` (`src/barrel.ts`), and `typeOnlyImports` (`src/auditTypes.ts`).
- **Independent Verifier (`verifyP043AFrozenCorpusOutput`):** Deterministically validates runtime rate calculation/forwarding and exact sorted arrays in `src/impact-report.json`.
- **Epistemic Boundary:** `N <= 4` runs MUST stay labeled `uncalibrated_low_sample_exploratory` (`0` probability calibration or general economic superiority claims).

---

## 3. Mandatory Fail-Closed Preflight Gates (`runP043APreflight`)

1. OpenCode CLI exact version `2.5.1`.
2. DeepSeek V4.1 Flash equivalence verified NOT assumed from shared commercial name (`checkpointHashOrReleaseProvenEquivalent: false`).
3. Credential, endpoint, subscription quota (`5h` & `week` reserves), and zero-overage verification (`purchasedCredits === 0` & hard cap verification).
4. Isolated S0/RESOLVE capsule verification (`certified`, `resolvedMcps = []`, host global config untouched).
5. Deep immutability (`isDeepFrozen`), canonical SHA-256 checksum, pre-execution persistence check, and abort-on-persistence-error proof (`SHADOW_PREDICTION_PERSISTENCE_FAILED` -> `0` tool/executor calls).
6. **Any provider failing preflight stays `"excluded_preflight"` cleanly without substitution.**
