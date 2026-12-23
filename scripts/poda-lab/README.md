# Laboratorio de medición PODA

Compara dos brazos sobre las mismas tareas, con presupuesto de tiempo igual y sin gastar cuota al preparar ni al calificar:

- **Brazo A**: Claude Code limpio, `claude-opus-5-6` con esfuerzo `high`, sin Engram, sin idu-pi, sin MCP, skills, plugins, hooks, `CLAUDE.md` ni memoria automática (`--safe-mode` y `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`/`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`; nunca `--bare`, que pierde el inicio de sesión). Conserva sus herramientas internas (incluidos los subagentes nativos `Agent`/`Task`) y el inicio de sesión normal.
- **Brazo B**: PODA con Claude como orquestador limpio (`claude-opus-5-6`, `high`), con `idu_do`, la flota del usuario y la mochila/armario tal como los usa la terminal.

Todo se verifica con CLIs falsos (`PODA_LAB_FAKE_CLAUDE` apunta a un script que imprime `stream-json`); nunca hace falta gastar cuota para probar el laboratorio.

## Qué mide

- Contexto inicial (entrada nueva, escritura y lectura de caché de la primera petición), pico de contexto, peticiones, compactaciones.
- Tokens de Claude (nuevo, escritura de caché, lectura de caché, salida), tokens de otros modelos en el brazo B, tokens totales y costo API equivalente. En B los agentes de la flota que usan Claude se muestran aparte del orquestador.
- Tiempo de pared, espera como fracción de la entrada, agentes de la flota iniciados, subagentes nativos, archivos cambiados y pruebas ocultas aprobadas.
- Tiempo real por intento, espera bloqueada del orquestador (`usage.times.waitingMs`), tiempo acumulado de los agentes y unión de sus intervalos, y tiempo ahorrado por paralelismo; para A, los subagentes nativos usan `times.subagentsMs`/`times.subagentsUnionMs`. Son vistas distintas y nunca se suman.
- Primer intento y reintentos: resultado al primer intento, resultado final, intentos, costo y tokens del primer intento y de los reintentos, costo de agentes de B que fallaron, quedaron a medias, se detuvieron o no arrancaron, y costo/tokens por tarea correcta incluyendo reintentos.
- Agentes: una fila por ejecución de agente y, para Claude (A y subagentes nativos de B), una fila por modelo de `usage.models` con la etiqueta `modelo (principal + subagentes)`. Los subagentes de OpenCode y Command Code cuyo gasto la CLI no informa aparecen como `no informado`.
- Reparto del trabajo del brazo B: trabajo directo, miradas, evitado por memoria, evitado por repetición, recuerdo no suficiente, delegado y no arrancado, desde `workSplit`.
- Comprobación de la contabilidad: ids de corrida del ledger contra los que idu-pi conoce para ese `terminalId` (cada uno una vez; se listan faltantes o repetidos) y suma de `usage.models` contra el costo total, con tolerancia del 1 %. Cualquier diferencia es un aviso visible y nunca se corrige en silencio.
- Huella de configuración de cada corrida: commit y estado sucio de PODA, hash de `dist/src`, hash de los archivos de flota/perfil y de `mochila.json` (solo hashes, nunca contenidos), versión de Claude (del evento init o `claude --version`, que no llama a ningún modelo y se omite con la CLI falsa), versión de Node y hash del aprendizaje congelado. El informe avisa qué cambió si las corridas de una serie no comparten la huella.
- Verificación de contaminación: ningún agente (ni los de B, por sus logs) debe pedir a sus herramientas nada del repositorio original (`cross cli`), de la carpeta de tareas ni de `PODA-Lab`. Solo cuenta lo que piden: que un log nombre la instalación de PODA no es mirar allí.
- Cuota de Claude antes y después, leída con el código existente sin pedir nada a un modelo; si no se puede leer queda `null`/`sin dato`. Nunca se imprimen credenciales.

Lo desconocido se muestra como `sin dato`, nunca como 0. Las corridas fallidas, inválidas o agotadas cuentan en el gasto.

