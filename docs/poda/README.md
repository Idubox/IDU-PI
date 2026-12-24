# Índice de la documentación de PODA

Para usar PODA en un proyecto: `guia-de-uso.md`. Para seguir su desarrollo: `cierre-795.md` (dónde estamos) y `pending-work.md` (qué falta).

## Estado actual

| Documento | Qué responde |
| --- | --- |
| [guia-de-uso.md](guia-de-uso.md) | Empezar en un proyecto, editar agentes, cambiar de orquestador, retomar, quitar Gentle AI y Engram |
| [cierre-795.md](cierre-795.md) | Issue #795 punto por punto, pruebas, costos, plan de pruebas reales y veredicto |
| [pending-work.md](pending-work.md) | Lo que queda por hacer |
| [comparator.md](comparator.md) | ¿Directo, delegar o abstenerse? Cómo se usa el comparador, qué dice y qué aísla cada CLI |
| [continuity.md](continuity.md) | Seguir un trabajo cambiando de CLI: qué se recuerda, prueba real y límites |
| [adaptive-learning.md](adaptive-learning.md) | Aprendizaje entre agentes, auditores y condiciones para activarlo |
| [p08-terminal.md](p08-terminal.md) | La terminal: qué hace y cómo |

## Tiempo y costo

| Documento | Qué responde |
| --- | --- |
| [turn-analysis-2026-12-24.md](turn-analysis-2026-12-24.md) | El turno de 11.137 s: costo por agente, tiempos, lo evitable |
| [turn-time-2026-12.md](turn-time-2026-12.md) | En qué se va el tiempo de un turno, en 24 turnos |
| [context-compactions.md](context-compactions.md) | Qué cuesta compactar y cómo recuperar tras un cierre |
| [spend-telemetry.md](spend-telemetry.md) | Quién trabajó, con qué cuenta y cuánto costó |
| [performance-2026-12.md](performance-2026-12.md) | Rendimiento de la terminal |

## Funcionamiento y seguridad

| Documento | Qué responde |
| --- | --- |
| [live-messages.md](live-messages.md) | Mensajes del usuario mientras trabaja |
| [process-ownership.md](process-ownership.md) | Qué procesos puede cerrar PODA |
| [instructions-map.md](instructions-map.md) | Qué instrucciones recibe cada uno |
| [compact-edits-and-audit-evidence.md](compact-edits-and-audit-evidence.md) | Respuestas cortas al editar y qué recibe un auditor |
| [temp-folders.md](temp-folders.md) | Carpetas temporales y su limpieza |
| [known-test-failures.md](known-test-failures.md) | Fallos de pruebas conocidos |

## Investigación y futuro

| Documento | Qué responde |
| --- | --- |
| [competition-design.md](competition-design.md) | Competencia con Gentle AI: diseño, sin ejecutar |
| [external-references.md](external-references.md) | Borg, Dracula y Batatui: investigación cerrada |
| [future-learning-roadmap.md](future-learning-roadmap.md) | Autonomía progresiva |

## Historia: pilotos y misiones

No describen el estado actual; explican de dónde sale.

- **P05 y P06**: [p05-3](p05-3.md), [bloqueos](p05-3-blockers-resolved.md), [preparación P06](p06-prep.md), [P06-A](p06-a-runbook.md),
  [P06-B](p06-b-runbook.md), [Claude](p06-claude-runbook.md) y su [informe](p06-claude-c2c4c5-report.md)
- **P07, preparación**: [diseño](p07-prep.md), [P07-A](p07-a-readiness.md), [guía](p07-a-runbook.md), [preparación real](p07-a-live-readiness.md) y su
  [guía](p07-a-live-runbook.md), [skill](p07-a-skill-audit.md), [identidad del modelo](p07-model-identity-report.md), [consolidación](p07-3-consolidation.md)
- **P07.4**: [Docker](p07-4-docker-isolation.md), [transporte](p07-4-inference-transport.md), [memoria](p07-4-memory-pellizco-v01.md)
- **P07.5, operación**: [operación](p07-5-operational.md), [cierre](p07-5-operational-close.md), [activación](p07-5-activation-readiness.md),
  [bloqueos B1–B6](p07-5-b1-b6-closure.md), [admisión del broker](p07-5-broker-admission-calibration.md), [continuidad](p07-5-causal-recovery-and-continuity.md),
  [contexto](p07-5-context-compaction-engram.md), [varios proveedores](p07-5-multiprovider-survival.md),
  [pausa preventiva](p07-5-preventive-pause-and-adaptive-execution.md), [razonamiento](p07-5-reasoning-and-telemetry.md) y su [prueba](p07-5-reasoning-probe.md)
- **P07.5, diagnósticos**: [LIVE 001](p07-5-live-001-diagnosis.md), [LIVE 002](p07-5-live-002-transport-diagnosis.md), [LIVE 003](p07-5-live-003-diagnosis.md),
  [sondas](p07-5-probe-001-diagnosis-and-probe-002.md)
- **P07.5, observador**: [H01–H13](p07-5-observer-audit-h01-h13-closure.md), [bloqueos](p07-5-observer-blocker-closure.md),
  [paso 01](p07-5-observer-step-01-diagnosis.md), [R5](p07-5-r5-observer-preparation.md), [R6](p07-5-r6-observer-preparation.md)
- **Decisiones**: [reintentos](p07-6-retry-decider.md), [contrato de misión](poda-mission-contract.md), [El Pellizco](pellizco-supervision.md)
