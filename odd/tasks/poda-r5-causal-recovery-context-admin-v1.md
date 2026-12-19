# PODA R5 causal recovery, telemetry, adaptive context admin v1 and economic continuity test

Objective: Implement and offline-verify PODA's append-only causal error/recovery ledger, corrected early-client-close/cache telemetry, operational Cerebelo modular context administrator v1 with selectively preserved controller-owned continuity, economic admission planning, sub-file incremental work-unit planning, preserved R5 candidate checkpoint, and one inactive reduced-budget economic-continuity test without executing R6 or experimental inference.
Branch: feat/issue-795-stock-capsule
Base: e909928a8a4a65918b503e214b9ce02e73bfc69c
Delivery: separated commits for (1) causal recovery and telemetry, (2) context administrator and continuity, (3) planning and documentation; offline tests/rehearsals only; no R6, no experimental inference, no real authorization, no budget increase, no main/global config, no auto-apply/auto-merge, no Astra/Claude; keep service_window_unpinned and no 1214 attribution.
Test runner: `node node_modules/typescript/bin/tsc -p tsconfig.json`; focused node tests; full `node scripts/run-tests-isolated.mjs` (with Windows PowerShell 5.1 PSModulePath normalized when needed); five gates; offline Pi real + Docker + simulated-provider integral rehearsal.

## Specs

