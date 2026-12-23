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
| OpenCode no impone el modo de solo lectura | Un agente de OpenCode que solo debe leer puede escribir: lo frenan sus instrucciones, no la CLI. Estudiar `permission: deny` en su configuración limpia. `updates --check` lo muestra como `unknown`. |
| Los pilotos aislados exigen Pi 1.10.0 exacto | Con Pi 1.11.0 instalado se niegan a empezar y fallan cuatro pruebas. Los agentes normales no se ven afectados. No basta con cambiar el número: la evidencia de la Probe 002 y las autorizaciones valen solo para la 1.10.0, y repetirlas pide una solicitud real. Propuesta: una copia aparte de la 1.10.0 para los pilotos (`--pi-package` ya la admite) y que esas pruebas la usen. |
| Qwen Code 0.14.5 no termina una tarea con Node 26 | La 0.31.0 sí, pero no reanuda la sesión que PODA le pide y sus tokens no cuadran con los enviados. Adaptar PODA antes de actualizar. Ningún agente de la flota la usa. |
| Cuotas, modelos de la cuenta y sandbox real de cada proveedor | La comprobación local no los cubre: necesitan la cuenta real. |
| Actualizaciones automáticas | Siguen desactivadas hasta evaluar la fiabilidad de la comprobación local. |

## Comprobaciones de Command Code con una solicitud real

El identificador de sesión es obligatorio desde el 2026-12-23 a las 23:59 UTC. En local, con proveedores simulados, cada conversación
mantiene el suyo y una nueva recibe otro. Falta un mensaje corto después de esa hora por cada camino:

1. Pi con un modelo de Command Code.
2. OpenCode con un modelo de Command Code.
3. La CLI propia de Command Code.
4. El broker de PODA, en un piloto aislado.