## Comandos

Orden recomendado:

```powershell
node scripts/poda-lab/lab.mjs context --arm A|B|both [--runs <dir>] [--limit-min 45] --spend
node scripts/poda-lab/lab.mjs freeze --series <nombre> [--runs <dir>]
node scripts/poda-lab/lab.mjs prepare --task <dir> --arm A|B --rep N --series <nombre> [--runs <dir>]
node scripts/poda-lab/lab.mjs run --task <dir> --arm A|B --rep N --series <nombre> [--runs <dir>] [--limit-min 45] --spend
node scripts/poda-lab/lab.mjs judge --run <carpeta-de-corrida>
node scripts/poda-lab/lab.mjs run --retry --task <dir> --arm A|B --rep N --series <nombre> [--runs <dir>] [--limit-min 45] --spend
node scripts/poda-lab/lab.mjs judge --run <carpeta-de-corrida>
node scripts/poda-lab/lab.mjs report --series <nombre> [--runs <dir>] [--out <archivo.md>]
node scripts/poda-lab/lab.mjs validate --task <dir> | --series <nombre> [--runs <dir>] [--out <archivo.json>]
node scripts/poda-lab/lab.mjs rejudge --series <nombre> [--runs <dir>]
node scripts/poda-lab/lab.mjs forensics --series <nombre> [--runs <dir>] [--out <carpeta>]
node scripts/poda-lab/lab.mjs plan --tasks <dir> --reps N --series <nombre>
```

Sin `--spend`, `run`, `run --retry` y `context` solo imprimen el comando exacto y lo que harían; no arrancan ningún proceso. `freeze` copia el aprendizaje de PODA (`delegations.jsonl` y `.1`, `armario.jsonl` y su rotado si existe, `requests/`, `terminal/projects/` y una instantánea consistente de `memoria.db` con `VACUUM INTO` desde una conexión de solo lectura) a `<runs>/<serie>/aprendizaje-inicial/` con `manifest.json` (ruta relativa, bytes, sha256 y fecha); nunca modifica el origen, admite aprendizaje vacío y se niega si ya existe.

El aprendizaje de PODA está en sombra: registra lo que elegiría y no cambia nada de lo que hace. Cada serie tiene su aprendizaje congelado; `run --arm B --spend` se niega si la serie no tiene congelado, verifica todos los hashes antes de cada corrida y entrega a cada repetición su propia copia nueva en `<runDir>/aprendizaje/`, pasada como `PODA_LEARNING_DIR` al turn-runner después de limpiar las variables `PODA_*`, de modo que todas las repeticiones empiezan igual y el aprendizaje real del usuario nunca se escribe. `context --arm B` no necesita serie: usa una copia temporal del aprendizaje actual de la misma forma. El informe ignora `aprendizaje-inicial`.

`prepare` copia `base/` a un workspace nuevo, hace `git init` con un commit base de identidad local `lab` y ejecuta `setup`; nunca copia `juez/`, la solución ni el prompt al workspace. `run` guarda el stream crudo y `metrics.json` en la carpeta hermana `registro`, fuera del workspace, con límite de tiempo y cancelación del árbol de procesos. `judge` copia el workspace a una carpeta aparte, aplica `juez/` y ejecuta `judge`; escribe aprobadas/total, cambios contra el commit base y contaminación en `metrics.json` del último intento. `run --retry` solo actúa si el último intento está juzgado y falló; si pasó o ya hay 2 intentos no arranca nada. Reanuda la misma sesión (A con `--resume <sessionId>` en lugar de `--session-id`, el resto de argumentos iguales; B con el mismo `sessionId`, `terminalId` y `turnId` `"2"` y la misma carpeta de aprendizaje de esa corrida), usa el mismo workspace y el mismo texto fijo para ambos brazos, y guarda todo en `registro/intento-2/` con `attempt: 2`. Como la sesión se reanuda, los reintentos aprovechan su caché. Al reanudar, `result.usage` es solo del intento, pero `modelUsage` y `total_cost_usd` son acumulados de la sesión: el costo y el gasto por modelo del intento 2 se calculan restando los eventos `result` crudos del intento 1; si el intento 1 no tuvo evento `result`, el costo propio del intento 2 es desconocido (`sin dato`) y el acumulado es el total. Nunca son negativos ni se cuentan dos veces.

