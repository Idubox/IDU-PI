# Spend telemetry (step 1): who worked, on which account, and what it had left

Step 1 only records facts. The breakdown in `/resultados`, the equivalent cost and any change of agent selection are later steps.
Code: `src/poda/terminal/spend.ts`; the record is `PodaDelegationRecord` in `delegations.ts`. Every new field is optional, so old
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

## Limits

- Use of the same account outside PODA cannot be seen, so `observed` is not proof of exclusive use.
- Antigravity answers only through a model, so it is never asked. OpenDesign reports no quota.
- A provider may update its figure late; that use then falls outside the two readings.
- Suggestions and direct talks keep tokens, not quota readings.
- A record of a turn waits for the last reading; a crash of PODA in between loses it.

## Cost of measuring

No model call and no text in any prompt. At most two free HTTPS requests per run and two per orchestrator turn. The first one of a run
goes in parallel with it, and the last one of a run delays its answer by the time it takes, three seconds at most.
