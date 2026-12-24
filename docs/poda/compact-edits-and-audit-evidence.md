# Compact edit answers and evidence for audits

2026-12-23. Two independent changes that came out of the pilot of the lab, and one proposal that is not implemented. Checked with local
tests and with the records of the pilot: no agent and no model was run for it.

## 1. What `edit` answers

Before: the first 20 lines removed and the first 20 added, which the model had just written. Now one line:

```
edited src/a.ts:120-134 (+15 -9)
```

- `src/a.ts:120-134` is what `look` takes: the content is one free call away when it is needed.
- Errors, conflicts, the note about `package.json` and `undo` did not change.

## 2. Evidence for audits

In the pilot an auditor was asked to review `git diff`, its environment refused the command, and it answered that the audit was blocked
after 23,777 new tokens, 132,689 read from cache and 43.6 s. PODA recorded it as `finished`.

| case | before | now |
|---|---|---|
| changes that fit | the auditor had to run git | the diff goes with the request |
| nothing to review, no git, unknown commit | an agent started | nobody starts; `held` with `verdict: "blocked"` |
| more than fits | an agent started | nobody starts; the answer gives groups of files that do fit |
| the auditor says that it is blocked | `finished` | `incomplete`, `verdict: "blocked"`; the work is still to be audited |
| it left something unchecked, or did not say that it found nothing | `finished` | `verdict: "inconclusive"` |
| nothing found, but some changes were not shown | could count as verified | `verdict: "partial"`, never verified |
| the same request after more edits in the turn | the old answer again | a new audit, because the changes are others |

Limits:

- The CLIs get the task as an argument, and Windows takes 32,767 characters for the whole command line. Request and evidence share 24,000.
- A single file whose diff is longer than that is cut by whole hunks, and the audit is `partial`. A new file that does not fit is named, to
  be read whole.
- Whose a change is comes from PODA's record of the same screen. After a restart the screen is another one: what was done before
  counts as earlier when something was recorded since, and as unknown when nothing was. An edit of the user between two turns of the
  task, in a file that the task had already changed, cannot be told apart.
- A request is recognized by its words. One that names changes only to forbid them ("do not make changes") is not one of these.
- Only an audit that asks for changes in so many words is held back. "Audit the last work" gets them when there are any, and goes as
  before when there are none.
- idu-pi picks the fleet by the words of what is sent, and that now includes the diff: one that speaks of keys or payments goes to paid
  models only. It can go up, never down.

## 3. The list of agents: what happened and a proposal (not implemented)

In the first attempt of T3 with PODA, `idu_do {}` was called in requests 1 and 7 of 8: 4,093 and 4,104 characters. It gives the folder and
its git line, the delegations left, each agent with its model and state, the quota of the accounts, and the servers of each CLI. The
second call came after the tests passed, together with a `look` at the file just edited, and no agent was started afterwards. Why the
model asked again is not in the record; that it wanted the git line or thought of an auditor is a guess. That the sizes differ by 11 characters
suggests that little had changed, but the texts were not compared.

Proposal, all in the `idu_do` server and without a model:

1. In each turn, keep the last text given for each section: project and git, agents, accounts, resources.
2. When the bare call comes again, compute the listing as now, with availability read again, and compare it by line.
3. Answer the lines that changed, always with the delegations left and any agent that is not ready, and one line that says that
   the rest is as in the earlier listing and how to get it whole.
4. The same call once more gives the whole listing. So does a new turn, and any case of doubt.

The risk is a context that was compacted in the middle of a turn: the earlier listing is gone and PODA cannot see it. Point 4 is there for that.

## 4. What it may save

Characters are measured. Tokens and dollars are estimates, with the share of characters and the prices deduced from the pilot.
The new size is an upper bound of 60 characters for each edit.

| attempt with PODA | edits | characters before | now, at most | tokens that could be avoided | dollars that could be avoided | share of its cost |
|---|---|---|---|---|---|---|
| T1, first | 3 | 2,235 | 180 | ≈948 | ≈$0.008 | ≈1.8 % |
| T3, first | 13 | 7,626 | 780 | ≈3,243 | ≈$0.027 | ≈2.3 % |
| T3, second | 7 | 6,407 | 420 | ≈3,015 | ≈$0.026 | ≈2.6 % |
| total | 23 | 16,268 | 1,380 | ≈7,206 | ≈$0.061 | ≈2.3 % |

- **List of agents** (proposal): the second one was ≈1,945 tokens and ≈$0.016. It happened in one of the three attempts with PODA.
- **Audits:** no saving is claimed. The diff also costs the auditor tokens: up to 24,000 characters that it would have read through git
  if it could. What is avoided is a whole run when there is nothing to review; in the pilot there was, so that run would have started,
  this time with the diff.

**Economic saving demonstrated: none.** These are tokens that would not have been in those same attempts. A model that no longer sees its edit
may read the file again, and that would eat the difference: only new runs of the lab, not authorized for now, can tell.

## 5. Checks

`test/poda-audit-evidence.test.ts` uses temporary repositories and simulated agents; `test/poda-manos.test.ts` covers the answers of `edit`.
Four requests in `test/poda-learning.test.ts` said "cambio" in a folder that does not exist, which is now held back: only their words changed.

Whole suite: 1,986 tests, 1,913 passed, 0 failed, 73 skipped.
