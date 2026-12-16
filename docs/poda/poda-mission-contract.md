# PODA minimal mission contract

Status: offline validation-as-code (`src/poda/poda-mission-contract.ts`). No mission is active or authorized by this document.

## Required fields

Every future PODA mission contract must explicitly declare and pass `validatePodaMissionContract`:

- **Objective:** one concrete outcome.
- **Acceptance criteria:** non-empty explicit list, anchored in the protected verifier/El Pellizco constitution.
- **Authorized paths:** explicit repository-relative narrow paths/globs; broad roots (`.`, `*`, `**`, absolute paths, traversal, whole `src/**`/`docs/**`) are rejected.
- **Data class:** explicit `D0`–`D3` assignment; never automatically inferred. The real repository is **not** automatically D0.
- **Budget:** positive bounded turns/processes/gross tokens/new tokens/wall-clock/native events; non-negative additional USD cap.
- **Deadline:** positive wall-clock limit and optional ISO deadline timestamp.
- **Eligible executors:** non-empty explicit list of approved executor identities.
- **Independent verification:** verifier id, explicitly approved protected revision ref (never `main`/`master`/`HEAD`), 40-hex revision SHA, verifier artifact path, sha256 of verifier artifact, `runsOutsideExecutorAuthority: true`, `executorCannotModifyVerifier: true`; verifier path must not overlap executor authorized paths.
- **Human intervention log:** required, with required fields (timestamp, actor, action, reason, authorization reference).
- **Rollback/restoration:** `restore_snapshot`, `revert_commit` or `discard_workspace`; snapshot required; restore paths explicit.

## First self-development mission — sanitized workspace plan

`PODA_SANITIZED_SELF_DEV_WORKSPACE_PLAN` identifies a narrow derived workspace for the first PODA self-development mission (robust read-only observer/UI seam). It does **not** reclassify the real repository as D0 and does not copy anything automatically.

- Source role: `approved_snapshot_source_only`; `sourceRepoClassifiedAsD0: false`.
- Derived workspace: isolated copy without `.git` history, secrets, credentials, Engram state, logs, build outputs or global config.
- Current allowlist (`PODA_OBSERVER_WORKSPACE_PLAN`): `package.json`, `tsconfig.json`, `src/poda/poda-observer-contract.ts`, `src/poda/poda-event-journal.ts`, `docs/poda/poda-mission-contract.md`.
- Authorized new paths: `src/poda/observer/**` and `test/poda-observer.test.ts` (new directories `src/poda/observer` and `test`).
- Excluded: `.git/**`, `.env*`, `**/*secret*`, `**/*.key`, `**/*.pem`, `**/auth.json`, `**/credentials*`, `**/node_modules/**`, `dist/**`, `openspec/**`, `odd/**`, `C:/Users/**`, `/home/**`, `src/poda/verifier/**`, `src/poda/pellizco.ts`, `src/poda/poda-budget-ledger.ts`.
- Requires secret/PII scan and explicit data-class assignment after sanitization; proposed class for the **derived copy** is `D0`.
- Mission boundary: the development agent may write candidate observer/UI files only under the authorized paths (`src/poda/observer/**`, `test/poda-observer.test.ts`); the resulting observer product is passive/read-only. No autonomous self-modification and no edits to policy/budget/verifier/acceptance criteria.
- Required observer contract: `poda-observer-contract.ts` is the schema/behavior source of truth. It covers top bar, executors, per-agent public responses, conversation, tools/events, sessions, backpacks (tools/skills/MCP + exposed/omitted/unknown capabilities with evidence), changes (paths/status/authorized diff), evidence (journal/ledger/verifications/artifacts), Engram state and effective permissions, quotas, tokens/cache (gross/new/input/output/cacheRead/cacheWrite/conservative reservations), economy (additional spend, API-equivalent cost, included credits, quotas), memory, Cerebelo decisions, El Pellizco verdict/defects/reasons/evidence, collapsible side cards, unknown-vs-zero handling, duplicate-event idempotence, dark Gentle Shell HTML marker (`data-theme="gentle-shell-dark"`) and `data-card`/`details`/`summary` markers. Protected acceptance validates content and behavior against randomized multi-agent/multi-session/missing-data/zero-value scenarios; implementation files are left for PODA.

## Preserved future interface decisions (not implemented here)

`PODA_FUTURE_OBSERVER_CONTRACT` preserves the approved **PODA Cockpit operational panel in neon, inspired by Gentle Shell**: a human work tool, not an audit or enterprise dashboard.

