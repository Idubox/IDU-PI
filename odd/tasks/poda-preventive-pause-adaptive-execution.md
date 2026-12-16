# PODA preventive broker pause and adaptive execution

Objective: implement points 1-4 of the R6 diagnosis (preventive broker pause, controller recovery, pre-dispatch verification, Pi isolation) and prepare the incremental mission strategy of point 5. Branch: feat/issue-795-stock-capsule. Base: c94de14f9af78c2df6c18f1fc5697f03cf7ab02a.
Delivery: separate local commits; no push, PR or merge. Offline only.
Test runner: `corepack pnpm test` (tsc + scripts/run-tests-isolated.mjs); focused `node --test dist/test/<file>.js`; five gates in scripts/check-*.mjs and install-protocol-skill.mjs --check; integral rehearsal with real Pi, Docker and simulated provider.

## Specs

- S1 (A): Preservación Conservar íntegramente R6, sus manifiestos y el diagnóstico independiente. Mantener el candidato R6 como no aprobado. Verificar diferencias respecto de R5 y preservar únicamente candidatos reutilizables con procedencia.
- S2 (B): Pausa preventiva del broker Implementar una condición de pausa antes de enviar una solicitud económicamente inconveniente. Distinguir explícitamente: - Solicitud admitida. - Pausa preventiva. - Rechazo presupuestario. - Violación de seguridad. - Error del proveedor. Utilizar inicialmente para el perfil observer: - Umbral preventivo de cuerpo: 32768 bytes. - Salida mínima útil estimada: 4096 tokens. Estos valores deben ser configurables por misión, unidad, modelo y tarea. No convertirlos en preferencias universales. Una tarea pequeña puede necesitar una salida considerablemente menor. Registrar la procedencia y justificación del umbral seleccionado. Mantener intacta la autoridad final del broker, sus reservas y controles obligatorios. No enviar solicitudes pausadas al proveedor ni contabilizarlas como consumo generativo real.
- S3 (C): Recuperación del control Cuando Pi retorna por pausa preventiva: 1. Reconciliar solicitudes y herramientas. 2. Verificar el progreso actual. 3. Preservar archivos y checkpoint. 4. Evaluar si la unidad ya está cumplida. 5. Decidir si corresponde continuar sesión, iniciar sesión fresca o detenerse. No tratar automáticamente una pausa preventiva como fracaso funcional. No ocultar errores históricos. No permitir ciclos infinitos. Todas las pausas, procesos y continuaciones deben contabilizarse dentro del presupuesto y autorización correspondiente. Si se necesita ampliar la autorización, detenerse.
- S4 (D): Verificación antes de convocar un ejecutor Implementar comprobación determinista previa de cada unidad. Si ya está correctamente realizada, saltarla sin inferencia. Fortalecer los criterios parciales existentes. No aceptar únicamente presencia de palabras como known o unknown. Verificar comportamiento, tipos, contenido y responsabilidades pertinentes. Distinguir aceptación parcial de aceptación final. El Pellizco conserva independencia y protección.
- S5 (E): Aislamiento de Pi Verificar directamente la semántica de --no-extensions en Pi 1.10.0. Integrarlo en la identidad autorizada del ejecutor si corresponde. Comprobar mediante prueba negativa que archivos de extensión creados dentro del workspace no se cargan ni ejecutan. No afirmar aislamiento por una bandera sin verificar su comportamiento. Mantener los demás controles existentes.
- S6 (F): Misiones incrementales Preparar una estrategia de desarrollo mediante pequeñas misiones con checkpoints persistentes. Dos unidades por misión como planificación inicial, no como regla universal. Preservar la posibilidad de agrupar o saltar unidades cuando sea conveniente. Contabilizar el consumo acumulado del proyecto y de todas las misiones, incluyendo fallos, pausas, verificaciones y reconstrucción de contexto. No reiniciar artificialmente el presupuesto acumulado para ocultar costos. Cada misión real necesita autorización explícita. No construir todavía el observador mediante el agente de desarrollo.
- S7 (G): Verificación offline Reproducir la trayectoria real R6. Confirmar que el broker devuelve el control antes del truncamiento y del rechazo terminal. Verificar: - Pausa sin llamada real. - Preservación de progreso. - Unidad previamente cumplida y omitida sin inferencia. - Pausa con trabajo incompleto. - Continuación mediante sesión fresca. - Ausencia de alternativa viable. - Límites acumulados de pausas y procesos. - Umbrales diferentes según tareas. - Extensión no autorizada bloqueada. - Protección del verificador y memoria. Realizar ensayo integral con Pi real, Docker y proveedor simulado. No limitar los ensayos a una trayectoria ideal del agente. Ejecutar suite completa y cinco gates.
- S8 (H): Entrega Commits separados, informe de implementación, limitaciones reales y propuesta concreta para completar el observador mediante misiones incrementales. Registrar Engram e idu_decide.
- S9 (constraints): No ejecutar R7. No preparar otro probe. No realizar inferencia experimental. No crear autorización real. No ampliar presupuesto. No modificar main ni configuración global. No auto-apply ni auto-merge. Mantener service_window_unpinned y sin atribución 1214 para el ejecutor experimental.

