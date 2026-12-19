# PODA v0.1 — Cierre de bloqueos B1–B5 para la primera misión de autodesarrollo

Estado: **bloqueos B1–B5 cerrados en código, pruebas y aceptación offline; misión del observador NO ejecutada y propuesta de presupuesto NO activada**. Informe diferencial preparado para revisión independiente de Astra Medium.

- Implementación: commit `33a0ec2535c3648438f22c511fa1b327559f50fd` (`fix(poda): close observer mission blockers B1-B5 (#795)`), sobre `29966c5cc718c29dce3d96d8dda6778804e89986`.
- Informe: este documento (commit de documentación posterior).
- Sin inferencia real, sin LIVE 005, sin auto-apply, sin merge, sin autonomía, sin modificar `main` ni configuración global. LIVE 001–004 intactos. `service_window_unpinned`; sin atribución 1214.

## 1. B1 — Contrato y aceptación del observador

Archivos: `src/poda/poda-observer-contract.ts`, `src/poda/p07-5-first-mission.ts`, `src/poda/verifier/p07-5-observer-acceptance.cjs`, `src/poda/verifier/p07-5-observer-candidate-worker.cjs`, `src/poda/verifier/p07-5-protected-evaluator.cjs`, `src/poda/verifier/p07-5-observer-observation.cjs`.

Contrato ampliado y verificado por contenido/comportamiento (no solo presencia de tarjetas ni declaraciones del candidato):

- **Mochilas/backpacks**: `tools`, `skills`, `mcp` como `known/unknown`; capacidades `exposed`/`omitted`/`unknown` con evidencia `known/unknown`.
- **Cambios**: ruta, estado (`added`/`modified`/`deleted`/`unchanged`/`unknown`), `authorized` boolean y diff `known/unknown`.
- **Evidencia**: referencias a journal/ledger/verificaciones/artefactos con estado `present`/`missing`/`unknown` y ref `known/unknown`.
- **Engram**: estados `available`/`unavailable`/`not_mounted`/`unknown` y permisos efectivos read/write `known/unknown`.
- **Cerebelo**: decisiones con id, ruta, motivo y restricciones observadas (`known/unknown` donde corresponde).
- **El Pellizco**: veredicto, defectos, motivos y referencias de evidencia.
- **Sesiones**: identificadores, ejecutores, continuidad y reutilización.
- **Tokens/caché**: gross, new, input, output, cacheRead, cacheWrite y reservas conservadoras diferenciadas.
- **Economía**: gasto adicional (`additionalSpendUsd`), costo API-equivalente (`accumulatedApiEquivalentUsd`), créditos incluidos (`includedCreditsUsd`) y cuota/reset separados.
- **UI conservada**: terminal, HTML con `data-card`, `<details>/<summary>` colapsables, tema oscuro `data-theme="gentle-shell-dark"`, respuestas públicas por agente, actualización incremental e idempotencia de eventos duplicados (`appliedEventKeys`).
- **Datos faltantes/cero**: entradas faltantes producen `unknown`/estructuras vacías explícitas; los ceros legítimos se renderizan como `0` y no como `unknown`.

La aceptación protegida (`p07-5-observer-acceptance.cjs` + `p07-5-protected-evaluator.cjs`) genera **cuatro escenarios aleatorios** (`full`, `unavailable`, `not_mounted`, `unknown`) con múltiples agentes/sesiones, valores conocidos/desconocidos/cero, actualización incremental y evento duplicado. El evaluador host valida los campos estructurados, la conversación, sesiones, backpacks, cambios, evidencia, Engram, uso, economía, Cerebelo, Pellizco, side cards, render terminal/HTML, contenido incremental y la no mutación del input/view. No se creó ningún archivo de implementación del observador (`src/poda/observer/**` y `test/poda-observer.test.ts` siguen ausentes).

## 2. B2 — Verificador protegido endurecido

Archivos: `src/poda/verifier/p07-5-candidate-executor.cjs`, `src/poda/verifier/p07-5-observer-acceptance.cjs`, `src/poda/verifier/p07-5-observer-candidate-worker.cjs`, `src/poda/verifier/p07-5-observer-observation.cjs`, `src/poda/verifier/p07-5-protected-evaluator.cjs`, `src/poda/p07-5-two-phase-verifier.ts`, `src/poda/p07-docker-isolation.ts`, `src/lab.ts`.

