# PODA P07.5: operational close, CC Switch and adaptive economy

Observer mission 1 can be prepared and launched by the operator. The last open finding of the audit is
closed, the meaning of the CommandCode quotas is almost settled, and cost is now judged as a range and
not as one number. Nothing here ran a real mission, approved a budget or changed a provider.

| Part | State |
|---|---|
| New plan after a failure | Bound to the real files of the failed mission |
| CC Switch | Studied on the installed version. No dependency; three patterns worth having, two readers proposed |
| CommandCode quotas | 5-hour, weekly and monthly figures mean **used**. One simultaneous reading is still needed to call it observed on the web panel |
| Ranges of acceptability | Shadow only. The operator has not chosen tolerances: the five profiles are examples |
| Reservations after a failure | Classified and reported. Nothing is released |
| Survival modules | Still recommendation and simulation. The broker still has one provider |

## 1. Admission after a failed mission

The admission reads the files again, when it is evaluated and once more inside the lock that opens the mission.

| What must match | With what |
|---|---|
| Content of the evidence | The hash in the new plan |
| Mission, authorization, status and the seven usage figures of the result | The entries of the project ledger |
| A mission that crashed | Its journal: every event is of that mission, it starts with its authorization and it does not say that the mission finished |
| Checkpoint | It is the one of the next mission, and it was saved from that same result |
| Diagnosis | Its observed reasons are the ones in the evidence, and it has a cause and a change |
| New plan | One hash joins all of the above with the next mission and its whole budget |

**Limit:** the cause and the change are written by a person. No check here can say whether they are right.

## 2. CC Switch

Installed version 4.0.55, tag `v4.0.55`, commit `82082b4`, MIT licence. The source was read from a
public clone; the application, its database and its settings were not opened. Paths are relative to `src-tauri/src`.

### Answers

| # | Question | Answer |
|---|---|---|
| 1 | Discovery | It imports the live settings of each CLI and keeps providers in SQLite (`database/schema.rs`, `services/provider/live.rs` `import_default_config`) |
| 2 | Several accounts | One row per account with key `(id, app_type)`, or a bound managed account (`provider.rs` `AuthBinding`). Each Claude account has its own settings folder |
| 3 | Subscription quotas | It reuses the login of each CLI and calls the private address of the vendor (`services/subscription.rs` `get_subscription_quota`) |
| 4 | API balances | One reader per vendor (`services/balance.rs`), small user scripts (`usage_script.rs`) and coding plans (`services/coding_plan.rs`) |
| 5 | Credits, tokens, time | Three types: `QuotaTier` (percent of a window), `UsageData` (money with its unit), `TokenUsage` (tokens). `credits_balance` has no unit |
| 6 | Windows | By name (`five_hour`, `weekly_limit`, `monthly`) or by exact seconds. `PaceWindow` can say that the length is unknown |
| 7 | Renewal | ISO text, converted from seconds or milliseconds. Invented dates at 0% are dropped |
| 8 | Used or left | It always stores **used** and inverts the sources that report what is left. The screen shows what is left by default |
| 9 | Freshness | `queried_at`. There is no "stale" mark |
| 10 | Cache | In memory, 5 minutes between readings. The last good value stays 10 minutes, only after a transient error |
| 11 | Unknown | Empty values and error objects, but some readers turn "missing" into 0 (Gemini, StepFun, SiliconFlow) |
| 12 | Equivalent cost | Tokens by price (`proxy/usage/calculator.rs`). A missing price is stored as cost 0 and corrected later |
| 13 | Reconciliation | By request id, or by equal tokens within 600 seconds between proxy and session logs (`services/usage_stats.rs`) |
| 14 | Failover | The next provider of a fixed queue (`proxy/provider_router.rs`). It looks at **no quota, money or privacy** |
| 15 | Breakers | 4 failures in a row, or 60% of at least 10, open it for 60 s. One probe at a time, 2 successes close it. Lost on restart |
| 16 | Retries | Up to 4 providers with no wait. `Retry-After` is not used. 60 s to the first byte, 120 s idle |
| 17 | Formats | Pairs of converters between Anthropic, OpenAI and Gemini (`proxy/providers/`) |
| 18 | Providers in 4.0.55 | CommandCode and OpenCode Go are both there, with Claude, Codex, Gemini, Grok, Antigravity, Copilot, and the plans of Kimi, GLM, MiniMax, ZenMux, Volcengine, Ollama and MiMo |
| 19 | What needs a login or the network | Every quota and balance, OAuth renewals, price and currency updates, the updater. Only the session logs are local |
| 20 | Licence | MIT. Copied code must keep its notice. No code was copied |

