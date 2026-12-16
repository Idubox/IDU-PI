# ODD: PODA multi-provider survival and adaptive execution

Objective: PODA finishes verified work even when a provider slows down, fails or runs out of quota, and Cerebelo learns in shadow when it is worth intervening. Offline only.
Branch: `feat/issue-795-stock-capsule` (base of this feature: `aa8b337`). Delivery: `ask-on-risk`; no push, PR or merge without the operator.
Tests: `node node_modules/typescript/bin/tsc -p tsconfig.json`, `node --test dist/test/<file>.test.js`, full suite `env -u PSModulePath node scripts/run-tests-isolated.mjs`, five gates `scripts/check-*.mjs` and `install-protocol-skill.mjs --check`.

## Specs

`L1` (the request, verbatim, at the end of this file) is normative. Each `S#` points at its phase and adds the acceptance test of this repository. Where a summary and `L1` differ, `L1` wins.

- **S0. Rules for every task** (L1 "Filosofía y separación de autoridades", "Restricciones permanentes", "Forma de trabajo").
  - "No autoriza nuevas misiones experimentales LIVE, consumo experimental de proveedores, activaciones de presupuesto ni cambios globales."
  - "Evita construir motores paralelos cuando ya exista una capacidad reutilizable en IDU-PI, Pi, Engram o PODA."
  - Acceptance: no new code path can call a provider; every module is pure or writes only inside a directory passed by its caller; historic R3–R6 evidence and verdicts are untouched; provenance stays `service_window_unpinned`; no 1214 attribution.
- **S1. Consolidation** (L1 FASE 1). Depends on: nothing.
  - Acceptance: ten points confirmed with evidence; an independent review of `8c9e6b2..7ac4c42`; status matrix with the six labels "Implementado", "Verificado offline", "Verificado con proveedor real", "Experimental", "Propuesto", "Desconocido".
- **S2. Incremental observer** (L1 FASE 2). Depends on: S1.
  - "No implementes directamente el observador desde el agente de desarrollo externo."
  - "Utiliza estos valores exclusivamente para planificación y pruebas offline. No constituyen aprobación presupuestaria ni autorización LIVE."
  - Acceptance: first mission prepared with `activation: null`; checkpoint hashes checked; procedure reproducible; after a failed mission the plan must be recalculated before another one can be prepared.
- **S3. Adaptive context administration** (L1 FASE 3). Depends on: investigation T1.
  - Recommendations: `continue_session`, `reduce_context`, `compact`, `checkpoint_and_resume`, `recover_from_engram`, `adjust_effort_or_output`, `split_task`, `stop`.
  - "No establezcas un porcentaje universal de compactación."
  - Acceptance: advertised, configured, observed, active, economically admissible, cumulative budget, output limit, reasoning cost, reused cache, redundant and needed context are separate fields; unknown is `null`, never 0; one profile file per provider or harness; a resource increase is only ever a recommendation.
- **S4. Memory, checkpoint and continuity** (L1 FASE 4). Depends on: S3.
  - Acceptance: every checkpoint field of L1 exists and is validated; secrets, private reasoning and whole conversations are refused; a new session continues offline without repeating finished work and without losing a mandatory instruction; works without Engram and says so.
- **S5. Survival of provider failures** (L1 FASE 5). Depends on: S4, S6.
  - Four responsibilities: Provider Health, Quota Manager, Provider Router, Continuity Manager.
  - "Un rechazo 402 del propio broker por presupuesto no debe clasificarse como caída del proveedor ni justificar una migración que eluda el límite."
  - "La política actual de proveedor único permanece intacta para misiones ya preparadas y autorizaciones históricas."
  - Acceptance: requested and observed identity are separate; thresholds come from a profile; no migration without an explicit set of authorised destinations; an ambiguous side effect stops the migration; one cumulative ledger.
- **S6. Quotas and subscriptions** (L1 FASE 6). Depends on: investigation T1.
  - Example: "5-Hour Limit: 45% Resets in 4h 6m", "Weekly Limit: 21% Resets in 3d", "Monthly Limit: 57% Renews Dec 19, 10:29 AM".
  - "No asumir automáticamente que estos porcentajes significan consumo o disponibilidad. Verificar la semántica de cada fuente."
  - "No deducir que monthlyCredits equivale necesariamente al porcentaje de Monthly Limit."
  - Acceptance: a percentage without a verified meaning is unknown; all windows evaluated at once; quotas of different providers are never added.