- S1 (A. Recuperación causal): Implementar un registro de errores y recuperación solo-anexo, reutilizando summarizePodaRequestTerminations y evaluateAttempt. Distinguir: Error observado; Error pendiente; Recuperación parcial; Recuperación verificada; Condición terminal. Conservar todos los eventos históricos. No considerar un error recuperado solamente porque ocurrió otra solicitud exitosa. Vincular recuperación a la unidad de trabajo, operaciones mutantes, contenido modificado y evidencia independiente correspondiente. Separar motivo terminal inmediato, causas contribuyentes y defectos históricos. En R5, el rechazo presupuestario de la solicitud 7 debe quedar como causa terminal inmediata; la solicitud 4 truncada permanece como antecedente con recuperación parcial, no como causa terminal única. Conservar fail-closed, controles de autorización y ausencia de reintentos indiscriminados.
- S2 (B. Telemetría): Corregir la clasificación de cierre anticipado del cliente cuando existe uso observado y una herramienta completa ejecutada. Distinguir cierre del transporte, finalización de generación y resultado de herramienta. No alterar la contabilidad reconciliada. Distinguir cache=0 observado de campo ausente o desconocido. Conservar evidencia de clamp de salida, tamaño de entrada, reservas y motivo exacto de admisión.
- S3 (C. Administrador modular de contexto v1): Implementar una primera versión operacional del contrato existente del Cerebelo. Reutilizar p07-5-context-compaction-contract.ts, derivePodaContextUsageObservation, capacidades nativas de Pi, plan-economics.ts, routing-advisor, checkpoints y adaptadores Engram existentes, donde corresponda. Evaluar antes de cada solicitud o despacho: contexto activo observado; ventana configurada y verificada; tamaño de solicitud previsto; presupuesto restante; reservas pendientes; salida mínima necesaria para la siguiente unidad; costo potencial de pérdida de caché; información indispensable para continuar; riesgo y costo de reconstruir contexto. Distinguir compactación técnica de compactación económica. No imponer porcentajes universales. Si la siguiente solicitud no es admisible, no repetirla sin cambios. Evaluar reducción selectiva, compactación nativa o cierre controlado de unidad con checkpoint para una eventual transición de sesión. Para actuar dentro de un proceso Pi, inspeccionar primero los hooks nativos disponibles. Si no existe un punto de intervención seguro, cerrar el despacho y entregar al controlador; no inventar control que el harness no ofrece. Todas las adaptaciones deben quedar dentro del contrato autorizado y sus identidades vinculadas. Si requieren otra autorización, detenerse y solicitarla.
- S4 (D. Memoria y continuidad): Antes de descartar contexto, preservar selectivamente: Objetivo vigente; Trabajo completado y pendiente; Estado de archivos y hashes; Decisiones verificadas; Defectos pendientes; Restricciones obligatorias; Referencias a evidencia; Procedencia y ámbito de memoria. El controlador conserva autoridad de escritura. Reutilizar Engram y checkpoints existentes. No copiar indiscriminadamente conversaciones ni razonamiento privado. No montar el Engram real en workers ni cruzar ámbitos. Si la recuperación de Engram no está disponible bajo las condiciones de una misión, usar el checkpoint local autorizado y declarar la limitación. Verificar que el contexto reducido conserva los requisitos necesarios para continuar.
- S5 (E. Admisión económica): Mantener la protección precautoria del broker. No introducir bytes/4 como garantía. No descontar caché futura no garantizada. No ampliar presupuesto ni autorizar sobrepasos. Usar el diagnóstico R5 para reproducir la solicitud 7: 80000 - 32905 - 52209 - 128 = -5242. Demostrar offline que el Cerebelo identifica la inviabilidad antes del envío real y selecciona una alternativa autorizada o se detiene. Investigar disponibilidad de un tokenizador verificable, pero no convertirlo en requisito de esta implementación ni utilizar una cota no validada.
- S6 (F. Planificación incremental): Replanificar por responsabilidad y fragmento verificable, no exclusivamente por archivo. Separar helpers, buildObserverView, applyJournalEvent, render, HTML, index y tests según dependencias y presupuesto. Permitir write inicial pequeño y edit incremental. Evitar escrituras monolíticas. Verificar criterios parciales por unidad sin confundirlos con aceptación final. Conservar máximo de ocho intentos y demás presupuesto original de la misión futura, salvo nueva decisión humana. No construir el observador mediante el agente de desarrollo.
- S7 (G. Checkpoint R5): Preservar observer-model.ts como candidato no aprobado con procedencia y SHA-256. Verificar sanitización, rutas, ausencia de secretos y compatibilidad con el contrato. Preparar mecanismo para que una futura misión autorizada pueda reutilizarlo como entrada no confiable. No aplicar automáticamente al repositorio. No reactivar la autorización R5.
- S8 (H. Verificación offline): Reproducir: 1. Error truncado sin recuperación. 2. Truncamiento seguido de progreso parcial. 3. Recuperación verificada por criterio correspondiente. 4. Progreso seguido de rechazo presupuestario. 5. Cierre anticipado del cliente con uso y herramienta observados. 6. Campo de caché ausente frente a cero. 7. Contexto técnicamente disponible pero económicamente inadmisible. 8. Reducción que permite una solicitud posterior dentro del presupuesto. 9. Reducción que perdería instrucciones obligatorias y debe rechazarse. 10. Transición con checkpoint y recuperación verificada. 11. Ausencia de alternativa segura y detención controlada. Realizar ensayo integral con Pi real, Docker y proveedor simulado. Ejecutar pruebas focalizadas, suite completa y cinco gates.
- S9 (I. Entrega): Separar commits de: Recuperación causal y telemetría; Administrador de contexto y continuidad; Planificación y documentación. Informar qué acciones están realmente implementadas, cuáles permanecen propuestas y qué limitaciones impone Pi. Preparar una prueba pequeña e independiente de continuidad económica, inactiva, con presupuesto reducido y autorización humana futura. No ejecutarla. No preparar sucesivos probes innecesarios: una prueba deberá cubrir preservación de progreso, decisión económica y continuación verificable. Mantener diseño visual aprobado. Registrar Engram e idu_decide. No ejecutar R6. No realizar inferencia experimental. No crear autorización real. No aumentar presupuesto. No modificar main/configuración global. No auto-apply ni auto-merge. No utilizar Astra ni Claude. Mantener service_window_unpinned y sin atribución 1214.

## Tasks

