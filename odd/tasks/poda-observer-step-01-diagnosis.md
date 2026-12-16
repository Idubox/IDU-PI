# PODA observer step 01: diagnosis, focused corrections and the next inactive attempt

Branch `feat/issue-795-stock-capsule`, base `7a93d33`. Delivery strategy: `ask-on-risk`, nothing is pushed.
Runner: `pnpm build` then `node --test dist/test/<file>.test.js`; full suite `pnpm test`.
Preserved run: `observer-step-01-preserved` (manifest sha256 `0f14eadb…f4337`). Checkpoint: `observer-step-01-run-checkpoint` (`53b1cb80…6db`).

## Specs

- **S1 Preservation.** "Preserva íntegramente el intento, manifiestos SHA-256, ledger, checkpoint, journal, telemetría, sesiones, accounting y diff." "Utiliza el mecanismo oficial de recuperación de misiones fallidas." "No modificar históricos."
- **S2 Causal diagnosis** from raw evidence, with every item of section 2 of L1. "Clasifica qué información es observada, inferida o desconocida." "No atribuir el fallo al modelo sin evidencia."
- **S3 Preventive threshold.** "No implementar simplemente un incremento arbitrario a 64 KB." "Separar el límite duro autorizado de la recomendación preventiva adaptativa." A change that affects identity or authorization "debe quedar versionado y requerir una nueva autorización antes de LIVE".
- **S4 Learning inside the mission.** Before a new session, evaluate real changes in information, reads, restrictions, budget, strategy, expected size and the chance of a useful action. "Evitar repetir una estrategia que previsiblemente volverá a producir la misma pausa." Recover acquired information with "procedencia, hashes y permisos". "No eliminar las relecturas necesarias para verificar que el estado del workspace sigue vigente." "Las lecturas redundantes no deben convertirse en una forma de fingir progreso."
- **S5 El Pellizco.** Represent six scopes: process success, integrity and isolation, partial technical verification, unit, mission, full acceptance of the observer. "Impedir que una unidad incumplida se registre como éxito funcional o experiencia positiva del Cerebelo." "Conservar la independencia de El Pellizco y sus criterios protegidos."
- **S6 Offline validation.** Replay the real trajectory under A (current), B (adaptive threshold), C (selective recovery), D (combination), plus independent scenarios, and show the nine points of section 6 of L1. Focused tests, Docker, full suite, five gates, independent differential review.
- **S7 Next attempt, inactive.** Same mission 1, new RunId and authorization reference, 4 turns / 200,000 gross / 60,000 new / $0, ceiling 904,040 gross / 283,592 new, same project ledger. "presentar alternativas de redistribución sin aprobar aumentos automáticamente". "No implementar directamente las funciones del observador."
- **S8 Limits.** "Sin LIVE, sin consultas externas de cuotas, sin credenciales, sin modificaciones globales, main, auto-apply ni merge."

## Tasks

- [x] T1 (S1) Preserve the run and create the official checkpoint. Inline.
- [x] T2 (S4, S5) Verification scopes, unit-aware functional success and Cerebelo experience. Inline. Commits fa77040.
- [x] T3 (S3, S4) Working context per unit, adaptive watermark with an authorized maximum. Inline. Commits d7b9911, fa77040.
- [x] T4 (S4) Selective recovery, strategy check before a fresh session, informative progress. Inline. Commits d7b9911, fa77040.
- [x] T5 (S6) Offline comparison A/B/C/D and independent scenarios. Inline. Commits d7b9911, fa77040.
- [x] T6 (S7) Capacity report with redistribution alternatives. Inline. Commits 28349c1.
- [x] T7 (S2) Causal report. Inline. Commits f2ea786.
- [x] T8 (S6) Full suite, Docker, five gates, independent review with `audit-5`. Review delegated (persisted contracts change, high-risk item 3).
- [ ] T9 (S7) Inactive preparation and rehearsal at the final HEAD, outside the repository.

## Log

### L1 - Original request, verbatim (2026-12-16)

La primera misión incremental del observador terminó en FAILED.

RunId:
poda-observer-step-20261216-01

Directorio:
C:\Users\elmas\poda-runs\p07-5\selfdev-observer\observer-step-01-run

Realiza diagnóstico causal, correcciones focalizadas y preparación
del siguiente intento inactivo.