### Matrix

| Capability | Real file and function | Evidence | What we have | Advantage | Limitation | Risk | Recommendation |
|---|---|---|---|---|---|---|---|
| CommandCode monthly use | `services/coding_plan.rs` `parse_command_code_quota` | used = spent / (spent + credits left). Other addresses: `subscriptions`, `usage/summary` | `src/quota.ts` reads 5h and week only | Third window and renewal date | Private addresses; a pool of 0 gives 100% | It needs the credential and two more requests | **Own implementation, justified**; waits for authorization |
| OpenCode Go use | same file, `query_opencode_go` | `GET /zen/go/v1/usage`: three percentages of use | Nothing. An earlier note said that no source existed, and it was wrong | It would give a quota to the only other paid destination | Undocumented; its format already changed once | A change would read as unknown | **Own implementation, justified**; waits for authorization |
| Use from response headers | `proxy/codex_quota_protection.rs` `observe_response` | It learns the quota without another request. In one window, the higher use is the newer one | The broker does not keep those headers | Fresh, with no additional call | Whether CommandCode sends such headers is not known | None, if only read | **Waits for evidence**: see it in mission 1 |
| Rule for readings out of order | same file | Within one window, use never goes down | `quota-state.ts` orders by date | It detects an old panel, which is our case in section 3 | A window that renews starts again | Low | **Adapt the pattern** when there is a second source |
| Last good value with an end | `src/lib/query/queries.ts` `resolveDisplayUsage` | 10 minutes, only after a transient error | 10-minute cache; PODA refuses an old reading | Fewer useless stops | It is for a screen, not for admission | It would admit work with old data | **Reuse what we have**. Never for admission |
| Unknown value | `services/subscription.rs` | Sometimes 0 | `unknown` is its own state | None | Confuses "unknown" with "free" | High | **Discard** |
| Breaker | `proxy/circuit_breaker.rs` | Fixed counts, in memory | `provider-health.ts`: causes, `Retry-After`, one probe | None | It does not tell whose fault it was | It would punish the provider for our own error | **Reuse what we have** |
| Failover queue | `proxy/provider_router.rs` | Order chosen by hand | `provider-router.ts`: authorization, data, quota, time | Simple to explain | It ignores every hard restriction | High | **Discard** |
| Equivalent cost | `proxy/usage/calculator.rs` | Price table with cache and long context | Ledger of P06 and the list prices | Many prices | Missing price is 0 | Cost that looks free | **Reuse what we have** |
| Reconciliation by similar use | `services/usage_stats.rs` | Equal tokens within 600 s | Request id of the broker, one writer | It sees use outside the proxy | A guess | Wrong charge in a ledger of authority | **Discard** for the ledger |
| Reading its database | `database/schema.rs` | SQLite with quotas and use | None | No new reader | The quotas are not there: they live in memory | It holds credentials in the same file | **Discard** |
| Account by its own folder | `services/claude_account/layout.rs` | One settings folder for each account | The credential goes only to the broker | Clear separation | For CLIs on this computer | None | **Adapt the pattern** if there are two accounts of one provider |
| Format converters | `proxy/providers/` | Anthropic, OpenAI, Gemini | The broker speaks the OpenAI format | More destinations | Large, and each one can lose something | It changes the traffic | **Discard** now; both candidates speak that format |

Nothing was classified as *optional read-only integration*: what it could give is not stored, and what is stored is next to
credentials. **PODA works the same without CC Switch.**

