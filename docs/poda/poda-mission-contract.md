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
- Allowlist: `src/poda/cli-cockpit.ts`, `src/poda/pi-cockpit-extension.ts`, `src/poda/pi-cockpit-runtime.ts`, `src/poda/poda-budget-ledger.ts`, `src/poda/poda-mission-contract.ts`, `src/poda/pellizco.ts`, `docs/poda/p07-3-consolidation.md`, `package.json`, `tsconfig.json`.
- Authorized new directory: `src/poda/observer` only.
- Excluded: `.git/**`, `.env*`, `**/*secret*`, `**/*.key`, `**/*.pem`, `**/auth.json`, `**/credentials*`, `**/node_modules/**`, `dist/**`, `openspec/**`, `odd/**`, user-home paths.
- Requires secret/PII scan and explicit data-class assignment after sanitization; proposed class for the **derived copy** is `D0`.
- Mission boundary: read-only observer/UI implementation only; no autonomous self-modification, no edits to policy/budget/verifier/acceptance criteria.

## Preserved future interface decisions (not implemented in P07.3)

`PODA_FUTURE_OBSERVER_CONTRACT` preserves:

- terminal aesthetic inspired by Gentle Shell;
- top bar with sessions and accumulated API-equivalent cost of the whole conversation;
- collapsible side cards;
- central conversation area;
- live view of each agent;
- available tools, public responses and events;
- Cerebelo and El Pellizco surfaces.

The observer may be an independent read-only process providing a unified visual experience, but observing must not consume inference, alter agent context or interrupt sessions. Full UI implementation is deferred; it is one of the first candidate missions for PODA.
