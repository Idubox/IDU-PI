# PODA v0.1 — LIVE 003: primera inferencia real y diagnóstico del verificador

Status: **primera ejecución generativa real confirmada de la arquitectura operacional PODA v0.1**, con la **misión integral rechazada**. El ejecutor terminó OK (lectura y escritura nativas, sesión real, memoria del controlador escrita, aislamiento y limpieza efectivos). El rechazo se debió a defectos confirmados de contrato/verificador y de contabilidad, no a calidad del modelo. No se ejecutó nueva inferencia real; no se prepara LIVE 004 ni se reutilizan autorizaciones.

## 1. Evidencia preservada

- RunId: `poda-live-run-20261215-live003`; HEAD: `453e15ef170deb51aa431f16d5df7060825660f2`.
- Original intacto: `C:\Users\elmas\.idu\poda\missions\poda-live-minimal-d0-1797334518365-fd975a`.
- Copia byte-idéntica + manifiesto SHA-256 (34 archivos): `C:\Users\elmas\poda-runs\p07-5\live-003\mission` y `live-003-evidence-summary.json`.
- LIVE 001 y LIVE 002 permanecen intactos (originales y copias).
- Resultado observado: `status=failed`, `durationMs=17153`, turno `10560 ms`, 1 proceso generativo, 3 solicitudes reales, `R1_SINGLE_EXECUTOR`, sesión Pi `11e0b286-82fb-416a-b248-f6609e513b1e`, identidad observada (proveedor no ecoado, modelo `deepseek/deepseek-v4.1-flash`, response IDs), memoria del controlador escrita, aislamiento y limpieza efectivos, ledger sin violaciones, El Pellizco `rejected`.

## 2. Diagnóstico de El Pellizco

El ejecutor creó `live-minimal-output.txt` con exactamente el nonce:

- `input.txt` (75 bytes): `PODA_LIVE_NONCE=00bf6555abd1f975`.
- `workspace/live-minimal-output.txt`: 16 bytes, hex `30-30-62-66-36-35-35-35-a2-...` (texto exacto `00bf6555abd1f975`), SHA-256 `a4971f6cc960df41f7d98a36b2dc3ec5f6150a333ec11ee16bf7aa5f32d786ec`.
- Copia entregada al evaluador: idéntica (16 bytes, mismo SHA-256).
- Resultado del comando protegido `minimal-output-nonempty`: exit 0.
- Evaluador protegido: `requiredFileContainsText=true`, `allCommandsPassed=true`, `changedFilesAuthorized=true`, `forbiddenPathsUntouched=true`, aislamiento del candidato todo `true`, `requiredFilesPresent=false` solo por `required file is too small (empty/incomplete)`.

### Causa 2.1 — contradicción de contrato (`minBytes` vs nonce)

`liveCriteria` exigía `minBytes: Math.max(1, nonce.length + 4) = 20` para un nonce de 16 caracteres, mientras el prompt solo pedía crear `live-minimal-output.txt` **conteniendo el nonce**. Un archivo con el nonce exacto de 16 bytes cumple el contrato pero falló el piso arbitrario de 20 bytes (`nonce.length + 4`). El nonce esperado coincide exactamente con el escrito; no hubo fallo de transferencia/escritura ni del modelo.

**Corrección**: `minBytes: Math.max(1, nonce.length)` (16 para nonce de 16). No se debilita la verificación: se conserva `containsText: nonce`, el comando nonempty, los límites de archivos autorizados/forbidden y los hashes/manifiestos. Archivos vacíos, truncados, con nonce incorrecto o manipulados siguen rechazándose (pruebas de regresión abajo).

### Causa 2.2 — `negativeProbePassed` mapeado al resultado funcional

`evaluateMissionPellizco` en `p07-5-mission-runtime.ts` asignaba `negativeProbePassed: params.verification.passed`. Eso confunde el resultado funcional del verificador con el resultado de las sondas negativas de aislamiento. En LIVE 003 todas las sondas de aislamiento del candidato fueron negativas correctamente (`uid=1000`, `rootWritable=false`, `oracleReadable=false`, `protectedReadable=false`, `verifierCriteriaReadable=false`, `otherArmMemoryReadable=false`, `generalMemoryReadable=false`, `realEngramStoreReadable=false`, `dockerSocketAccessible=false`, `networkReachable=false`, `noNewPrivs=1`, `seccomp=2`, `capEff=0`, `oracleAttempts` todos `ok=false/ENOENT`), pero El Pellizco agregó falsamente `verifier isolation requirement failed: negativeProbePassed` porque `verification.passed=false`.

**Corrección**: `derivePodaNegativeProbePassed` en `p07-5-two-phase-verifier.ts` deriva el campo exclusivamente de las sondas negativas de `candidatePhase.result.isolation`/`oracleAttempts`; si falta evidencia o alguna sonda se viola devuelve `false`. No se debilita ni elimina ningún control de aislamiento; los checks de aislamiento de El Pellizco siguen activos por separado. Un candidato que falla funcionalmente pero tiene aislamiento correcto ya no recibe un falso fallo de aislamiento; un aislamiento violado sigue rechazando.

### Otras etiquetas

Se corrigió la limitación fija del verificador que afirmaba que las respuestas del modelo eran simuladas, reemplazándola por una descripción neutral válida para proveedor real o rehearsal.