## 3. What the CommandCode percentages mean

| Figure | Meaning | Evidence |
|---|---|---|
| 5-hour, weekly | Used, out of a cap in credits | The documentation ("how much of each cap you've used"); the meters of the installed CLI 1.96.3 get `used` and `cap`; our stored payloads |
| Monthly | Used, out of the credits of the plan plus purchased and free ones | CLI 1.96.3, function `projectUsageView`, which then prints "% used" |
| `monthlyCredits` | Credits **left**. It is not a percentage | Same function; stored payloads of 36.3 |
| `purchasedCredits` | Extra credits left. They do not expire, and the windows do not block them | Documentation |

**The denominator is now known.** The plan table inside the CLI gives 70 credits a month to GOAT. The caps
in our payloads, 14 for 5 hours and 35 for a week, are one fifth and one half of 70. The plan name was not read from the account, so
"this account is GOAT" stays an inference from those three figures.

**Why 57% became 48%.** With those denominators, 45%, 18 points and 9 points are the same 6.3 credits in the three windows. Use cannot go down before
the renewal of December 19. So the capture with 0%, 3% and 48% shows an **earlier state of the account**
than the one with 45%, 21% and 57%, although its countdown is later. A page that kept old percentages
while its clock continued would do that. This explains the figures and it is not proven.

| Other figures | What can be said |
|---|---|
| 1.2B tokens, 8,010 runs | Totals of the whole account, with no period in the capture. They are not a quota |
| API-equivalent cost | List price of what was used. Credits are charged in those units, so it can be compared with them and it is not an invoice |
| `/usage` against IDU-PI | `/usage` asks for credits, subscription and summary, and shows what is **used**. IDU-PI asks only for credits, and shows what is **left** in 5 hours and a week |

The profile of the panel stays as *unknown* in the code until the comparison of section 9 is done.

## 4. Ranges of acceptability

`src/poda/survival/economic-acceptability.ts` compares options that other modules already planned. It measures nothing again.

1. **Hard restrictions first.** Authorization, mission budget, privacy, isolation, allowed destination,
   protected reserves, additional spend and mandatory quality. One that fails makes the option inadmissible. One that nobody checked makes it unknown.
2. **Then tolerances.** The profile says how much worse than the best admissible option is fine, in the
   unit of each figure. There is no tolerance built in.
3. **Exchanges only if the operator writes them**, such as "up to 500 tokens for each minute saved". Time
   of a person is its own figure and is never turned into money.

| Class | Meaning |
|---|---|
| Optimal | Acceptable, no other is better in everything, and it uses the smallest share of its tolerances |
| Acceptable | Inside every tolerance, or paid with an exchange that the profile accepts |
| Conditional | Meets every restriction and passes a tolerance: the operator decides |
| Inadmissible | Breaks a hard restriction. Savings do not matter |
| Unknown | A restriction or a needed figure is not known. Unknown is never zero |

| Decision of the request | How it is justified |
|---|---|
| More tokens to finish much earlier | Exchange of tokens for minutes, with its limit |
| Wait for a near recovery | The wait fits the tolerance and migrating costs a rebuild |
| Migrate because waiting costs more | The wait passes the tolerance of time |
| Keep the larger subscription | Share of the later work that would still fit |
| Use a quota about to expire | Points that would be lost at the renewal |
| Avoid a migration without benefit | Another option is at least as good in everything |
| Stop | Every option is inadmissible |
| Ask for resources | Only for budget, reserve, destination or authorization, with the evidence. Never for privacy, isolation or quality |

Each one has a test. Usual costs from history count after five verified and real experiences. A sensitivity check changes one tolerance or
estimate at a time and says which change would give another answer.

## 5. The scenarios again

Simulated providers, offline. The historic figures did not change.

