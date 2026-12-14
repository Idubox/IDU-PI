# PODA P05.3 — conditional cross-executor pilot
Branch: feat/issue-795-stock-capsule at e71402d. Local independent commit, ask-on-risk; npm test + five repository gates.
Forecast: ~350 authored lines. Inline: one interdependent pilot, no concurrent model work or MCP activation.

## Specs
S1. “Corregir la atribución histórica de P043A-REAL-RUN-01 frente a P043A1-CC-LIVE-01, contrastando evidencia original.” “Verificar que el corpus operativo incorpore nuevas experiencias verificadas sin depender exclusivamente de un inventario estático.” “Diferenciar elegibilidad causal de demostración efectiva de causalidad.”
S2. “Ambos turnos deben ingresar exclusivamente mediante la misma conversación de cabina Pi.” New synthetic D0, independent hidden checks, Pi 1.10.0 CommandCode DeepSeek V4.1 Flash then isolated Codex GPT-6.3-Astra Medium Fast; seven-category artifact, separate sessions, shadow only.
S3. “Máximo dos procesos generativos de worker y cero inferencias propias de la cabina.” 400k gross/80k new/150s per turn, 800k/160k/300s total, native activity limits, 5/2 pp per provider, 20/25% reserves, $0 extra. “Sin fallback, reintentos ni ampliaciones automáticas.” “No ejecutar si existen incompatibilidades, incertidumbre económica incompatible con el presupuesto o violaciones de seguridad.”
S4. “Realizar build, regresiones pertinentes, suite completa, cinco gates, preflight, commit independiente, ejecución condicionada y postflight.” Separate development, verification, experimental and uncertain consumption. Sanitized report, transcript, telemetry, verifier, handoff, accounting and decisions. “No ejecutar todavía P06.”

## Tasks
- T1 S1 inline verified — old timeout assertion failed; corrected attribution and dynamic recovery passed 2/2.
- T2 S2-S3 inline live blocked — isolated fixture and negative controls only; no worker launched.
- T3 S4 inline checked — build, 909 pass / 0 fail / 5 skipped, five gates, docs/poda/p05-3.md. Live proof unavailable.

## Log
L1. “Continuar directamente desde el último punto completado. No reiniciar el proyecto ni repetir investigaciones anteriores.” Full operator message: “Continuidad de PODA — P05.3”, 2026-12-14, sections 1–12.
L2. OpenCode Medium replaces the earlier development preference, never the worker. Main and its modified pnpm-lock.yaml are out of scope. P05.2-R already passed, IDU #1311.
L3. 2026-12-14: the live bundle registers only Pi. With a stub transport the audited host allowed CommandCode billing but denied Codex GET /backend-api/wham/usage. No network exceptions or direct worker execution.
L4. Fixture initially missing (TS2307), then positive/negative checks passed. The first suite failed on P03.1.1 Get-FileHash lookup, reproduced via Node spawning Windows PowerShell. Process-only PSModulePath correction restored Microsoft.PowerShell.Utility; full isolated runner passed 914 total including 5 skips. RDD off. No account or global configuration changes.