- **Driver confiable vs. worker candidato**: el driver de aceptación nunca carga código candidato. Por cada escenario lanza un proceso hijo separado (`p07-5-observer-candidate-worker.cjs`) con `--permission --disallow-code-generation-from-strings --allow-fs-read=/workspace --allow-fs-read=/verifier`; sin fs-write, child_process, workers/addons/inspector por defecto. El evaluador protegido sigue en proceso host separado y no ejecuta código candidato.
- **Salida no confiable**: el worker recibe un token aleatorio por stdin antes de cargar al candidato; el driver sólo acepta una línea `PODA_OBSERVER_WORKER_RESULT:<token>:<json>` con ese token. Ruido/forgería de stdout del candidato, `console.log`, `JSON.stringify`, `process.exit`/`process.exitCode` no deciden la aprobación. El driver emite su propio resultado con el tag protegido; el evaluador valida los datos crudos contra el escenario.
- **Resultado sellado y `/out` eliminado**: `/out` ya no se monta en el contenedor de verificación. El runner (PID 1) ejecuta comandos, **mata y reap todos los procesos del mismo uid** tras cada comando y antes de sellar; imprime el resultado con un token de ejecución recibido por stdin del host (`--interactive` + `docker start -a -i`), y el host escribe `candidate-out/result.json` sólo después de `docker rm -f`. El evaluador exige `sealedByRunner=true`, `allOtherProcessesTerminated=true` y `sealedLines.length===1` con el token del host.
- **Transporte/resultado**: `Docker` gana `maxOut` opcional; el arranque del runner captura hasta 2 MB de stdout sin truncado global de 20 KB. `runner.cjs` limpia entorno para comandos (PATH/HOME/NODE_NO_WARNINGS), sin token ni credenciales.
- **Controles externos conservados**: Docker `--network none`, rootfs read-only, uid/gid 1000, cap-drop ALL, no-new-privileges, seccomp, sin credenciales, sin oracle/protected criteria montados, `/verifier` read-only, `node_modules` read-only en misiones que lo requieren.
- **Hook observacional**: `p07-5-observer-observation.cjs` amplía cobertura de red/DNS/child_process/escritura fs; el evaluador lo reporta como telemetría suplementaria, no como sustituto de los controles externos.

Pruebas adversariales (todas en Docker, nunca candidato en host):

- `test/poda-p07-5-observer-acceptance.test.ts` (candidatos reales dentro de contenedores endurecidos): válido; vacío; `process.exit(0)`; `process.exitCode=0` con error; forgería de stdout/mensajes `PODA_OBSERVER_DRIVER_RESULT`/`PODA_OBSERVER_CANDIDATE_RESULT`; manipulación de `console.log`/`JSON.stringify`; `fetch` con falsa declaración de cero inferencia; intento de escritura fs; intento de `child_process.spawn`; intento de lectura de oracle/protected criteria (verifica ausencia y ENOENT); mutación del input/contexto; mutación de la view; evento duplicado no idempotente; fabricación de ceros para datos faltantes.
- `test/poda-p07-5-verifier.test.ts`: candidato que imprime un marcador falso, intenta escribir `/out/result.json`, lanza un hijo detached que intenta escribir tarde `/workspace/late.txt` y `/out/result.json`; el runner lo reap, `/out` no está montado, el resultado genuino queda sellado y `late.txt` no existe.
- Pruebas existentes conservadas: oracle ausente, archivo no autorizado, artefacto de verificador manipulado, stdout candidato no usado.

Riesgo residual declarado (sin afirmar aislamiento absoluto): Docker Desktop comparte kernel; el permission model de Node es una frontera de runtime, no de kernel; los hooks observacionales son suplementarios y podrían ser evadidos en teoría (la red está bloqueada externamente por `--network none`); el contenedor y el evaluador host son la frontera efectiva. La revisión humana del diff antes de aplicar código generado sigue siendo obligatoria.

## 3. B3 — Registro canónico de autorizaciones

Archivos: `src/poda/p07-5-mission-cli.ts`, `src/poda/p07-5-mission-runtime.ts`, `test/poda-p07-5-b1-b6-controls.test.ts`.

- CLI rechaza `--authorization-registry` si no es `--offline-rehearsal` explícito con upstream `fake_script` (exit 2 antes de credencial/runtime).
- Runtime rechaza `authorizationRegistryPath` para `real_provider` (y en general fuera de rehearsal offline explícito) antes de Docker/consumo; el consumo real usa exclusivamente `getIduHome()/poda/live-authorization-registry.json`.
- Los registros alternativos sólo quedan permitidos en rehearsal/offline explícito. El registro real no fue usado ni modificado por pruebas sintéticas; conserva las cuatro autorizaciones consumidas LIVE 001–004.

Pruebas: test B3 nuevo: replay del primitivo con dos registros temporales (documenta por qué el override es peligroso), consumo concurrente en un registro temporal (exactamente uno gana), rechazo CLI en `real_provider` con `--authorization-registry`, rechazo runtime antes de Docker/consumo; test B5 existente conserva reutilización/expiración/mutaciones. `run-b1-b6-offline.mjs` sigue pasando con registro temporal explícito.