- **S7. Cerebelo learning** (L1 FASE 7). Depends on: S3, S5, S6.
  - Acceptance: prediction, decision, alternatives, result, uncertainty and provenance per experience; descriptive, correlational and causal evidence separate; never promoted from one experience; no operational authority.
- **S8. Cockpit contract** (L1 FASE 8). Depends on: S3, S5, S6.
  - "Versiona estas ampliaciones para que no invaliden silenciosamente el contrato de la primera misión incremental del observador."
  - Acceptance: the v1 observer contract and its digest do not change; the extension has its own version; no interface is built.
- **S9. Offline validation** (L1 FASE 9). Depends on: S3–S8.
  - Acceptance: the 28 scenarios run from one command, deterministic, each with an expected outcome, compared with the single-provider strategy; the report says it is a simulation. "No presentar simulaciones como evidencia de rendimiento real."
- **S10. Audit and delivery** (L1 FASE 10 and "Entrega final"). Depends on: all.
  - Acceptance: independent audit of critical changes, full suite, five gates, report with the eleven requested sections.

## Tasks

| ID | Specs | Route | Status | Evidence |
|---|---|---|---|---|
| T0 | S0 | inline: this document and its mirror | done | mirror `odd/poda-multiprovider-survival/tasks` |
| T1 | S3–S7 | delegated, read-only: three maps of what already exists | done | runs `IDU-20261216141039-explore-1-gscs`, `IDU-20261216141034-explore-2-x9dt`, `IDU-20261216141035-explore-1-h11i` |
| T2 | S1 | delegated review (`audit-4`) and inline matrix | done | run `IDU-20261216141034-audit-4-93au`; `e0a1ae4`, `6c09060`; matrix in the report |
| T3 | S2 | inline: inactive first mission and operator procedure | done, inactive | `16322e5`; `run-observer-step.ps1`; `observer-step-01` |
| T4 | S6 | inline: quota windows and profiles | done | `7b387cf` |
| T5 | S3 | inline: context assessment, profiles and recommendations | done | `1ce0933` |
| T6 | S4 | inline: continuity checkpoint v2 and recovery | done | `40a8d4b`, `0f519ff` (real Pi and Docker) |
| T7 | S5 | inline: provider health and circuit states | done | `aed30af` |
| T8 | S5 | inline: provider router and multi-provider contract | done | `69918d2` |
| T9 | S5 | inline: continuity manager and safe migration | done, not connected to the runtime | `40a8d4b` |
| T10 | S7 | inline: shadow experience ledger | done | `8f20ee0` |
| T11 | S8 | inline: cockpit contract extension | done | `8f20ee0` |
| T12 | S9 | inline: 28 scenarios and comparison | done | `5986878` |
| T13 | S10 | delegated audit, inline corrections, final report | done | run `IDU-20261216145013-audit-4-8i3o`; rechecks `IDU-20261216151345-audit-4-h3tu`, `IDU-20261216152615-audit-4-27sh`; corrections `e592e06`, `4779276`, `cfde3cd`; suite 1208/1213, 0 fail |

High-risk items: T8 and T9 (guards and authorisation: item 2), T6 and T9 (persisted formats: item 1). They get the independent audit of T13.

## Log

### L1 (2026-12-16) Original request, verbatim

# PODA — Continuación supervisada, ejecución adaptativa y supervivencia multiproveedor

Continúa desde el estado real del proyecto PODA dentro de IDU-PI.

Mantén tu función de arquitecto, orquestador, investigador y supervisor.
Utiliza DeepSeek como ejecutor delegado principal mediante la integración
que ya comprobaste que funciona, cuando resulte conveniente.

Conserva para ti las decisiones arquitectónicas, económicas, de seguridad,
la revisión de cambios y la evaluación independiente de resultados.

Puedes delegar investigaciones, implementaciones acotadas, pruebas,
reproducciones y documentación. Evita gastar contexto en tareas que
puedan resolverse correctamente mediante delegación.

