# Observer step 01: why it failed and what changes before the next attempt

The first incremental mission (`poda-observer-step-20261216-01`) stopped after two turns without writing a line. **The
controller stopped it, not the model**: both times the broker paused the request in which the model could have written, and
the budget was admissible both times. The second session repeated the reads of the first one with a longer prompt, so its
pause was predictable.

| Part | Result |
|---|---|
| Root cause | The mission started at unit 2, but the reads of unit 2 assumed that unit 1 had run in the same session |
| Second cause | One watermark of 32,768 bytes for every unit, measured on another trajectory (R6) |
| Third cause | After a pause nothing checked whether the next session would be any different |
| Separate defect | A verdict about types and files was recorded as functional success and as positive experience |
| Cost | 15,513 gross and 12,697 new tokens, $0 |
| State | Corrected and tested offline. The next attempt is prepared and inactive |

## 1. Preservation

| Item | Evidence |
|---|---|
| Full copy of the run | `observer-step-01-preserved`, 78 files, every copy matches, originals unchanged. Manifest sha256 `0f14eadb2d74af9461c4c92fb605fc8e75247c7c86c8c29ceeddbf9bf49f4337` |
| Official recovery | `prepare-observer-step.mjs checkpoint` made `observer-step-01-run-checkpoint`, manifest `53b1cb80d355e2e721f7971fdb23059a0bfc7f7a450d64afa7365caab18bc6db` |
| Authorization | Consumed: entry 13 of the registry |
| Project ledger | 6 entries, mission 5 opened and 6 closed as failed, head `aebef753…be388` |
| Cleanup and isolation | No container or network left, no host fallback, no real credential in the worker, token revoked |
| Diff | Empty: the workspace did not change |

Two experience records of the run are false positives (section 5). They stay as they were written. `exp-5d313a7c…` and
`exp-1beaa8d3…` must not be used for learning.

## 2. What happened

### Requests (observed)

| # | Session | Body | Input / cached / output tokens | New tokens left before it | Output admissible | Result |
|---|---|---|---|---|---|---|
| 1 | 1 | 6,079 B | 1,553 / 0 / 113 | 60,000 | 8,192 | Reads |
| 2 | 1 | 18,178 B | 4,405 / 0 / 146 | 58,334 | 8,192 | Reads |
| 3 | 1 | 33,453 B | not sent | 53,783 | 8,192 (up to 20,138) | **Paused by 685 bytes** |
| 4 | 2 | 11,714 B | 3,070 / 0 / 126 | 53,783 | 8,192 | Reads |
| 5 | 2 | 23,984 B | 5,954 / 2,816 / 146 | 50,587 | 8,192 | Reads |
| 6 | 2 | 39,413 B | not sent | 47,303 | 7,698 | **Paused by 6,645 bytes** |

Requests 2 and 4 are `cancelled` in the accounting. The provider had answered HTTP 200, the tool calls were complete and Pi
closed the stream. Their usage was observed and settled: nothing was lost, nothing stayed reserved, and no tool call was
left unresolved.

### Reads (observed)

| Read | Session 1 | Session 2 | Needed by unit 2 |
|---|---|---|---|
| View types of the contract | 55–212, 5,611 B | 50–209, 5,709 B | Yes, the only one the prompt named |
| `observer-model.ts` | whole, 5,358 B | whole, 5,358 B | Yes, it is the file to edit. The prompt did not list it |
| Start of the contract | 1–60, 1,876 B | 1–60, 1,876 B | In part: side card ids and the `Known` type |
| Rest of the contract | 212–410, 11,974 B | 210–409, 12,124 B | In part: 30 of 199 lines. About 7.5 KB are visual rules of other units |
| Total | 24,819 B | 25,067 B | 13,687 B |

### Why the second request was larger

The reads were the same. The prompt grew from 1,448 to 7,003 bytes: the checkpoint block, plus the failures of units 2
**and** 3 repeated across the pending tasks, the continuation note and the feedback. It carried the hash of each file and the
content of none, and it asked to read every range again.

### What is known

| Class | Statement |
|---|---|
| Observed | Sizes, ranges, usage, budget and pauses of the tables above. No write or edit was attempted. The model did not stop: the broker refused its next request |
| Observed | The prompt of unit 2 asks for `PODA_OBSERVER_SIDE_CARD_IDS`, `PodaObserverKnown`, the behaviour rules and `podaObserverEventKey`. None of them is in the range that it lists |
| Inferred | The model read the rest of the contract to find them. The order of the reads fits; the session has no text that says so |
| Inferred | A third session with the same rules would have been paused again |
| Unknown | Whether the model would have written in request 3 or 6. How the provider decides what to cache. Its tokenizer |