Mantén el esquema actual de delegación con DeepSeek cuando sea
conveniente y conserva la revisión independiente.

No ejecutar nuevas misiones LIVE ni consultar cuotas reales.

# 1. Preservación

Preserva íntegramente el intento, manifiestos SHA-256, ledger,
checkpoint, journal, telemetría, sesiones, accounting y diff.

Verifica autorización consumida, limpieza, aislamiento y
contabilidad económica acumulativa.

Utiliza el mecanismo oficial de recuperación de misiones fallidas.

No modificar históricos.

# 2. Diagnóstico causal

El registro muestra:

- 2 turnos de 4.
- 4 solicitudes reales.
- 2 pausas preventivas.
- 15513 gross de 200000.
- 12697 new de 60000.
- 0 archivos modificados.
- 0 violaciones.
- preventive_pause_no_progress.

Primer turno:
bodyBytes=33453.
bodyWatermarkBytes=32768.
budgetAdmissible=true.

Segundo turno:
bodyBytes=39413.
bodyWatermarkBytes=32768.
budgetAdmissible=true.

Ambos turnos realizaron cuatro lecturas por la misma
secuencia de archivos, sin llegar a escribir código.

Investiga desde la evidencia cruda:

- Rangos exactos de cada lectura.
- Bytes y tokens incorporados por lectura.
- Lecturas redundantes y necesarias.
- Tamaño del prompt.
- Instrucciones obligatorias.
- Información añadida por el checkpoint.
- Historial y contexto de cada sesión.
- Margen de salida realmente admisible.
- Presupuesto restante en cada solicitud.
- Motivos por los que la sesión fresca terminó generando
  una solicitud mayor que la anterior.
- Las solicitudes HTTP 200 clasificadas como cancelled
  y su reconciliación de usage.

Clasifica qué información es observada, inferida o desconocida.

No atribuir el fallo al modelo sin evidencia.

# 3. Evaluación del umbral preventivo

El umbral de 32768 bytes proviene de la trayectoria R6.

Investiga si se está utilizando como límite universal cuando
debería constituir un parámetro adaptativo.

En el primer turno se superó por solo 685 bytes y el propio
broker indicó que el presupuesto era admisible.

Evalúa alternativas:

- Umbral adaptativo dentro de límites autorizados.
- Admisión basada en salida útil disponible.
- Margen económico para terminar la unidad.
- Tamaño mínimo necesario del contexto de trabajo.
- Presupuesto estimado de las unidades pendientes.
- Progreso y riesgo de continuar.
- Costo de reconstruir una sesión.
- Reducción selectiva de lecturas.
- Fragmentación adicional únicamente cuando esté justificada.

No implementar simplemente un incremento arbitrario a 64 KB.

Separar el límite duro autorizado de la recomendación
preventiva adaptativa.

Cualquier cambio de política que afecte la identidad o
autorización debe quedar versionado y requerir una nueva
autorización antes de LIVE.

# 4. Aprendizaje durante la propia misión

Este caso demuestra una necesidad fundamental de PODA.

Cuando una estrategia provoca una pausa, el siguiente
intento debe considerar la experiencia inmediatamente anterior.

Antes de abrir una nueva sesión, evaluar si existen cambios
reales en:

- Información que recibirá.
- Lecturas necesarias.
- Restricciones.
- Presupuesto.
- Estrategia.
- Tamaño esperado de la siguiente solicitud.
- Probabilidad de alcanzar una acción útil.

Evitar repetir una estrategia que previsiblemente volverá
a producir la misma pausa.

Investiga cómo recuperar selectivamente información ya
adquirida por la sesión anterior mediante un checkpoint
del controlador con procedencia, hashes y permisos.

No eliminar las relecturas necesarias para verificar que
el estado del workspace sigue vigente.

Distinguir progreso funcional de progreso informativo.

Una lectura puede aportar conocimiento útil aunque todavía
no haya modificado archivos. Las lecturas redundantes no
deben convertirse en una forma de fingir progreso.

Reutilizar las capacidades existentes del Cerebelo,
administración de contexto y continuidad.

# 5. Verificación de El Pellizco

Investiga la coexistencia de:

verificationPassed=true
independent_verdict_pass
functionalSuccess=true

con:

missing export buildObserverView
missing export applyJournalEvent
partial criteria passed=false
changedFiles=[]
mission status=failed