Trabaja por fases, con entregables verificables, commits independientes,
memoria persistente y recuperación ante compactaciones de tu propia sesión.

No necesitas detenerte después de cada fase para pedirme confirmación.
Continúa con todas las tareas autorizadas de desarrollo y validación offline
hasta completar la hoja de ruta o encontrar un bloqueo real.

Esta instrucción autoriza desarrollo, investigación y pruebas offline.
No autoriza nuevas misiones experimentales LIVE, consumo experimental
de proveedores, activaciones de presupuesto ni cambios globales.

---

# 0. Filosofía fundamental

PODA busca maximizar la cantidad de trabajo correctamente terminado y
verificado utilizando inteligentemente los recursos disponibles.

Debe aprender progresivamente:

- Cuándo intervenir.
- Cuándo no intervenir.
- Cuándo delegar.
- Cuándo continuar una sesión.
- Cuándo reducir contexto.
- Cuándo compactar.
- Cuándo recuperar conocimiento.
- Cuándo cambiar de proveedor.
- Cuándo cambiar de modelo.
- Cuándo esperar.
- Cuándo detenerse.

El sistema debe considerar el costo de cada decisión, incluyendo el costo
de intervención del propio sistema.

La optimización debe contemplar calidad, tiempo, tokens, cuota,
continuidad, seguridad y trabajo efectivamente completado.

Preserva la separación de responsabilidades existente:

- Controlador: autoridad operacional.
- Cerebelo: análisis, predicción y recomendaciones adaptativas.
- El Pellizco: verificación independiente y supervisión.
- Broker: admisión, transporte, límites y contabilidad.
- Engram: conocimiento y experiencias persistentes.
- Ejecutores: ejecución acotada de tareas.
- Observador: visibilidad operacional pasiva.

Evita construir motores paralelos cuando ya exista una capacidad
reutilizable en IDU-PI, Pi, Engram o PODA.

---

# FASE 1 — Consolidación del trabajo actual

Revisa el estado real del worktree, commits, documentación y pruebas
correspondientes a preventive pause and adaptive execution.

Referencia principal:

docs/poda/p07-5-preventive-pause-and-adaptive-execution.md

Confirma especialmente:

1. Pausa preventiva del broker antes del envío.
2. Recuperación efectiva del control por PODA.
3. Checkpoints verificables.
4. Reconocimiento de unidades previamente satisfechas.
5. Protección --no-extensions y --no-approve.
6. Identidad vinculada del ejecutor.
7. Corrección de pérdida de órdenes del broker, incluyendo cancel y revoke.
8. Ledger acumulativo entre misiones.
9. Preservación intacta de históricos R3–R6.
10. Independencia de El Pellizco.

Realiza una revisión diferencial focalizada sobre los cambios posteriores
a la última auditoría independiente, en particular la corrección de
órdenes del broker.

No reabras fases cerradas sin evidencia concreta.

Documenta limitaciones residuales y diferencia claramente:

- Implementado.
- Verificado offline.
- Verificado con proveedor real.
- Experimental.
- Propuesto.
- Desconocido.

---

# FASE 2 — Finalización incremental del observador

Conserva la estrategia propuesta de tres misiones pequeñas:

Misión 1:
- Construcción de la vista.
- Aplicación incremental de eventos.

Misión 2:
- Render de terminal.
- Render HTML.

Misión 3:
- Índice público.
- Pruebas.
- Aceptación protegida integral.

Preserva el checkpoint R6 como candidato de entrada no confiable.
Verifica sus hashes, procedencia y comportamiento antes de reutilizarlo.

El observador debe ser desarrollado por PODA durante sus futuras
misiones autorizadas. No implementes directamente el observador
desde el agente de desarrollo externo.

Mantén el diseño visual previamente acordado:

- Estética Gentle Shell oscura con detalles neón.
- Barra superior delgada.
- Distribución aproximada 70/30.
- Panel lateral desplegable.
- Conversación central.
- Pestañas compactas por agente y sesión.
- Herramientas y eventos colapsables.
- Mochilas y capacidades.
- Tokens, caché, cuotas y economía.
- Memoria y Engram.
- Decisiones del Cerebelo.
- Supervisión de El Pellizco.
- Cambios, artefactos y evidencias.
- Sin exposición de razonamiento privado.
- Observador pasivo, sin inferencia propia.
- Revisión visual humana independiente del veredicto funcional.

