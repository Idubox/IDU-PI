# P07.5 preventive broker pause and adaptive execution

Implementation of points 1 to 4 of the R6 diagnosis and preparation of point 5. Everything here was
verified offline, with real Pi 1.10.0, real Docker and a scripted provider. No real mission, probe,
inference or authorization was run or created. R6 stays failed and its candidate stays unapproved.

## What R6 would do now

| | R6 as it ran | Same requests with the observer thresholds |
|---|---|---|
| Requests answered | 16 | 10 |
| New tokens settled | 28 339 | 10 538 |
| Smallest output allowed | 108 tokens (request 16) | never reduced |
| How it ended | truncated call, then budget rejection | paused before request 11, control back to PODA |

The replay uses the recorded body size and usage of each of the 17 requests and reproduces the
recorded totals exactly (120 243 gross, 28 339 new) before comparing.

There is an earlier saving. R6 worked only on unit 1, the helpers, starting from the R5 candidate.
That candidate already passes all 11 behaviour cases of the new unit 1 check, so PODA would now skip
the unit and spend nothing on it.

## What changed

### 1. The broker pauses before sending

`p07-5-operational-broker.ts`, `p07-5-preventive-pause.ts`

- After its own security and limit checks, the broker compares the request with two thresholds: body
  size and useful output left. If one is crossed, the request is not sent, reserved or charged, and
  every later request waits until the controller releases the next turn.
- Each broker record has one class: `admitted_request`, `preventive_pause`, `budget_rejection`,
  `security_violation` or `provider_error`.
- The observer starts with 32 768 bytes and 4 096 output tokens. Helpers and the public index use
  1 024. Thresholds resolve per unit, then task, model and mission, and each needs a written origin
  and justification or the mission is rejected.

### 2. The controller recovers control

`p07-5-mission-runtime.ts`, `p07-5-context-administration.ts`

After a pause PODA reconciles requests and tool calls, checks progress, copies the changed files with
a checkpoint, checks the unit, and only then decides: next unit, same unit in a fresh session, or
stop. A pause is not recorded as an error and earlier errors stay in the ledger. The mission stops
with a named reason when requests do not reconcile, a limit is reached, no smaller request is
possible, nothing progressed twice, or another turn would need a larger authorization. A budget rejection or a truncated call before the
pause stops the mission too: the pause does not excuse it. Pauses,
processes and fresh sessions count against the mission.

### 3. Units are checked before an agent is called

`p07-5-work-unit-check.ts`, `p07-5-observer-unit-checks.ts`

Each observer unit has behaviour cases, strict types, required exports and allowed imports. They run
in a container without network, as a normal user, with read-only mounts. A unit that already passes is
skipped without inference; one that cannot be checked stops the mission. Text criteria alone never
skip a unit. The same rules apply to every module the unit imports, and cancelling the mission ends the
check. Results are marked as partial, and a mission completes only when the units pass **and**
El Pellizco passes its own verification, which shares nothing with these cases.

### 4. Pi does not load what the agent writes

`p07-5-docker-pi-executor.ts`, `p07-5-live-authorization.ts`

`--no-extensions` alone was not enough: PODA started Pi with `--approve`, which trusts `.pi/` inside
the workspace. Pi now starts with `--no-extensions --no-approve`, and its configuration directory is
rebuilt before every process. In the test the agent writes three extensions, project settings and two
system prompts, and the next process loads none. The same files do load with the old flags, which
shows that the test can fail. The flags are part of the executor identity, so **earlier authorizations
do not match this build**.

### 5. Small missions with one account

`p07-5-incremental-missions.ts`, `scripts/poda-p07-5/prepare-observer-step.mjs`

- The planner groups two pending units per mission by default and accepts another size or grouping.
- The project ledger is append-only and hash-chained. It starts with R3 to R6 and adds every later
  mission, failed ones included. One that never closed counts with its whole budget.
- A mission is refused when it does not fit the project cap, reuses an authorization, raises the cap
  without its own authorization, or was prepared from an older ledger.
- Work passes between missions as an unapproved checkpoint with hashes and origin.
- Only the closing mission runs the protected acceptance of the whole observer. The report of the
  others starts with `PARTIAL STEP`.