- **Layout:** thin top bar with PODA Cockpit, active/configured sessions and executors, accumulated API-equivalent cost, context utilization when available and operational status; approximately 70% main conversation/work area and 30% collapsible side panel; existing cockpit-owned bottom input area (do not duplicate interaction mechanisms); compact general and per-agent tabs; use available width and height without wasting space.
- **Aesthetic:** direct inspiration from Gentle Shell and the original approved image; very dark navy background, thin violet borders, legible monospace typography, discreet status/error/warning colors; no giant metric cards, oversized numbers, excessive decoration or enterprise dashboard appearance.
- **Main area:** chronological conversation, public agent responses, groupable and collapsible tool activity, relevant Cerebelo decisions, relevant El Pellizco results, understandable warnings for limits/interruptions/stagnation, individual per-agent activity selection; do not show every technical event expanded by default; never expose private reasoning.
- **Side panel:** compact consultable groups for sessions and executors, changes and evidence, integrations and backpacks, quotas/tokens/cache/economy, Cerebelo, El Pellizco, and Engram/memory; each group can be consulted without unnecessarily displacing the conversation; keep existing semantic distinctions and protected controls.
- **Separation:** the existing cockpit remains the authorized interaction surface; the observer stays passive and read-only (no execution authority, no inference consumption, no state writes, no context changes, no session interruption). During mission development the development agent may write candidate files only inside the authorized paths; the finished observer product remains passive and read-only.
- **Preserved contract:** top bar, executors, per-agent public responses, conversation, tools/events, sessions, backpacks (tools/skills/MCP plus exposed/omitted/unknown capabilities with evidence), changes (paths, status, authorized diff), evidence (journal/ledger/verifications/artifacts), Engram state and effective permissions, tokens/cache (gross, new, input, output, cacheRead, cacheWrite, conservative reservations), economy (additional spend, API-equivalent cost, included credits, quotas) kept separate, memory, Cerebelo decisions/routes/reasons/constraints, El Pellizco verdict/defects/reasons/evidence, unknown-vs-zero handling, duplicate-event idempotence, safe HTML/CSS, field-value associations and the dark theme marker `data-theme="gentle-shell-dark"` with `data-card`/`details`/`summary` markers.
- **Visual review:** prepare verifiable visual criteria and rendered captures for later human usability review. Functional El Pellizco approval does not replace operator usability approval; both verdicts stay separate. Full UI implementation remains deferred to the mission.

## R4 modular corrections (mission planning and telemetry)

- **Work-unit planning:** the future observer mission is planned as 5 small verifiable units (one primary file per planned turn) inside the 8-attempt supervised cap, leaving 3 attempts for corrective work. R5 replanning supersedes the initial 5-unit split: the observer mission is now 7 responsibility fragments (helpers, buildObserverView, applyJournalEvent, render, HTML, index, tests) with small initial writes plus incremental edits and host-side partial criteria recorded separately from final acceptance, inside the same 8-attempt cap (1 reserved for corrective work). Avoid writing several large files in one `write`; small incremental `edit` calls are allowed when suitable; one-file-per-turn is an initial strategy, not a universal restriction. Sanitized corrective feedback groups repeated observer-scenario errors while keeping every relevant defect and scenario name. The approved PODA Cockpit visual specification above remains intact.
- **Modular reasoning profile:** Pi `models.json` uses native `reasoning`, `thinkingLevelMap`, and `compat`, plus `--thinking <off|low>`, keeping announced/verified capabilities, requested/effective configuration, observed behavior and unknown values separate. Probe 002 (2026-12-15) observed CommandCode HTTP 200 acceptance of `reasoning_effort:"off"` on two requests with reported reasoning tokens 0; this applies to `off` only under those conditions, while effective internal effort remains unknown, general model reasoning capability is not demonstrated, and `low`/other values/providers are not extrapolated. The 8192 output ceiling and existing budgets are unchanged. Details: `docs/poda/p07-5-reasoning-and-telemetry.md`.
- **Per-request telemetry:** broker accounting and Pi assistant messages merge per request by responseId, preserving each request's stop reasons and distinguishing `generation_limit_exhausted`, `truncated_tool_call`, `budget_admission_rejected` and `no_verifiable_progress`; private reasoning text is never additionally stored. Details: `docs/poda/p07-5-reasoning-and-telemetry.md`.
- **Context/compaction/Engram and broker:** native Pi context/compaction inventory and future Cerebelo decision contract are in `docs/poda/p07-5-context-compaction-engram.md`; precautionary broker admission remains unchanged and calibration strategy is in `docs/poda/p07-5-broker-admission-calibration.md`; the inactive independent D0 reasoning/write probe is in `docs/poda/p07-5-reasoning-probe.md`.

