# Fallos de tests conocidos

Medido en Windows con Node 26.14 sobre clones limpios de `main` (`e709d68`) y de la rama `ddf5999`.
Cada archivo se ejecutó solo 3 veces y la suite completa una vez por commit.

## Resultado de la suite completa

- `main` (`e709d68`): 1922 tests, 1845 pasan, 4 fallan, 73 omitidos (215 s).
- rama (`ddf5999`): 1945 tests, 1866 pasan, 6 fallan, 73 omitidos (269 s, con otro agente usando la máquina).
- Primera corrida de la rama, antes del commit: 1945 tests, 1867 pasan, 5 fallan, 73 omitidos (217 s): los cinco fallos de abajo.

## Fallos observados

| Test | Solo main | Solo rama | Suite main | Suite rama | Clase |
| --- | --- | --- | --- | --- | --- |
| `lightweight-core` · shim nativo engram (línea 745) | 3/3 falla | 3/3 falla | falla | falla | entorno |
| `lightweight-core` · `--standalone debug config` (línea 837) | 3/3 falla | 3/3 falla | falla | falla | entorno |
| `poda-sandbox-verifier` · verificación por etapas (línea 126) | 3/3 pasa | 3/3 pasa | pasa | pasa | no reproducido |
| `poda-sandbox` · ejecución detenida (línea 102) | 3/3 pasa (1.6 s) | 3/3 pasa (1.6 s) | pasa (19.26 s) | falla (20.56 s) | carga |
| `tui` · entrada binaria `idupi` (línea 311) | 3/3 pasa | 3/3 pasa | falla (`status null`) | falla (`status null`) | carga |

1. **`lightweight-core` · shim nativo engram (línea 745).** Falla 3/3 solo y en la suite completa en ambos commits. La suite se ejecutó dentro de un worker de PODA/idu-pi, cuyo `PATH` tiene primero el shim read-only de engram y que define `IDU_ENGRAM_SHIM_DIR` y `ENGRAM_BIN`. El test toma el primer `where engram.exe`, que es ese shim, y el shim se lanza a sí mismo hasta agotar el timeout (`status null`). Verificado: sin esas variables ni esa entrada de `PATH` pasa en 1.70 s.
2. **`lightweight-core` · OpenCode `--standalone debug config` (línea 837).** Igual: 3/3 en ambos commits. Hereda `IDU_WORKER_STOCK=1` y un `HOME` de worker cuyo config de OpenCode no declara engram, así que no hay capa `--tools` (recibe `[]`). Verificado: con un home que declara engram y sin el flag heredado pasa en 2.78 s.
3. **`poda-sandbox-verifier` · verificación por etapas (línea 126).** Pasa 3/3 solo en ambos commits y pasa en ambas suites completas; falló una vez bajo carga. No reproducido; causa probable, no probada: un timeout bajo carga.
4. **`poda-sandbox` · una ejecución detenida termina de inmediato (línea 102).** 1.6 s solo, 3/3 en ambos commits. En la suite completa: 19.26 s en `main` (pasa por 0.74 s) y 20.56 s en la rama (falla) contra un límite fijo de 20 s (aserción en la línea 113). Carga.
5. **`tui` · `idupi` renderiza los agentes configurados (línea 311).** Pasa 3/3 solo en ambos commits; falla en la suite completa en ambos (`status null`). Carga; la causa exacta queda oculta porque la aserción (línea 335) no muestra `error` ni `signal`.

Otros fallos vistos una sola vez bajo carga y que pasan solos: `poda-manos` (solo en `main`: kill no confirmado a tiempo) y `poda-need-prediction` y `poda-sandbox` «a cleanup never takes back…» (solo en la rama: `EPERM` al borrar una carpeta temporal; 3/3 solos).

Conclusión: no hay una regresión repetible de la rama; la rama no cambia el código de esos tests. Límites de la evidencia: una sola corrida completa por commit y máquina compartida con otro agente.

## Cómo ejecutarlos fuera de PODA

Usar una PowerShell normal, no un worker de PODA. No deben estar definidas `IDU_ENGRAM_SHIM_DIR`, `ENGRAM_BIN`, `IDU_WORKER_STOCK` ni `IDU_WORKER`, y el shim read-only no debe ir primero en `PATH`. Compilar antes con `corepack pnpm build`.

Suite completa (script `test` de `package.json`, línea 21; compila y usa `scripts/run-tests-isolated.mjs` con un `IDU_HOME` temporal):

```powershell
corepack pnpm test
```

Un archivo solo (tests ya compilados en `dist/test`):

```powershell
node --test dist/test/lightweight-core.test.js
node --test dist/test/poda-sandbox-verifier.test.js
node --test dist/test/poda-sandbox.test.js
node --test dist/test/tui.test.js
```

## Arreglos mínimos propuestos (no aplicados)

1. `lightweight-core` shim: limpiar del entorno del test `IDU_ENGRAM_SHIM_DIR`, `ENGRAM_BIN` y las entradas de `PATH` del shim antes de lanzar los hijos.
2. `lightweight-core` OpenCode: construir el test con `HOME`/`USERPROFILE` temporal con engram declarado y sin heredar `IDU_WORKER_STOCK`.
3. `poda-sandbox-verifier`: ampliar el timeout o aislarlo del test que lo ejecuta; diagnóstico no concluyente todavía.
4. `poda-sandbox`: dar margen al límite fijo de 20 s (o hacerlo configurable) y medir sin carga.
5. `tui`: incluir `error` y `signal` en el mensaje de la aserción y poner un timeout explícito al `spawnSync`.
6. Otros bajo carga: reintentar el borrado con `EPERM` en `poda-sandbox` y añadir timeout/diagnóstico al kill de `poda-manos`.