Nothing in this evidence shows a fault of the model.

## 3. The threshold

32,768 bytes was used as a universal limit. It protected the budget of R6, but the context of unit 2 plus its first write
is larger by itself.

| Limit | Kind | Who sets it | Now |
|---|---|---|---|
| Budget, reserves, 262,144 bytes, 16 requests, 4 turns | Hard | Authorization and broker | Unchanged |
| Authorized maximum of any watermark | Hard | The mission budget: a useful output must still fit after the same context was paid once | New. 41,784 B for 60,000 new tokens |
| Output that the budget still admits | Adaptive, every request | Broker, 4,096 tokens | Unchanged |
| Watermark of the unit | Adaptive, preventive | The files that the unit reads, measured when the mission is prepared, plus one useful write | New. Between 37,616 and 39,838 B for the five units that write a module. Helpers and index keep 32,768 B: their context is 13,794 and 5,276 B |

The profile is now `poda-observer/v2`. The figures are inside the mission file, so a change of any of them changes its hash
and needs a new authorization. A mission with a watermark over its maximum is rejected before Docker.

Alternatives of the request, and what was done with each:

| Alternative | Decision |
|---|---|
| A higher fixed number, such as 64 KB | Rejected. No mission of 60,000 new tokens can justify it |
| Admission by useful output and economic margin | It already existed in the broker. Kept as the dynamic limit |
| Minimum size of the working context | It is now what sets the watermark |
| Budget of the pending units | Estimated and reported before each new session. It does not stop a unit that can still finish |
| Cost of rebuilding a session | Reduced by the recovery of section 4 |
| Selective reduction of reads | Done. Each unit lists the lines that define its work, and may read a few more only if a name is missing. Unit 2 goes from 24.8 to 13.7 KB |
| More fragmentation | Not needed: every unit fits. A unit that cannot fit is stopped with its sizes, and that is when to split it |

## 4. Learning inside the mission

Before a session that follows a pause, the controller now:

1. Reads the context of the unit from the workspace again, so it is current. It refuses links and paths outside it.
2. Puts in the prompt what fits, with path, lines and hash. The evidence says which lines an earlier session already had.
3. Compares the next session with the paused one: information, pending reads, size at the first write, output that the budget
   would admit, and budget of the pending units.
4. Stops with `preventive_pause_same_strategy` when the sizes show that it would be paused again.

Reads are measured as new or repeated lines of an unchanged file. This is informative progress: it never resets the limits
of pauses or the detection of stagnation. The chance of a useful action is `reachable`, `unreachable` or `unknown`; there is
no invented percentage.

## 5. El Pellizco

Each component was right about a different question.

| Scope | Who checks it | Step 01 |
|---|---|---|
| Process | Executor | Passed: both processes ended well |
| Integrity and isolation | Controller | Passed |
| Partial technical verification | El Pellizco | Passed: types compile, `observer-model.ts` exists (it came from the checkpoint), only authorized paths changed (none did) |
| Work units | Controller, in its own container | **Failed**: `buildObserverView` and `applyJournalEvent` are missing |
| Mission | Controller | **Failed** |
| Full acceptance of the observer | Protected acceptance, only in the last mission | Not evaluated |

The defect was in who read the verdict. `functionalSuccess`, the causal ledger and the Cerebelo experience took the
technical pass as success of the work. Now they need the unit too, and an unfinished mission is never `missionCompleted`.
The six scopes are in the result, the journal and the operator report. El Pellizco and its protected criteria did not change.

One more effect of the same defect: a truncated call or a stagnant unit could hide behind a technical pass. It no longer can.

## 6. Offline validation

Two kinds of evidence, both with a scripted agent and no provider.

**Simulation** (`test/fixtures/poda-pause-strategies.ts`) with the real decision functions and no cache. Policy A repeats the
real run: every body within 3% of the observed one, the same stop, and 14,857 new tokens against 12,697 real ones (the
provider gave some cache).

