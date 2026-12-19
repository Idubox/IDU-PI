# PODA P07.5 — operational integration v0.1

Status: **implemented and demonstrated end-to-end with a fictitious upstream**. Real Pi 1.10.0 runs inside Docker, real native tools modify a fictitious workspace, a real broker enforces capability/identity/route/limits/budget/deadline/cancellation controls, El Pellizco verifies in two protected phases, and the existing cockpit CLI runs a two-turn mission. No real provider call, no real credential, no host fallback, no P07-A LIVE, no autonomy.

## 1. Operational path

```
idu-pi poda mission run
  -> mission contract + explicit operator authorization
  -> PodaController (existing)
  -> PodaDockerPiExecutor (real Pi in hardened Docker)
  -> operational broker container (fictitious upstream; real route prepared/disabled)
  -> two-phase El Pellizco verification (candidate phase without oracle + protected evaluator from an approved revision)
  -> controller-owned memory note + worker memory_candidates as unverified proposals
  -> cumulative host ledger + append-only journal + operator result
```

No second controller or framework was created. The runtime is `src/poda/p07-5-mission-runtime.ts`; it wires the existing `PodaController`, `PodaExecutorAdapter`, `PodaVerifierAdapter`, budget ledger, protected anchors and Pellizco constitution.

## 2. Real Pi inside Docker

`src/poda/p07-5-docker-pi-executor.ts`:

- Pi version checked at construction (`@earendil-works/pi-coding-agent` 1.10.0); it refuses other versions or package names.
- Pi package and its existing dependencies are mounted **read-only** at `/opt/pi` (whole package scope measured: files/bytes in `pi_package_verified` journal event). No host home, no global Pi agent dir, no unverified dependency tree.
- Container: local immutable `node:24` image (`node@sha256:8fa96264…`, `--pull=never`), user `1000:1000`, read-only rootfs, tmpfs `/tmp`, cap-drop ALL, no-new-privileges, builtin seccomp, pids/memory/CPU limits, private network only the mission's internal broker network.
- Mounts per turn: `/opt/pi` ro, `/workspace` rw, `/config` rw (mission agent dir), `/session` rw (native Pi session), `/memory` ro (own mission arm only).
- Environment per turn: `HOME=/tmp`, `PI_OFFLINE=1`, `PI_SKIP_VERSION_CHECK=1`, mission id, and only the short-lived capability token. No provider credential.
- Every turn records `docker inspect` before/after: container id, image id, user, env key names, network, mounts and read-only flags, cap/security options, limits, running/exit state. Historical evidence is never reused.
- Cleanup: container killed, `docker top` after stop must fail, `docker rm -f`, `docker inspect` must fail. If Docker fails, execution fails; there is no host spawn fallback.

Observed in acceptance: two containers `poda-p07-5-pi-…-t1` and `…-t2`, same native session id, both inspected and removed; `dockerTopAfterStopFailed=true`; `hostFallbackUsed=false`.

## 3. Operational broker

`src/poda/p07-5-operational-broker.ts` runs the broker as a separate hardened container; the worker only joins the internal mission network.

Controls:

| Control | Implementation |
|---|---|
| Capability token per execution | 256-bit random token, stored only as sha256 in broker config (ro), memory-only on the host; never persisted |
| Expiry / revocation | `tokenExpiresAtEpochMs` + control command `revoke`; revoked token returns 401 |
| Controller-assigned session identity | session/execution ids come from broker config; worker headers are recorded as *requested* but never trusted |
| Exact method/route | only `POST /provider/v1/chat/completions`; anything else 404 |
| Body/concurrency/request limits | max request bytes 256 KiB, max concurrency 1, max requests per mission |
| Preventive budget | estimate + output reservation checked before streaming; 402 on exceed |
| Reservations | in-flight request reserves gross/new tokens; released on settle |
| Deadline / cancellation | control file + deadline timer abort every in-flight stream; worker container killed by the controller |
| Interrupted accounting | conservative reservation charge, marked `conservative_reservation_charge` |
| Requested vs observed identity | both recorded; requested model must equal controller-assigned model |
| No fallback | fictitious mode never calls a provider; real mode refuses to start without `PODA_ALLOW_REAL_PROVIDER=1`, broker-only credential and exactly `api.commandcode.ai` |
| Worker credentials | capability token only; provider credential never exists in worker env/mounts |