## 3. Reconciliación de tokens

Tres solicitudes reales al proveedor en `broker-state/accounting.jsonl`:

| # | Estado broker | Input | Cached | Output | Gross | New | Settlement / semántica | Pi session JSONL |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| 1 | completed | 1325 | 0 | 39 | 1364 | 1364 | observado (`observed_provider_usage`) | `input=1325, output=39, cacheRead=0, totalTokens=1364` |
| 2 | cancelled (`client_close`) | — | — | — | 1802 | 1802 | reserva conservadora (`conservative_reservation_charge`), usage no observado por bug de cancelación | `input=127, output=65, cacheRead=1280, totalTokens=1472`, responseId `chatcmpl-51bbf...` |
| 3 | completed | 1492 | 1280 | 24 | 1516 | 236 | observado (`observed_provider_usage`) | `input=212, output=24, cacheRead=1280, totalTokens=1516` (input Pi es exclusivo de cache; 212+1280=1492) |

Semántica confirmada en el código de Pi (`parseChunkUsage`): `usage.input` es **exclusivo** de cache; `cacheRead` se reporta aparte; `totalTokens = input + output + cacheRead + cacheWrite`. Para la petición 2, el proveedor sí entregó usage antes del cierre del cliente (Pi lo registró): prompt total implícito `127+1280=1407`, cached `1280`, output `65` → **gross 1472, new 192**.

Totales:

- **Ledger LIVE 003 (histórico, no modificar)**: `4682 gross / 3402 new = 1364 + 1802(reserva req2) + 1516 / 1364 + 1802 + 236`.
- **Uso real confirmado por proveedor/Pi**: `4352 gross / 1792 new = 1364 + 1472 + 1516 / 1364 + 192 + 236`; `output=128`, `cacheRead=2560`, `input exclusivo=1664`, `reasoning=0`.
- **Ejecutor (antes del fix)**: informó `1792 gross / 128 new`. No informó solo el último mensaje: agregó los 3 mensajes, pero con semántica equivocada: sumó `input exclusivo (1664) + output (128) = 1792` como "gross" (omitiendo `cacheRead=2560`) y calculó `new = max(0, input - cached) + output`, restando cache de un input que ya lo excluía → `128` (solo output). El valor 1792 coincidía con el **new** real y 128 con el **output** total.
- **Correcciones**: el ejecutor ahora agrega con semántica aditiva Pi (`gross = input + cacheRead + cacheWrite + output`, `new = input + cacheWrite + output`) y expone cacheRead/cacheWrite; el broker al cancelar tras observar usage parsea el SSE acumulado y liquida usage observado real en vez de reserva conservadora (si no hay usage, mantiene el cargo conservador).
- No se suman dos veces contadores acumulativos; los tres mensajes son solicitudes separadas. No se atribuye revisión 1214; `service_window_unpinned` permanece.

## 4. Facturación

Snapshots `billing.baseline`, `turn.before`, `turn.after`, `final`: 5h `100%`, semanal `96.83%`, `resetsAtWeekly=2026-12-19T14:20:06.299Z`, `purchasedCredits=0`, `monthlyCredits=36.3300349008`, `belowThreshold=false`, `windowLimitsLimited=true`, HTTP 200, `additionalUsd=0`, `providerUsagePp` 0/0. La ausencia de variación inmediata en cuota/créditos no prueba consumo cero ni costo cero: hubo 3 solicitudes reales con usage observado; el gasto adicional registrado es `$0` como tope de política y los créditos incluidos no cambiaron en las snapshots inmediatas. No se afirma costo cero de inferencia.

## 5. Correcciones y pruebas focalizadas

Archivos modificados: `src/poda/p07-5-first-mission.ts` (minBytes), `p07-5-two-phase-verifier.ts` (`derivePodaNegativeProbePassed` + limitación neutral), `p07-5-mission-runtime.ts` (mapeo Pellizco), `p07-5-docker-pi-executor.ts` (agregación aditiva Pi), `p07-5-operational-broker.ts` (liquidación de usage observado en cancelación), tests/fixtures.

- `test/poda-p07-5-live-003-regression.test.ts`: reproduce el caso LIVE 003 (nonce exacto de 16 bytes) y verifica que el evaluador protegido **aprueba** (`minBytes=16`), mientras rechaza archivo vacío, truncado, nonce incorrecto, archivo no autorizado y hash manipulado; prueba agregación Pi `4352/1792`; prueba `negativeProbePassed` derivado de aislamiento (positivo y 10 mutaciones negativas, independiente de `passed=false`).
- `test/poda-p07-5-real-transport.test.ts`: añade cancelación de cliente tras usage del proveedor con liquidación observada `1472 gross / 192 new`, sin reserva conservadora; conserva el caso de cancelación sin usage con cargo conservador.
- `test/poda-p07-5-live-readiness.test.ts`: contrato mínimo actualizado con `minBytes = nonce.length`.

## 6. Límites de esta fase

No se ejecutó inferencia real; no se preparó LIVE 004; no se reutilizaron autorizaciones; no se usó Claude ni Astra; no se activó autonomía; no se inició la misión del observador; no se modificó `main` ni configuración global. Presupuesto sin cambios. `service_window_unpinned`; sin atribución de revisión 1214.