| Scenario | A: current | B: adaptive watermark | C: selective recovery | D: both |
|---|---|---|---|---|
| Step 01, real reads | Stopped, nothing written, 14,857 | Written, 16,368 | Written in session 2, 14,696 | Written, 16,368 |
| Step 01, reads that the unit declares now | Written, 16,054 | Written, 16,054 | Written, 16,054 | Written, 16,054 |
| Small unit | Written, 6,465 | Same | Same | Same |
| Wasteful reads over any watermark | Stopped, 14,857 | Stopped, 23,157 | Written, 14,696 | Written, 22,996 |
| Context that no authorized request can hold | Stopped in session 2, 12,027 | Stopped in session 2, 21,013 | Stopped in session 1, 9,098 | Stopped in session 1, 9,098 |
| Agent that reads again what it was given | Stopped, 14,857 | Stopped, 23,157 | Stopped, 12,648 | Stopped, 20,948 |
| Agent that never writes, or whose edits fail | Stopped | Stopped | Stopped | Stopped |
| Budget almost spent | Stopped in session 2 | Stopped in session 2 | Stopped in session 1 | Stopped in session 1 |

How to read it:

- **The correction of the reads is the main one.** With it, even the old watermark lets unit 2 finish.
- **C is what saves a session that went wrong.** B alone only moves the wall: with more waste it fails again and costs more.
- **D costs more than C when the agent wastes reads**, about 8,300 new tokens, because it admits one more request. In return
  a unit with a legitimate context is not cut before its first write. It was chosen for that reason, with C always active.

**Docker**, with the real Pi, broker, controller and El Pellizco:

| Run | Result |
|---|---|
| The four reads of step 01, in the same order, then the edit | The request of 33,392 B is admitted and writes. The pause comes after it, with unit 2 done; unit 3 gets its context in the prompt and writes with no read |
| The same reads plus the whole contract | Paused. The next session receives the context, makes one edit and no read, and finishes |
| A unit that is not done, with a technical pass | `functionalSuccess` false, no positive experience, mission failed |

| What had to be shown | Where |
|---|---|
| Economic protection | Every simulated scenario checks new tokens, watermark, its maximum, smallest output admitted and turns |
| Hard limits | Not simulated. The broker did not change, and its own tests still cover body size, requests, gross budget and reserves |
| The first pause changes the strategy, with no unneeded reads | Docker, second run: the fresh session makes one edit and no read. In the simulation, repeated reads go from 26,198 to 0 bytes |
| A fresh session has an advantage | It writes in a smaller request than the one that was paused |
| A real chance to write or edit | Docker, first and second runs |
| No false success | Docker, third run |
| True stagnation still stops | Scenarios of the agent that never writes, fails or reads again |

## 7. Budget of the project

| | Gross | New |
|---|---|---|
| Ceiling | 904,040 | 283,592 |
| Used, with step 01 | 319,553 | 116,289 |
| Left | 584,487 | 167,303 |
| Left after the next mission | 384,487 | 107,303 |
| Two more missions of the same size need | 400,000 | 120,000 |
| **Missing** | **15,513** | **12,697** |

The next attempt fits. The three missions no longer fit at 60,000 new tokens each. The preparation now reports this every
time. The operator can choose later; nothing is approved:

| Alternative | Next mission | Each later mission | New ceiling |
|---|---|---|---|
| Smaller later missions (recommended) | 200,000 / 60,000 | 192,243 / 53,651, two missions | No |
| The same for all | 194,829 / 55,767 | 194,829 / 55,767, two missions | No |
| One mission less | 200,000 / 60,000 | 200,000 / 60,000, one mission with four units | No |
| Raise the ceiling by 15,513 / 12,697 | 200,000 / 60,000 | 200,000 / 60,000, two missions | Yes, with its own reference |

These are maximums. If the next mission spends less, the rest comes back to the project.

## 8. Limits of this work

- Only the incremental missions use profile v2. The builder of the full mission keeps v1 and its limits; it is not the way the
  observer is being built now.
- A mission with no behaviour check in any unit is still judged by the verifier alone. Every observer unit has one.
- The simulation and the Docker runs use a scripted agent. They prove what the controller allows, not what DeepSeek will do.
- Two units in 60,000 new tokens is tight. If the model wastes reads or unit 2 needs several attempts, unit 3 can stay
  pending. Its place is kept: the checkpoint saves unit 2 and the next mission starts at unit 3.
- The context of each unit is declared by hand. A test checks that it holds what the prompt asks for, not that a model will
  find it enough.
- Sizes of the provider (bytes per token, cache) come from the four requests of one run.
