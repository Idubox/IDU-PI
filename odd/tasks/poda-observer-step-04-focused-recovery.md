# PODA observer step 04: focused recovery of the terminal renderer

Objective: preserve observer-step-03, correct why its selective recovery was refused, and prepare an inactive step 04 from the new checkpoint.
Branch `feat/issue-795-stock-capsule`, base `634c11c`. Delivery: local commits only, no push. Tests: `tsc -p tsconfig.json`, then `node --test dist/test/<file>.test.js`.

## Specs

- S1 "Preserva el candidato parcial y reconcilia el ledger."
- S2 "Determina por qué la edición del renderizador fue rechazada y qué información necesitaba el modelo para corregirla."
- S3 "Distingue modularmente las necesidades de generación según la operación pendiente: construcción, edición localizada, corrección y verificación. Evalúa si corresponde adaptar el margen mínimo de salida según la evidencia de cada tarea."
- S4 "Prepara una recuperación selectiva orientada a los defectos concretos, evitando reenviar todo el contrato cuando solo se necesita una corrección localizada."
- S5 "Comprueba la coherencia entre las decisiones de administración de contexto, la estrategia de recuperación y la admisión efectiva del broker."
- S6 "Revisa por qué el ledger causal informa errors=0 pese a los defectos funcionales."
- S7 "Refuerza el ensayo offline reproduciendo los errores, la edición rechazada y la trayectoria real de esta misión."
- S8 "Prepara la continuación desde el nuevo checkpoint, recalculando el presupuesto global restante."
- S9 Limits: "Conserva los controles de seguridad, las reservas, el presupuesto global, la verificación independiente y el diseño visual aprobado." "No construyas externamente los renderizadores. Debe hacerlo PODA." "Sin nueva inferencia real, sin auto-apply, sin auto-merge y sin rediseños arquitectónicos innecesarios. Entrega diagnóstico, pruebas y procedimiento de ejecución personal."

## Tasks

- [x] T1 (S1) inline. Preserved copy of 78 files, all equal, manifest `4beccef0`; checkpoint manifest `d913e62f`; broker, telemetry, turns and Pi session agree on 33,695 gross and 21,151 new.
- [x] T2 (S2) inline. Diagnosis in the log.
- [x] T3 (S3, S5) inline. Pending operation, output floor per operation, one size and one margin for every decision.
- [x] T4 (S2, S4) inline. Repair context and prompt: own file, concrete defects, rejected edit, only the contract lines that matter; also on the first dispatch from a checkpoint.
- [x] T5 (S6) inline. Functional defects and refused tool calls in the causal ledger.
- [x] T6 (S7) inline. Docker rehearsal with the real calls, sizes and usage of step 03.
- [x] T7 (S9) delegated, `audit-5`. Independent review and recheck.
- [ ] T8 (S8) inline. Inactive step 04, rehearsal, capacity and handoff. It needs the revision of the last commit, so its evidence is in `observer-step-04-handoff/HANDOFF.md`, outside the repository.

## Log

- L1 (2026-12-17) Request, verbatim: "Analiza y preserva el fracaso de observer-step-03, ubicado en: C:\Users\elmas\poda-runs\p07-5\selfdev-observer\observer-step-03-run. La misión generó observer-render.ts de 6.151 bytes, pero falló por dos errores TS2345, dos pruebas conductuales y ausencia del HTML. El hallazgo principal es que la recuperación selectiva propuso una sesión fresca, pero la estrategia posterior la rechazó porque disponía de 3.850 tokens de salida admisible frente al mínimo fijo de 4.096. Investiga y corrige de manera focalizada:" followed by S1 to S9.
- L2 Rejected edit: its old text was the whole final function (19 lines) and began with a tab that the file does not have. Pi only answered "Could not find the exact text". Missing information: which character differed. The next request (39,385 B) no longer fitted 38,849 new tokens.
- L3 Defects without a usable description: "required text is missing" did not say which field, and the cause of TS2345 was cut at "Types o". The type `Known` declares `known: boolean` where the contract has a union of `true` and `false`. The side panel was never written, because it was in the rejected edit.
- L4 Incoherence: context administration measured the new session as 34,224 B (4,096 B of base, raw bytes) and accepted 4,433 output tokens; the strategy measured it as 34,807 B (4,632 B of base, JSON bytes) and refused 3,850. The margin is the same (64 + 128). Of those bytes, 20,163 were recovered text, 14,012 of them contract.
- L5 Output of every real write and edit so far: writes 971 and 1,806 tokens; edits up to 1,544; corrections of one point up to 427; between 2.6 and 3.9 argument bytes per token. Two requests that tried a whole module ended at 8,192.
- L6 Second gap: recovery acted only after a pause in the same mission. A mission that starts from this checkpoint would have sent the whole construction prompt without the file or its defects.
- L7 `errors=0`: the ledger only turned provider and broker terminations into errors; refused tools and unit defects were never given to it.
- L8 Decision: the controller derives the operation from the check of the unit (`construction`, `localized_edit`, `correction`, `verification`) and selects one of the floors mounted before the mission: 4,096, 2,048, 1,024, none. The floor only drops when the unit declares a repair, and then for a correction (every behaviour case passes) or for an edit with at most 5,000 bytes missing. Budget, reserves, watermark, pause limits and the 192-token margin did not change.
- L9 RED: the rehearsal that replays the five real requests, run against `634c11c`, ends in `preventive_pause_same_strategy` with 34,807 B, 3,850 against 4,096 and `errors=0`, the figures of the real mission. GREEN: the same requests now lead to a localized edit that finishes the renderer, and administration, strategy and broker use one size and one floor.
- L10 Limit found by the rehearsal: after the spend of step 03 the same mission still could not build the HTML (2,945 output tokens against 4,096). That refusal is right, so the continuation is a new mission from the checkpoint.
- L11 Independent review, ten findings. Corrected: stub files kept the lower floor; excerpts told apart only by hash; left-out ranges not named; `$ref` arguments described by their value; refusals matched to requests by count; corrective turns did not close defects; old texts kept in the result. Not changed, with reason: a prediction of unread context alone does not stop a mission; `});` is already a closing line; a new session never saw the refused edit, so the prompt carries the general rule.
- L12 Two tests of the adaptive mission changed on purpose: a paused unit now lists its defects, closed by its own check, and a first request over the watermark stops before it starts a process.
- L13 Recheck of the ten findings: 2, 5, 6 and the literal forbidden texts accepted as they are; 9 and 10 closed. Corrected after it: identical lines twice in one file, context that is left out completely, nested `$ref`, and refusals without a usable call id. Kept: a correction does not look at the size of the file, because it requires every behaviour case to pass.
- L14 Full suite on the final code: 1,276 tests, 1,271 passed, 0 failed, 5 skipped. No real inference.
- Risk: item 4 (session accounting and recovery order) and item 2 (admission floors). Covered by the independent review and by the Docker rehearsals.
