# PODA observer step 05: focused repair of the HTML renderer

Objective: preserve observer-step-04, classify its three HTML defects with independent proof, and prepare an inactive step 05 and a closing plan inside the budget that is left.
Branch `feat/issue-795-stock-capsule`, base `cabd9fc`. Delivery: local commits only, no push. Tests: `tsc -p tsconfig.json`, then `node --test dist/test/<file>.test.js`.

## Specs

- S1 "Preserva la evidencia y el checkpoint, conciliando 65.412 tokens brutos y 29.060 nuevos."
- S2 "Confirma las capacidades demostradas: reparación localizada exitosa, dos reconstrucciones de contexto y construcción del HTML."
- S3 "Diagnostica por qué el tercer turno leyó un test inexistente y todo observer-model.ts, aumentando el cuerpo de 24.321 a 38.647 bytes sin realizar ninguna edición."
- S4 "Revisa la escritura registrada como external-path y confirma su destino y autorización."
- S5 "Determina si los tres defectos del HTML corresponden al candidato o a inconsistencias del evaluador, utilizando la implementación de referencia y pruebas independientes."
- S6 "Prepara una reparación focalizada del HTML con contexto suficiente, referencias precisas y conocimiento de los archivos existentes. Evalúa el coste de las lecturas antes de ejecutarlas, sin restringir indiscriminadamente las herramientas."
- S7 "Recalcula el plan completo de reparación y cierre con los 442.598 tokens brutos y 97.350 nuevos restantes. Considera la reutilización del trabajo, los tres defectos pendientes del modelo y la posibilidad de escalamiento autorizado si resulta económicamente conveniente."
- S8 "Comprueba el plan offline con la trayectoria real de Step 04 y variantes de comportamiento, evitando depender exclusivamente de respuestas guionizadas ideales."
- S9 "Genera un preview determinista del HTML existente en un entorno aislado, sin modificar el candidato, para que podamos evaluar visualmente lo construido."
- S10 "Entrega el procedimiento de continuación inactivo para el operador."
- S11 Limits: "No amplíes el presupuesto global. No construyas ni repares externamente el candidato. Conserva la seguridad, la verificación independiente y el diseño visual aprobado." "Sin nueva inferencia real, auto-apply ni auto-merge. Evita otra ronda extensa de rediseño y prioriza completar el observador."
- S12 "verifica que el código candidato se ejecute exclusivamente dentro del entorno protegido de Docker, sin acceso a credenciales, red ni archivos sensibles del host. No modifiques el checkpoint original."

## Tasks

- [x] T1 (S1, S2) inline. Copy of 97 files, all equal, manifest `77d9a4a8`; checkpoint manifest `40301d9e`; broker, telemetry, turns and Pi session agree on 65,412 gross and 29,060 new.
- [x] T2 (S3, S4, S5, S12) inline. Diagnosis in the log.
- [x] T3 (S6) inline. Workspace map, helper signatures and cost of a read in the repair prompt; precise defects; a pause instead of a rejection when a fresh session fits.
- [x] T4 (S5, S7) inline. Unit checks see what the protected acceptance sees: exact values in the HTML and the three model defects.
- [x] T5 (S8) inline. Replay of the real step 04 and behaviour variants.
- [x] T6 (S9) inline. Isolated preview of the candidate HTML.
- [x] T7 (S11) delegated, `audit-4` (`audit-5` had no monthly quota left). Independent review and recheck.
- [ ] T8 (S7, S10) inline. Plan, inactive step 05, rehearsal and handoff. Evidence outside the repository, because it needs the last commit.

## Log

