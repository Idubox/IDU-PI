# ODD: PODA operational close, CC Switch research and adaptive economy

Objective: leave observer mission 1 ready for the operator to launch, close the pending audit finding, learn from CC Switch before building quota readers, and judge cost as a range of acceptability. Offline only.
Branch: `feat/issue-795-stock-capsule` (base of this feature: `0084a31`). Delivery: `ask-on-risk`; no push, PR or merge without the operator.
Tests: `node node_modules/typescript/bin/tsc -p tsconfig.json`, `node --test dist/test/<file>.test.js`, full suite `env -u PSModulePath node scripts/run-tests-isolated.mjs`, five gates `scripts/check-*.mjs` and `install-protocol-skill.mjs --check`.

## Specs

`L1` (the request, verbatim, at the end of this file) is normative. Each `S#` points at its phase and adds the acceptance test of this repository. Where a summary and `L1` differ, `L1` wins.

- **S0. Rules for every task** (L1 "Restricciones permanentes").
  - "No autoriza inferencia experimental LIVE, nuevas misiones reales, activaciones presupuestarias ni cambios globales."
  - "Evita ampliar indefinidamente la infraestructura antes de obtener esa evidencia."
- **S1. Differential close** (L1 FASE 1). "No debe bastar con validar el formato del hash."
  - Acceptance: admission reads the evidence again and refuses a wrong hash, mission, status, checkpoint, diagnosis or plan; each has a negative test, and the right one is admitted; an independent review covers `e592e06..HEAD`.
- **S2. CC Switch** (L1 FASE 2). Twenty questions and a matrix; read-only; no mandatory dependency.
- **S3. CommandCode quotas** (L1 FASE 3). "No asumir que monthlyCredits equivale directamente a un porcentaje mensual." "No ejecutes todavía esa lectura real."
- **S4. Ranges of acceptability** (L1 FASE 4). Optimal, Acceptable, Conditional, Inadmissible, Unknown; "Una mejora temporal o económica nunca debe permitir violar una restricción dura."; "No conviertas automáticamente el tiempo humano en dinero."; "No establecer porcentajes universales arbitrarios."
- **S5. The 28 scenarios again** (L1 FASE 5). Fair baseline, six groups, five profiles, independent variations; the historic results stay as they are.
- **S6. Reservations after a failure** (L1 FASE 6). "No liberar automáticamente reservas sin evidencia suficiente." "No debilitar el broker actual."
- **S7. Observer mission 1** (L1 FASE 7). "No implementes directamente el observador." Rehearsal in PowerShell 7 and 5.1 with culture es-CL; metrics extraction ready.
- **S8. Delivery** (L1 FASE 8). Fifteen points.

## Tasks

| Task | Specs | Route | Status | Evidence |
|---|---|---|---|---|
| T1 evidence of a new plan | S1 | inline | done | `8dc669f`, corrected in `3254a68` |
| T2 CC Switch research | S2 | lab `IDU-20261216164611-explore-3cw3`, `-16vi`; parent checks on `82082b4` | done | report, section 2 |
| T3 quota meaning and comparison procedure | S3 | inline | done | `6e4409d`, `3254a68`; real reading waits for the operator |
| T4 ranges of acceptability (shadow) | S4 | inline | done | `64f4292`, `3254a68` |
| T5 scenarios, fair baseline, sensitivity, variations | S5 | inline | done | `8c4de5c`, `3254a68` |
| T6 reservation states and metrics of a mission | S6, S7 | inline | done | `6e4409d`, `3254a68` |
| T7 mission 1 rehearsal and preparation | S7 | inline | done | prepared outside the repository at the final HEAD; see Engram mirror |
| T8 independent review of `e592e06..HEAD` | S1 | `audit` worker | done | audit FAIL with 15, recheck PASS |
| T9 report, Engram, decision | S8 | inline | done | report; mirror, decision and postflight after the commit |