Presupuesto candidato por misión:

- 4 turnos.
- 4 procesos generativos como máximo.
- 200000 tokens gross.
- 60000 tokens new.
- $0 adicional.
- Mantener el resto de límites y reservas protegidos.

Presupuesto acumulativo candidato del proyecto:

Histórico R3–R6:
- 304040 gross.
- 103592 new.

Techo candidato incluyendo las tres misiones:
- 904040 gross.
- 283592 new.

Utiliza estos valores exclusivamente para planificación y pruebas offline.
No constituyen aprobación presupuestaria ni autorización LIVE.

Prepara la primera misión incremental inactiva y su procedimiento
operacional reproducible.

Si una misión futura fracasa, exige recalcular el plan desde la evidencia
y el checkpoint antes de autorizar otra.

Continúa con las fases siguientes mientras la ejecución real permanece
pendiente de mi autorización personal.

---

# FASE 3 — Administración adaptativa del contexto

El Cerebelo debe responder tres preguntas fundamentales:

1. ¿Cuánto contexto útil conserva actualmente el ejecutor?
2. ¿Cuánto contexto necesitará para completar la siguiente unidad?
3. ¿Cuánto costaría perder, compactar o reconstruir el contexto actual?

Desarrolla una arquitectura modular para esta capacidad.

Primero investiga qué capacidades existen realmente en Pi, IDU-PI,
Engram y los ejecutores disponibles.

Distingue siempre:

- Contexto anunciado.
- Contexto configurado.
- Contexto efectivamente observado.
- Contexto activo.
- Contexto económicamente admisible.
- Presupuesto acumulativo de misión.
- Límite de salida por solicitud.
- Costo de razonamiento.
- Contexto reutilizado mediante caché.
- Contexto redundante.
- Contexto necesario para la siguiente unidad.

No confundas tokens gross acumulados con contexto vivo.

El sistema debe poder recomendar modularmente:

- continue_session
- reduce_context
- compact
- checkpoint_and_resume
- recover_from_engram
- adjust_effort_or_output
- split_task
- stop

Investiga cuándo resulta conveniente utilizar compactación nativa
del ejecutor y cuándo conviene una sesión nueva con checkpoint.

No establezcas un porcentaje universal de compactación.

Un modelo con una ventana de 517k podría necesitar compactación
mucho antes por motivos económicos o de degradación de calidad.

Otro podría conservar eficientemente una sesión extensa.

Considera también el caso contrario: una asignación inicial demasiado
pequeña para la tarea.

El Cerebelo deberá poder recomendar una ampliación de recursos cuando
exista evidencia de que resulta conveniente, siempre dentro de la
autoridad y los límites previamente autorizados.

Si necesita superar esos límites, debe solicitar autorización.

No aumentar presupuestos automáticamente.

Diseña perfiles modulares por modelo, proveedor y harness,
evitando archivos monolíticos con valores universales.

---

# FASE 4 — Memoria, checkpoint y continuidad

Investiga la integración real con Engram antes de construir mecanismos
adicionales.

Diseña una estrategia de preservación selectiva previa a:

- Compactación.
- Cambio de sesión.
- Cambio de proveedor.
- Cambio de modelo.
- Caída del ejecutor.
- Interrupción del operador.
- Agotamiento próximo de presupuesto.

Un checkpoint debe poder conservar:

- Objetivo vigente.
- Restricciones obligatorias.
- Decisiones justificadas.
- Archivos modificados y hashes.
- Trabajo completado y verificado.
- Trabajo pendiente.
- Defectos conocidos.
- Herramientas y capacidades necesarias.
- Evidencia de progreso.
- Presupuesto utilizado y restante.
- Procedencia de la información.
- Identidad del ejecutor.
- Estado de operaciones incompletas.

Diferencia conocimiento permanente, memoria de misión, memoria temporal,
propuestas del worker y conclusiones verificadas.