The real provider route is prepared in the broker script (`proxyRealProvider`, fixed host/path, broker-only credential, abort support) and in `src/lab.ts` allowlisted CONNECT proxy pattern. It is **disabled**: `upstream.mode=fake_script`, `egress=disabled_in_p07_5`, zero real calls.

Observed acceptance: 3 completed broker requests for 2 turns, all with `providerCredentialUsedByBrokerOnly=true`, `realProviderCalls=0`; no raw prompt/body persisted; requested model vs observed controller identity recorded.

## 4. El Pellizco fix

The P07.4 finding was real: `oracleNotReadableByExecutor` was derived from `protectedWritable===false`, and the untrusted probe executed in the same container as the oracle. P07.5 replaces it with two phases (`src/poda/p07-5-two-phase-verifier.ts` + `src/poda/verifier/*.cjs`):

1. **Candidate phase** (`p07-5-candidate-executor.cjs`): hardened container with `--network none`, no `/protected`, no `/oracle`; runs the mission's build/test commands against a copy of the candidate workspace; records only exit codes, stdout/stderr hashes and lengths (never the text), plus an isolation probe.
2. **Protected evaluation** (`p07-5-protected-evaluator.cjs`): loaded with `git show <approvedRevisionSha>:<path>` (or an operator-approved artifact outside the workspace), hash-verified, executed as a deterministic host process. It reads the candidate phase result, a host-built workspace manifest and protected criteria; it executes no candidate code and never reads candidate stdout as a verdict source.

`PellizcoVerifierIsolationEvidence` now carries honest fields: `executorPhaseHadNoOracleMount`, `evaluatorDidNotExecuteCandidateCode`, `candidateStdoutExcludedFromVerdict`, `protectedPathsReadOnly`. Adversarial cases include forged stdout, oracle mounted in the executor phase, evaluator executing candidate code, unauthorized file changes, and tampered verifier artifacts.

Observed acceptance: `verification.passed=true`, `executorPhaseHadNoOracleMount=true`, `evaluatorDidNotExecuteCandidateCode=true`, `candidateStdoutExcludedFromVerdict=true`; forged-output and protected-read tests pass. The three fictitious P07.4 verifier cases (valid, tampered submission, hash mismatch) also pass through the new two-phase probe.

## 5. Deadline and termination

- `abortSignal` in `real-executor.ts` was **not** inert at 5b3a2ad (wired since `1c0eb27` and covered by an existing test). P07.5 additionally proves the Docker path:
  - operator cancellation (`broker_active` trigger): stream interrupted, reservation charged, token revoked, container killed, cleanup verified;
  - deadline cancellation: same path with `deadline` reason;
  - descendant tool process: a `bash` tool is started, then operator cancellation kills the container; `docker top` fails after stop and the container is removed;
  - partial results: ledger and journal retain the conservative charge;
  - ledger location: host mission directory, never mounted into the worker.

## 6. Cockpit commands and journal

Existing entry point, new subcommand:

```bash
idu-pi poda mission run --mission <file> --authorize <ref> --operator <id>
idu-pi poda mission prepare --output <dir> [--source <repo>]
idu-pi poda mission status --dir <missionDir>
```

The mission runtime writes `journal.jsonl` (append-only, sanitized): mission start/end, broker start/stop, turn start, controller decisions, public executor responses, tool events (name/path/error, no payloads), sessions, consumption, memory writes/candidates, verifications, cancellations, token revocation probe. Secrets, tokens and prompts are not persisted; `grossTokens`/expiry timestamps remain visible.

## 7. Memory and Engram

- Worker mounts only its own mission arm at `/memory` read-only. `other-arm`, `project-general`, auditor and real Engram stores are not mounted; the candidate phase also proves them absent.
- The controller owns writes (`OptionalSemanticMemoryProvider` mission-local note) and appends worker `memory_candidates` as `controllerOwnedWrite=true, verified=false` proposals.
- The second turn resumes the same native Pi session and reports prior progress; `secondTurnSessionRecovered=true`.
- Real Engram is not mounted during P07.5; existing read-only shims and `memory_candidates` extraction remain the integration boundary.

## 8. Integral acceptance evidence

Run:

```bash
node scripts/poda-p07-5/run-p07-5-acceptance.mjs [--temp-verifier-repo] --output <dir>
```

The script invokes `dist/src/cli.js poda mission run` (the real cockpit entry) for every scenario and writes `acceptance-report.json` / `.txt`.

