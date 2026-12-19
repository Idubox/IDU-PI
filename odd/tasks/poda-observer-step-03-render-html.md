# PODA observer step 03: close step 02 and prepare mission 2 (observer-render, observer-html)

Branch `feat/issue-795-stock-capsule`, base `cc8e167`. Delivery strategy: `ask-on-risk`, nothing is pushed.
Runner: `node node_modules/typescript/bin/tsc -p tsconfig.json` then `node --test dist/test/<file>.test.js`; full suite `env -u PSModulePath node scripts/run-tests-isolated.mjs`.
Preserved run: `observer-step-02-preserved` (manifest sha256 `5d2697c1…4437ccc`). Checkpoint: `observer-step-02-run-checkpoint` (`6508d92b…2cd809`).

## Specs

- **S1 Preservation.** "Preserva íntegramente la evidencia y reconcilia el ledger."
- **S2 Verification.** "Verifica independientemente el diff y los resultados conductuales."
- **S3 Cerebelo.** "Registra esta experiencia positiva del Cerebelo, incluyendo la decisión de reducir contexto, continuar desde checkpoint y finalizar anticipadamente."
- **S4 Checkpoint.** "Genera el nuevo checkpoint del candidato, manteniéndolo como no confiable y sin aplicarlo al repositorio."
- **S5 Mission 2.** "Prepara la misión 2, correspondiente a observer-render y observer-html. Conserva el diseño visual PODA Cockpit aprobado y las referencias de contexto específicas de cada unidad."
- **S6 Budget.** "Mantén los límites presupuestarios existentes y recalcula la capacidad restante del proyecto."
- **S7 Rehearsals.** "Ejecuta los ensayos offline y de pre-inferencia correspondientes."
- **S8 Handoff.** "Entrega el procedimiento PowerShell exacto para el operador."
- **S9 Limits.** "No construyas externamente los renderizadores. Debe hacerlo PODA durante su misión autorizada. Sin nueva inferencia real, sin auto-apply, sin auto-merge y sin ampliar el presupuesto." "Evita cambios arquitectónicos innecesarios."

## Tasks

- [x] T1 (S1, S4, S6) Preserve, reconcile, checkpoint, capacity. Inline, outside the repository.
- [x] T2 (S2) Protected acceptance of the candidate model in Docker. Inline. Result in the Log.
- [x] T3 (S5) A renderer unit gets its own unfinished file back after a pause. Inline.
- [x] T4 (S5, S6) The broker pauses, instead of rejecting, when a fresh session of the unit would still fit the budget. Inline. High-risk item 3 (mission contract field).
- [x] T5 (S5) The renderer prompts and unit checks state and look at the rules the final acceptance applies. Inline.
- [x] T6 (S3) Cerebelo experience, shadow only. Inline, outside the repository.
- [ ] T7 (S2, S7, S8) Independent review with `audit-5`, full suite, inactive preparation, rehearsal and handoff.

## Log

### L1 - Original request, verbatim (2026-12-17)

La misión observer-step-02 terminó COMPLETED, exit 0, workUnits=passed, mission=passed, con 30/30 pruebas conductuales nuevas, dos pausas preventivas recuperadas y transición real reduce_context a una sesión fresca.

Evidencia: C:\Users\elmas\poda-runs\p07-5\selfdev-observer\observer-step-02-run

1. Preserva íntegramente la evidencia y reconcilia el ledger.
2. Verifica independientemente el diff y los resultados conductuales.
3. Registra esta experiencia positiva del Cerebelo, incluyendo la decisión de reducir contexto, continuar desde checkpoint y finalizar anticipadamente.
4. Genera el nuevo checkpoint del candidato, manteniéndolo como no confiable y sin aplicarlo al repositorio.
5. Prepara la misión 2, correspondiente a observer-render y observer-html. Conserva el diseño visual PODA Cockpit aprobado y las referencias de contexto específicas de cada unidad.
6. Mantén los límites presupuestarios existentes y recalcula la capacidad restante del proyecto.
7. Ejecuta los ensayos offline y de pre-inferencia correspondientes.
8. Entrega el procedimiento PowerShell exacto para el operador.

No construyas externamente los renderizadores. Debe hacerlo PODA durante su misión autorizada. Sin nueva inferencia real, sin auto-apply, sin auto-merge y sin ampliar el presupuesto.