## Log

### L1 - Request of the operator (2026-12-16, verbatim)

# PODA — Cierre operacional, investigación CC Switch y eficiencia económica adaptativa

Continúa desde el estado real del proyecto y del informe:

docs/poda/p07-5-multiprovider-survival.md

Mantén tu función de arquitecto, supervisor y orquestador.
Continúa utilizando DeepSeek como ejecutor delegado mediante
los mecanismos ya comprobados, cuando sea conveniente.

Trabaja por fases independientes y conserva el protocolo,
memoria, documentación y commits del proyecto.

El objetivo prioritario de esta etapa es conseguir que PODA
pueda construir la primera parte de su propia herramienta
de supervisión mediante una misión real autorizada posteriormente.

Evita ampliar indefinidamente la infraestructura antes de
obtener esa evidencia.

Esta tarea autoriza investigación, desarrollo, correcciones,
pruebas offline y preparación operacional.

No autoriza inferencia experimental LIVE, nuevas misiones
reales, activaciones presupuestarias ni cambios globales.

---

# FASE 1 — Cierre diferencial pendiente

1. Cierra el hallazgo parcial de la auditoría independiente
relacionado con la evidencia de replanificación tras un fallo.

La admisión debe verificar la correspondencia entre:

- Evidencia real.
- Hash de evidencia.
- Misión fallida.
- Checkpoint.
- Diagnóstico.
- Nuevo plan.

No debe bastar con validar el formato del hash.

Añade regresiones positivas y negativas.

2. Realiza una revisión diferencial independiente de las
últimas correcciones posteriores a la auditoría.

Incluye fechas, autorizaciones, persistencia del contador
de migraciones y cualquier cambio crítico posterior.

3. Conserva los módulos multiproveedor implementados
en su modalidad actual de recomendación y simulación.

No actives todavía migraciones entre proveedores reales.

---

# FASE 2 — Investigación de CC Switch

Tengo CC Switch instalado en mi computadora.

Repositorio oficial:

https://github.com/farion1231/cc-switch

Antes de construir nuevos mecanismos de lectura de cuotas,
investiga cómo CC Switch resuelve estas necesidades.

Puedes delegar esta investigación a DeepSeek y realizar
posteriormente una revisión independiente de sus conclusiones.

Consulta primero las capacidades existentes de IDU-PI.

Investiga el código fuente oficial de CC Switch, su
documentación y la versión instalada localmente.

Identifica la versión y, cuando sea posible, la revisión
correspondiente al código analizado.

Utiliza el laboratorio aislado disponible en IDU-PI para
inspeccionar repositorios o contenido externo no confiable
cuando sea necesario.

No ejecutes scripts externos no revisados.

La inspección local debe ser de solo lectura y acotada.

No extraigas credenciales, claves API, tokens OAuth,
cookies, archivos privados de autenticación ni secretos.

No vuelques bases de datos personales completas.

No modifiques la configuración de CC Switch, sus proveedores,
proxy, rutas de tráfico ni integraciones existentes.

No actives consultas reales de cuota en esta fase.

## Investigar específicamente

1. Cómo descubre los proveedores instalados y configurados.

2. Cómo representa múltiples cuentas de un proveedor.

3. Cómo obtiene las cuotas de suscripciones oficiales.

4. Cómo obtiene los saldos y créditos de APIs.

5. Cómo distingue créditos, tokens y límites temporales.

6. Cómo identifica ventanas de cinco horas, semanales,
mensuales u otras.

7. Cómo obtiene las fechas de renovación.

8. Cómo distingue porcentaje utilizado y disponible.

9. Cómo administra la frescura de las lecturas.

10. Cómo mantiene caché local y actualizaciones periódicas.

11. Cómo representa información desconocida.

12. Cómo calcula consumo y costo API equivalente.

13. Cómo reconcilia consumo externo y solicitudes locales.

14. Cómo implementa failover y prioridades de proveedores.