Observed (fictitious upstream only):

Acceptance run against code revision `b4611fa4e7c39d65f1ebaf4e773572e166307618` (the P07.5 commit) produced `C:\Users\elmas\poda-runs\p07-5\acceptance-report.json`: 28/28 checks PASS. Representative evidence:

| Scenario | Result |
|---|---|
| Two-turn mission | `completed`; 2 turns; same native session id; verification PASS; Pellizco `independent_verdict_pass`; 3 broker requests; 4153 gross / 4033 new tokens; ledger caps clean |
| Real Pi in Docker | 2 inspected containers, image digest pinned, `/opt/pi` ro, workspace rw, memory ro, non-root, read-only rootfs, no host home/socket, no host fallback |
| Unauthorized mission | `rejected` before Docker (`dockerUsed=false`) |
| Over-budget request | broker 402 `budget_exceeded`; mission failed; `realProviderCalls=0` |
| Stream cancellation | `cancelled`; broker `cancelled` + conservative reservation (1675 gross); token probe 401; containers removed |
| Bash cancellation | `cancelled`; `bash` tool observed; container killed; `docker top` fails after stop |
| Deadline | `cancelled`; reason `deadline`; token probe 401 |
| Privacy | broker accounting/journal contain no prompt text; worker env has no provider credential; zero external inference |

## 9. First real mission prepared (not executed)

`idu-pi poda mission prepare --output <dir> --source .`:

- copies only the explicit allowlist from `PODA_SANITIZED_SELF_DEV_WORKSPACE_PLAN` (9 files), scans for secrets/PII, assigns `D0` only to the derived copy; the real repository is never reclassified;
- writes `poda-first-selfdev-readonly-observer.plan.json` (objective, acceptance criteria, budget, policy, UI decisions, sanitization report);
- writes `poda-first-selfdev-readonly-observer.mission.json` with `PENDING_APPROVED_REVISION` / `PENDING_AUTHORIZATION` placeholders; `mission run` rejects it before Docker until the approved revision and operator authorization are filled;
- prints the exact commands:

```bash
idu-pi poda cockpit
idu-pi poda mission run --mission "<dir>/poda-first-selfdev-readonly-observer.mission.json" \
  --authorize <AUTHORIZATION_REF> --operator <OPERATOR_ID>
```

Preserved UI decisions: Gentle Shell terminal aesthetic, top bar with executors and accumulated cost, collapsible side cards, central conversation, per-agent streaming, tools/public responses/events, quotas/tokens/cache/memory indicators, Cerebelo and El Pellizco surfaces, read-only observer process.

## 10. What works end-to-end vs pending

Works end-to-end (fictitious upstream):

- cockpit CLI -> contract -> authorization -> `PodaController` -> real Pi in Docker -> broker -> two-phase verification -> memory note/proposals -> ledger/journal -> operator result;
- per-mission container inspection, limits, session recovery, streaming, tools, cancellation, deadline, token revocation, conservative accounting, cleanup;
- unauthorized and over-budget rejection;
- sanitized first-mission preparation.

Pending / intentionally not activated:

- real CommandCode/provider transport and credential path (prepared, disabled; requires separate LIVE authorization);
- P07-A LIVE, autonomy, self-repair, learning with execution authority;
- full visual observer UI (first real mission);
- real Engram store mount (only the existing read-only boundary is reused);
- additional hidden-benchmark infrastructure;
- multi-mission concurrency beyond the single-mission demo (broker enforces per-mission concurrency).

## Artifacts

- `src/poda/p07-5-docker-pi-executor.ts`
- `src/poda/p07-5-operational-broker.ts`
- `src/poda/p07-5-two-phase-verifier.ts`
- `src/poda/verifier/p07-5-candidate-executor.cjs`
- `src/poda/verifier/p07-5-protected-evaluator.cjs`
- `src/poda/p07-5-mission-runtime.ts`
- `src/poda/p07-5-mission-fixtures.ts`
- `src/poda/p07-5-mission-cli.ts`
- `src/poda/p07-5-sanitized-workspace.ts`
- `src/poda/poda-event-journal.ts`
- `scripts/poda-p07-5/run-p07-5-acceptance.mjs`
- tests: `test/poda-p07-5-*.test.ts`
- acceptance evidence: `poda-runs/p07-5/acceptance-report.json` (or the configured output dir).