No almacenar indiscriminadamente conversaciones completas,
razonamiento privado, secretos ni información irrelevante.

Conserva la separación física y lógica de memorias.

El controlador mantiene la autoridad de escritura.

Si Engram no está disponible, debe existir una recuperación local
autorizada mediante checkpoints, declarando explícitamente la limitación.

Prueba offline que una sesión nueva puede continuar correctamente sin
repetir trabajo ya terminado ni perder instrucciones obligatorias.

---

# FASE 5 — Supervivencia ante caídas y degradación de proveedores

Esta es una capacidad nueva que considero fundamental.

En mi utilización real he experimentado situaciones donde un proveedor
como OpenCode Go comienza a funcionar lentamente o presenta
interrupciones, y he tenido que continuar manualmente desde OpenDesign
utilizando un modelo equivalente.

Quiero que PODA pueda gestionar este problema de forma supervisada,
modular y eventualmente automática dentro de una política autorizada.

Investiga primero todo mecanismo existente de fallback, selección de
proveedores, flotas, circuit breakers y recuperación en IDU-PI.

Diseña cuatro responsabilidades independientes y reutilizables:

1. Provider Health.
2. Quota Manager.
3. Provider Router.
4. Continuity Manager.

No es obligatorio utilizar esos nombres si existen módulos equivalentes.

## 5.1 Salud del proveedor

Registrar por proveedor, cuenta, endpoint, modelo, esfuerzo y harness:

- Tiempo hasta el primer token.
- Tokens por segundo de generación.
- Latencia total.
- Tiempo sin actividad de streaming.
- Errores HTTP.
- Errores 429 y 503.
- Errores 502 y 504.
- Desconexiones y cierres inesperados.
- Timeouts.
- Respuestas incompletas.
- Cancelaciones.
- Frecuencia de fallos.
- Disponibilidad histórica.
- Progreso útil por unidad de tiempo.

Distinguir generación del modelo, tiempo de herramientas,
esperas del harness, congestión local y fallos del controlador.

No atribuir automáticamente una caída de rendimiento al proveedor.

Ejemplo de escenario:

Un proveedor normalmente produce 223 tokens/s.
Durante varias solicitudes comparables cae a 50 tokens/s o menos.

El sistema debería detectar una degradación sostenida de
aproximadamente el 77,6%, evaluar alternativas y decidir si conviene
continuar, esperar o migrar.

Estos valores son ejemplos experimentales.
No son umbrales universales ni definitivos.

Utiliza ventanas móviles, muestras mínimas, medianas o estadísticas
robustas, histéresis, antigüedad de información y períodos de recuperación.

Evita cambios constantes entre proveedores.

Investiga circuit breaker con estados equivalentes a:

- Healthy.
- Degraded.
- Unavailable.
- Cooling down.
- Half-open.
- Recovered.

Diferencia fallos transitorios, límites de velocidad, agotamiento de cuota,
credenciales inválidas, incompatibilidad de parámetros y problemas locales.

Respeta Retry-After cuando corresponda.
No implementar reintentos ilimitados ni ocultos.

Un rechazo 402 del propio broker por presupuesto no debe clasificarse
como caída del proveedor ni justificar una migración que eluda el límite.

## 5.2 Selección de alternativas

Ante una degradación confirmada, evaluar preferentemente:

1. Mismo modelo y revisión verificable en otro proveedor autorizado.
2. Mismo modelo nominal con identidad de revisión no verificable.
3. Modelo equivalente con capacidades adecuadas.
4. Otro modelo compatible con la tarea.
5. Esperar recuperación o renovación.
6. Detenerse y preservar el trabajo.

El orden es configurable según la misión.

Considerar:

- Compatibilidad de herramientas.
- Capacidad de contexto.
- Formato de llamadas a herramientas.
- Streaming.
- Razonamiento y esfuerzos disponibles.
- Calidad histórica para la clase de tarea.
- Costo económico.
- Cuota disponible.
- Privacidad y clase de datos.
- Costo de perder caché.
- Costo de reconstruir contexto.
- Tiempo restante.
- Riesgo de cambiar de modelo.

Una diferencia de razonamiento no debe impedir automáticamente
la continuidad si la tarea permite una alternativa compatible.

