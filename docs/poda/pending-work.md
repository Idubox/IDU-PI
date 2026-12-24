# Trabajos pendientes

Al día del 2026-12-24. Cada uno se aborda por separado y ninguno está empezado, salvo que se diga.

## Pedidos

| Trabajo | Qué falta |
| --- | --- |
| Issue #842 | Hecho y probado en local: el broker vuelve a comprobar la admisión después de leer el cuerpo. Falta publicarlo y cerrar la issue. |
| Issue #834 | Hecho y probado en local: las solicitudes limpias de Pi se validan con listas de lo permitido. Falta una ejecución real con Pi. El formato de Google sigue rechazado. |
| Issue #795 | Comparador terminado (`comparator.md`); elección aprendida y consejo de auditoría en sombra (`adaptive-learning.md`). Punto por punto en `cierre-795.md`. Falta tu revisión. |
| OpenCode Go | La cuenta funciona, pero agotó su límite mensual y se renueva hacia el 2027-01-05. Entonces: `idu-pi fleet set-agent work-1 --fleet critico --harness opencode --model opencode-go/deepseek-v4.1-flash --effort max`. No hace falta quitar a nadie antes de probarlo. |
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
| El agente que se ve al esperar tras un cambio de suplente | Resuelto: `wait` y `list` dicen quién trabaja en lugar de quién. |

## Rendimiento

Hecho y medido en `performance-2026-12.md`, también la segunda etapa. Queda:

1. El registro de una sesión activa se reescribe cada 10 s, y la cola de su log se vuelve a leer.
2. Job Object de Windows por ejecución: evaluado, no se incorpora por ahora. Crearlo desde Node cuesta más de un segundo, no alcanza a los nietos tempranos y cerraría un servicio compartido que naciera dentro. Medidas y límites en `process-ownership.md`.
3. Las carpetas `idu-*` y `poda-*` que las pruebas dejaron en la carpeta temporal de Windows: 42 158 y unos 7,5 GB el 2026-12-23. Las corridas nuevas ya no las acumulan. El limpiador está listo y probado en simulación (14.530 carpetas, 2,8 GB, el 2026-12-24); no se ha borrado nada. Con PODA y los agentes cerrados: `node scripts/temp-folders-clean.mjs --apply`. Ver `temp-folders.md`.
4. La mochila, las claves y el estado de actualizaciones reemplazan su archivo sin reintentar si Windows lo tiene ocupado. Dan un error, no pierden nada en silencio.

## Encontrados al medir el tiempo de los turnos

Datos y método en `turn-time-2026-12.md`.

| Trabajo | Estado | Qué falta |
| --- | --- | --- |
| Costo del orquestador con Claude | Resuelto; falta verlo en un turno real | Reiniciar PODA. El primer turno de una sesión ya abierta sale sin costo una sola vez. Ver `spend-telemetry.md`. |
| Agente que termina y no cierra | Resuelto con pruebas simuladas; falta verlo en uno real | Eran 5 esperas a un proceso en segundo plano (15.748 s) y 17 cierres tardíos (1.540 s). OpenCode se cierra a los 20 s de su mensaje final, o tras 10 min sin nada si espera a algo en segundo plano. |
| `idu-pi-parent-protocol` en trabajadores | Resuelto en el proyecto | La guía pasó de 25,9 a 8,7 KB, con cinco anexos que se leen si hacen falta, y `AGENTS.md` la pide solo al orquestador. Las ocho copias globales están al día desde el 2026-12-24, con copia de seguridad y sin tocar otras skills. Ver `instructions-map.md`. |
| Velocidad en el aprendizaje (#795) | Resuelto, en sombra | Se guarda cuánto paró cada ejecución al orquestador (`waited`). Necesita ejecuciones nuevas. Ver `adaptive-learning.md`. |
| Elección por rol (#795) | En sombra | Solo 3 de 83 elecciones posibles nombraban un rol, así que la sombra casi no aprende. No se obliga a pedir por rol. |
| Mensajes del usuario durante un turno | Hecho con Claude; falta verlo en un turno real | Activado en la instalación del usuario desde el siguiente reinicio. Se vuelve atrás con `/mensajes normal`. Codex, OpenCode y Pi: solo diseño. Ver `live-messages.md`. |
| Cierre de procesos ajenos | Resuelto con pruebas en el sistema real | PODA solo cierra lo que puede probar que es suyo y avisa si un agente cerró otra cosa. La consola de un agente no es una frontera de seguridad. Ver `process-ownership.md`. |
| Comparar versiones de PODA | Hecho; faltan turnos | `/resultados versiones`, desde cinco turnos por versión. |
| Límite de `wait` en las otras CLI | Pendiente | Medir cuánto espera cada una a una herramienta, con un proveedor simulado, antes de pasar de 30 s. |
| Primer agente de un rol | Resuelto | Se descartan los que no tienen cuota o no arrancan y se reparte entre los demás. Ver `adaptive-learning.md`. |
| audit-2 (Antigravity) | Corregido en el puente; en pausa | Una corrida real de solo lectura y quitar la pausa. Causa en `adaptive-learning.md`, prueba en `cierre-795.md`. |
| Prueba que se queda colgada | Resuelto | Falla con su nombre a los 240 s y la corrida se corta a los 9 min. |
| Ejecuciones sin final conocido al reanudar | Diseñado | Que PODA las muestre al volver. Ver `context-compactions.md`. |
| Fallos en pruebas de un trabajador | Resuelto | La suite heredaba `IDU_FLEET` del trabajador y fallaban cinco pruebas. |

## Comprobaciones de Command Code con una solicitud real

El identificador de sesión es obligatorio desde el 2026-12-23 a las 23:59 UTC. En local, con proveedores simulados, cada conversación
mantiene el suyo y una nueva recibe otro. Con un mensaje corto real después de esa hora:

| Camino | Resultado |
| --- | --- |
| Pi con un modelo de Command Code | Aceptado |
| OpenCode con un modelo de Command Code | Aceptado |
| La CLI propia de Command Code | Aceptado |
| El broker de PODA, en un piloto aislado | Sin probar: necesita una misión con Docker. El código envía el identificador |

Que el servicio acepte la solicitud es la prueba; no se capturó la cabecera por el camino.