- T1 — Explore existing recovery/telemetry/context/plan-economics/Pi hooks/R5 preserved artifacts; create task document and mirror. Route: inline/read-only inspection. Status: done — Engram #8453, idu_decide #1366, task mirror `odd/poda-r5-causal-recovery-context-admin-v1/tasks`.
- T2 — Implement append-only causal error/recovery ledger reusing summarizePodaRequestTerminations/evaluateAttempt, integrate into mission runtime results/journal/operator report, and add R5 fixture tests. Route: inline. Status: done — commit `402d7cd8ccddaa75c96608fe7fc73fc54a3b620d`, `src/poda/p07-5-causal-recovery-ledger.ts`, `test/poda-p07-5-causal-recovery.test.ts`.
- T3 — Fix early client-close classification with observed usage + complete tool execution, cache absent-vs-zero semantics, preserve reconciled accounting/admission evidence, tests. Route: inline. Status: done — commit `402d7cd8ccddaa75c96608fe7fc73fc54a3b620d`, telemetry/broker tests scenarios 5-6.
- T4 — Implement operational Cerebelo context admin v1 and controller-owned selective continuity checkpoints (Engram boundary/local fallback), economic admission planning reproducing R5 request 7, Pi hook inspection limitation, and tests for scenarios 7–11. Route: inline. Status: done — commit `608b2f7ec5a57ef4f186baf0e690c579da85f108`, `src/poda/p07-5-context-administration.ts`, `test/poda-p07-5-context-administration.test.ts`.
- T5 — Replan future observer work units by responsibility/verifiable fragment with partial criteria within 8 attempts/budget; implement tests; preserve visual spec and no dev-agent UI build. Route: inline. Status: done (commit 3) — 7 fragments, partial criteria, `test/poda-p07-5-planning-and-checkpoint.test.ts`.
- T6 — Preserve R5 observer-model.ts checkpoint provenance/sanitization/SHA and untrusted-reuse mechanism without apply or R5 reactivation. Route: inline. Status: done (commit 3) — checkpoint at `C:\Users\elmas\poda-runs\p07-5\selfdev-observer\r5-candidate-checkpoint`, source SHA `633e1833caf833d0c994246e49cd6f132f234d73006fe3b5fad3c8c6da2f55fc`, artifact SHA `2e6d7c29c1fc674ddd2feefe22520d305adf2fc117b05333738af8cdf58bc038`, compile check pass.
- T7 — Prepare single inactive small independent economic-continuity test with reduced budget and future human authorization; no execution. Route: inline. Status: done (commit 3) — `prepare-continuity-probe`, `run-economic-continuity-offline.mjs`, no real provider execution, no real authorization.
- T8 — Offline integral rehearsal with real Pi + Docker + simulated provider covering progress preservation/economic decision/verifiable continuation; focused tests, full suite, five gates; separated commits; docs/Engram/idu_decide; final report. Route: inline. Status: done — focused 23/23 pass; full isolated suite 1073 tests/1068 pass/5 skipped/0 fail; five gates exit 0; observer and economic-continuity offline rehearsals PASS.

## Log

- L1 (user request): exact prompt preserved in this log.
- L2 (diagnosis context): Engram #8453 and idu_decide #1366 read; R5 runId `poda-first-selfdev-observer-20261215-05` FAILED at request 7 budget admission rejection (new-token ceiling: 80000 - 32905 - 52209 - 128 = -5242), req6 client_close classification artifact with observed usage and complete tool edit, req4 truncated write partially recovered by req5/req6, candidate observer-model.ts unapproved 132 lines/5357 B sha256 633e1833...; Pi context observed 11757/128000 (threshold 111616, reserve 16384, keepRecent 20000), native compaction events available; no budget/cached-future discount. Base HEAD e909928 clean.
- L3 (implementation commits 1-2): causal recovery ledger + telemetry commit `402d7cd8ccddaa75c96608fe7fc73fc54a3b620d`; context admin v1 + continuity commit `608b2f7ec5a57ef4f186baf0e690c579da85f108` (includes Docker inspect maxOut fix for fresh-session handoff container inspect). Focused tests scenarios 1-9/11 passing.
- L4 (planning/checkpoint/probe): observer mission replanned to 7 responsibility fragments with partial criteria inside 8 attempts; R5 candidate checkpoint prepared at `C:\Users\elmas\poda-runs\p07-5\selfdev-observer\r5-candidate-checkpoint` (untrusted, not applied, no R5 reactivation, compile check passed); inactive `prepare-continuity-probe` added; `docs/poda/p07-5-causal-recovery-and-continuity.md` added; focused planning/checkpoint/live-readiness/context/causal tests 23/23 passing.
- L5 (offline verification): economic-continuity offline rehearsal PASS (19 checks: prepare inactive, reduce_context after continue_session, fresh session, checkpoint/handoff mandatory instructions, partial criteria separated, recovery_verified, zero real provider calls, cleanup, no real authorization, no repo mutation); observer offline rehearsal PASS (15 checks); focused tests 23/23 pass; full isolated suite 1073 tests / 1068 pass / 5 skipped / 0 fail; five repository gates exit 0; R5 candidate checkpoint compile-check pass; no R6/real authorization/budget increase/global config/apply/merge.
- L6 (Probe 001 failure and Probe 002 redesign): Probe 001 failed as experimental design failure before PART_A (request 1 usage 1462, request 2 body 13422/input ceiling 13486 rejected, formula -76; controller never reached boundary; transition not tested). Preserved intact at `poda-runs/p07-5/economic-continuity-probe/preserved-probe-001-20261216` (54 files/598623 B, manifest sha `f2691bc191819213a496fbf7459b794f38570eedb32281306d82f6e098f5498c`, allCopiesMatch true). Probe 002 design: unit 1 writes PART_A immediately with only write/edit tools and no large fixture read; neutral assignment context retained in unit 1 prompt induces boundary pressure at dispatch; same budget unchanged; new mission id `poda-economic-continuity-probe-002-d0`, RunId `poda-economic-continuity-probe-20261216-02`, authRef `PODA-ECONOMIC-CONTINUITY-PROBE-002`, approval phrase `APPROVE-ECONOMIC-CONTINUITY-PROBE-002-BUDGET`; behavioral acceptance and evidence evaluator export PASS/FAIL summaries; exact Probe 001 failure reproduction script added.