## R6 candidate

All 106 preserved files match their manifest (`dbff9135…`). The R6 candidate differs from R5 in two
places: `isKnown` tolerates a null entry, and `sanitizeObserverTerminalText` lost a branch that could
never run. It is kept outside the repository, in `r6-candidate-checkpoint` next to the preserved runs,
as unapproved input with its diff and check result (manifest `537a1e07…`).

## Verification

On commit `7ac4c42`, the last one that changes code:

| Check | Result |
|---|---|
| Complete suite | 1 117 tests: 1 112 pass, 0 fail, 5 skipped (they need another platform or file link rights) |
| Five gates | all pass |
| Observer rehearsal through the CLI | pass |
| Economic continuity rehearsal through the CLI | pass |
| Three small missions, real Pi and Docker, protected acceptance | pass; includes wasteful reads, failed edits, two pauses and attempts to write the memory and the verifier |
| Containers left behind | none |

The two CLI rehearsals run older scenarios without unit checks or pauses. The new behaviour is covered
by the mission tests.

**Independent audit** (`audit-4`, HY4, read-only). It reported ten findings. Eight were confirmed in
the code and corrected with a failing test first, among them a check that could outlive the mission, a
result that an imported module could forge and a renderer check that a JSON dump satisfied. Two were
not changed: the byte-to-token sum follows the broker's own ceiling of one token per byte, and a crashed
mission counts with its whole budget on purpose. The auditor accepted both in its second pass.

**A defect that existed before this work.** The broker could lose commands, `cancel` and `revoke`
included, when its status file was being read at the moment of writing. The complete suite exposed it.
It is fixed and has its own test.

Run the suite without the `PSModulePath` inherited from PowerShell 7. With it, one P03 test fails
because Windows PowerShell does not find `Get-FileHash`. This change does not touch that code.

## Known limits

- The thresholds come from one replayed trajectory. They are a starting point, not a measured optimum.
- The offline provider follows a script. It shows that the controls work, not that the real model will
  finish a unit within the proposed budget.
- Unit checks run candidate code in the same container as the probe that reports on it. The result is
  sealed and forbidden globals are rejected first, but hostile code could still try to forge a pass. The effect is limited to a partial result: El Pellizco still decides.
- The pause acts between requests. A single very long answer is still bounded only by the per-request
  output limit.
- Pi's session directory stays writable by the agent, because Pi needs it to continue a session.
- The project ledger is a local file. The chain shows edits, and the head bound to each authorization
  shows a replacement, but nothing stops someone with access to the machine from deleting it.
- A mission that ends in a runtime error stays open in the ledger and counts with its whole budget,
  because its real spending is not reliable. It can use up part of the cap that was never spent.
- Unit check containers are counted as verifications, not as generative processes: they use no model.
- The ledger checks that a cap raise has a new reference of its own. It does not check who issued it;
  that depends on the operator authorizing the exact mission file.

## Proposal to finish the observer

Nothing below is authorized. Each mission needs its own explicit authorization.

| Mission | Units | Ends with |
|---|---|---|
| 1 | build view, apply event | unit checks and types |
| 2 | terminal renderer, HTML renderer | unit checks and types |
| 3 | public index, tests | protected acceptance of the whole observer |

Unit 1 is already covered by the R6 candidate. Proposed budget for each mission: 4 turns, 200 000 gross
and 60 000 new tokens, half of the turns and gross tokens authorized for R6 and three quarters of its new tokens.

The project has already counted 304 040 gross and 103 592 new tokens (R3 to R6). Three missions at
their full budget would reach 904 040 and 283 592. The operator sets the cap. If the first mission
fails, the plan is recalculated from its checkpoint before asking for the second.

```text
node scripts/poda-p07-5/prepare-observer-step.mjs init-ledger --ledger <file>
node scripts/poda-p07-5/prepare-observer-step.mjs prepare --approved-revision <sha> \
  --checkpoint <dir> --checkpoint-sha256 <sha> --ledger <file> \
  --cap-gross <n> --cap-new <n> --operator <id> --authorize <reference> --output <dir>
```

The second command checks the units in Docker, without inference, and writes an inactive mission.
