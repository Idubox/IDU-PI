# PODA P07.5 — Independent minimal D0 reasoning/write probe (prepared, not executed)

Status: prepared inactive; **not executed**; no real authorization created; no experimental
inference or R5 run.

## 1. Purpose and scope

An independent small D0 test that verifies:

- modular reasoning effort control (`off` primary; `low` supported as evaluated alternative
  mission-scoped profile) through real Pi 1.10.0 + CommandCode experimental + Docker + broker;
- one small, independent programming write with behavioral acceptance (not a nonce echo);
- per-request telemetry including wire parameter evidence, requested/effective output limit,
  usage/termination and tool counts.

No model or provider fallback is permitted. If CommandCode accepts the request but does not
provide observable effective-effort evidence, `effectiveEffort` is recorded as **unknown**; the
parameter value sent is recorded as evidence, never claimed as proven model behavior. If the
endpoint rejects the parameter, the mission fails closed; no silent retry or config change occurs.

## 2. Task and independent acceptance

Authorized candidate file: `temperature.mjs` only (small, dependency-free JavaScript).

Prompt asks for pure exports:

- `celsiusToFahrenheit(c)` returning `(c * 9 / 5 + 32)` rounded to one decimal;
- `fahrenheitToCelsius(f)` returning `((f - 32) * 5 / 9)` rounded to one decimal.

Protected behavioral acceptance (`reasoning-write-probe-behavior`) runs in the candidate phase and
checks file size bounds (80–8000 bytes), both export functions, and independent numeric cases:
`0->32`, `100->212`, `-40->-40`, `37->98.6` and reverse cases `32->0`, `212->100`, `-40->-40`,
`100->37.8` (tolerance `1e-9`). This tests actual behavior, not a nonce return.

## 3. Budget (independent, reduced, explicit, justified)

| Dimension | Value | Justification |
|---|---:|---|
| maxTurns | 1 | One small file write + brief response; no corrective/retry turn authorized |
| maxGenerativeProcesses | 1 | One Pi process/container |
| maxGrossTokens | 20,000 | Fits one small write interaction; far below observer 400k |
| maxNewTokens | 12,000 | Input precautionary ceiling (small prompt + 64) + 128 margin + 8,192 output ceiling |
| maxWallClockMs | 120,000 | Small single write; below minimal live 180s |
| maxNativeActivityEvents | 20 | Small tool batch (read/write/edit only) |
| maxAdditionalUsd | 0 | No additional spend |
| commandcode caps | 5h 1pp / weekly 0.5pp | Reduced experiment quota consumption |
| reserves | 20% / 25% | Existing reserve floors preserved |
| per-request output ceiling | 8,192 | Existing mission-scoped ceiling preserved |

## 4. Modular reasoning profile

Primary probe profile: `commandcode-openai-compatible/off` built by
`buildPodaCommandCodeReasoningProfile({ effort: "off" })`.

- Requested: `effort: off`, Pi `--thinking off`, `models.json` `reasoning: true`,
  `thinkingLevelMap.off: "off"` (CommandCode-specific mapping; generic mapping unchanged),
  `compat.supportsReasoningEffort: true`, expected `reasoning_effort: "off"` (candidate
  experimental parameter emission).
- Capabilities: model-family announcement recorded separately; CommandCode endpoint acceptance,
  model reasoning capability, supported effort values and effective effort observability remain
  explicitly `unknown`.
- `low` evaluates as `reasoning_effort: "low"` with the same profile structure and is available
  via `prepare-reasoning-probe --effort low`; it is not a universal default.
- Profile is bound into mission raw-spec hash and `executorIdentitySha256`; no change to budgets.

## 5. Preparation and operator procedure

CLI: `node dist/src/cli.js poda mission prepare-reasoning-probe --approved-revision <full 40-hex>
--operator <id> --authorize <ref> --output <dir> [--effort off|low] [--json]`.

Artifacts are inactive: mission JSON, activation template (`PENDING_RUN_ID`, zero credential
fingerprint, fresh quota not supplied), plan JSON with definitive hashes, and a D0 workspace
README. No real authorization artifact is created by prepare.

Operator procedure (prepared outside the repo under `poda-runs`, not executed here) performs:

1. Preflight: clean worktree at approved full 40-hex revision, build identity, Docker `node:24`,
   no residual PODA containers/networks, prepared workspace/plan check.
2. **Dynamic canonical registry integrity check** (reusable
   `scripts/poda-p07-5/poda-operator-registry.mjs`): reads
   `~/.idu/poda/live-authorization-registry.json`, validates schema `1`, non-empty unique
   `authorizationId`/`runId` pairs, 64-hex `specSha256` and parseable `usedAt`; verifies the
   seven historical anchors - LIVE 001-004 (`poda-live-run-20261215-070149`,
   `...-live002`, `...-live003`, `...-live004`), R3 observer
   (`poda-first-selfdev-observer-20261215-03`), R4 observer
   (`poda-first-selfdev-observer-20261215-04`) and Probe 001
   (`poda-reasoning-write-probe-20261215-01`) - are present; refuses reuse of the new probe RunId
   or authorization reference. The helper reports the actual consumed count and registry SHA-256
   dynamically instead of hardcoding a stale count/hash. Probe 002 procedure reuses the verified
   `scripts/poda-p07-5/poda-operator-helpers.ps1` for dates, canonical provider-account hash and
   authorization validation.
3. Operator binding: regenerates/links the probe mission with the supplied operator id and
   authorization reference through the local worktree CLI and verifies definitive hashes/policy/
   budget/profile.
4. Budget approval: exact expected budget must be approved interactively.
5. Credential + external authorization: broker-only CommandCode experimental credential read from
   stdin, external authorization created by existing `create-live-authorization.mjs` with fresh
   quota/billing gate; no credential persistence; no automatic retry.
6. Mission execution with `--follow` and manual diff review only; no auto-apply/auto-merge.

Probe 001 used exclusive `poda-reasoning-write-probe-20261215-01` /
`PODA-REASONING-WRITE-PROBE-001` and is preserved; Probe 002 uses new exclusive
`poda-reasoning-write-probe-20261215-02` / `PODA-REASONING-WRITE-PROBE-002` and never reuses
R1-R4/Probe 001 authorizations. Probe 001 failed after broker admission with CommandCode HTTP
400; see `docs/poda/p07-5-probe-001-diagnosis-and-probe-002.md`.

## 6. Offline rehearsal

`scripts/poda-p07-5/run-reasoning-probe-offline.mjs` runs the complete prepared flow against a
fictitious scripted provider and real Pi + Docker + broker + two-phase El Pellizco verification:

- prepare CLI with operator/authorization linkage and definitive hashes;
- scripted small write (`temperature.mjs`) + final message -> protected behavioral acceptance
  PASS, early finish, `criteria_satisfied`;
- capture sanitized broker `reasoning.parameterSent` = `reasoning_effort: "off"` and per-request
  telemetry including output limit/usage/termination;
- budget-rejection scenario (tight budget) classifies `budget_admission_rejected` and preserves
  precautionary admission;
- cleanup/cancellation, secret scan, canonical registry unchanged, no repo mutation/auto-apply.

All offline checks use fictitious credentials/fixtures only; `realProviderCalls` must remain `0`.