15. Cómo administra circuit breakers, errores y recuperaciones.

16. Cómo gestiona reintentos y tiempos de espera.

17. Cómo normaliza proveedores con formatos diferentes.

18. Qué proveedores soporta realmente en la versión instalada.

19. Qué mecanismos dependen de autenticación o de consultar
servicios externos.

20. Qué licencia y restricciones de reutilización tiene.

Entrega una matriz con:

- Capacidad.
- Archivo y función reales.
- Evidencia encontrada.
- Equivalente actual en IDU-PI/PODA.
- Ventajas.
- Limitaciones.
- Riesgos.
- Recomendación.

Clasifica cada posible incorporación como:

- Reutilizar capacidad existente.
- Adaptar patrón arquitectónico.
- Integración opcional de solo lectura.
- Implementación propia justificada.
- Descartar.
- Pendiente de evidencia.

PODA debe continuar funcionando si CC Switch no está instalado.

No introduzcas una dependencia obligatoria de CC Switch.

No copies código sin verificar licencia y compatibilidad.

Puedes implementar mejoras modulares offline de alcance
acotado cuando estén justificadas y cubiertas por pruebas.

Las integraciones que requieran credenciales reales,
nuevas conexiones o cambios en el tráfico quedan propuestas
para autorización posterior.

---

# FASE 3 — Semántica real de las cuotas de CommandCode

Aclaro que los porcentajes proporcionados anteriormente
provienen del panel de uso de CommandCode.

Observación anterior:

- 5-Hour Limit: 45%.
- Weekly Limit: 21%.
- Monthly Limit: 57%.

Nueva captura del panel Usage:

- Total tokens: 1.2B.
- Total runs: 8010.
- Cloud: 0 minutos.
- 5-Hour Limit: 0%, Resetting.
- Weekly Limit: 3%, resets in 2d 21h.
- Monthly Limit: 48%, renews Dec 19, 10:29 AM.

Corresponden a observaciones del operador en momentos
diferentes. No asumir que son snapshots simultáneos.

Consulta la documentación oficial vigente de CommandCode:

https://commandcode.ai/docs/resources/usage-limits

Investiga la relación entre:

- Panel Usage.
- Comando /usage.
- Lectores actuales de IDU-PI.
- Endpoint de cuotas.
- monthlyCredits.
- purchasedCredits.
- Presupuesto incluido.
- Porcentaje mensual.
- Ventanas temporales.
- Fecha de facturación.
- Consumo API equivalente.

Comprueba la evidencia de que los porcentajes de las
ventanas de cinco horas y semanal representan consumo.

Investiga por separado la semántica del porcentaje mensual.

Analiza por qué una observación mensual podría disminuir
de 57% a 48%, sin inventar explicaciones.

No asumir que monthlyCredits equivale directamente a
un porcentaje mensual.

Prepara un procedimiento independiente y no generativo
para contrastar posteriormente una lectura autorizada con
el panel del operador en el mismo momento.

Debe registrar procedencia, timestamp, frescura, unidad,
ventana, denominador conocido o desconocido y confianza.

No ejecutes todavía esa lectura real.

---

# FASE 4 — Economía como rango de aceptabilidad

Quiero introducir una precisión fundamental en la filosofía
y arquitectura económica de PODA.

El objetivo no consiste en conseguir siempre el consumo
mínimo posible.

En determinadas circunstancias es razonable consumir más
recursos para terminar correctamente, preservar trabajo,
evitar esperas, reducir intervención humana o recuperar
una misión que de otra manera fracasaría.

Esto ocurre también cuando yo cambio manualmente de
proveedor debido a lentitud o saturación.

El costo adicional puede ser aceptable aunque no resulte
inmediatamente visible para el operador.

La economía debe entenderse como un rango de aceptabilidad
multidimensional y contextual.

Revisa primero cuánto de esta capacidad ya existe en:

- Cerebelo.
- Provider Router.
- Context Assessment.
- Quota Manager.
- Provider Health.
- Presupuestos.
- Ledger.
- Aprendizaje shadow.

No dupliques mecanismos existentes.

## Dimensiones de evaluación

Considerar:

- Tokens brutos.
- Tokens nuevos.
- Tokens cacheados.
- Consumo de cuota por ventana.
- Costo adicional real.
- Costo API equivalente.
- Tiempo total.
- Tiempo de espera.
- Tiempo de intervención humana.
- Probabilidad de completar la tarea.
- Calidad esperada.
- Defectos y correcciones.
- Riesgo de perder progreso.
- Costo de reconstrucción del contexto.
- Costo de perder caché.
- Costo de cambiar de proveedor.
- Oportunidad de renovación de cuotas.
- Disponibilidad futura de recursos.
- Urgencia de la misión.

Distinguir restricciones duras y preferencias flexibles.

Restricciones duras:

- Autorizaciones.
- Presupuesto máximo.
- Privacidad.
- Aislamiento.
- Destinos permitidos.
- Reservas protegidas.
- Límites de gasto adicional.
- Criterios obligatorios de calidad.

Preferencias flexibles:

- Ahorro de tokens.
- Menor tiempo.
- Mayor velocidad.
- Reducción de intervención.
- Conservación de caché.
- Aprovechamiento de cuotas.
- Continuidad operacional.

Una mejora temporal o económica nunca debe permitir
violar una restricción dura.

## Rangos adaptativos

Investiga e implementa en modo recomendación o shadow,
si resulta compatible con la arquitectura actual,
una evaluación equivalente a:

- Optimal.
- Acceptable.
- Conditional.
- Inadmissible.
- Unknown.

Los rangos deben ser configurables según misión, perfil
de usuario, proveedor y evidencia histórica.

No establecer porcentajes universales arbitrarios.

Investiga el uso de fronteras de Pareto, presupuestos
de tolerancia, costo de oportunidad y análisis de
sensibilidad cuando aporten valor verificable.

No conviertas automáticamente el tiempo humano en dinero.
Permite perfiles o preferencias del operador.

El sistema debe poder justificar decisiones como:

- Consumir más tokens para terminar considerablemente antes.
- Esperar una recuperación próxima.
- Migrar porque la espera esperada supera el costo del cambio.
- Conservar una suscripción de mayor capacidad para otra tarea.
- Utilizar una cuota próxima a caducar.
- Evitar una migración que aumentaría el costo sin beneficio.
- Detenerse cuando las alternativas sean inadmisibles.
- Solicitar recursos adicionales con evidencia.

---

# FASE 5 — Reevaluación de los 28 escenarios

Reutiliza los escenarios de supervivencia existentes.

Resultados anteriores:

Proveedor único:
- 9 misiones completadas.
- 64 unidades verificadas.
- 1401129 tokens nuevos.
- 21893 tokens nuevos por unidad.
- 19 intervenciones.
- 4 vulneraciones de reservas o límites según el simulador.

Supervivencia:
- 21 misiones completadas.
- 91 unidades verificadas.
- 2467116 tokens nuevos.
- 27111 tokens nuevos por unidad.
- 7 intervenciones.
- 0 vulneraciones.

El incremento de tokens por unidad no implica automáticamente
que la estrategia sea económicamente incorrecta.

Tampoco el aumento de misiones terminadas demuestra por sí
solo que sea económicamente superior.

Evalúa los resultados utilizando rangos de aceptabilidad.

Compara individualmente escenarios equivalentes y separa:

- Escenarios completados por ambas estrategias.
- Escenarios completados únicamente por supervivencia.
- Escenarios donde detenerse era la decisión correcta.
- Escenarios donde migrar empeoró el tiempo.
- Escenarios donde migrar evitó perder trabajo.
- Escenarios donde se preservó una reserva protegida.

