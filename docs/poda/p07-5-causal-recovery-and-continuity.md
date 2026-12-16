# PODA P07.5 - Causal recovery, context administration v1, continuity and economic probe

Status: implemented and offline-verified on 2026-12-16. No R6, no experimental inference, no real
authorization, no budget increase, no automatic apply/merge.

## 1. Causal recovery ledger (A)

`src/poda/p07-5-causal-recovery-ledger.ts` implements an append-only ledger reusing
`summarizePodaRequestTerminations` and `evaluateAttempt` from the existing modular capabilities.
Every attempt appends one immutable JSONL event under `missionDir/causal-recovery-ledger.jsonl`;
historical events are never rewritten.

- States: `observed`, `pending`, `partial`, `verified`, `terminal`.
- A later successful request alone never marks an earlier error recovered. `verified` requires
  independent evidence for the matching criterion, linked to the work unit, mutating operations,
  changed content and file evidence.
- Separate fields keep the immediate terminal cause, contributing causes and historical defects
  apart (`terminalConditions[].immediateCause`, `contributingCauseIds`, `historicalDefects`).
- R5 fixture: request 7 budget admission rejection is the immediate terminal cause; request 4's
  truncated write remains a partial-recovery antecedent, not the single terminal cause.
- Fail-closed behavior, authorization controls and absence of indiscriminate retries are preserved.

## 2. Telemetry corrections (B)

`src/poda/p07-5-request-telemetry.ts` and the broker/runtime integration:

- Early client close with observed usage and a complete executed tool is classified by the tool
  result instead of a generic transport-close error; transport close, generation finish and tool
  result stay separate. Reconciled broker accounting is unchanged.
- `cache=0` observed is distinct from a missing/unknown cache field (`usageFieldPresence`).
- Output clamp evidence, observed input size, conservative reservations and the exact admission
  reason remain preserved in the telemetry/decision records.

## 3. Operational Cerebelo context administrator v1 (C, D, E)

`src/poda/p07-5-context-administration.ts` reuses the existing context/compaction contract,
`derivePodaContextUsageObservation`, native Pi observations, `plan-economics.ts`,
`routing-advisor`, controller handoff checkpoints and the existing Engram boundary.

Before each dispatch it evaluates observed active context, configured/verified window, forecast
request size, remaining budget, pending reserves, minimum output for the next unit, potential
cache-loss cost, indispensable continuation information, and reconstruction risk/cost. It
distinguishes technical availability from economic inadmissibility without universal percentages,
does not use bytes/4 as a guarantee and never discounts unguaranteed future cache.

R5 request 7 is reproduced offline as `80000 - 32905 - 52209 - 128 = -5242`; the administrator
identifies infeasibility before any real send and selects an authorized alternative or stops.

Action status:

| Action | Status |
|---|---|
| `continue_session` | implemented at controller dispatch |
| `reduce_context` | implemented as controller-owned checkpoint + fresh session (not in-process Pi mutation) |
| `stop` | implemented as controlled stop with checkpoint |
| `compact` | proposed only; Pi native automatic compaction remains untouched and observed |
| `recover_from_engram` | proposed only; local mission checkpoint fallback is used when Engram is unavailable and the limitation is declared |
| `adjust_effort_or_output` | proposed only; no silent config or identity change |

Pi 1.10.0 exposes in-process extension hooks (`context`, `context_with_system`,
`before_provider_request`, `session_before_compact`, etc.), but the authorized P07.5 Docker
executor runs Pi with a fixed mission-bound identity and no adaptive extension registered.
Enabling one would change bound executor behavior/identity and requires new explicit
authorization; therefore the controller decides at the dispatch boundary. No Engram process is
mounted in workers and no memory scope crosses.

Before discarding context the controller writes a selective continuity checkpoint under
`missionDir/memory/checkpoints/` and builds the existing `CrossExecutorHandoffArtifact`. It
preserves objective, completed/pending work, file state with hashes, verified decisions, pending
defects, mandatory constraints, evidence references and memory provenance/scope without copying
raw conversations or private reasoning. The reduced context is rejected if mandatory instructions
are lost. A fresh native session receives the handoff (`forceFreshSession` ->
`forced_fresh_session_context_admin`).

## 4. Sub-file incremental planning (F)

The future observer mission is replanned into 7 responsibility fragments inside the original
8-attempt cap (1 attempt reserved for corrective work):

1. `observer-helpers`
2. `observer-build-view`
3. `observer-apply-event`
4. `observer-render`
5. `observer-html`
6. `observer-index`
7. `observer-tests`

Each turn allows a small initial `write` and incremental `edit` calls instead of monolithic
writes, and carries host-side `partialCriteria` (file existence, minBytes, containsText). Partial
criteria are recorded with note `partial_unit_criterion_not_final_acceptance` and never replace
final protected acceptance. Future mission budget and approved visual design are unchanged; the
development agent does not build the observer.

## 5. Preserved R5 candidate checkpoint (G)

The unapproved R5 candidate `src/poda/observer/observer-model.ts` (132 lines, 5357 bytes,
SHA-256 `633e1833caf833d0c994246e49cd6f132f234d73006fe3b5fad3c8c6da2f55fc`) is preserved as an
untrusted checkpoint at
`C:\Users\elmas\poda-runs\p07-5\selfdev-observer\r5-candidate-checkpoint`
(`checkpoint.json` artifact SHA-256 `2e6d7c29c1fc674ddd2feefe22520d305adf2fc117b05333738af8cdf58bc038`,
manifest and compile check included). It is a partial helper foundation only;
`buildObserverView`, `applyJournalEvent`, `renderObserverTerminal` and `renderObserverHtml` are
still missing.