No asumir que dos proveedores que anuncian el mismo alias sirven
exactamente la misma revisión.

Mantener requestedIdentity y observedIdentity independientes.

## 5.3 Migración segura

Antes de cambiar de proveedor:

- Recuperar el control del ejecutor.
- Reconciliar la última solicitud.
- Comprobar herramientas ejecutadas y operaciones incompletas.
- Verificar archivos y progreso.
- Crear checkpoint.
- Seleccionar un destino autorizado.
- Validar presupuesto, privacidad y capacidades del destino.
- Crear una sesión compatible.
- Recuperar el trabajo pendiente.
- Verificar continuidad.

No repetir escrituras, operaciones externas ni herramientas con efectos
secundarios sin reconciliar previamente su resultado.

Si una operación tiene resultado desconocido, detener su repetición
hasta resolver la ambigüedad.

No transferir automáticamente credenciales, conversaciones privadas,
memorias de otros agentes o sesiones internas entre proveedores.

Cada proveedor mantiene su propia frontera de credenciales.

Todos los consumos deben permanecer en un ledger acumulativo,
incluidos los intentos fallidos y las migraciones.

La política actual de proveedor único permanece intacta para misiones
ya preparadas y autorizaciones históricas.

La futura modalidad multiproveedor necesita un contrato explícito que
autorice el conjunto de destinos, modelos, cuentas y límites.

---

# FASE 6 — Administración temporal de cuotas y suscripciones

El sistema debe comprender que dispongo de varios proveedores con
presupuestos y renovaciones diferentes.

Ejemplo real observado en CommandCode:

5-Hour Limit: 45%
Resets in 4h 6m

Weekly Limit: 21%
Resets in 3d

Monthly Limit: 57%
Renews Dec 19, 10:29 AM

No asumir automáticamente que estos porcentajes significan consumo
o disponibilidad. Verificar la semántica de cada fuente.

Diseñar perfiles de cuota modulares por proveedor y cuenta.

Debe poder representar:

- Ventanas móviles.
- Ventanas fijas.
- Límites por horas.
- Límites diarios.
- Límites semanales.
- Límites mensuales.
- Créditos incluidos.
- Créditos adicionales.
- Créditos acumulables.
- Créditos que caducan.
- Renovaciones.
- Reservas mínimas.
- Consumo externo a PODA.
- Información desconocida o desactualizada.

Las ventanas deben evaluarse simultáneamente.

El sistema debe estimar:

- Ritmo de consumo actual.
- Ritmo histórico.
- Tiempo probable hasta el agotamiento.
- Cuota que conviene preservar.
- Próxima renovación.
- Capacidad económica disponible para la siguiente tarea.
- Riesgo de comprometer trabajo futuro.

El Cerebelo deberá evaluar situaciones como:

- Proveedor rápido con cuota próxima a agotarse.
- Proveedor lento con cuota abundante.
- Proveedor cuya suscripción se renueva pronto.
- Proveedor de alta capacidad que conviene reservar.
- Proveedor económico adecuado para tareas simples.
- Proveedor sin información fiable de cuotas.
- Consumo producido simultáneamente fuera de PODA.

En igualdad de condiciones puede convenir priorizar recursos incluidos
que caducarán pronto.

No generar trabajo innecesario para consumir cuotas.
No considerar las suscripciones como recursos infinitos.
No asumir que cuotas de proveedores diferentes son directamente sumables.

Distinguir siempre:

- Gasto adicional real.
- Costo API equivalente.
- Créditos incluidos.
- Porcentaje consumido.
- Tokens observados.
- Reservas conservadoras.
- Consumo atribuible.
- Consumo externo o no atribuido.

Mantener el límite de $0 adicional y las reservas existentes,
salvo autorización humana independiente.

Investiga si la integración actual de CommandCode contempla realmente
la ventana mensual y cómo se relaciona con monthlyCredits.

No deducir que monthlyCredits equivale necesariamente al porcentaje
de Monthly Limit.

---

# FASE 7 — Aprendizaje del Cerebelo

Diseña la estructura para que el Cerebelo pueda aprender a partir
de experiencias verificadas.

Ejemplos:

- Qué proveedor funciona mejor en determinados horarios.
- Qué modelo resuelve mejor una clase de tarea.
- Cuándo una migración resulta beneficiosa.
- Cuándo cambiar de proveedor desperdicia caché.
- Cuándo una compactación fue prematura.
- Cuándo la intervención del Cerebelo empeoró el resultado.
- Cuándo esperar fue mejor que migrar.
- Cuándo un modelo económico requirió demasiadas correcciones.
- Cuándo un modelo más costoso terminó siendo más económico.

Registrar predicción, decisión, alternativas, resultado observado,
incertidumbre y procedencia.

Separar correlación, evidencia descriptiva y evidencia causal.

No promover automáticamente políticas a partir de una experiencia
aislada ni atribuir causalidad a service_window_unpinned.

Implementar inicialmente en modo observación/shadow cuando corresponda.

Las políticas aprendidas no adquieren autoridad operacional
sin revisión y autorización independientes.

---

# FASE 8 — Integración futura con PODA Cockpit

Incorporar al contrato visual las capacidades nuevas sin construir
externamente la interfaz reservada a PODA.

El observador deberá poder mostrar:

- Proveedor actual por agente.
- Modelo solicitado y observado.
- Esfuerzo solicitado y observable.
- Velocidad actual e histórica.
- Latencia.
- Salud del proveedor.
- Límites y renovaciones por ventana.
- Presupuesto disponible.
- Proyección de agotamiento.
- Contexto activo y contexto económicamente admisible.
- Próxima decisión del Cerebelo.
- Checkpoints y compactaciones.
- Migraciones entre proveedores.
- Motivos de selección.
- Costo de migración.
- Trabajo recuperado.
- Alertas y alternativas.

Mantener la interfaz compacta y utilizable por una persona.

Los detalles técnicos deben ser desplegables.

El operador debe entender rápidamente qué ocurre, qué decidió PODA,
por qué lo decidió y cuánto presupuesto queda.

Versiona estas ampliaciones para que no invaliden silenciosamente
el contrato de la primera misión incremental del observador.

---

# FASE 9 — Validación experimental offline obligatoria

Construye escenarios reproducibles con proveedores simulados y,
cuando sea viable, Pi real y Docker real.

Cubrir al menos:

1. Proveedor saludable.
2. Caída sostenida de 223 a 50 tokens/s.
3. Respuesta lenta aislada sin migración innecesaria.
4. Errores 429 repetidos.
5. Errores 503 repetidos.
6. Desconexión durante streaming.
7. Caída después de ejecutar una herramienta.
8. Proveedor alternativo con el mismo modelo.
9. Proveedor alternativo con modelo diferente.
10. Esfuerzo de razonamiento incompatible.
11. Pérdida de caché durante migración.
12. Todos los proveedores indisponibles.
13. Recuperación del proveedor original.
14. Oscilación entre proveedores.
15. Agotamiento de ventana de cinco horas.
16. Reserva semanal insuficiente.
17. Renovación mensual próxima.
18. Consumo externo concurrente.
19. Cuota desconocida o stale.
20. Proveedor no autorizado.
21. Destino incompatible con la clasificación de datos.
22. Rechazo presupuestario interno sin migración.
23. Checkpoint corrupto.
24. Operación con efectos secundarios y resultado ambiguo.
25. Recuperación de sesión sin Engram disponible.
26. Compactación prematura y pérdida de información.
27. Contexto técnicamente disponible pero económicamente inadmisible.
28. Agotamiento simultáneo de presupuesto y tiempo.

Compáralos con la estrategia actual de proveedor único.

Medir:

- Trabajo verificado terminado.
- Tokens gross y new.
- Progreso por unidad.
- Tiempo total.
- Cantidad de migraciones.
- Intervenciones necesarias.
- Costo de reconstrucción.
- Correcciones.
- Duplicaciones evitadas.
- Violaciones.
- Calidad final independiente.

No presentar simulaciones como evidencia de rendimiento real.

---

# FASE 10 — Auditoría y entrega

Al cerrar cada fase:

- Ejecutar pruebas focalizadas.
- Verificar regresiones.
- Ejecutar los gates correspondientes.
- Realizar commit independiente cuando corresponda.
- Actualizar documentación.
- Registrar decisiones y hallazgos en Engram e idu_decide.
- Mantener una matriz de implementación, evidencia y pendientes.