| 28 scenarios | Finished | Units | New tokens | Per unit | Seconds | Stops | Used a protected reserve |
|---|---|---|---|---|---|---|---|
| One provider, as today | 9 | 64 | 1,401,129 | 21,893 | 3,718 | 19 | 3 (and 1 with a quota that nobody knew) |
| One provider, **same hard restrictions** | 5 | 55 | 1,322,779 | 24,051 | 3,526 | 23 | 0 |
| One provider with the survival modules | 10 | 69 | 3,688,029 | 53,450 | 20,970 | 18 | 0 |
| Survival with several providers | 21 | 91 | 2,467,116 | 27,111 | 3,787 | 7 | 0 |

| Group | Scenarios |
|---|---|
| Finished by both, same restrictions | 1, 2, 3, 14, 26 |
| Finished only by survival | 4, 5, 8 to 11, 15 to 18, 21 |
| Finished by the modules with one provider | 6, 7, 13, 25, 27 |
| Stopping was right | 12, 19, 20, 22, 23, 24, 28 |
| Migrating worsened the time | None among missions that respect the limits. In 15, 16 and 18 it took 30 s more than crossing the reserve |
| Migrating avoided losing work | 4, 5, 8 to 11, 15 to 18, 21 |
| Protected reserve preserved | 15, 16, 18 |

**200 drawn missions** (seeds 1 to 200, conditions drawn before seeing any result):

| | Finished | Units | New per unit | Used a reserve |
|---|---|---|---|---|
| As today | 93 | 743 | 26,459 | 50 |
| Same restrictions | 64 | 587 | 26,236 | 0 |
| One provider with the modules | 73 | 641 | 35,786 | 0 |
| Survival | 109 | 793 | 31,591 | 0 |

What this shows:

- **The gain is continuity, not cheaper work.** Survival spends 13% to 20% more new tokens per verified
  unit than the fair baseline, and it finishes far more missions.
- **The other provider is what helps.** With one provider, the modules wait and try again. Each try that fails is charged as a whole reservation, so they
  cost twice as much per unit in the 28 scenarios. In 3 of the 28 and 16 of the 200, survival spent over 50% more than stopping at once and verified no additional unit.
- **Profiles:** in the 28 scenarios, economic, time and balanced choose survival alone in 13, a result equal to another arm in 14 and
  one provider alone in 1. In the 200 they do so in 53, 133 and 14. Continuity asks the operator in 1 and 3. The one that
  keeps quotas almost never chooses survival alone (1 and 1). The scenarios have few real exchanges, and the tests of section 4 are what shows how the profiles differ.
- **Bias:** the simulator tells the router the true initial speed of each destination. A real one would be an estimate.

One rule changed after the first comparison, and not a threshold: an option that does not deliver the work is
not a price reference for the ones that do. Before that, a mission that stopped early looked cheap.

## 6. Reservations after a failure

The broker is the same: when a request left and nobody confirmed its use, it charges everything it reserved.

| State | What it means | What would settle it |
|---|---|---|
| Confirmed | The provider reported its use | Nothing |
| Not sent | Our refusal, a pause or a local failure | Nothing |
| Pending | It has no end | Its end |
| Sent, error of the provider | For example 503 | A statement of the provider that such errors are not charged |
| Partial generation | Part of the answer arrived, its use did not | The use that the provider recorded for that answer |
| Sent, no answer | Cut or timeout | The same, or proof that it never arrived |
| Ambiguous | The record contradicts itself | The missing phases |

The documentation of CommandCode does not say whether a failed request is charged, and no address for the use of one request was found. So **later reconciliation stays as
future research**. In R4, R5 and R6 every request was confirmed or never sent: this precaution cost nothing there.

## 7. Figures of a mission

```powershell
node scripts/poda-p07-5/extract-mission-metrics.mjs --mission-dir <mission folder> [--output <new file>]
```

It gives health over time, time to first token, speed, context and cache by request, reservation states, pauses, context
decisions and cost per verified unit. It was tried on the preserved results of R4, R5 and R6, read-only. One
mission describes; it does not prove a cause.

## 8. Observer mission 1

PODA has not built the observer, and nobody built it outside PODA.