`src/poda/p07-5-untrusted-candidate-checkpoint.ts` and
`scripts/poda-p07-5/prepare-r5-candidate-checkpoint.mjs` verify allowlisted relative path,
imports limited to the observer contract/event journal, absence of Node core/network/FS/child
process/require/eval/dynamic-import/process/fetch APIs, no absolute/private paths, secret/SAST
scan, provenance/SHA and contract compatibility. Materializing into a future workspace requires
explicit future mission authorization and always remains untrusted input; it never applies to the
repository, executes candidate code, or reactivates R5 authorization. Compile compatibility was
verified against the preserved contract modules (`compile-check.json`).

## 6. Inactive economic-continuity probe 002 (I)

Probe 001 (RunId `poda-economic-continuity-probe-20261216-01`) failed as an experimental design
failure, not model incapability: its large pre-write fixture read made request 2 exceed
precautionary admission (`15000 - 1462 - 13486 - 128 = -76`) before PART_A existed, so the
controller never reached its dispatch boundary. Probe 001 is preserved intact under
`C:\Users\elmas\poda-runs\p07-5\economic-continuity-probe\preserved-probe-001-20261216`
(54 files, 598623 bytes, manifest SHA-256
`f2691bc191819213a496fbf7459b794f38570eedb32281306d82f6e098f5498c`); its session transition was
not tested and no claim about it is made.

The corrected inactive probe is prepared via `idu-pi poda mission prepare-continuity-probe`:

- Mission ID `poda-economic-continuity-probe-002-d0`, unchanged budget (2 turns, 2 processes,
  50000 gross / 15000 new, 240s, 40 events, $0, 1pp/0.5pp caps, 20/25 reserves), reasoning `off`.
- Unit 1 exposes only `write`/`edit` tools (no pre-write `read`) and writes the exact PART_A +
  PROGRESS lines immediately; no large workspace fixture is read before writing. The large neutral
  assignment context is carried in work unit 1's prompt and retained in session history, creating
  boundary pressure only after PART_A completes and verifies.
- At the dispatch boundary the controller compares continuing the current session against a
  selective checkpoint + fresh session using its real admission rules. The offline rehearsal uses
  realistic provider usage (no cache assumption), checks the full per-unit request sequence
  including post-tool responses, and records controller estimate vs serialized broker body and
  handoff cost.
- Unit 2 must preserve the two PART_A lines and `edit`-append the exact PART_B and CONTINUITY_OK
  protocol lines; independent behavioral acceptance (`continuity-final-acceptance`) parses the
  complete sequential state protocol and rejects marker-only/duplicate/reordered output.
- Pressure classification remains experimentally induced:
  `experimentally_induced_by_unit1_assignment_context_retained_to_boundary_not_natural_consumption`.
- New identifiers: RunId `poda-economic-continuity-probe-20261216-02`, authorization reference
  `PODA-ECONOMIC-CONTINUITY-PROBE-002`, approval phrase
  `APPROVE-ECONOMIC-CONTINUITY-PROBE-002-BUDGET`; prepared artifacts remain inactive and no real
  authorization is created or executed.
- Operational handoff scripts: `bind-continuity-probe-authorization.ps1`,
  `test-continuity-probe-preinference.ps1`, `evaluate-economic-continuity-evidence.mjs`,
  `reproduce-probe001-failure.mjs`; procedures are under
  `poda-runs/p07-5/economic-continuity-probe/`.
- Post-run evidence evaluation always writes a complete summary for PASS and FAIL and exits
  non-zero on failure; a functional failure is never converted to success.

## 7. Offline verification (H)

- Scenarios 1-6/R5 causal fixture: `test/poda-p07-5-causal-recovery.test.ts`.
- Scenarios 7-9/11, checkpoint and contract tests: `test/poda-p07-5-context-administration.test.ts`.
- Scenario 10 real Pi + Docker + simulated provider transition/recovery:
  `test/poda-p07-5-economic-continuity.test.ts`.
- Planning partial criteria, untrusted checkpoint and inactive probe preparation:
  `test/poda-p07-5-planning-and-checkpoint.test.ts`.
- Integral offline rehearsals: `scripts/poda-p07-5/run-observer-offline.mjs` and
  `scripts/poda-p07-5/run-economic-continuity-offline.mjs` (real Pi + Docker + simulated provider;
  zero real provider calls, no repository apply, no real authorization). The economic rehearsal
  also verifies the full unit request sequences, post-tool responses, controller estimate vs
  serialized broker body comparison, handoff cost and no-cache assumptions.
- Exact Probe 001 failure reproduction with read-before-write:
  `scripts/poda-p07-5/reproduce-probe001-failure.mjs` reproduces request 2 rejection with the
  observed body/input ceiling and formula `-76`.
- PASS/FAIL evidence export: `scripts/poda-p07-5/evaluate-economic-continuity-evidence.mjs` writes
  a complete summary in both outcomes.

Constraints preserved: no R6, no experimental inference, no real authorization, no budget increase,
no main/global configuration change, no auto-apply/merge, no Astra/Claude,
`service_window_unpinned` and no 1214 attribution.
