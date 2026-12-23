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
| Precio de cada ejecución | Propuesta en `spend-telemetry.md`: guardar la tarifa usada. Espera aprobación; hoy las estimaciones antiguas cambian si cambian los precios. |
| El agente que se ve al esperar tras un cambio de suplente | Si un agente no arranca y entra otro, `wait` sigue mostrando el primero hasta que termina. |

## Rendimiento

Hecho y medido en `performance-2026-12.md`. Por orden de impacto esperado, queda:

1. Las pruebas de la sandbox copian `node.exe` (95 MB) varias veces por corrida: casi 1 GB que Defender analiza.
2. Una predicción de recursos lanza entre 7 y 17 veces `git`.
3. Al terminar cada delegación, un PowerShell lista todos los procesos.
4. La comprobación de actualizaciones se repite cada 60 s mientras falla.
5. El registro de una sesión activa se reescribe cada 10 s, y la cola de su log se vuelve a leer.
6. La lectura de cuota descifra credenciales con una llamada que bloquea la pantalla.
7. El proceso que acompaña a un agente no comprueba si PODA sigue abierta: puede dejar huérfanos.

## Comprobaciones de Command Code con una solicitud real

El identificador de sesión es obligatorio desde el 2026-12-23 a las 23:59 UTC. En local, con proveedores simulados, cada conversación
mantiene el suyo y una nueva recibe otro. Falta un mensaje corto después de esa hora por cada camino:

1. Pi con un modelo de Command Code.
2. OpenCode con un modelo de Command Code.
3. La CLI propia de Command Code.
4. El broker de PODA, en un piloto aislado.