## Comprobación final de la rama

Rama `feat/poda-turn-ledger`, con entorno limpio (sin variables de worker ni de PODA, sin el shim read-only de engram en `PATH`, sin la configuración heredada de OpenCode y con el home normal del usuario; `IDU_HOME` temporal del aislamiento).

- Tests del laboratorio, uso por turno, resultados, aprendizaje y contabilidad de tokens: 87 tests, 87 pasan, 0 fallan.
- Suite completa (`node --test dist/test/*.test.js` mediante `scripts/run-tests-isolated.mjs`, sin recompilar): 1968 tests, 1894 pasan, 1 falla, 73 omitidos (180 s).
- Único fallo de la suite completa: `poda-manos` · «manos: only approved scripts run, their fingerprint keeps them current, failures and redaction are bounded, and timeout kills the tree» (línea 356; falla la aserción de la línea 408): el mensaje dice `stop not confirmed; it may still be running` en lugar de `killed`. Ejecutado solo 3 veces con el mismo entorno limpio: 3/3 pasa (29 tests, 0 fallan; 10.4 s, 10.4 s y 10.2 s). Es un fallo intermitente por carga, no de la rama.
- Los tests 1 y 2 de «Fallos observados» (`lightweight-core` · shim nativo engram y `lightweight-core` · OpenCode `--standalone debug config`) pasan en la suite completa con el entorno limpio; además, `lightweight-core` ejecutado solo 3 veces pasa 3/3 (19 tests, 0 fallan).
- Conclusión: no hay ningún fallo causado por la rama; el único fallo de la suite completa no se reproduce solo (3/3 pasa).

## Última comprobación (2026-12-23, con Pi 1.10.0 propio de los pilotos)

Rama `feat/poda-turn-ledger`, mismo entorno limpio descrito arriba (sin variables de worker ni de PODA, sin el shim de engram en `PATH`, con `USERPROFILE`/`HOME` en la carpeta del usuario y el `IDU_HOME` temporal del aislamiento; el lugar real de los pilotos se pasa aparte con `IDU_PI_PILOTS_PACKAGE_DIR`). Se ejecutó el script `test` con pnpm 12.23.0 (en esta consola no estaba instalado el comando `corepack`).

- Suite completa: 2031 tests, 1958 pasan, 0 fallan, 73 omitidos (192 s en total, 177 s de tests).
- No hubo ningún fallo que reportar.
- El `EPERM` de `poda-need-prediction` se reprodujo antes del arreglo en 7 de 48 corridas en paralelo (siempre al borrar `poda-need-*` en la prueba del armario) y dejó de aparecer en 48 de 48 corridas después de esperar en `stopAllRuns` el cierre del broker que se descartaba. El de `poda-sandbox` no se reprodujo en 114 corridas dirigidas; no se le añadió reintento a ciegas.

## Causa del fallo de `poda-manos` (2026-12-23)

No era lentitud: con 8 s de margen en lugar de 4 fallaba igual. La prueba mataba el árbol 300 ms después de arrancarlo, cuando `npm` todavía creaba sus hijos; un proceso nacido mientras `taskkill` recorre el árbol se escapa y mantiene abierta la salida, así que el aviso `stop not confirmed` era cierto. Falló 3 de 3 suites seguidas; la prueba espera ahora 5 s, con el árbol completo, y la suite siguiente pasó: 2043 tests, 1970 pasan, 0 fallan, 73 omitidos.

Resuelto después en el código, no en la prueba: parar vuelve a mirar el árbol hasta que no aparece nada nuevo, y la prueba para otra vez a los 300 ms.

## Causa del fallo de «warns with a shortened command» (2026-12-24)

`poda-run-tmp-roles` fallaba solo con una carpeta temporal muy larga. No era la prueba: el aviso de borrado cortaba la orden por el final y escondía
qué se iba a borrar. Ahora corta por el medio y el destino siempre se ve; la prueba ya no depende de la longitud de la ruta.

## Fallos intermitentes con la máquina cargada (2026-12-23)

- `poda-manos` «edits have no quota» y `poda-terminal` «project memory keeps 20 full messages»: Windows tenía el archivo abierto en el momento de reemplazarlo. Era un fallo de PODA: la edición daba error y el turno se perdía sin aviso. Ahora se reintenta.
- `poda-p03-1-offline` «Defect #4» (`Postflight PS stderr`): dos veces en suites; pasa sola. Causa: la comprobación mira todos los `opencode.exe` y `codegraph.exe` del PC, y otra prueba, o el usuario, abría uno mientras tanto. Desde el 2026-12-24 vuelve a tomar la referencia si solo ve procesos nuevos.
- `poda-p07-5-broker` «re-checks revocation, cancellation, deadline and close» (`ECONNRESET`): una vez en una suite. El broker sale 120 ms después de `close`; con la máquina cargada la petición encuentra la conexión cortada. Las dos respuestas son correctas y la prueba comprueba que nunca se admite.
- `poda-p07-5-reservation-model` «a broker that dies with a request in flight»: una vez, con `--test-concurrency=6`. Sin causa probada.
- `lightweight-core` · OpenCode `--standalone debug config`: sigue fallando solo dentro de un worker de PODA, por el entorno que hereda.
