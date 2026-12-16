# PODA P07.5 - R6 Observer preparation handoff

Status: prepared inactive only. R6 was not executed, no real authorization was created, no
inference was performed, and the budget was not changed.

## Preserved Sonnet corrections

- `scripts/poda-p07-5/evaluate-economic-continuity-evidence.mjs`: separates functional success,
  constraint compliance and whether the reduce_context hypothesis was exercised;
  `POST_RUN_EVIDENCE_PASS_HYPOTHESIS_NOT_EXERCISED` (exit 2) never claims the transition was
  verified, cache vocabulary accepts `observed_positive`, and admission ceiling still requires
  `bodyBytes + templateOverhead` with `verifiedUpperBound: false` (no future cache discount).
- `test/poda-p07-5-continuity-evaluator.test.ts`: regression coverage for not-exercised,
  strict-transition-on-signal, future cache discount and absent cache field.
- Observer plan in `src/poda/p07-5-first-mission.ts` and CLI strategy/plan metadata: bounded
  line-range reads `PODA_OBSERVER_READ_RANGES` anchored by
  `test/poda-p07-5-observer-read-ranges.test.ts`; unit 1 reads 53 lines (~1.4 KB); staged
  renderer/html builds (compact skeleton write then small edit calls by responsibility) within
  the same seven fragments and eight attempts.
- Fresh-session safety: read-omission prompts now explicitly state that after a fresh-session
  checkpoint transition no prior read content is held and every listed bounded range must be
  read; pinned by `test/poda-p07-5-observer-read-ranges.test.ts` and
  `test/poda-p07-5-observer-economic-boundaries.test.ts`.

## R5 partial candidate as untrusted checkpoint

The sanitized, untrusted, explicitly mission-authorized R5 partial candidate is materialized as
`src/poda/observer/observer-model.ts` (helpers only; no `buildObserverView` or `applyJournalEvent`)
from:

- Checkpoint directory: `C:\Users\elmas\poda-runs\p07-5\selfdev-observer\r5-candidate-checkpoint`
- `checkpointId`: `r5-candidate-633e1833caf8`
- status: `unapproved_candidate_checkpoint`, `untrusted: true`, `appliedToRepository: false`,
  `authorizationReactivated: false`
- source SHA-256: `633e1833caf833d0c994246e49cd6f132f234d73006fe3b5fad3c8c6da2f55fc`
- artifact SHA-256: `2e6d7c29c1fc674ddd2feefe22520d305adf2fc117b05333738af8cdf58bc038`

`prepare` accepts `--r5-checkpoint <dir>`, validates the checkpoint through the existing untrusted
checkpoint module, materializes it with explicit `authorized: true`, and records
`untrustedCandidateCheckpoint` in the plan and mission spec. Unit 1 prompt instructs the executor
to treat the existing file as untrusted input, preserve its valid passive helper foundation and
extend it incrementally.

## R6 mission contract

- Mission ID: `poda-first-selfdev-readonly-observer`
- Executor: Pi + CommandCode experimental + DeepSeek V4.1 Flash, reasoning `off` using the
  Probe 002 validated profile/evidence (manifest
  `08d82b9943e2aeaabc6a24492f1efcb792be0b3bed6550260f5781fa4172496c`; effective internal effort
  unknown; no extrapolation to other efforts/providers).
- Planning: 7 responsibility fragments within 8 attempts (1 corrective attempt reserved):
  helpers, buildObserverView, applyJournalEvent, render, HTML, index, tests.
- Bounded reads and staged renderer/html writes; independent protected verification; causal
  recovery ledger; precautionary broker admission; controller economic context administration
  (continue_session, reduce_context with controller-owned checkpoint + fresh session, controlled
  stop).
- Budget unchanged: maxTurns 8, maxGenerativeProcesses 8, 400000 gross tokens, 80000 new tokens,
  900000 ms, 120 native events, $0 additional, caps max5hPp 5 / maxWeeklyPp 2, reserves 20/25.
- Output ceiling: 8192 per request policy ceiling (not a verified model capability).
- Approved PODA Cockpit neon Gentle Shell visual specification preserved; human visual usability
  review remains separate from the El Pellizco functional verdict.
- No dev-agent construction of observer outside the authorized PODA mission; no R6 execution;
  no Probe 003; no Astra/Opus/Sonnet model use; no auto-apply/auto-merge; no main/global config
  changes; `service_window_unpinned` and no 1214 attribution.

## R6 exclusive execution identifiers

- RunId: `poda-first-selfdev-observer-20261216-06`
- Authorization reference: `PODA-SELFDEV-OBSERVER-006`
- Approval phrase: `APPROVE-FIRST-SELFDEV-OBSERVER-R6-BUDGET`
- Procedure: `C:\Users\elmas\poda-runs\p07-5\selfdev-observer\first-real-observer-r6-procedure.ps1`
- Output/evidence root: `C:\Users\elmas\poda-runs\p07-5\selfdev-observer\first-real-mission-r6-20261216`

## Offline verification

- `run-observer-offline.mjs`: prepare/hash/policy checks; defective corrective PASS; economic
  fresh-session read-resume boundary (organic reduce_context, checkpoint, mandatory instructions,
  bounded read then edit after fresh session); controlled stop when no alternative is viable;
  budget exhaustion; cancellation/cleanup; no secret leaks or repository mutation.
- `test/poda-p07-5-observer-economic-boundaries.test.ts`: all seven fragment boundaries evaluated
  through real context administration rules for continue, organic reduce_context and controlled
  stop; fresh-session read directives verified.
- Full suite and five repository gates are run before delivery; exact results are reported in the
  final handoff.

## Visual review after a future authorized R6 run (separate from functional verdict)

1. Review `post-run-evidence\generated.diff` and generated workspace files manually; do not apply
   or merge automatically.
2. From the isolated generated workspace only, produce deterministic renders (no inference) and
   inspect: thin top bar with PODA Cockpit/active sessions/executors/API-equivalent cost/context
   utilization/status; ~70% conversation area and ~30% collapsible side panel; compact general and
   per-agent tabs; very dark navy background, thin violet borders, legible monospace typography,
   discreet status colors; collapsible tool activity and side panels; understandable warnings;
   unknown vs zero preserved; no private reasoning; existing cockpit owns bottom input area.
3. Record human usability approval separately from El Pellizco's functional verdict.
