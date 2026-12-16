# PODA: finish the work when a provider slows down, fails or runs out of quota

PODA can now judge the health of a provider, every quota window of an account and the cost of its
live context, and it can continue a mission from a checked capsule in a new session. Everything here
is **advice and offline proof**. No mission uses a second provider yet: the mission runtime keeps its
single-provider policy, and nothing in this delivery can call a provider, spend quota or raise a limit.

## Quick path

1. Build, then run the 28 simulated scenarios: `node scripts/poda-p07-5/run-survival-scenarios.mjs`.
2. Read [What works and how far it is proven](#what-works-and-how-far-it-is-proven).
3. To go live one day, follow [Next real tests](#next-real-tests-inactive). Each one needs the operator.

## How it fits together

```text
broker accounting ─▶ provider health ─┐
account readings ──▶ quota state ─────┼─▶ provider router ─▶ recommendation ─▶ controller decides
mission figures ───▶ context advice ──┘                                          │
                                                                                 ▼
mission result + files ─▶ continuity capsule ─▶ continuity manager ─▶ new session, same ledger
                                                                                 │
                       cockpit extension (view only) ◀── shadow experience ◀─────┘
```

| File in `src/poda/survival/` | Answers | Decides by itself? |
|---|---|---|
| `provider-health.ts`, `broker-samples.ts` | Is this provider, account, endpoint, model, effort and harness working? | No |
| `quota-state.ts`, `quota-profiles.ts` | Which window limits first, and is there enough above the reserve? | No |
| `context-assessment.ts`, `context-profiles.ts` | Keep, reduce, compact, restart, split or stop? | No |
| `provider-router.ts` | Stay, migrate, wait or stop? | No, it recommends |
| `continuity-capsule.ts`, `mission-capsule.ts` | What does a new session need, and what must it not repeat? | Refuses an unsafe capsule |
| `continuity-manager.ts` | Are the seven migration steps done in order? | Stops at the first one that fails |
| `survival-ledger.ts` | What did everything cost, failures and migrations included? | No |
| `cerebelo-experience.ts` | Was it worth intervening? | Never: shadow only |
| `cockpit-extension.ts` | What should the operator see? | No |

Numbers live in profiles, not in the rules. To change one, edit `PODA_DEFAULT_HEALTH_PROFILE`,
`PODA_DEFAULT_ROUTER_POLICY`, `context-profiles.ts` or `quota-profiles.ts`, or pass your own.

## Rules that do not bend

- **Our own refusal is not a provider failure.** A 402 or 422 of the broker stops the work. It never
  starts a migration, because that would be a way around an authorized limit.
- **No contract, no migration.** Without `PodaMultiProviderContract` the only answers are stay, wait
  and stop. The contract lists each destination, account, model, effort, cap and data class, and it
  counts only with the digest that the operator authorized.
- **Requested is not observed.** The same model name at two providers is
  `same_model_unverified_revision` until both revisions were observed.
- **An unknown result is not repeated.** A cut write is checked against the hash of its file. An
  external action without an answer stops the continuation.
- **The new session receives the checkpoint and nothing else.** No credential, conversation, provider
  session or memory of other agents.
- **One account of tokens.** Failed attempts and rebuilt context are in the same total.
- **Unknown is not zero.** A percentage without a verified meaning admits nothing. An unknown data
  class or an invalid time stops the decision.
- **A failure belongs to who caused it.** Our proxy and credential are local. Between our proxy and a
  request that left, the cause is unknown. Only after that does it count against the provider.

## Decisions worth knowing

| Topic | Decision | Why |
|---|---|---|
| Degraded provider | Almost every recent answer must be slow, not only the median | With the median, a speed that went up and down caused a migration that made the mission slower |
| Short `Retry-After` | Wait when it ends before a migration would | Moving costs a new session without cache |
| Unknown quota of the current account | Stop and read it again | A reading is cheaper than a migration or a guess |
| Context | Compare the cost of each option for the whole next unit | There is no universal percentage: a 517k window may need a change early and a small one may not |
| Too little budget | Return a resource request with its evidence | Only the operator can grant it |
| Pi compaction | Advise a new session with a checkpoint | In `-p --mode json` Pi compacts only by itself. `compact` exists in RPC mode, which PODA does not use |
| Subscriptions about to renew | Use them first only when everything else is equal | Never create work to spend quota |

## What was found about the real system

- **Broker reservation.** The broker reserves one token per byte. In the 31 completed requests of R3
  to R6 each input token took between 3.66 and 4.15 bytes, so a request needs about four times its
  real context free in the budget. The context profile uses 4.15.
- **Price of an error.** When a request left and failed, the broker charges its whole reservation, also
  for a 503 that wrote nothing. With 7,000 tokens of context that is about 30,000 new tokens, half of
  the 60,000 proposed for one observer mission.
- **Speed.** The same target wrote between 76 and 295 tokens per second in R3 to R6. Short answers look
  faster, so answers under 32 tokens do not count. A fall needs its own reference, not a fixed figure.
- **CommandCode windows.** The payload has a five-hour and a weekly window, and no monthly one.
  `monthlyCredits` is a balance in USD, not a percentage.
- **The pasted panel** ("5-Hour Limit: 45%", "Monthly Limit: 57%") uses labels that are not in the
  installed CLI 1.96.3, whose own screen says "% used". Its meaning is not verified, so its profile
  admits no work.
- **Pi retries.** PODA already disables them and checks the effective setting, so no retry is hidden.

## Preventive pause: the ten points confirmed

| Point | Evidence | State |
|---|---|---|
| 1. Pause before sending | `poda-p07-5-preventive-pause.test.ts`, replay of R6 | Verified offline |
| 2. PODA recovers control | `poda-p07-5-adaptive-mission.test.ts`, real Pi and Docker | Verified offline |
| 3. Checkpoints | Same test: files and hashes of each pause | Verified offline |
| 4. Finished units are recognised | Skipped with zero dispatches | Verified offline |
| 5. `--no-extensions`, `--no-approve` | Pi ignores extensions written by the agent | Verified offline |
| 6. Executor identity | The authorization covers model, harness, tools and launch flags | Verified offline. R3 to R6 ran with the earlier flags |
| 7. Broker orders are not lost | `cancel`, `revoke` and malformed lines | Verified offline |
| 8. Ledger across missions | Hash chain, caps and used authorizations | Verified offline |
| 9. R3 to R6 untouched | Read only; checkpoint manifest `537a1e07…` still matches | Verified |
| 10. El Pellizco is independent | It runs its own commands in its own container | Verified offline |

The differential review of those changes found five defects, now fixed. The important one: the
controller could read an old broker status and count less than was spent. It now asks for a new status
and, without an answer, fails the mission and leaves its whole budget counted.

## What works and how far it is proven

| Capability | Implemented | Offline proof | Real provider |
|---|---|---|---|
| Health, circuit states, `Retry-After` | Yes | Unit tests and scenarios | Only reading the R3 to R6 records |
| Quota windows, reserve, rates | Yes | Unit tests and scenarios | Unknown: no live reading was made |
| Context advice | Yes, not connected to the runtime | Unit tests and scenarios | Unknown |
| Capsule and recovery without Engram | Yes | **Real Pi and Docker**, simulated provider that returns 503 | Unknown |
| Router and multi-provider contract | Yes, not connected to the runtime | Unit tests and scenarios | Not possible yet: the broker accepts only CommandCode |
| Migration between providers | The ordered steps | Simulated sessions | Proposed |
| Shadow experience | Yes, with no real record yet | Unit tests | Unknown |
| Cockpit extension | Contract only | Unit test | PODA has to build the view |
| New plan required after a failed mission | Yes | Unit test and script | Not used yet |

## Simulated comparison

The 28 scenarios run the real modules against simulated providers and a virtual clock. **They show
that the rules work, not how any real provider performs.** Both strategies administer their context
the same way, except in 26 and 27, which test exactly that.

| Total of 28 scenarios | One provider | Survival |
|---|---|---|
| Missions finished | 9 | 21 |
| Verified units | 64 | 91 |
| New tokens | 1,401,129 | 2,467,116 |
| New tokens per verified unit | 21,893 | 27,111 |
| Missions that wait for a person | 19 | 7 |
| Corrections | 1 | 0 |
| Reserves or limits crossed | 4 | 0 |

- The seven that stop are correct stops: no provider left, no authorization, unknown quota, damaged
  capsule, unknown external result, and budget or time spent.
- **It is not free.** It finishes more work and pays more for each unit, because every failed attempt
  costs its reservation. In 15, 16 and 18 the migration also takes 30 seconds more than carrying on,
  in exchange for not touching the protected reserve.
- The totals depend on the scenarios chosen. Compare each row, not the sum.

## Known limits

- The thresholds of health, router and saving are engineering starting values.
- Nothing connects the advice to a running mission. That needs a reviewed change of the runtime and
  the broker, and its own authorization.
- A satisfied unit in a capsule is a claim. The next mission checks it again, without inference,
  before it trusts it.
- Context advice needs the size of a compaction summary. It was never observed, so for Pi that option
  is not costed.
- OpenCode Go has no quota reading. It is a last resort for the router, never a known quota.
- The migration limit lives in the mission account. The controller must keep the account that each
  migration returns, as it does with the tokens.
- A new plan after a failure names the hash of its evidence. The preparation script computes it from
  the real file, and the admission checks only its form.
- The shadow ledger has one writer, the controller, and no lock for several.
- The service window is not pinned to a revision. Differences are correlations, never causes.

## Observer: first mission, ready and inactive

| Mission | Units | Candidate budget |
|---|---|---|
| 1 | build view, apply event | 4 turns, 200,000 gross, 60,000 new, $0 |
| 2 | terminal renderer, HTML renderer | the same |
| 3 | public index, tests, protected acceptance | the same |

R3 to R6 spent 304,040 gross and 103,592 new tokens. The candidate ceiling is 904,040 and 283,592.
These are planning figures, not an approval.

A copy of mission 1 without activation, for reading, is in
`C:\Users\elmas\poda-runs\p07-5\selfdev-observer\observer-step-01\prepared`. The operator runs one script,
which prepares it again and checks everything. Without a switch it only prepares and shows the budget:

```powershell
node scripts/poda-p07-5/prepare-observer-step.mjs init-ledger --ledger <ledger.jsonl>   # only once
pwsh -File scripts/poda-p07-5/run-observer-step.ps1 -ApprovedRevision <sha40> -OperatorId <id> `
  -AuthorizationReference <new reference> -RunId <new id> -Ledger <ledger.jsonl> -Output <new folder> `
  -Checkpoint <r6-candidate-checkpoint> -CheckpointSha256 <manifest sha256>
```

| Switch | What it does |
|---|---|
| none | Checks the repository, Docker, the used authorizations, the R6 files and every unit, then writes `mission.json` without activation |
| `-Rehearse` | Also builds and checks the authorization with a fictitious credential and quota, then removes it |
| `-Launch` | **Real.** Asks for the typed budget approval and the credential, and runs once |

**If a mission does not finish**, the next one is refused until the plan is made again. Save its work
with `prepare-observer-step.mjs checkpoint --mission-dir <failed> --output <new folder>`, and add
`-FailedMissionDir <failed> -Diagnosis "<what will be different and why>"` with the new checkpoint.

## Next real tests (inactive)

1. **Observer mission 1**, with the script above and `-Launch`.
2. **Quota reading**: one authorized reading of the CommandCode account next to its own screen, to
   verify what each percentage means. It uses no model.
3. **Passive health**: turn the records of mission 1 into samples and compare them with R3 to R6. It
   costs nothing more.
4. **A second provider**: only after the broker accepts another endpoint, with a signed contract of
   two destinations and one small unit.

## Verification

On commit `cfde3cd`, the last one that changes code:

| Check | Result |
|---|---|
| Complete suite | 1,213 tests: 1,208 pass, 0 fail, 5 skipped (they need another platform or file link rights) |
| Five gates | all pass |
| Operator procedure with `-Rehearse` | pass in PowerShell 7 and 5.1; the registry of authorizations did not change |
| Independent audit (`audit-4`, HY4, read-only) | Seventeen of its eighteen findings were corrected or explained and accepted. The other one is in the known limits: the evidence of a new plan |