## 4. B4 — Documentación y plan alineados

- `docs/poda/poda-mission-contract.md` (copiado al workspace sanitizado) actualizado al allowlist vigente de `PODA_OBSERVER_WORKSPACE_PLAN` (5 archivos), rutas autorizadas `src/poda/observer/**` + `test/poda-observer.test.ts`, superficies del contrato y decisiones preservadas actualizadas.
- `prepareFirstMission` emite `verificationCommands` con `node /verifier/observer-acceptance.cjs --tag {{RANDOM_TAG}}`, alineado con el spec ejecutable y el comando protegido.
- Regresión añadida en `test/poda-p07-5-live-readiness.test.ts`: ejecuta `poda mission prepare` y verifica docs copiadas, allowlist y `--tag` en plan/spec, y superficies nuevas en criteria.

## 5. B5 — Presupuesto candidato y control acumulado multitur no

Presupuesto **candidato, NO autorizado**, conservado del contrato existente:

- 8 turnos y 8 procesos máximos; 4 turnos planificados + hasta 4 correctivos justificados.
- 400000 gross, 80000 new, 900000 ms, 120 eventos nativos, `$0` adicional.
- Caps CommandCode 5pp (5h) / 2pp (semanal); reservas 20% / 25%.

Implementación/verificación:

- `evaluatePodaPreTurnBudgetGuard` en `p07-5-mission-runtime.ts` comprueba acumulados antes de despachar cada turno (`turnsStarted`, `generativeProcesses`, `grossTokens`, `newTokens`, `wallClockMs`, `nativeActivityEvents`) y emite `budget_guard`; si está agotado no lanza un nuevo proceso.
- Test unitario de umbrales (`test/poda-p07-5-live-readiness.test.ts`).
- Integración Docker (`test/poda-p07-5-mission.test.ts`): misión demo de 2 turnos con `maxTurns=1` se detiene antes del turno 2 con `block.maxTurns reached (1/1)`, 1 contenedor, 1 proceso, `cleanup.effective=true`, `budget_guard` bloqueado en turno 2 y reservas broker en 0; test normal de 2 turnos verifica que ledger gross/new equivalen a la suma acumulada de las 3 solicitudes del broker y turnos/procesos = 2; cancelación entre turnos (abort externo tras `executor_response` turno 1) detiene antes del proceso 2, revoca token (401), conserva contabilidad acumulada, limpieza efectiva y reservas en 0.
- No se activó la propuesta ni se creó autorización/activación.

## 6. Evidencia de verificación

- Suite completa post-commit (`node scripts/run-tests-isolated.mjs`): **1020 tests, 1015 pass, 5 skip, 0 fail**.
- Cinco gates: `check-protocol-tool-drift`, `check-tool-handlers`, `check-protocol-skill-params`, `install-protocol-skill --check`, `check-repo-root-untracked` — todos exit 0.
- Aceptación offline B1–B6 (`C:\Users\elmas\poda-runs\p07-5\observer-blockers-fix\offline\b1-b6-offline-report.json`): **PASS 16/16**, sin llamadas reales, sin fugas de secreto, build identity ligado, autorización consumida y replay rechazado.
- Pruebas focalizadas P07.5 ejecutadas en Docker: observer acceptance adversarial (24 s), verifier reaping/sealed (7.7 s), live readiness (4.7 s), B1–B6 controls (5.1 s), mission tests (50 s).
- No se ejecutó inferencia real; no se inició LIVE 005; no se modificaron LIVE 001–004; repositorio limpio en el commit de implementación y sin residuos Docker.

## 7. Puntos para revisión independiente de Astra Medium

1. Verificar que B1 cubre todas las superficies y que la aceptación protegida no puede aprobar un candidato que omita mochilas, cambios, evidencia, Engram/capacidades, Cerebelo, Pellizco, sesiones, tokens/caché o economía.
2. Verificar la frontera B2: driver protege token de worker, worker separado con permission model, evaluador host fuera del proceso candidato, `/out` no montado, sello tras reaping, resultado host-side posterior a `docker rm -f`, y que ningún test ejecute candidato en host.
3. Verificar B3: no queda camino CLI/runtime para override de registro en `real_provider`; registro real intacto con 4 usos; rehearsal offline sigue permitido sólo explícitamente.
4. Verificar B4: docs/allowlist/plan y comando con `--tag` alineados.
5. Verificar B5: guard acumulado pre-turno, contabilidad multitur no acumulada, cancelación entre turnos y reservas liberadas; presupuesto sigue inactivo.
6. Riesgo residual: Docker Desktop comparte kernel; Node permission model no es sandbox absoluto; hooks observacionales suplementarios; revisión humana obligatoria del diff antes de aplicar código generado.
