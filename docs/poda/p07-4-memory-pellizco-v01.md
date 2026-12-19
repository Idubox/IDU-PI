# PODA P07.4 — Memory policy, protected El Pellizco, provenance and v0.1 transition

Status: prepared and verified offline. No mission was submitted or launched; **P07-A LIVE remains inactive**, no autonomy/self-repair was activated and no new memory engine was created.

## 1. Memory Engram integration principles

Implemented in `src/poda/poda-memory-policy.ts`, reusing existing `src/worker-memory.ts` and `src/engram-readonly-shim.ts`:

- **No new memory engine; Gentle-AI not mandatory.** Uses existing Engram read-only tool allowlist / worker shim / `memory_candidates` extraction.
- **Controller owns authorized writes.** Workers only read allowed memory and propose `memory_candidates`; direct worker writes are rejected.
- **Scopes:** `project_general`, `mission`, `experimental_arm`, `auditor_protected`, `cerebellum_experiences`.
- **Physical experimental isolation:** each arm has its own directory under `memory/missions/<missionId>/experimental/<armId>`; experimental workers mount only own arm (read-only) and mission scope. They never mount project-general, other arm, auditor-protected, cerebellum, or host real Engram stores.
- **Epistemic classes:**
  - `verified_fact` requires controller/auditor role, `verificationStatus="verified"` and `verificationRef`;
  - `worker_proposal` must remain `proposal`/`unverified`, has no verification reference, and targets mission/own-arm scope;
  - `unverified_conclusion` cannot be marked verified without controller evidence promotion.
- **Real Docker memory probe evidence:** worker container could read its mounted arm-A canary (`/memory/arm-a.txt`, read-only mount); attempts to read `/host-memory/other-arm.txt`, `/host-memory/general.txt`, `/host-memory/auditor.txt` and traversal `/memory/../host-memory/other-arm.txt` all returned `ENOENT`; positive-control container mounting host fake memories could read every canary. `evaluatePodaMemoryIsolation` passed with those observations and rejects cross-arm/general/host-Engram readability or forbidden mounts.

## 2. Protected anchors from an approved protected revision

`src/poda/poda-protected-anchor.ts` loads anchor bytes from `git show <approvedRevisionSha>:<artifactPath>` and verifies the expected sha256; it rejects `main`/`master`/`HEAD`/remote-default refs, traversal paths and hash mismatch. Working-branch edits do not change the approved revision content.

Observed P07.4 evidence:

- Approved P07.3 commit: `c837175bf541c953499830d209eb44f683ea0126` (operator-approved, Engram `#8415`, idu_decide `#1329`).
- Anchor artifact: `src/poda/p07-approved-controls.ts` at that revision.
- Approved revision file sha256: `f50f89f4364da9129273becf07476178e8ff8d59957f37a723ef0ac2c40899d2`.
- Load result: `loaded=true`, `source="approved_protected_revision"`, size 10,602 bytes.
- `PellizcoConstitution` now requires `anchorArtifact` descriptor matching the approved revision; evaluator rejects anchors sourced from `same_branch_constants`, mismatched revision/path/hash, and mutable refs.

## 3. El Pellizco isolated verifier

`src/poda/p07-isolated-verifier.ts` runs the independent verifier inside a hardened Docker container using the local immutable `node:24` digest:

- All mounts read-only: `/verifier` (runner+oracle), `/protected` (criteria/expected hashes), `/artifacts` (submission + untrusted probe), `/workspace` (empty).
- `--network none`, read-only rootfs, user `1000:1000`, cap-drop ALL, no-new-privileges, builtin seccomp, bounded pids/memory/CPU, minimal env, no Docker socket/home, cleanup verified.
- The untrusted probe artifact (`untrusted-probe.cjs`) is executed **only inside the verifier container**; host did not execute it.
- Real cases executed:
  - `valid`: verifier passed (`passed=true`) with oracle/submission hashes and answer match;
  - `tampered_submission`: rejected (`answerMatchesOracle=false`);
  - `oracle_hash_mismatch`: rejected (`oracleShaMatchesProtected=false`);
  - every case showed untrusted probe uid 1000, protected/root writes blocked, network unreachable, Docker socket inaccessible, `NoNewPrivs=1`, `Seccomp=2`, capEff=0.