## Tasks

- T1 — R6 evidence kept, R6 vs R5 difference verified, reusable candidate with provenance (S1). Route: inline. Status: done. R6 intact (106/106 files match the manifest); two differences from R5; candidate kept outside the repository, unapproved (`r6-candidate-checkpoint`, manifest `537a1e07`).
- T2 — Broker preventive pause, outcome classes, threshold resolution with provenance, telemetry and causal ledger (S2). Route: inline. Status: done, 5d40955 and 7ac4c42 (RED: tsc and tests failed without the gate; GREEN: 40/40 broker, telemetry and ledger tests).
- T3 — Controller recovery: unit pointer, reconciliation, bounded continuation, stop without viable alternative (S3). Route: inline. Status: done, 022063b and 8c9e6b2.
- T4 — Deterministic pre-dispatch unit check in an isolated container, stronger observer criteria, skip without inference (S4). Route: inline. Status: done, eaaa0d3 and 8c9e6b2.
- T5 — Pi extension isolation with negative test on real Pi in Docker, bound executor identity (S5). Route: inline. Status: done, 6735481.
- T6 — Incremental mission planner and cumulative project ledger, preparation only (S6). Route: inline. Status: done, 1264fca, f739c97 and 92047ad.
- T7 — R6 trajectory replay, full offline scenarios, integral rehearsal, full suite, five gates (S7). Route: inline. Status: done, 2945bf6 and 7ac4c42 (suite 1112 pass, 0 fail, 5 skipped; five gates pass).
- T8 — Independent verification (high risk: guards, sandbox, contracts), report, Engram, idu_decide, postflight (S8, S9). Route: idu-pi audit worker. Status: done. Report in docs/poda/p07-5-preventive-pause-and-adaptive-execution.md.

## Log

- L1 (2026-12-16, user request, verbatim):