Ejecuta la suite completa aislada al finalizar bloques relevantes
y antes de la entrega final.

Realiza revisión independiente de los cambios críticos de seguridad,
autorizaciones, presupuesto y selección de proveedores utilizando
los mecanismos de delegación disponibles y autorizados.

No considerar que una implementación está validada únicamente
porque su propio autor afirma que funciona.

---

# Restricciones permanentes

- Trabajar en el worktree actual de feat/issue-795-stock-capsule.
- No modificar main.
- No modificar configuración global.
- No realizar push, merge ni auto-apply.
- No alterar históricos ni sus veredictos.
- No recuperar ni exponer credenciales.
- No realizar experimentos LIVE.
- No ejecutar R7 ni nuevas probes reales.
- No activar presupuestos.
- No aumentar límites autorizados.
- No habilitar aprendizaje autónomo con autoridad de ejecución.
- No implementar externamente el observador reservado a PODA.
- No atribuir revisiones 1214 sin evidencia verificable.
- Mantener service_window_unpinned cuando corresponda.
- Preservar aislamiento Docker y controles de El Pellizco.

Las delegaciones de desarrollo mediante los mecanismos existentes
que ya estamos utilizando quedan permitidas dentro de su configuración
y límites actuales. No confundas esas delegaciones con experimentos
LIVE de PODA.

---

# Forma de trabajo y autonomía

Gestiona esta hoja de ruta por partes.

Primero crea o actualiza un documento maestro de tareas con fases,
dependencias, criterios de aceptación, estado y evidencia.

Si descubres que una fase requiere investigación adicional,
realízala antes de tomar decisiones irreversibles.

Si una capacidad ya existe, reutilízala.

Si una funcionalidad resulta demasiado grande, divídela en módulos
y entrega avances verificables.

Si una sesión se compacta, recupera el documento maestro y la memoria
necesaria para continuar sin perder el objetivo.

Si un delegado falla, conserva su trabajo, verifica su progreso y
decide si corresponde reasignar la tarea.

No esperes mi respuesta entre fases ordinarias.

Detente únicamente ante:

- Necesidad de autorización humana real.
- Riesgo económico fuera de los límites.
- Decisión arquitectónica irreversible.
- Bloqueo técnico que no puedas resolver de forma autorizada.
- Conflicto de seguridad que requiera intervención humana.

En esos casos continúa con las demás tareas independientes que todavía
puedas realizar.

Al finalizar entrega:

1. Resumen ejecutivo.
2. Arquitectura resultante.
3. Commits realizados.
4. Matriz de capacidades implementadas.
5. Resultados de pruebas y auditorías.
6. Evidencia experimental offline.
7. Limitaciones y riesgos residuales.
8. Estado exacto del observador.
9. Estado de cada proveedor y capacidades verificadas.
10. Próximas pruebas reales recomendadas, preparadas pero inactivas.
11. Decisiones que requieren exclusivamente mi intervención.

El objetivo es que, al regresar, pueda revisar el trabajo completo
y decidir qué experimentos reales autorizamos a continuación.

Comienza ahora y avanza por fases.

### L2 (2026-12-16) Audit and corrections

- `audit-4` reported eleven confirmed and seven plausible findings. Corrected in one batch, nine tests red first: failures before the request left counted against the provider; the migration step did not check the number of migrations, the money or the owner of the ledger; an unknown data class or time could open a destination; a capsule could carry a rendered text that its fields did not explain; figures that are not finite; a revision observed for another model; the simulator did not charge HTTP errors and could hide a repeated write.
- Not changed: a write whose file still has its earlier hash did not happen, so it may run again (C5). An exhausted quota without a reset date stays closed until a new reading (P2). `minSecondsBetweenMigrations` applies while the current destination answers; `maxMigrations` always (P1). A mission container reaches no external service, so its capsule has no external operation (P5). The order of quota windows is part of the profile type (P7).
- Found by charging errors as the broker does: one failed request costs its whole reservation, about four times its real context. Two or three errors can spend the new-token budget of a small mission.
