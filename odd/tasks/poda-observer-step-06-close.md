# PODA observer: repair the HTML alone, then close
Objective: finish the first supervised self-development milestone of PODA inside the budget that is left (390,677 gross / 60,277 new). Branch `feat/issue-795-stock-capsule`, local commits only. Delivery: exception-ok (no push). Runner: `node --test dist/test/<file>.test.js`; suite `env -u PSModulePath node scripts/run-tests-isolated.mjs`.

## Specs
- S1: "Preserva Step 05 y genera un nuevo checkpoint no confiable"; "Confirma las cuatro unidades aprobadas"; the budget left is confirmed "directamente contra el ledger canónico".
- S2: "Investiga el rechazo de la edición por regiones superpuestas, las lecturas redundantes, los fallos de caché y el costo de reconstrucción de contexto" and "por qué la planificación consideró alcanzable la reparación y no pudo completarla".
- S3: "Registra la experiencia como evidencia reutilizable para decisiones futuras del Cerebelo".
- S4: compare three options: "Reparación localizada con el modelo económico mediante operaciones pequeñas y no superpuestas", "Escalamiento temporal a un modelo autorizado con mejores capacidades demostradas", "Escalamiento exclusivamente para el HTML y regreso al modelo económico". Use "las capacidades adaptativas y de supervivencia existentes"; never choose "únicamente por su precio, marca o reputación".
- S5: prepare the strategy with the best chance to finish "incluyendo margen para correcciones y aceptación independiente". Keep the four approved units, the PODA Cockpit design and the controls of El Pellizco. PODA builds the observer, not the agent.
- S6: "Verifica offline la viabilidad con el checkpoint real y escenarios adversariales" and "Distingue claramente los resultados simulados de las capacidades demostradas mediante inferencia real".
- S7: "No amplíes el presupuesto, no ejecutes inferencia experimental, no autorices proveedores nuevos, no hagas auto-apply ni merge." Candidate code never runs on the host. If nothing fits the budget, say so.

## Tasks
- [x] T1 (S1): preserve, checkpoint, reconcile. Inline, no commit.
- [x] T2 (S2): diagnosis. Inline, see L2 to L5.
- [x] T3 (S5): prompt and context of the HTML repair and of the tests unit. Inline, `b181d64`, see L6.
- [x] T4 (S6): replay from the real step 05 files and adversarial variants. Inline, `b181d64`, see L7.
- [x] T5 (S3, S4): shadow experiences and route decision with the existing modules. Inline, see L8.
- [x] T6 (S5, S7): independent review, inactive preparation, rehearsal and handoff. The evidence is outside the repository, in `observer-step-06-handoff`. Launching is for the operator.

## Log
- L1 (user, 2026-12-17): the request is quoted in the specs; its priority, verbatim: "El objetivo prioritario es concluir el primer hito real de autodesarrollo supervisado de PODA, no seguir aumentando indefinidamente su arquitectura."
- L2: step 05 spent 51,921 gross / 37,073 new, the same in broker, telemetry, turns, Pi sessions and ledger. Ledger total 513,363 / 223,315. Preserved copy manifest `5130ba7a...`, checkpoint `4a694441...`.
- L3: the last turn sent one edit call with five entries. Entries 3 and 4 both quoted the line of the agent article, so Pi refused all five. In Docker, the same entries with those two joined meet 5 of the 6 criteria. The sixth needs the texts of the public responses in the agent element (the model printed their number) and the tabs after the agents.
- L4: with that last point corrected in a throwaway copy, the real model and renderer pass the whole protected acceptance (reference index and tests). The rest of the observer is ready.
- L5: cost. Turn 1 sent 8,191 new tokens twice because the first request was not cached yet. Turn 2 read two ranges of the contract to find the ids of the side cards, which the repair did not include; they took the 264 tokens that the next request lacked, so it paused and a new session paid 7,431 again. Turn 3 had room for one request of 26,785 B and none of 31,578 B: the admission counts one token per byte. The plan checked that the first write fitted, not that a second one did after a refusal.
- L6: changes. Each independent change goes in its own edit call of the same answer. The HTML repair receives the card ids, the view and the HTML rules, and not the rest. The tests unit has a repair mode, reads less, and its check says which test fails and why.
- L7: offline replay, scripted answers with the token rates of step 05. Not measured with the real model.

  | HTML mission alone, 50,000 new | Result | New tokens spent |
  |---|---|---|
  | One change refused, the others stay | completed | 11,767 |
  | One change per request | completed | 11,875 |
  | The useless reads of step 05 and its refused edit | completed | 19,819 |
  | Refused edit, with cache | completed | 20,968 |
  | Refused edit and no cache at all | completed | 29,420 |
  | Answer cut at 8,192 tokens, then no cache | failed, work kept | 25,923 |

  With 40,000 or 45,000 only two of the five variants completed. The closing mission (index, tests, protected acceptance) completed with 30,857 new tokens left when nothing fails, and with 37,350 when a test fails and is corrected without cache; those spent 13,980 and 23,620. The admission keeps one token per body byte, so it needs more room than it spends.
- L8: route. The options and their figures are in `observer-step-06-decision/options.json`, outside the repository. `evaluatePodaAcceptability` marks both options with another model inadmissible: no other model is authorized and the mission binds one. The economic option is "unknown", because no probability of success has been measured, so the module recommends to get evidence and chooses nothing. The choice is of the orchestrator and rests on facts: the own edit of the model, joined, meets 5 of 6 criteria; 2 of its 9 real edits or writes were refused, both for mechanical reasons. Three shadow experiences of step 05 were added to the Cerebelo, which cannot decide with one case each.
- L9: independent review (audit-4): the first verdict was no. Corrected: the HTML repair had lost the view type, the most expensive repair was not chained with the closing, and no replay sent separate calls. Not accepted: a limit of 22,927 for the first mission, because its first request of 22,060 B needs 24,300. So no split guarantees both missions. Second verdict: two blockers, both corrected here: a repair prompt that gave two lengths for `oldText`, and a stop rule without figures.

  | New tokens left after the HTML mission | Closing mission |
  |---|---|
  | 37,350 or more | Launch it. One failing test can still be corrected |
  | 30,857 to 37,349 | It fits only if nothing fails. The operator decides |
  | Less than 30,857 | Do not launch it: this budget does not close the milestone |
- L10: checks. Full suite on `b181d64`: 1,290 tests, 1,285 passed, 0 failed, 5 skipped. The view type in the repair context makes one replay of step 04 start one more session, which pauses before any paid request.
- L11: what is proven and what is not. Real: the refused edit, its cause, the costs and rates of step 05, the four approved units, and several reads in one answer. Simulated: that the model sends several edit calls in one answer, the spending of both missions, and their completion.
