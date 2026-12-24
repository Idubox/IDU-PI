# Spend telemetry: who worked, on which account, and what it cost

Step 1 records facts, step 2 turns them into costs and step 3 shows them. None of them changes which agent is chosen. Code: `src/poda/terminal/spend.ts` and `costs.ts`; the record is `PodaDelegationRecord` in `delegations.ts`. Every new field is optional, so old
records stay valid.

## What a record keeps

| Field | Meaning |
| --- | --- |
| `parent`, `runId` | The turn, and the run inside it. |
| `task`, `link` | On a turn: the turn that opened its task, and why it belongs to it (`continuation`, `correction`, `retry`). |
| `retry` | On a run: the attempt that it repeats and how that one ended. |
| `source` | Provider, opaque account, quota group, billing (`plan`, `api`, `subscription` or null) and `free` for free models. |
| `quota` | The readings before and after: time, percentage left by window, renewal dates and balance. `concurrent` when PODA knew of other work on the account. |
| `turn.session` | On a turn: a hash of the session of the CLI and what it had spent when the turn ended, for a CLI that only gives totals (Claude its cost and tokens by model, Codex its tokens). |
| `waited` | On a run: how long the orchestrator was stopped waiting for it (`ms`), and for it alone (`aloneMs`). Zero when it worked meanwhile. |
| `kind: "aux"` | Work outside the task: the Haiku suggestion and direct talks with a specialist. |

- **Task.** Each message is a turn. It joins the task of the one before only when the whole message is a phrase that says so ("continue",
  "try again") or repeats it. In doubt it is a task of its own. No model classifies anything.
- **Account.** `acc-` and ten characters of a hash. No key, email or label is stored. Another login in the same CLI keeps the same id.
- **Group.** Everything that spends one quota has one group, whatever the CLI. Antigravity has two groups in one account.

## What a difference proves

The record keeps readings; `quotaUseOf` and `accountUse` decide when they are read, because overlapping work of another screen is
only known later.

| Kind | When |
| --- | --- |
| `observed` | The account went down and PODA had no other work on it. |
| `estimated` | The same, but the first reading was old. |
| `shared` | Other work of PODA overlapped: the figure is of the account, of nobody alone. |
| `below` | It did not move: less than the step of the provider (often one point). Never written as zero. |
| `unknown` | A reading is missing, the window renewed, or the figure went up. |

`accountUse` counts overlapping work once and says `incomplete` when part of the work has no comparable readings.

## What work cost (step 2)

`costBreakdown(records, history)` reads the record; nothing more is written and no model is called. It gives three figures that are never
added together: the equivalent API cost, the money that accounts paid by use say they lost (`cash`), and what was used of each
subscription (`quota`).

**Equivalent cost.** `reported` is what the CLI said. `estimated` is the tokens at the price of a list, `reference` when the list is of
another seller of the same model. `atLeast` when something is missing: cache written for a time nobody says, native subagents without
figures, or requests that may have passed the size where the price goes up. Without tokens or price it is `unknown` and counted in
`unpriced`, never as zero.

- OpenCode says 0 for a model whose price it does not know, such as those of OpenDesign. With tokens spent, that is not taken as a cost.
- Claude Code gives the total of the whole session. The cost of a turn is that total less the one of the turn before it in the same
  session, model by model; it is what the CLI reported, so it is not an estimate. See "Totals of a session".
- Codex gives the tokens of the whole conversation when it resumes one. A resumed turn or run counts the difference with the total
  before it; when that total is not known, its tokens stay unknown.
- Cache read, cache written for five minutes and for one hour each have their rate, and cache already inside the input is not charged twice.
- Prices are those of the lists on this machine (models.dev and the Command Code catalog) when the work was recorded; see below.

**By function.** `orchestrator`, `explore`, `design`, `arch`, `work`, `audit`, `other` (consulting and so on) and `aux`. Every record is in one, a
run written twice counts once, and each breakdown (function, model, provider) adds up to the total.

**Recovery** is part of the total, not on top of it: work that `failed` (also incomplete or stopped), a `retry`, or a turn that corrects
or retries another with everything in it. Each piece has one reason. A fix inside the same turn that nobody named as such is not seen.

**Main model.** `main` is everything the orchestrator's model did, in any function: its share of the cost, and of the new tokens. It says
how much was left to others, not what the task would have cost without them: that needs a comparison.

## In the screen (step 3)

`/resultados` adds the cost of the last week by function and the six latest tasks; `/resultados 2` opens the second one. Code:
`src/poda/terminal/task-view.ts`. It shows the share of the cost and the share of the new tokens as two columns, and money and
subscription in lines of their own. In front of a figure, `≥` is the least that is known and `~` holds an estimate. What has no
figures, and the accounts without a reading, are named.

By function it also shows the new tokens (input and output), the cache read and the cache written, the time that each one worked and how
long it had the orchestrator stopped. The times worked of agents side by side add up to more than the clock; the times stopped do not
overlap. A line below splits the cost of the task between the orchestrator, the agents and the auxiliary calls.

**The average per turn is the row of the orchestrator divided.** Both take the money from `turnAccount` and `costParts` (`costs.ts`), and each
turn counts once although it was saved twice. When an average does not cover every turn it says so: `en 21 de 23 turnos`. Until 2026-12-24 the
heading read the raw figure of the record: it averaged only the turns that had one, and in the old records of Claude that figure was the total
of the whole session, not of the turn. The share of time waiting is measured against the turns that measured it, and the line says how many
did not and how long they were: that is why its hours can be fewer than those of the row.