- L1 (2026-12-17) Request, verbatim, is quoted in S1 to S11. It starts: "Step 04 terminó FAILED, pero observer-render fue reparado y aprobado, y observer-html.ts fue construido con 7.099 bytes y una de dos pruebas conductuales aprobadas." S12 was added the same day after the user stopped a command that would have run candidate code on the host. That command never ran.
- L2 Isolation proof: a harmless canary inside the same container flags saw user 1000, no capabilities, a read-only root and workspace, only `lo`, no DNS, no host path and no Docker socket. A wrapper inspects every container after `create` and removes it unstarted when one of those properties is missing; its negative control was refused. The differential analysis used 35 such containers, and the hashes of the checkpoint did not change.
- L3 The three HTML defects belong to the candidate. The reference renderer passes the unit check and the protected acceptance. The candidate fails both. Copies with one change at a time: adding the side panel removes the first two defects; the third goes away only when each agent is one block and the tabs come after the agents.
- L4 Two gaps on our side. The check takes the first line that names an agent, and no prompt said that the tabs count. The unit check also accepts `$8.41` and `$0.00`, which the protected acceptance rejects because the contract asks for exact values: a fourth defect of the candidate that PODA was never told.
- L5 Turn 3: the handoff named `test/poda-observer.test.ts` as an authorized path without saying that unit 7 creates it, and no text gave the signatures of `observer-model.ts`. The model announced that it would look at the test and the helper, and did. Nothing told it that the model file (12,814 B) was larger than the 4,379 B that the session could still take.
- L6 Request 11 was rejected and not paused. The broker compares with the size of a fresh session estimated at preparation (28,772 B, 1,976 output tokens left against a floor of 2,048). The session had really started with 24,321 B, which leaves 6,427.
- L7 External path: `/tmp/check-render.ts`, a throwaway script, written in the 64 MB in-memory `/tmp` of the container. It is outside the authorized paths of the workspace, but it is not in the workspace, the diff, the checkpoint or the host, and nothing could run it: Pi has no command tool. Cost: one request and 588 output tokens.
- L8 RED on the code of `cabd9fc`: the offline replay of step 04 ends like the real mission, request 11 rejected with `budget_exceeded`, and spends the same 65,412 gross and 29,060 new tokens. GREEN: the same session is paused and the fourth turn repairs the HTML.
- L9 Broker: an over-budget request is compared with the body of the first request admitted since the last release, not only with the estimate of the preparation. A session of that size can exist, because one did.
- L10 Units that declare a repair receive a note of at most 2,000 bytes: files with the cost of reading each one, how much the session can still read besides the work itself, files that later units create, and signatures of the functions that their file imports. It forbids no tool. In the replay of turn 3 it says that the model costs 13,490 bytes and that 1,700 are left. The first version was not counted in the watermark and caused one extra pause in an older test; now the watermark counts it.
- L11 Variants that the repair survives: the reads of turn 3 again, a partial edit, a refused edit, an answer cut at the output limit and an answer without work. A model that never edits stops after two dispatches. The usage is calibrated with step 04 (one new token for every 3.5 bytes of a first request); it proves the controller, not the answers of the real model.
- L12 Plan from the real files of step 04: one mission repairs units 2, 3 and 5 (23,660 new tokens in the replay) and a second one, limited to 37,350 new tokens, writes the index and the tests and passes the protected acceptance. 60,000 + 37,350 = 97,350, all that is left. The plan closes even if step 05 spends its whole budget, and there is no room for a third mission in that case.
- L13 Escalation to a stronger model: not now. Both known causes of failure were in what PODA told the model, and the repair costs about a quarter of the rest. It pays only if step 05 ends with a unit that two localized repairs could not finish, and it needs a new authorization, because model, price and limits are part of the approved one.
- L14 Preview: the candidate renderer ran twice in an audited container with invented data and printed identical pages. A second container without network or JavaScript took the screenshots. Saved outside the repository, in `observer-step-04-preview`. The main column follows the approved design; the right side panel does not exist yet.
- L15 Independent review (`audit-4`, HY4): no finding on budget, pause loops or reserves. Ten findings: eight corrected, one rejected with the reviewer's agreement (a paused closing request already has its own record), and one kept as it is (a variant test that proves the stop, not the note). Corrected: the figure of the note could be replaced inside text of the candidate, signatures could carry a comment that reads like an instruction, the note had no real limit, `gross 41815` passed for `gross 4181`, the title of a card counted as a field, empty lists had to say unknown, and the model units declared the size of a renderer. The recheck found one new small defect, also corrected: both versions of the note are now cut in the same way. Not changed: a card whose only line is blank still fails the unit check.
- L16 Checks: full suite 1,281 passed, 0 failed, 5 skipped. The last correction came after it; the tests that use the note were repeated and pass. An earlier run had one failure in a P07.3 test that asks Docker for its state under load; it did not repeat alone nor in the last run.
- L17 S12, broken by an older test and corrected: `poda-p07-5-pending-operation.test.ts` ran the renderer that a model wrote in step 03 on the host, with the environment of the process, each time the suite ran. That file only imports the observer contract and model, and its unit check reports no forbidden import or global. The three tests that used it now run it in the container of the unit checks. No other test runs candidate code on the host.