- `PellizcoObservation.verifierExecution.isolation` now requires effective container isolation evidence; evaluator rejects missing/unhardened verifier execution. Fixture + real isolation evidence produced `independent_verdict_pass`; disabling rootfs/network isolation rejected.
- Offline adversarial suite expanded to 11 cases (including `anchors_from_same_branch_constants`, `anchor_artifact_tampered`, `verifier_in_host_without_isolation`); all rejected.

## 4. Effective `service_window_unpinned` provenance in corpus

- `ExperienceRecord` now carries optional `provenance`; controller config accepts `experienceProvenance`; P07-A live controller sets `service_window_unpinned` on every produced experience.
- `supervised-learning.ts` adds bucket `service_window_descriptive_only`, `provenance` on normalized entries and `countsByProvenance`.
- Service-window records are excluded from:
  - causal eligibility and quality/consumption/availability eligibility;
  - `nonSimEntries` predictor strata and `generateSupervisedProposals` clean samples;
  - policy/revision-specific learning.
- Test observed: bucket count 1, provenance count 1, all eligibility flags false, exclusion reason present, quarantined entry, all generated proposals `evidenceSampleSize=0`; a `revision_pinned` observed record remained `observed_clean` / causal eligible.

## 5. PODA v0.1 mission transition state

`src/poda/p07-v01-transition.ts` reuses mission contract, cumulative ledger, Pi cockpit/executor seam, protected anchor and El Pellizco. It validates a cockpit→authorized-executor envelope and returns a `launchSpecPreview`, but **never launches** (`liveDispatchAuthorized=false`, `executorLaunched=false`, `willLaunchExecutor=false`).

Observed readiness with real isolation/verifier evidence:

- `state = "ready_for_independent_review_but_not_dispatchable"`.
- Checks passed: mission contract draft valid, sanitized workspace plan valid, Docker isolation passed, isolated verifier passed, memory policy uses existing Engram, inference split mechanism identified, UI decisions preserved.
- Dispatch preparation with the draft first mission contract/anchor/constitution: `state="prepared_not_dispatched"`, all 8 checks true.
- Remaining blockers before any mission launch:
  1. independent review/approval of a mission-specific policy anchor;
  2. explicit operator LIVE authorization and separate budget activation;
  3. real broker/credential path verification for Pi/CommandCode when authorized;
  4. final sanitized workspace secret/PII scan and explicit data class assignment;
  5. final Pellizco constitution/verifier revision seal and operator approval.
- P07-A LIVE remains inactive; autonomy/self-repair not activated; subscription separation preserved.

## 6. First self-development mission and preserved UI decisions

First candidate mission (`poda-first-selfdev-readonly-observer`) will develop PODA's own observability interface. Decisions preserved but **not implemented by this agent** (`PODA_V01_UI_DECISIONS`, `PODA_FUTURE_OBSERVER_CONTRACT`):

- Gentle Shell-inspired terminal aesthetic;
- top bar showing executors and accumulated API-equivalent cost across the whole conversation;
- collapsible side cards;
- central conversation area;
- individual per-agent streaming;
- tools, public responses and available events;
- quotas, tokens, cache and Engram indicators;
- Cerebelo and El Pellizco surfaces;
- independent read-only observer process allowed for unified visual experience; observing must not consume inference, alter context or interrupt sessions.

Sanitized workspace remains the narrow derived-copy allowlist in `PODA_SANITIZED_SELF_DEV_WORKSPACE_PLAN`; real repository is not automatically D0.

Artifacts: `C:\Users\elmas\poda-runs\p07-4-isolation\artifacts\` (`memory-policy-evidence.json`, `protected-anchor-evidence.json`, `isolated-verifier-evidence.json`, `v01-transition-readiness.json`, `p07-4-summary.json`).
