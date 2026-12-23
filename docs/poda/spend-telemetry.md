# Spend telemetry: who worked, on which account, and what it cost

Step 1 records facts and step 2 turns them into costs. The breakdown in `/resultados` and any change of agent selection are later
steps. Code: `src/poda/terminal/spend.ts` and `costs.ts`; the record is `PodaDelegationRecord` in `delegations.ts`. Every new field is optional, so old
records stay valid.

## What a record keeps

| Field | Meaning |
| --- | --- |
| `parent`, `runId` | The turn, and the run inside it. |
| `task`, `link` | On a turn: the turn that opened its task, and why it belongs to it (`continuation`, `correction`, `retry`). |
| `retry` | On a run: the attempt that it repeats and how that one ended. |
| `source` | Provider, opaque account, quota group, billing (`plan`, `api`, `subscription` or null) and `free` for free models. |
| `quota` | The readings before and after: time, percentage left by window, renewal dates and balance. `concurrent` when PODA knew of other work on the account. |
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
- Claude Code gives the total of the whole session when it resumes one. That is not the cost of the turn, which is estimated. Records
  from before PODA told them apart are read the same way, and the cost at the top of the screen no longer adds it at every turn.
- Codex gives the tokens of the whole conversation when it resumes one. A resumed turn or run counts the difference with the total
  before it; when that total is not known, its tokens stay unknown.
- Cache read, cache written for five minutes and for one hour each have their rate, and cache already inside the input is not charged twice.
- Prices are those of the lists on this machine today (models.dev and the Command Code catalog), also for old work.

**By function.** `orchestrator`, `explore`, `work`, `audit`, `other` (design, consulting and so on) and `aux`. Every record is in one, a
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

**Finished is not verified.** A task says how its last turn ended and, apart, what backs it: a clean audit of everything it wrote, tests
that pass after its last change, problems found, a correction of the user, or nothing. The word of the agent that did it is not evidence.

## Prices of old work (proposal, not done)

What a CLI reported is kept in the record and never changes. An estimate is worked out each time with today's list, so a new price
changes the cost of old work without saying it. The record keeps the tokens, not the price.

Proposal: write in each new record the price that applied when it ended, only when its cost is an estimate:

```json
"rate": { "list": "vercel", "own": true, "at": "2026-12-23", "in": 0.14, "out": 0.28, "read": 0.014, "write": null, "write1h": null }
```

- About 120 bytes per record, per million tokens, from the lists already on this machine: no request, no model call.
- A turn with several models keeps one rate for each model that the CLI did not price.
- `workCost` uses that rate when it is there. Records without it go on with today's list and say so (`~` and "tarifa de hoy").
- Old records are not filled in: nobody knows which price they had.

## Limits

- Use of the same account outside PODA cannot be seen, so `observed` is not proof of exclusive use.
- Antigravity answers only through a model, so it is never asked. OpenDesign reports no quota.
- A provider may update its figure late; that use then falls outside the two readings.
- Suggestions and direct talks keep tokens, not quota readings.
- A record of a turn waits for the last reading; a crash of PODA in between loses it.

## Cost of measuring

No model call and no text in any prompt. At most two free HTTPS requests per run and two per orchestrator turn. The first one of a run
goes in parallel with it, and the last one of a run delays its answer by the time it takes, three seconds at most.