**Finished is not verified.** A task says how its last turn ended and, apart, what backs it: a clean audit of everything it wrote, tests
that pass after its last change, problems found, a correction of the user, or nothing. The word of the agent that did it is not evidence.

## The price of each run

What a CLI reported is kept in the record and never changes. When the cost is an estimate, the record also keeps the price that applied
when it was written (`pricedLedger` in `costs.ts`), so a new list does not change what old work cost:

```json
"rate": { "source": "models.dev", "list": "vercel", "own": false, "model": "open-design/deepseek-v4.1-flash", "at": "2026-12-23T18:00:00.000Z", "in": 0.3, "out": 1.2, "read": 0.007 }
```

- USD per million tokens. `list` is whose price it is, `own` whether that is who served the model, and `at` when it was applied, not when
  the list was published. `write`, `write1h` and `over` (the size from which a request costs more) only when the list has them.
- It comes from the lists already on this machine: no request, no model call.
- One rate per record: a turn is estimated whole at the price of its main model, or not estimated when its CLI priced every model.
- Records from before this, or without a price then, go on with today's list, and `/resultados` says how much is "con tarifa de hoy".
  They are not filled in: nobody knows which price they had.

## Totals of a session

The total before a turn is the one that the last turn of the same session left in the record, so it survives closing PODA and is also
found from another screen. What happens in each case:

| Case | Cost of the turn |
| --- | --- |
| First turn of a session | The whole total. |
| Next turns, resumed or not | Total now less total before. |
| Another session, or another CLI | Its own chain: the totals of one never go into the other. |
| Another model in the same session | By model: the new one starts at zero. |
| Native subagents | Inside, because Claude counts them. They are not added again. |
| A turn that was cut and spent something nobody counted | That turn and the next one are unknown; the chain starts again after them. |
| A turn that was cut and gave no figures at all | Unknown for it; the next one has what both spent, so the total of the session stays right. |
| The CLI went on in a session with another id | Unknown once: its counter may be another one. |
| The total went down, or a model went missing | The counter started again: unknown once, never a negative cost. |
| The first turn with this code of a session that was already open | Unknown once: nobody kept the total before it. |

Checked against 25 real totals that Claude Code left in its transcript: they only go up, they survive a resume, and the rates of the model
reproduce each difference to a millionth of a dollar.

What it cannot tell: work done in the same session outside PODA falls into the next turn; two screens with the same session where one ends
a turn within the seconds that the other takes to write its own could count it twice; and a counter that started again and has already
passed every figure of the total before it looks like any other. None of the three was seen in the record. They stay as they are, by decision:
the first two leave the total of the session right, and nothing in what Claude reports tells the third one apart. A lock between screens or a
guess would cost more than the error.

**The turns without a cost.** The records of that session kept the total of the session as if it were of the turn, so PODA shows them as
unknown. They are not rewritten. The transcript does prove what each one cost, by matching its time and its requests one to one with the
record (19 of 19 turns, session total 110.06 USD equivalent, `claude-opus-5-6`):

| Turn | USD | Turn | USD | Turn | USD |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 7 | 5.1192 | 14 | 0.0620 | 21 | 2.3480 |
| 8 | 0.0774 | 15 | 2.0453 | 22 | 13.1119 |
| 9 | 1.6066 | 16 | 5.5723 | 23 | 0.0787 |
| 10 | 2.6529 | 17 | 3.5948 | 24 | 5.6056 |
| 11 | 3.0449 | 18 | 10.3466 | 25 | 0.1423 |
| 12 | 2.7846 | 19 | 0.0437 | | |
| 13 | 5.3352 | 20 | 11.6317 | | |

This is what those tokens are worth at API prices, not money charged: the account is a subscription.

**Reconciliation.** Turns 1 to 6 came before PODA recorded turns, so they are not in the table. Claude's own totals do have them:

| Turns | USD |
| --- | ---: |
| 1 | 5.948066 |
| 2 | 1.488157 |
| 3 | 12.849633 |
| 4 | 2.618761 |
| 5 | 4.524498 |
| 6 | 7.432304 |
| **1 to 6** | **34.861419** |
| **7 to 25** | **75.203497** |
| **Whole session** | **110.064916** |

Nothing is missing. The difference of 34.8563 that comes out of the published figures is 0.0051 short because the total was written with two
decimals (110.06). An independent check: the record of turn 7 kept the total of the session as it was then, 39.980653, which is the sum of
turns 1 to 6 plus turn 7.

## Limits

- Use of the same account outside PODA cannot be seen, so `observed` is not proof of exclusive use.
- Antigravity answers only through a model, so it is never asked. OpenDesign reports no quota.
- A provider may update its figure late; that use then falls outside the two readings.
- Suggestions and direct talks keep tokens, not quota readings.
- A record of a turn waits for the last reading; a crash of PODA in between loses it.

## Cost of measuring

No model call and no text in any prompt. At most two free HTTPS requests per run and two per orchestrator turn. The first one of a run
goes in parallel with it, and the last one of a run delays its answer by the time it takes, three seconds at most.