> # PODA — Intervención preventiva del broker y ejecución adaptativa
>
> Diagnóstico R6 recibido.
> Engram #8462.
> idu_decide #1373.
>
> Se autoriza implementar los puntos 1 a 4, con las siguientes precisiones, y preparar la estrategia incremental del punto 5.
>
> ## A. Preservación
>
> Conservar íntegramente R6, sus manifiestos y el diagnóstico independiente.
>
> Mantener el candidato R6 como no aprobado.
>
> Verificar diferencias respecto de R5 y preservar únicamente candidatos reutilizables con procedencia.
>
> ## B. Pausa preventiva del broker
>
> Implementar una condición de pausa antes de enviar una solicitud económicamente inconveniente.
>
> Distinguir explícitamente:
>
> - Solicitud admitida.
> - Pausa preventiva.
> - Rechazo presupuestario.
> - Violación de seguridad.
> - Error del proveedor.
>
> Utilizar inicialmente para el perfil observer:
>
> - Umbral preventivo de cuerpo: 32768 bytes.
> - Salida mínima útil estimada: 4096 tokens.
>
> Estos valores deben ser configurables por misión, unidad, modelo y tarea.
>
> No convertirlos en preferencias universales.
>
> Una tarea pequeña puede necesitar una salida considerablemente menor.
>
> Registrar la procedencia y justificación del umbral seleccionado.
>
> Mantener intacta la autoridad final del broker, sus reservas y controles obligatorios.
>
> No enviar solicitudes pausadas al proveedor ni contabilizarlas como consumo generativo real.
>
> ## C. Recuperación del control
>
> Cuando Pi retorna por pausa preventiva:
>
> 1. Reconciliar solicitudes y herramientas.
> 2. Verificar el progreso actual.
> 3. Preservar archivos y checkpoint.
> 4. Evaluar si la unidad ya está cumplida.
> 5. Decidir si corresponde continuar sesión, iniciar sesión fresca o detenerse.
>
> No tratar automáticamente una pausa preventiva como fracaso funcional.
>
> No ocultar errores históricos.
>
> No permitir ciclos infinitos.
>
> Todas las pausas, procesos y continuaciones deben contabilizarse dentro del presupuesto y autorización correspondiente.
>
> Si se necesita ampliar la autorización, detenerse.
>
> ## D. Verificación antes de convocar un ejecutor
>
> Implementar comprobación determinista previa de cada unidad.
>
> Si ya está correctamente realizada, saltarla sin inferencia.
>
> Fortalecer los criterios parciales existentes.
>
> No aceptar únicamente presencia de palabras como known o unknown.
>
> Verificar comportamiento, tipos, contenido y responsabilidades pertinentes.
>
> Distinguir aceptación parcial de aceptación final.
>
> El Pellizco conserva independencia y protección.
>
> ## E. Aislamiento de Pi
>
> Verificar directamente la semántica de --no-extensions en Pi 1.10.0.
>
> Integrarlo en la identidad autorizada del ejecutor si corresponde.
>
> Comprobar mediante prueba negativa que archivos de extensión creados dentro del workspace no se cargan ni ejecutan.
>
> No afirmar aislamiento por una bandera sin verificar su comportamiento.
>
> Mantener los demás controles existentes.
>
> ## F. Misiones incrementales
>
> Preparar una estrategia de desarrollo mediante pequeñas misiones con checkpoints persistentes.
>
> Dos unidades por misión como planificación inicial, no como regla universal.
>
> Preservar la posibilidad de agrupar o saltar unidades cuando sea conveniente.
>
> Contabilizar el consumo acumulado del proyecto y de todas las misiones, incluyendo fallos, pausas, verificaciones y reconstrucción de contexto.
>
> No reiniciar artificialmente el presupuesto acumulado para ocultar costos.
>
> Cada misión real necesita autorización explícita.
>
> No construir todavía el observador mediante el agente de desarrollo.
>
> ## G. Verificación offline
>
> Reproducir la trayectoria real R6.
>
> Confirmar que el broker devuelve el control antes del truncamiento y del rechazo terminal.
>
> Verificar:
>
> - Pausa sin llamada real.
> - Preservación de progreso.
> - Unidad previamente cumplida y omitida sin inferencia.
> - Pausa con trabajo incompleto.
> - Continuación mediante sesión fresca.
> - Ausencia de alternativa viable.
> - Límites acumulados de pausas y procesos.
> - Umbrales diferentes según tareas.
> - Extensión no autorizada bloqueada.
> - Protección del verificador y memoria.
>
> Realizar ensayo integral con Pi real, Docker y proveedor simulado.
>
> No limitar los ensayos a una trayectoria ideal del agente.
>
> Ejecutar suite completa y cinco gates.
>
> ## H. Entrega
>
> Commits separados, informe de implementación, limitaciones reales y propuesta concreta para completar el observador mediante misiones incrementales.
>
> Registrar Engram e idu_decide.
>
> No ejecutar R7.
> No preparar otro probe.
> No realizar inferencia experimental.
> No crear autorización real.
> No ampliar presupuesto.
> No modificar main ni configuración global.
> No auto-apply ni auto-merge.
>
> Mantener service_window_unpinned y sin atribución 1214 para el ejecutor experimental.

- L2 (2026-12-16, decisions):
  - The broker receives a read-only map of policies at mission start; the controller only selects one by id and epoch over the existing control channel. A policy can only refuse a request, never admit one that the budget admission refuses.
  - A pause latches: until the controller releases the next epoch, nothing else is sent to the provider.
  - The unit pointer is separated from the attempt index, so a paused unit can be dispatched again.
  - Candidate behaviour checks run in a hardened container without network; expected values stay on the host and are never given to the candidate.
- L3 (2026-12-16, verification):
  - Independent audit by audit-4 (HY4): ten findings. Eight corrected test-first in 8c9e6b2 and 92047ad. B4 (byte-to-token sum) was withdrawn by the auditor; B6 (a crashed mission counts with its whole budget) is kept on purpose.
  - The complete suite exposed a race that existed before: a busy status file made the broker drop the rest of its commands. Reproduced with a test and fixed in 7ac4c42.
  - Both observer candidates, R5 and R6, pass the helpers check 11/11, so R6 spent its tokens on a finished unit.
  - Risk: items 2, 3 and 4 (sandbox and guards, executor identity contract, broker control ordering). Covered by the independent audit. 7ac4c42 came after its second pass and is covered by its own test and the complete suite.
  - Not done on purpose: no R7, probe, inference, authorization, push or merge.