Evita cambios arquitectónicos innecesarios. Nuestro objetivo inmediato es completar el observador mediante las capacidades que acabamos de demostrar.

### L2 - Findings before any source change (2026-12-17)

- The run reconciles in six independent sources: 42,782 gross / 19,742 new. Project: 362,335 / 136,031 spent, 541,705 / 147,561 left of 904,040 / 283,592. The two remaining missions fit at 200,000 / 60,000 each.
- The candidate `observer-model.ts` passes 30/30 unit checks and FAILS the protected acceptance in its four scenarios. Three causes, proved by wrapping the candidate in a scratch copy: `conversation` is always empty after `buildObserverView`, every side card only says `unknown`, and sessions are not derived from the agents. Correcting the three passes; correcting any two fails. Mission 2 does not depend on them because the renderers take the view as given. They stay open for mission 3, repaired by PODA.
- Scripted mission 2 from the real checkpoint (real controller, broker, Pi and Docker, fake upstream, usage calibrated on step 02):

| Writing strategy | File size | Sessions | Units | Result |
|---|---|---|---|---|
| 5 small stages | 7 KB each | 4 | html at the limit | stopped with no turns left |
| 6 small stages | 13 / 11 KB | 4 | html unfinished | failed |
| 1 write | 7 KB each | 2 | both satisfied | failed: `budget_exceeded` on the closing request |
| 1 write | 10 KB each | 2 | both satisfied | failed: `budget_exceeded` on the closing request |

- Cause of the last two: over the budget, the broker pauses only if a request as large as the watermark (39,549 B) would fit. A fresh session of the unit needs about 29 KB and would fit, but the broker does not know that size.
- After a mid-file pause the fresh session gets the contract ranges but not its own half-written file.

### L3 - Corrections and evidence (2026-12-17)

- **T3.** The two renderer units list their own output file last in their working context. Only the controller reads it, so a first session does not look for a file that does not exist.
- **T4.** New optional `freshSessionBodyBytes` in the pause policy (context of the unit plus 6,000 B of checkpoint). It only decides between a pause and a rejection of a request over the budget, and neither sends anything. Without the field the broker behaves as before.
- **T4.** A mission with every criterion verified no longer fails because the budget kept its last, closing request from being sent. The rejection stays in the evidence, with the event `closing_request_not_sent`. Any other rejection, or a unit without its criteria, still fails the mission.
- **T5.** The prompts state the label form, the agent line, the card element and the markup limits that the protected acceptance already applied. The unit checks look at them, and a test compares their lists with the evaluator. The text of the approved visual design did not change.
- **T5.** Each renderer is asked for in two calls of about 5,000 characters. This comes from the simulation below, not from a preference.
- RED before GREEN for each rule. Docker tests: half-written renderer finished in a fresh session, and closing request over the budget.

Scripted mission 2 from the real checkpoint, final code, two writing calls per file:

| File size | Sessions | New / gross | Result |
|---|---|---|---|
| 7 KB each | 3 | 25,540 / 43,588 | completed |
| 10 KB each | 3 | 29,051 / 47,483 | completed |
| 13 KB each, three calls (code before the last correction) | 2 | 21,291 / 53,035 | html unfinished, stopped before paying for a session that does not fit |

- **T6.** Outside the repository, `selfdev-observer/cerebelo/`: three shadow decisions of step 02 (`poda-experiences.jsonl`) and one post-verification linked to `exp-a71dd0c9…` with the failed protected acceptance (`post-verifications.jsonl`). Written after the fact from one case, `service_window_unpinned`, no authority.
- **Review.** `audit-5` found no blocker. Its three valid findings were corrected: a card check that depended on the order of attributes, a prompt that promised the file text in every case, and an event without its request id. Its recheck says the three are fixed and adds nothing. It confirmed the three defects of the candidate model. It proposed a fourth, that initial tool events and decisions are not applied again, which was discarded: the reference accepted by the evaluator does the same, because the input already brings them in its agents and decisions.

### Open for mission 3

The three defects of the candidate model belong to units 2 and 3, which count as done for the planner. Before preparing mission 3 their unit checks must look at them, so that PODA repairs them. Correcting them here by hand is out of scope (S9).