`run --spend` no repite ni sobrescribe una corrida ya hecha: si ya existe `registro/metrics.json`, se niega y pide usar otro `--rep` o `run --retry`.

## Calificar, recalificar y mirar en qué se fue el gasto

Nada de esto llama a un modelo.

- **Aislamiento.** Cada evaluación tiene su propia copia del proyecto y su propio `IDU_HOME` vacío, que se borran al terminar, igual que `scripts/run-tests-isolated.mjs`. Sin eso, el código que lee `~/.idu` ve la flota de quien califica. El juez compara los hashes de la configuración real antes y después y avisa si cambió. La salida completa queda en `juez-salida.txt`.
- **`validate`** califica la tarea sin arreglar y después con `solucion.patch`: solo es válida si la primera falla y la segunda pasa entera. Hazlo antes de gastar en una tarea nueva, y mira que las pruebas que fallan sean las del defecto.
- **Copia de cada intento.** `run` guarda en `registro/codigo/` (y `registro/intento-2/codigo/`) los bytes de cada archivo cambiado y un manifiesto con sus hashes. El reintento trabaja sobre la misma carpeta y no arranca sin la copia del primero.
- **`rejudge`** califica otra vez cada intento y escribe `<serie>/recalificacion.json`; nunca toca `metrics.json`. Distingue el código `original` (la copia guardada, o el proyecto en disco si es el último intento) de una `reconstrucción`, que solo acepta si repetir las ediciones de los dos intentos da byte por byte el proyecto que hay en disco, coinciden las líneas cambiadas que se registraron y nada más pudo escribir durante el reintento. Si falta algo de eso, el intento es `no verificable`. `report` usa la calificación nueva y muestra las dos.
- **`forensics`** lee los `stream.jsonl` y separa, por petición, contexto, caché, herramientas, tamaño de los resultados y lecturas repetidas, y compara A con B. Marca con `≈` lo estimado y con `sin dato` lo desconocido.
- **Acentos.** Usa `report --out`: Node escribe el archivo en UTF-8. Con `>` o `|`, Windows PowerShell vuelve a codificar la salida y daña los acentos.

## Qué no se congela

El congelado fija los archivos de aprendizaje de PODA, no el mundo exterior: no congela las cuotas ni los bloqueos de los proveedores, ni la edad del historial cuando pasan los días, ni el `~/.engram` externo, ni los cambios en los servicios. La terminal hace una pequeña llamada a Haiku después de cada respuesta para sugerencias que el laboratorio no hace ni cuenta.

## Límites de la comparación

- Un brazo tiene todas las herramientas internas de Claude Code y el otro solo `idu_do`: mide el arnés completo (PODA + su flota), no solo el modelo.
- Los costos son equivalentes de API informados por cada CLI; un plan mensual no cobra esos dólares por token.
- La cuota de Claude puede no ser legible sin una petición; entonces queda sin dato. Otras aplicaciones pueden consumir la misma cuota durante la corrida.
- La caché puede estar fría o caliente según el orden; por eso `plan` alterna el orden entre tareas y repeticiones. Los reintentos reanudan la sesión y por eso usan su caché.
- Los agentes de la flota de B pueden usar modelos gratuitos o de otros proveedores, cuya calidad y cuota no son las de Claude; sus tokens y costo se informan aparte. Los subagentes nativos de OpenCode y Command Code cuyo gasto la CLI no reporta se muestran como `no informado`.
- Una tarea pequeña no generaliza el rendimiento; hace falta una serie con repeticiones y proyectos/sesiones nuevos.
- El laboratorio no es una barrera de seguridad contra manipulación deliberada: usa una cuenta desechable sin secretos.
