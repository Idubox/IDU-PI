# PODA P07.5 - R5 Observer preparation (inactive)

Status: prepared inactive and **not executed**; no real R5 authorization was created; no R5
mission ran; budgets and approved visual decisions are preserved.

## 1. Reserved identifiers and artifacts

- RunId: `poda-first-selfdev-observer-20261215-05`
- Authorization reference: `PODA-SELFDEV-OBSERVER-005`
- Account label: `commandcode-experimental`
- Procedure:
  `C:\Users\elmas\poda-runs\p07-5\selfdev-observer\first-real-observer-r5-procedure.ps1`
- Prepared baseline: `C:\Users\elmas\poda-runs\p07-5\selfdev-observer\prepared-r5-<approved-short-sha>`
- Output root: `C:\Users\elmas\poda-runs\p07-5\selfdev-observer\first-real-mission-r5-<approved-short-sha>`
- Budget approval phrase: `APPROVE-FIRST-SELFDEV-OBSERVER-R5-BUDGET`

The procedure reuses verified `scripts/poda-p07-5/poda-operator-helpers.ps1` and
`scripts/poda-p07-5/poda-operator-registry.mjs`. The registry helper validates the eight dynamic
history anchors (LIVE 001-004, R3 observer, R4 observer, Probe 001 and Probe 002) and rejects
reuse of the new RunId/authorization reference without hardcoding a stale count or hash. The
pre-inference test script is `scripts/poda-p07-5/test-observer-r5-preinference.ps1` and runs in
both `es-CL` and `en-US` with fictitious credentials and offline quota/billing fixtures, stopping
before any mission directory or inference.

## 2. Validated reasoning profile (bounded evidence)

R5 uses Pi 1.10.0 + CommandCode experimental + DeepSeek V4.1 Flash with the mission-scoped
`commandcode-openai-compatible/off` profile validated by Probe 002 (2026-12-15, revision
`ff0eaf3f3df5da8b3cd4fb33a7fd327b366d0add`):

- wire parameter requested/sent: `reasoning_effort: "off"`, status `verified_supported`;
- bounded endpoint evidence: two observed HTTP 200 responses, reported reasoning tokens `0` in
  both, preserved manifest SHA-256
  `08d82b9943e2aeaabc6a24492f1efcb792be0b3bed6550260f5781fa4172496c`;
- limits preserved: HTTP acceptance is verified for `off` only under those observed conditions;
  observed behavior is compatible with reasoning disabled, but effective internal effort remains
  `unknown`, general model reasoning capability is not demonstrated, and `low`/other effort
  values, other models/accounts/providers are not extrapolated;
- `off` is mission-scoped here, not a universal preference. Other effort values keep
  `commandcode_endpoint_reasoning_effort_acceptance` unknown.

## 3. Preserved budget, safety and planning

- Budget: 8 turns, 8 generative processes, 400000 gross tokens, 80000 new tokens, 900000 ms,
  120 native events, `$0` additional USD, CommandCode caps 5h `5pp` / weekly `2pp`, reserves
  `20%` / `25%`.
- Per-request output policy ceiling: 8192 (not a verified model capability claim).
- Precautionary admission, reserve floors, stagnation stop, per-request telemetry and independent
  protection/El Pellizco verification are unchanged; `service_window_unpinned`, no 1214
  attribution, no model/provider fallback, no auto-apply/auto-merge/main/global changes.
- Planning: 5 main one-file-per-turn work units plus up to 3 corrective turns within the 8
  authorized attempts; incremental edits permitted where suitable; avoid giant multi-file writes
  and redundant context. The observer stays passive/read-only; PODA builds the interface only
  during an authorized mission, never during this preparation.

## 4. Approved visual specification and separate human review

The approved PODA Cockpit operational panel remains unchanged: neon aesthetic inspired by Gentle
Shell, thin top bar with PODA Cockpit/operational indicators, ~70/30 conversation/work and
collapsible compact side-panel split, compact general/per-agent tabs, groupable/collapsible tool
activity, very dark navy background, thin violet borders, monospace typography, discreet state
colors, no giant metric cards/oversized numbers/excessive decoration, technical events collapsed
by default, never expose private reasoning, and the existing cockpit owns the bottom input (no
duplicate interaction surface). Human visual usability approval is separate from the functional
El Pellizco verdict.

### Local visual review without auto-apply (after an authorized R5 run)

1. Do **not** apply `generated.diff` or copy candidate files into this repository. Review the
   isolated mission workspace and `post-run-evidence/generated.diff` manually first.
2. From the isolated workspace directory, build with
   `node node_modules/typescript/bin/tsc -p tsconfig.json` and run the observer unit tests.
3. Generate a deterministic preview **outside the repository** (for example under
   `post-run-evidence/visual-review/observer-preview.html`) by importing the built candidate
   exports (`buildObserverView`, `renderObserverHtml`) and rendering a fixture, or by running the
   candidate's own deterministic fixture helper.
4. Open that local HTML file in a browser (for example `Start-Process <preview.html>`) and check
   the approved visual/layout/readability checklist above. Keep all preview and evidence files in
   `poda-runs`; no automatic apply, merge or global configuration change.
