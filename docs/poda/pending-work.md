# Trabajos pendientes

Al día del 2026-12-23. Cada uno se aborda por separado y ninguno está empezado, salvo que se diga.

## Pedidos

| Trabajo | Qué falta |
| --- | --- |
| Issue #842 | Control de admisión y límites del broker. |
| Issue #834 | Validación de las solicitudes limpias de Pi. |
| Issue #795 | En marcha, en sombra: estado, datos y condiciones para activarla en `adaptive-learning.md`. Falta que haya auditorías atribuidas y peticiones por rol. |
| OpenCode Go | Incorporarlo a la flota. |
| Competencia | Diseño y consumo estimado en `competition-design.md`. No ejecutarla sin autorización. |
| OpenClaw, DeepSeek dsh y Context7 | En pausa por decisión del usuario. |
| Actualizaciones del PC | Preparadas; las aplica el usuario con PODA cerrado. |

## Encontrados al revisar las actualizaciones

| Hallazgo | Qué falta |
| --- | --- |
| OpenCode no imponía el modo de solo lectura | Resuelto: todo está denegado salvo leer, buscar y los MCP que se le entregan, y la configuración del proyecto no se carga. Pierde la consola, los subagentes y la web; recibe el contexto de git desde PODA. De un MCP entregado se confía en que solo lea. `updates --check` lo prueba con la CLI real. |
| Codex 0.180.0 no podía leer en solo lectura | Resuelto con `approval_policy="never"` y, en Windows, `windows.sandbox="mxc"`. Probado solo con esa versión y en Windows 11. La opción del esfuerzo que usa PODA sale como obsoleta: pasar a `--effort` cuando no haga falta la anterior. |
| Los pilotos aislados exigen Pi 1.10.0 exacto | Resuelto: tienen su propia copia en `<IDU_HOME>/pi-pilots/1.10.0`, instalada sin tocar el Pi global con `node scripts/install-pi-pilots.mjs` desde `config/pi-pilots/1.10.0/`. Las pruebas usan esa copia y el Pi global 1.11.0 sigue igual para los agentes normales. En una máquina nueva hay que ejecutar primero el instalador. |
| Qwen Code 0.14.5 no termina una tarea con Node 26 | La 0.31.0 sí, pero no reanuda la sesión que PODA le pide y sus tokens no cuadran con los enviados. Adaptar PODA antes de actualizar. Ningún agente de la flota la usa. La vista de actualizaciones la muestra como no operativa. |
| Cuotas, modelos de la cuenta y sandbox real de cada proveedor | La comprobación local no los cubre: necesitan la cuenta real. |
| Actualizaciones automáticas | Siguen desactivadas hasta evaluar la fiabilidad de la comprobación local. |
| El agente que se ve al esperar tras un cambio de suplente | Si un agente no arranca y entra otro, `wait` sigue mostrando el primero hasta que termina. |

## Rendimiento

Hecho y medido en `performance-2026-12.md`, también la segunda etapa. Queda:

1. El registro de una sesión activa se reescribe cada 10 s, y la cola de su log se vuelve a leer.
2. Un Job Object de Windows por ejecución, para garantizar que al pararla no sobreviva nada. Los límites actuales están en ese documento.
3. Las carpetas `idu-*` y `poda-*` que las pruebas dejaron en la carpeta temporal de Windows: 42 158 y unos 7,5 GB el 2026-12-23. Las corridas nuevas ya no las acumulan. El limpiador está listo y probado en simulación (16.333 carpetas, 2,65 GB); con PODA y los agentes cerrados: `node scripts/temp-folders-clean.mjs --apply`. Ver `temp-folders.md`.
4. La mochila, las claves y el estado de actualizaciones reemplazan su archivo sin reintentar si Windows lo tiene ocupado. Dan un error, no pierden nada en silencio.

## Encontrados al medir el tiempo de los turnos

Datos y método en `turn-time-2026-12.md`.

| Trabajo | Estado | Qué falta |
| --- | --- | --- |
| Costo del orquestador con Claude | Resuelto; falta verlo en un turno real | Reiniciar PODA. El primer turno de una sesión ya abierta sale sin costo una sola vez. Ver `spend-telemetry.md`. |
| Agente que termina y no cierra | Resuelto con pruebas simuladas; falta verlo en uno real | Eran 5 esperas a un proceso en segundo plano (15.748 s) y 17 cierres tardíos (1.540 s). OpenCode se cierra a los 20 s de su mensaje final, o tras 10 min sin nada si espera a algo en segundo plano. |
| `idu-pi-parent-protocol` en trabajadores | Resuelto en el proyecto | La guía pasó de 25,9 a 8,7 KB, con cinco anexos que se leen si hacen falta, y `AGENTS.md` la pide solo al orquestador. Las copias globales siguen con la versión vieja: actualizarlas con `node scripts/install-protocol-skill.mjs` si se decide. Ver `instructions-map.md`. |
| Velocidad en el aprendizaje (#795) | Resuelto, en sombra | Se guarda cuánto paró cada ejecución al orquestador (`waited`). Necesita ejecuciones nuevas. Ver `adaptive-learning.md`. |
| Elección por rol (#795) | Pendiente | Solo 3 de 83 elecciones posibles nombraban un rol, así que la sombra casi no aprende. |
| Mensajes del usuario durante un turno | Comprobado; pendiente de decisión | Claude Code 2.1.356 los admite por su propio canal, separados de los resultados de herramientas. El diseño y sus riesgos, en `live-messages.md`. Cambia cómo se abre cada turno, así que espera permiso. Codex, OpenCode y Pi: solo documentado. |
| Límite de `wait` en las otras CLI | Pendiente | Medir cuánto espera cada una a una herramienta, con un proveedor simulado, antes de pasar de 30 s. |
| Primer agente de un rol | Pendiente | `resolvePodaAgent` toma el primero aunque no esté disponible; el cambio llega después, al arrancar. |
| Fallos en pruebas de un trabajador | Resuelto | La suite heredaba `IDU_FLEET` del trabajador y fallaban cinco pruebas. |

## Comprobaciones de Command Code con una solicitud real

El identificador de sesión es obligatorio desde el 2026-12-23 a las 23:59 UTC. En local, con proveedores simulados, cada conversación
mantiene el suyo y una nueva recibe otro. Falta un mensaje corto después de esa hora por cada camino:

1. Pi con un modelo de Command Code.
2. OpenCode con un modelo de Command Code.
3. La CLI propia de Command Code.
4. El broker de PODA, en un piloto aislado.