### L1 verbatim prompt

# PODA — Recuperación causal y administración adaptativa de contexto v1

HEAD base: e909928a8a4a65918b503e214b9ce02e73bfc69c.

Diagnóstico independiente R5:
Engram #8453.
idu_decide #1366.

El operador autoriza implementación y verificaciones offline de las mejoras siguientes. No autoriza inferencia experimental ni R6 todavía.

## PRINCIPIO

No aumentar recursos indiscriminadamente.

El objetivo es maximizar trabajo correctamente terminado dentro de los recursos autorizados, preservando el trabajo útil, la seguridad y la evidencia.

Reutilizar componentes existentes. No crear otro sistema de memoria ni otro compactador general.

## A. Recuperación causal

Implementar un registro de errores y recuperación solo-anexo, reutilizando summarizePodaRequestTerminations y evaluateAttempt.

Distinguir:

- Error observado.
- Error pendiente.
- Recuperación parcial.
- Recuperación verificada.
- Condición terminal.

Conservar todos los eventos históricos.

No considerar un error recuperado solamente porque ocurrió otra solicitud exitosa.

Vincular recuperación a la unidad de trabajo, operaciones mutantes, contenido modificado y evidencia independiente correspondiente.

Separar motivo terminal inmediato, causas contribuyentes y defectos históricos.

En R5, el rechazo presupuestario de la solicitud 7 debe quedar como causa terminal inmediata; la solicitud 4 truncada permanece como antecedente con recuperación parcial, no como causa terminal única.

Conservar fail-closed, controles de autorización y ausencia de reintentos indiscriminados.

## B. Telemetría

Corregir la clasificación de cierre anticipado del cliente cuando existe uso observado y una herramienta completa ejecutada.

Distinguir cierre del transporte, finalización de generación y resultado de herramienta.

No alterar la contabilidad reconciliada.

Distinguir cache=0 observado de campo ausente o desconocido.

Conservar evidencia de clamp de salida, tamaño de entrada, reservas y motivo exacto de admisión.

## C. Administrador modular de contexto v1

Implementar una primera versión operacional del contrato existente del Cerebelo.

Reutilizar:

- p07-5-context-compaction-contract.ts.
- derivePodaContextUsageObservation.
- Capacidades nativas de Pi.
- plan-economics.ts.
- routing-advisor.
- Checkpoints y adaptadores Engram existentes, donde corresponda.

Evaluar antes de cada solicitud o despacho:

- Contexto activo observado.
- Ventana configurada y verificada.
- Tamaño de solicitud previsto.
- Presupuesto restante.
- Reservas pendientes.
- Salida mínima necesaria para la siguiente unidad.
- Costo potencial de pérdida de caché.
- Información indispensable para continuar.
- Riesgo y costo de reconstruir contexto.

Distinguir compactación técnica de compactación económica.

No imponer porcentajes universales.

Si la siguiente solicitud no es admisible, no repetirla sin cambios.

Evaluar reducción selectiva, compactación nativa o cierre controlado de unidad con checkpoint para una eventual transición de sesión.