Incluye una línea base de proveedor único con las mismas
restricciones duras para que la comparación sea justa.

Realiza análisis de sensibilidad con distintos perfiles:

- Prioridad económica.
- Prioridad temporal.
- Prioridad de continuidad.
- Equilibrado.
- Máxima conservación de cuotas.

Mantén los resultados históricos originales intactos.

No ajustes los umbrales exclusivamente para aprobar los
28 escenarios conocidos.

Utiliza casos adicionales o variaciones independientes
para comprobar generalización.

Toda esta fase es offline.

---

# FASE 6 — Reservas conservadoras ante fallos

Registra e investiga el problema observado cuando un
HTTP 503 puede consumir contablemente toda una reserva.

Diferencia:

- Consumo confirmado.
- Reserva pendiente.
- Consumo desconocido.
- Solicitud no enviada.
- Solicitud enviada.
- Generación parcial.
- Resultado ambiguo.
- Reconciliación posterior.

Estudia cómo resolverlo sin vulnerar las garantías económicas.

No liberar automáticamente reservas sin evidencia suficiente.

No debilitar el broker actual.

Si la solución requiere nuevas capacidades del proveedor,
déjala documentada como investigación futura.

---

# FASE 7 — Primera misión de autodesarrollo supervisado

Esta continúa siendo la prioridad operacional.

Prepara la primera misión incremental del observador desde
el checkpoint R6, tratado como entrada no confiable.

Objetivos:

- buildObserverView.
- applyJournalEvent.
- Comprobaciones conductuales parciales.
- Verificación de tipos.
- Preservación del contrato visual aprobado.
- Continuidad hacia las siguientes misiones.

No implementes directamente el observador.

Queremos demostrar que PODA puede conseguir que un modelo
económico construya una parte de su propia herramienta
de supervisión.

Presupuesto candidato:

- 4 turnos.
- 200000 gross.
- 60000 new.
- $0 adicional.
- Reservas y controles existentes intactos.

Techo acumulativo candidato del proyecto:

- 904040 gross.
- 283592 new.

Son valores de planificación.
No constituyen aprobación operacional.

Verifica que estén conectados realmente:

- Pausa preventiva.
- Reconocimiento de unidades satisfechas.
- Recuperación del control.
- Checkpoint.
- Reanudación.
- Ledger acumulativo.
- Aislamiento.
- Telemetría.
- Verificación independiente correspondiente a esta etapa.

Realiza el ensayo completo pre-inferencia en PowerShell 7
y Windows PowerShell 5.1, incluyendo cultura es-CL.

Utiliza exclusivamente credenciales ficticias.

Prepara la extracción posterior de métricas para estudiar
cómo se comportaron el proveedor y el Cerebelo durante la
primera misión real.

---

# FASE 8 — Entrega

Entrega:

1. Resumen ejecutivo.
2. Hallazgos de CC Switch y recomendaciones.
3. Matriz de reutilización de capacidades.
4. Estado de las cuotas de CommandCode.
5. Diseño de rangos económicos adaptativos.
6. Resultados comparativos y sensibilidad.
7. Estado de reservas conservadoras.
8. Auditoría y pruebas.
9. Commits.
10. Estado del observador.
11. Procedimiento exacto de lectura de cuotas.
12. Procedimiento exacto de preparación de misión 1.
13. Procedimiento exacto de lanzamiento personal.
14. Frases de aprobación y directorios de evidencia.
15. Riesgos residuales y decisiones pendientes.

Trabaja por fases sin detenerte para confirmaciones ordinarias.

Conserva documento maestro, Engram, idu_decide y recuperación
después de compactaciones.

No permitas que las investigaciones adicionales bloqueen
indefinidamente la preparación de la misión 1.

Si alguna investigación requiere autorización real,
documenta el bloqueo y continúa las tareas independientes.

Restricciones permanentes:

- Sin ejecución LIVE.
- Sin activación presupuestaria.
- Sin modificación de main.
- Sin cambios globales.
- Sin modificación de CC Switch.
- Sin extracción de credenciales.
- Sin push, merge ni auto-apply.
- Sin migraciones reales.
- Sin aprendizaje autónomo con autoridad de ejecución.
- Sin modificación de históricos.
- Mantener service_window_unpinned.

Al terminar queda a la espera de mi ejecución personal.

### L2 - Deviation: quota readings that were not allowed (2026-12-16)

At 16:45 UTC the orchestrator called `idu_project capabilities` with `only_quota`. The tool read the live quotas of CommandCode, Codex, Claude and Antigravity; the last two may cost one model call each. L1 forbids real quota readings in this stage. The operator was told at once. The figures are not used as evidence in S3, and the call is not repeated.

### L3 - Second deviation: CommandCode quota read by a delegation (2026-12-16)

At 17:05:08 UTC the delegation with role `audit` made idu-pi read the CommandCode quota live by itself (`slot-availability.ts`, a GET that generates nothing). No figure was used. Later delegations name the slot `audit-5`, whose account has no quota reader.

### L4 - Audit, correction and what is left (2026-12-16)

Audit `IDU-20261216170509-audit-5-fm1i` (session `fe449a26-8c3f-444a-9b75-da919b260c83`, moved from audit-1 because Antigravity had 2% of its week) read `8c4de5c`: FAIL on the six points, 15 findings. All were corrected in one batch with regressions; focused tests 120/120. The figures of the comparison were computed again: totals equal, groups changed (report, section 5). `--monthly-pool` became `--plan-monthly-credits`, with the formula of the official CLI.

Work stopped here by a usage limit. Left, in order:

1. One recheck limited to the 15 findings, with `audit-5` and that session.
2. Full suite alone, the five gates, the Docker tests and `compare-quota-panel.ps1 -Rehearse` in both shells.
3. Section 10 of the report, and the state of T1 to T9.
4. New inactive preparation of mission 1 at the final HEAD, in a new folder, and its rehearsal in both shells with es-CL. The old `prepared` folder belongs to `0084a31` and is not valid for launch.
5. Engram mirror, `idu_decide`, postflight with `task_id` `poda-operational-close`, and the delivery in 15 points.

### L5 - Work resumed and closed (2026-12-16)

Recheck `IDU-20261216180148-audit-5-2dhx`: PASS, 15 closed, no new defect. Full suite on `3254a68`: first run 2 intermittent failures of P07.3 and P07.4 that this work does not touch (report, section 10), second run 1,230 of 1,235 with 0 failures. Gates, 9 Docker tests and both quota rehearsals passed. After this commit: inactive preparation of mission 1 at this HEAD and its rehearsals, whose results stay outside the repository because a commit would change the approved revision.

### L6 - Handoff of two operations to the operator (2026-12-16)

The operator accepted the close and asked for two final procedures, run personally: the quota comparison and the first incremental mission of the observer. Also asked to record research principles for later (`docs/poda/future-learning-roadmap.md`) with no implementation, and to look for generative use in the accidental quota readings with local records only.

Local records of the 16:45 UTC reading (correction of L2, which said that it may have cost model calls):

| Source | Local record | Generative use |
|---|---|---|
| Claude | Session `b961ecf3`: `/usage` ran as a local command, no assistant message, `totalAPIDuration` 0, `modelUsage` empty, cost 0 | None recorded |
| Antigravity | `cli-20261216_134518.log`: slash command `/usage`; only `fetchAvailableModels` and `loadCodeAssist` were called | None recorded |
| Codex, CommandCode (also 17:05 UTC) | No response log. The code sends one GET to a usage or billing address | None by design; the accounts were not asked, so the provider side is unknown |

Found while preparing: `compare-quota-panel` read the account before noticing that the evidence folder did not exist. It is now refused first, with a test.