Determina exactamente qué estaba verificando cada componente.

Si son verificaciones legítimas de alcance diferente,
representarlas explícitamente.

Distinguir:

- Éxito del proceso.
- Integridad y aislamiento.
- Verificación técnica parcial.
- Cumplimiento de la unidad.
- Cumplimiento de la misión.
- Aceptación integral del observador.

Impedir que una unidad incumplida se registre como éxito
funcional o experiencia positiva del Cerebelo.

Conservar la independencia de El Pellizco y sus criterios
protegidos.

# 6. Validación experimental offline

Reproducir este intento con su trayectoria real preservada.

Comparar:

A. Política vigente.
B. Umbral adaptativo.
C. Recuperación selectiva de contexto.
D. Combinación de mecanismos justificados.

Añadir escenarios independientes para evitar sobreajustar
el sistema a este único fracaso.

Demostrar:

- Que se conserva la protección económica.
- Que los límites duros siguen vigentes.
- Que una primera pausa modifica la estrategia posterior.
- Que no se repiten lecturas innecesarias.
- Que una sesión fresca tiene una ventaja verificable.
- Que las unidades incumplidas no generan éxitos falsos.
- Que existe una oportunidad real de ejecutar write/edit.
- Que se mantiene la detención ante estancamiento verdadero.
- Que los resultados simulados no se presentan como
  garantía de éxito con DeepSeek real.

Ejecutar pruebas focalizadas, Docker, suite completa,
cinco gates y revisión diferencial independiente.

# 7. Preparación siguiente intento

Si las correcciones quedan verificadas, preparar la misma
misión 1 con nuevo RunId y referencia de autorización.

Mantener el presupuesto individual y el techo acumulativo
actuales.

No reiniciar el ledger del proyecto.

Verificar capacidad restante después de contabilizar el
intento fallido y reservar explícitamente el trabajo futuro.

Si el presupuesto acumulativo ya no alcanza para las tres
misiones previstas, presentar alternativas de redistribución
sin aprobar aumentos automáticamente.

Conservar el diseño visual y el alcance del observador.

No implementar directamente las funciones del observador.

Entregar informe causal, evidencia, commits, métricas,
limitaciones y procedimiento personal definitivo.

Registrar la experiencia en Engram e idu_decide.

Sin LIVE, sin consultas externas de cuotas, sin credenciales,
sin modificaciones globales, main, auto-apply ni merge.

### L2 - Independent review, first round (2026-12-16)

`audit-5` (run IDU-20261216204235-audit-5-gv6n) passed the capacity report and raised seven findings. Each one was checked in
the code before acting:

| # | Finding | Result |
|---|---|---|
| 1 | A unit without a behaviour check hid the pending ones | Fixed for mixed missions. No observer unit was affected. With no check at all the verifier stays the only judge |
| 2 | Render, HTML and tests did not list all their rules, and the prompt forbade reading more | Fixed |
| 3 | The size prediction used raw bytes | Fixed, it uses the size inside the JSON body |
| 4 | The full mission keeps v1; helpers and index keep the baseline | Intended. Now stated in the report |
| 5 | A range after the end of the file returned its last line | Fixed |
| 6 | Reads before an edit counted for the later version | Fixed |
| 7 | The report mixed simulation and Docker evidence | Fixed |

### L3 - Checks of the first round

Full suite: 1250 tests, 1244 pass, 5 skipped, 1 failed (`poda-p03-1-offline`, `Get-FileHash` missing because the shell inherits
`PSModulePath` from PowerShell 7). The same file passes 10 of 10 without that variable. Five gates: exit 0.
After the corrections: Docker missions 13 of 13, focused tests 49 of 49.

### L4 - Recheck (2026-12-16)

`audit-5` (run IDU-20261216210226-audit-5-cu68, limited to the seven findings): five fixed, finding 4 acceptable as documented,
and finding 6 only in part. A read before an edit that changes the length of the file was counted with the final length. It was
reproduced with a failing test (90 invented lines) and fixed; the figure is informative and never decides anything.
Full suite at 02f8579, without the inherited `PSModulePath`: 1254 tests, 1249 pass, 5 skipped, 0 fail.

### L5 - Where T9 leaves its evidence

The preparation must use the final commit, so its files stay outside the repository, in
`poda-runs/p07-5/selfdev-observer/observer-step-02-handoff`.