Para actuar dentro de un proceso Pi, inspeccionar primero los hooks nativos disponibles. Si no existe un punto de intervención seguro, cerrar el despacho y entregar al controlador; no inventar control que el harness no ofrece.

Todas las adaptaciones deben quedar dentro del contrato autorizado y sus identidades vinculadas. Si requieren otra autorización, detenerse y solicitarla.

## D. Memoria y continuidad

Antes de descartar contexto, preservar selectivamente:

- Objetivo vigente.
- Trabajo completado y pendiente.
- Estado de archivos y hashes.
- Decisiones verificadas.
- Defectos pendientes.
- Restricciones obligatorias.
- Referencias a evidencia.
- Procedencia y ámbito de memoria.

El controlador conserva autoridad de escritura.

Reutilizar Engram y checkpoints existentes.

No copiar indiscriminadamente conversaciones ni razonamiento privado.

No montar el Engram real en workers ni cruzar ámbitos.

Si la recuperación de Engram no está disponible bajo las condiciones de una misión, usar el checkpoint local autorizado y declarar la limitación.

Verificar que el contexto reducido conserva los requisitos necesarios para continuar.

## E. Admisión económica

Mantener la protección precautoria del broker.

No introducir bytes/4 como garantía.

No descontar caché futura no garantizada.

No ampliar presupuesto ni autorizar sobrepasos.

Usar el diagnóstico R5 para reproducir la solicitud 7:

80000 - 32905 - 52209 - 128 = -5242.

Demostrar offline que el Cerebelo identifica la inviabilidad antes del envío real y selecciona una alternativa autorizada o se detiene.

Investigar disponibilidad de un tokenizador verificable, pero no convertirlo en requisito de esta implementación ni utilizar una cota no validada.

## F. Planificación incremental

Replanificar por responsabilidad y fragmento verificable, no exclusivamente por archivo.

Separar helpers, buildObserverView, applyJournalEvent, render, HTML, index y tests según dependencias y presupuesto.

Permitir write inicial pequeño y edit incremental.

Evitar escrituras monolíticas.

Verificar criterios parciales por unidad sin confundirlos con aceptación final.

Conservar máximo de ocho intentos y demás presupuesto original de la misión futura, salvo nueva decisión humana.

No construir el observador mediante el agente de desarrollo.

## G. Checkpoint R5

Preservar observer-model.ts como candidato no aprobado con procedencia y SHA-256.

Verificar sanitización, rutas, ausencia de secretos y compatibilidad con el contrato.

Preparar mecanismo para que una futura misión autorizada pueda reutilizarlo como entrada no confiable.

No aplicar automáticamente al repositorio.

No reactivar la autorización R5.

## H. Verificación offline

Reproducir:

1. Error truncado sin recuperación.
2. Truncamiento seguido de progreso parcial.
3. Recuperación verificada por criterio correspondiente.
4. Progreso seguido de rechazo presupuestario.
5. Cierre anticipado del cliente con uso y herramienta observados.
6. Campo de caché ausente frente a cero.
7. Contexto técnicamente disponible pero económicamente inadmisible.
8. Reducción que permite una solicitud posterior dentro del presupuesto.
9. Reducción que perdería instrucciones obligatorias y debe rechazarse.
10. Transición con checkpoint y recuperación verificada.
11. Ausencia de alternativa segura y detención controlada.

Realizar ensayo integral con Pi real, Docker y proveedor simulado.

Ejecutar pruebas focalizadas, suite completa y cinco gates.

## I. Entrega

Separar commits de:

- Recuperación causal y telemetría.
- Administrador de contexto y continuidad.
- Planificación y documentación.

Informar qué acciones están realmente implementadas, cuáles permanecen propuestas y qué limitaciones impone Pi.

Preparar una prueba pequeña e independiente de continuidad económica, inactiva, con presupuesto reducido y autorización humana futura.

No ejecutarla.

No preparar sucesivos probes innecesarios: una prueba deberá cubrir preservación de progreso, decisión económica y continuación verificable.

Mantener diseño visual aprobado.

Registrar Engram e idu_decide.

No ejecutar R6.
No realizar inferencia experimental.
No crear autorización real.
No aumentar presupuesto.
No modificar main/configuración global.
No auto-apply ni auto-merge.
No utilizar Astra ni Claude.

Mantener service_window_unpinned y sin atribución 1214.
