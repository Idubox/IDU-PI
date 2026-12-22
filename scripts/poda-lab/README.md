# Laboratorio de medición PODA

Compara dos brazos sobre las mismas tareas, con presupuesto de tiempo igual y sin gastar cuota al preparar ni al calificar:

- **Brazo A**: Claude Code limpio, `claude-opus-5-6` con esfuerzo `high`, sin Engram, sin idu-pi, sin MCP, skills, plugins, hooks, `CLAUDE.md` ni memoria automática (`--safe-mode` y `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`/`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`; nunca `--bare`, que pierde el inicio de sesión). Conserva sus herramientas internas (incluidos los subagentes nativos `Agent`/`Task`) y el inicio de sesión normal.
- **Brazo B**: PODA con Claude como orquestador limpio (`claude-opus-5-6`, `high`), con `idu_do`, la flota del usuario y la mochila/armario tal como los usa la terminal.

Todo se verifica con CLIs falsos (`PODA_LAB_FAKE_CLAUDE` apunta a un script que imprime `stream-json`); nunca hace falta gastar cuota para probar el laboratorio.

## Qué mide

- Contexto inicial (entrada nueva, escritura y lectura de caché de la primera petición), pico de contexto, peticiones, compactaciones.
- Tokens de Claude (nuevo, escritura de caché, lectura de caché, salida), tokens de otros modelos en el brazo B, tokens totales y costo API equivalente. En B los agentes de la flota que usan Claude se muestran aparte del orquestador.
- Tiempo de pared, espera como fracción de la entrada, agentes de la flota iniciados, subagentes nativos, archivos cambiados y pruebas ocultas aprobadas.
- Verificación de contaminación: ningún agente (ni los de B, por sus logs) debe pedir a sus herramientas nada del repositorio original (`cross cli`), de la carpeta de tareas ni de `PODA-Lab`. Solo cuenta lo que piden: que un log nombre la instalación de PODA no es mirar allí.
- Cuota de Claude antes y después, leída con el código existente sin pedir nada a un modelo; si no se puede leer queda `null`/`sin dato`. Nunca se imprimen credenciales.

Lo desconocido se muestra como `sin dato`, nunca como 0. Las corridas fallidas, inválidas o agotadas cuentan en el gasto.

## Comandos

```powershell
node scripts/poda-lab/lab.mjs prepare --task <dir> --arm A|B --rep N --series <nombre> [--runs <dir>]
node scripts/poda-lab/lab.mjs run --task <dir> --arm A|B --rep N --series <nombre> [--runs <dir>] [--limit-min 45] --spend
node scripts/poda-lab/lab.mjs context --arm A|B|both [--runs <dir>] [--limit-min 45] --spend
node scripts/poda-lab/lab.mjs judge --run <carpeta-de-corrida>
node scripts/poda-lab/lab.mjs report --series <nombre> [--runs <dir>]
node scripts/poda-lab/lab.mjs plan --tasks <dir> --reps N --series <nombre>
```

Sin `--spend`, `run` y `context` solo imprimen el comando exacto y lo que harían; no arrancan ningún proceso. `prepare` copia `base/` a un workspace nuevo, hace `git init` con un commit base de identidad local `lab` y ejecuta `setup`; nunca copia `juez/`, la solución ni el prompt al workspace. `run` guarda el stream crudo y `metrics.json` en la carpeta hermana `registro`, fuera del workspace, con límite de tiempo y cancelación del árbol de procesos. `judge` copia el workspace a una carpeta aparte, aplica `juez/` y ejecuta `judge`; escribe aprobadas/total, cambios contra el commit base y contaminación en `metrics.json`.

## Límites de la comparación

- Un brazo tiene todas las herramientas internas de Claude Code y el otro solo `idu_do`: mide el arnés completo (PODA + su flota), no solo el modelo.
- Los costos son equivalentes de API informados por cada CLI; un plan mensual no cobra esos dólares por token.
- La cuota de Claude puede no ser legible sin una petición; entonces queda sin dato. Otras aplicaciones pueden consumir la misma cuota durante la corrida.
- La caché puede estar fría o caliente según el orden; por eso `plan` alterna el orden entre tareas y repeticiones.
- Los agentes de la flota de B pueden usar modelos gratuitos o de otros proveedores, cuya calidad y cuota no son las de Claude; sus tokens y costo se informan aparte.
- Una tarea pequeña no generaliza el rendimiento; hace falta una serie con repeticiones y proyectos/sesiones nuevos.
- El laboratorio no es una barrera de seguridad contra manipulación deliberada: usa una cuenta desechable sin secretos.
