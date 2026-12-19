# PODA: what to do after a failure

Off by default. A mission turns it on with `"retryDecider": { "ledgerPath": "<absolute path>" }`. Its work units need behaviour
checks (`partialCriteria[].moduleChecks`); a mission that only has the final verifier is rejected with it.

## Why

The two corrections of C2-P1 (2026-12-18) continued the same session with a generic message and changed nothing. P1-R and its control
started a new session that pointed to the contract, and both corrected the same defect, one with the violated clause named and one
without. It is one defect and one run of each, so it sets the order in which the options are tried and proves no cause.

## What it does

When a unit fails its check, a probabilistic model, not a language model, chooses one option. Both start a new session without the
summary of the earlier one that the controller normally adds.

| Option | What the agent is told |
|---|---|
| `fresh_contract` | The task and which checks fail, by number |
| `fresh_clause` | The same, with the name of each check and the wrong fields |

- An option that would say the same as an earlier one is not offered, and none is repeated on the same defect. When none is left, the
  mission stops with `retry_options_exhausted`.
- It starts with the option that tells least. It changes the order only when the recorded cases give at least 0.8 probability that
  another one is worth more, counting the tokens each one uses.
- Without cases the probability is one half. With no data about the other option, it takes three failures in three tries to change.
- Cases of another kind of defect, or of a later retry instead of a first one, count a quarter for each difference. Other models and
  simulated runs do not count.

## What it keeps

One append-only ledger for all missions, with a hash chain. Before the agent runs: the defect, the option, its probability, the lines about
the defect that the agent got (shortened) and the hash of the whole prompt. Afterwards: whether the unit meets its check, the verdict of the protected verifier, and the tokens. A turn that was
paused, or that lost a request, is `inconclusive` and teaches nothing, even when the unit ended well. A damaged ledger rejects the mission before Docker; if it fails later, the mission
goes on with the initial order and says `NOT SAVED`.

## Limits

- If PODA dies while it writes, the folder `<ledger>.lock` or a half-written last line can remain. The next mission is rejected and
  says why. Nothing is repaired alone: check that no mission is running, and then remove the folder or that last line.
- Success means that the unit meets its own check. The final acceptance is still only of El Pellizco.
- It does not explore: an option that is never chosen is never measured as a first retry. Differences between options are not causal.
- It cannot raise the budget, the turns or the dispatches per unit, and the existing stops still apply first.
- It does not choose another model or agent. The live mission still has a single executor.