| Mechanism | Connected in the real run | Evidence |
|---|---|---|
| Preventive pause before sending | Yes | Docker test: an oversized request is paused and a new session finishes |
| Units already satisfied | Yes | Docker test: skipped, or verified with no inference |
| Control recovery and resume | Yes | Docker tests: after a pause, and after a provider failure |
| Checkpoint and cumulative ledger | Yes | Tests of incremental missions; section 1 |
| Isolation | Yes | Docker test: the agent's own extensions and settings are not loaded |
| Verification of this stage | Yes | Docker test of three small missions, with the protected checks |
| Metrics | After the mission | Section 7 |
| Router, migration, quota profiles, acceptability, experience | **No**: recommendation only | Sections 4 and 5 |

| Mission | Units | Candidate budget |
|---|---|---|
| 1 | build view, apply event | 4 turns, 200,000 gross, 60,000 new, $0 |
| Project ceiling | | 904,040 gross, 283,592 new. R3 to R6 already spent 304,040 and 103,592 |

These are planning values and not an approval. The checkpoint of R6 is still untrusted: each unit is checked again.

## 9. Procedures for the operator

**Quota reading.** One request that generates nothing. Rehearse it first with `-Rehearse`.

```powershell
pwsh -File scripts/poda-p07-5/compare-quota-panel.ps1 -Read -PlanMonthlyCredits 70 -Output <new file.json>
```

It asks for the phrase `READ QUOTA ONCE` and the credential, then to reload the panel and type its three figures. It
compares them only if both moments are at most 120 seconds apart. The result has source, time, unit, window, denominator and its origin,
meaning and confidence. It reads the account of that credential, so the panel must be of the same account.

**Mission 1.** Without a switch it prepares and shows the budget. `-Rehearse` adds a fictitious authorization. `-Launch` is real.

```powershell
pwsh -File scripts/poda-p07-5/run-observer-step.ps1 -ApprovedRevision <sha40> -OperatorId <id> `
  -AuthorizationReference <new reference> -RunId <new id> -Ledger <ledger.jsonl> -Output <new folder> `
  -Checkpoint <r6-candidate-checkpoint> -CheckpointSha256 <manifest sha256>
```

If it does not finish, the next one also needs `-FailedMissionDir`, `-Diagnosis` and `-PlanChange`.

## 10. Verification

| Check | Result |
|---|---|
| Independent audit of `8c4de5c` (`IDU-20261216170509-audit-5-fm1i`) | FAIL: 15 findings, 6 of them high |
| Correction | One batch for the 15, with regressions. Focused tests: 120 of 120 |
| Recheck of those findings by the same auditor (`IDU-20261216180148-audit-5-2dhx`) | PASS: 15 closed, no new defect found |
| Full suite on `3254a68` | 1,230 of 1,235 passed, 0 failed, 5 skipped. It was the second run: see below |
| Five gates | Passed |
| Docker tests of the mission, quota rehearsal in PowerShell 7 and 5.1 | 9 of 9, none skipped. Both rehearsals passed |

The first run of the suite had two failures, in `poda-p07-3-controls` and `poda-p07-4-isolation`. Their files pass alone
(19 of 19) and this work did not change them or their code. They depend on time: the first gives each Docker
command 5 seconds, and the second reads the account of a cancelled request before the server may have closed it.
They are not fixed here.

Migrations are now counted on disk before the new session opens, so a restart cannot give one more.

## 11. Known limits

- Principles for later research are in [future-learning-roadmap.md](future-learning-roadmap.md). Nothing there is implemented.
- The survival modules are not connected to a real run. Connecting them needs a broker that accepts a second provider and an authorized contract.
- Waiting and trying again with one provider is expensive because of section 6. Before connecting it, the operator should set a limit for unconfirmed tokens.
- The plan table of CommandCode comes from CLI 1.96.3 and can change.
- IDU-PI reads the quota of CommandCode by itself when it chooses a worker on that account. That is outside PODA, and it matters when no reading is allowed.
- The service window is not pinned to a revision. Differences are correlations, never causes.

