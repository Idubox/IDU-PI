# Trabajos pendientes

Registrados el 2026-12-23. Cada uno se aborda por separado y ninguno está empezado, salvo que se diga.

## Pedidos

| Trabajo | Qué falta |
| --- | --- |
| Issue #842 | Control de admisión y límites del broker. |
| Issue #834 | Validación de las solicitudes limpias de Pi. |
| Issue #795 | Delegación adaptativa según presupuesto, cuota, riesgo y resultados verificados. Usa los costos de `spend-telemetry.md`. |
| OpenCode Go | Incorporarlo a la flota. |
| Competencia | PODA frente a Gentle AI con Gentle Shell: GPT-6.3-Astra medium de orquestador y DeepSeek v4.1 1214 high de subagentes. No ejecutarla sin autorización. |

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
3. Las carpetas `idu-*` y `poda-*` que las pruebas dejaron en la carpeta temporal de Windows: 42 158 y unos 7,5 GB el 2026-12-23. Las corridas nuevas ya no las acumulan. Borrarlas con PODA y los agentes cerrados.
4. La mochila, las claves y el estado de actualizaciones reemplazan su archivo sin reintentar si Windows lo tiene ocupado. Dan un error, no pierden nada en silencio.

## Encontrados al medir el tiempo de los turnos

Datos y método en `turn-time-2026-12.md`.

| Trabajo | Qué falta |
| --- | --- |
| Mensajes del usuario durante un turno | Llegan dentro del resultado de `idu_do`, porque PODA abre la CLI con un solo mensaje y sin entrada. El orquestador no puede distinguirlos con certeza de un texto de herramienta y pide confirmación. Comprobar en la versión instalada el canal propio de cada CLI: entrada `stream-json` de Claude Code, `turn/steer` del app-server de Codex, `serve` de OpenCode y el modo RPC de Pi. Donde no haya, mantener el actual. No quitar protecciones. La pantalla ya muestra si un mensaje espera, se entregó o quedó sin confirmar; falta decir que el orquestador puede pedir confirmación. |
| Costo del orquestador con Claude | Los turnos con `claude-opus-5-6` quedan sin costo. Guardar el total de la sesión que informa Claude y restar el del turno anterior. Hace falta antes de la competencia. |
| Velocidad en el aprendizaje (#795) | Guardar cuánto tiempo detuvo cada ejecución al orquestador y mostrar la velocidad en sombra, sin cambiar la elección. |
| Elección por rol (#795) | Casi todas las peticiones nombran un agente exacto, así que la elección en sombra no aprende. |
| Límite de `wait` en las otras CLI | Medir cuánto espera cada una a una herramienta, con un proveedor simulado, antes de pasar de 30 s. |
| `idu-pi-parent-protocol` en trabajadores | El `AGENTS.md` del proyecto se la pide a todos. Decir ahí que es solo para el orquestador. |
| Agente que termina y no cierra | Un caso esperó 2.212 s hasta el límite de 1 h (`IDU-20261222034850-work-1-t14p`). Causa desconocida. |

## Comprobaciones de Command Code con una solicitud real

El identificador de sesión es obligatorio desde el 2026-12-23 a las 23:59 UTC. En local, con proveedores simulados, cada conversación
mantiene el suyo y una nueva recibe otro. Falta un mensaje corto después de esa hora por cada camino:

1. Pi con un modelo de Command Code.
2. OpenCode con un modelo de Command Code.
3. La CLI propia de Command Code.
4. El broker de PODA, en un piloto aislado.
