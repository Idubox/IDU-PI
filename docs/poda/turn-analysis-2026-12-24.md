# Análisis del turno de 11.137 segundos (2026-12-24)

El turno de consolidación anterior: 185 minutos, 12 agentes que arrancaron. Todo sale del historial de PODA y de la transcripción que ya guarda
Claude Code, sin llamar a ningún modelo. Se repite con `node scripts/poda-bench/turn-anatomy.mjs <transcripción> <turno>`.

Los tiempos marcados con † se solapan con otros: **no se suman**.

## Costo

| Quién | Función | Costo equivalente API | De dónde sale | Tokens nuevos | Salida |
| --- | --- | ---: | --- | ---: | ---: |
| Orquestador (Claude Opus) | Coordinar, escribir código y documentar | 12,979 USD | Contador de Claude Code, exacto | 646.699 | 179.387 |
| arch-3 (Codex) | Investigación | 1,342 USD | Estimado, tarifa de lista | 62.135 | 9.155 |
| audit-1, tres auditorías (Codex) | Auditoría | 1,165 USD | Estimado, tarifa de lista | 92.001 | 4.618 |
| work-1, cierre de procesos (OpenDesign) | Implementación | 0,586 USD | Estimado con la tarifa de otro vendedor; su CLI dice 0 | 230.371 | 163.672 |
| work-3, mensajes nativos (Vercel) | Implementación | 0,265 USD | Informado por la CLI | 216.668 | 137.328 |
| work-3, operaciones (Vercel) | Implementación | 0,179 USD | Informado por la CLI | 153.998 | 75.642 |
| work-2, issues 842 y 834 (Command Code) | Implementación | 0,144 USD | Estimado, tarifa de lista | 430.566 | 99.398 |
| work-2, referencias externas (Command Code) | Investigación | 0,037 USD | Estimado, tarifa de lista | 171.707 | 13.942 |
| work-3, commits (Vercel) | Commits | 0,017 USD | Informado por la CLI | 18.008 | 11.396 |
| explore-1 (OpenDesign) | Exploración | 0,008 USD | Estimado con la tarifa de otro vendedor | 19.517 | 1.915 |
| audit-2 (Antigravity) | Auditoría, sin respuesta | **Desconocido** | No informó tokens | — | — |
| **Total conocido** | | **16,72 USD** | 13,44 informado y 3,28 estimado | **2,04 M** | **0,70 M** |

De esos 2,04 M de tokens nuevos, 1,39 M son de los agentes. «Equivalente API» es lo que costaría pagando por token. No es dinero gastado: Claude, Codex y Command Code son suscripciones. De la de Claude,
el turno consumió 34,2 puntos de la ventana de 5 h y 2,9 de la semanal. El dinero realmente cobrado por los proveedores de pago por uso no se
puede confirmar desde aquí: solo está lo que informó la CLI (0,46 USD de Vercel).

| Función | Costo | Parte del total conocido |
| --- | ---: | ---: |
| Orquestador | 12,979 USD | 77,6 % |
| Investigación y exploración | 1,388 USD | 8,3 % |
| Implementación por agentes | 1,174 USD | 7,0 % |
| Auditoría | 1,165 USD, más audit-2 | 7,0 % |
| Commits | 0,017 USD | 0,1 % |

Los agentes escribieron el 74 % de los tokens de salida y costaron el 22 %.

## Tiempo

| Qué hacía el orquestador | Tiempo | Parte |
| --- | ---: | ---: |
| Esperar pruebas | 6.969 s de llamadas†; **6.235 s** de reloj, porque cinco pares corrieron a la vez | 56 % |
| Esperar agentes (`wait`) | 2.376 s | 21 % |
| Generar | 1.370 s, a 131 tokens/s | 12 % |
| Pedidos con respuesta en la misma llamada | 184 s | 2 % |
| Arrancar agentes | 74 s | 1 % |
| Leer y editar (360 llamadas) | menos de 1 s | 0 % |
| Lo demás, sin desglosar | unos 900 s | 8 % |

De la generación, 943 s fueron escribir código, 293 s decidir qué leer y 100 s redactar encargos.

**Trabajo en paralelo.** Los agentes sumaron 7.956 s† de trabajo y pararon al orquestador 2.542 s: dos tercios de su tiempo transcurrió mientras
se hacía otra cosa. Los tres encargos largos (1.250, 1.495 y 1.203 s) corrieron a la vez.

## Compactaciones

| | Antes | Después | Pausa | Releído después | Beneficio neto estimado |
| --- | ---: | ---: | ---: | --- | ---: |
| Primera | 366.788 | 18.107 tokens | 81 s | 77 lecturas de archivos ya vistos; 6 idénticas | +1,85 USD |
| Segunda | 365.763 | 21.452 tokens | 83 s | 25 lecturas; 5 idénticas | +0,10 USD |

Qué significan y cómo se miden: `context-compactions.md`.

## Tiempo evitable

| Causa | Tiempo | Qué se hizo |
| --- | ---: | --- |
| Nueve corridas de pruebas cortadas a los 600 s | 5.409 s†, **unos 4.809 s de reloj** | Una prueba se quedaba colgada y nada decía cuál. Ahora falla con su nombre a los 240 s y no retiene a las demás |
| audit-2, que nunca contesta en solo lectura | 300 s | El puente de Antigravity dejaba una petición sin respuesta. Corregido, y el agente está en pausa hasta probarlo |
| Dos compactaciones | 164 s de pausa | Se miden; no se cambió nada |

Es un **máximo**, no un ahorro asegurado: parte de esas corridas habría tardado su tiempo normal (un minuto o dos), y mientras tanto trabajaban
agentes. Aun así, el 43 % del turno se fue en pruebas colgadas: fue la causa principal, por delante de los modelos y de los agentes.

## Conciliación con el acumulado de la sesión

| | Turnos | Costo equivalente |
| --- | ---: | ---: |
| Contador de Claude Code para toda la sesión | 27 | 133,90 USD |
| Suma de los turnos, a partir de la transcripción | 27 | 128,72 USD |
| Diferencia | | 5,18 USD (3,9 %) |

- **La diferencia tiene explicación**: escribir el resumen de cada compactación no aparece como petición en la transcripción. Faltan unos 230.000
  tokens de salida, 13.000 por cada una de las 18 compactaciones, que a precio de lista son 4,6 USD.
- **19 turnos publicados frente a 25**: no hay desfase. El historial de PODA empieza en el turno 7 de la sesión; los seis primeros son anteriores a
  que existiera y no se reconstruyen.
- Desde ahora PODA guarda el acumulado de la sesión en cada turno, y el costo de un turno es la resta de dos lecturas. Si PODA se cierra antes de
  la última lectura, el costo de ese turno queda desconocido y no se carga al siguiente.

## Lo que no se puede medir

- El costo de audit-2, y el dinero cobrado de verdad por cada proveedor.
- Qué requisitos se perdieron al compactar: la transcripción no lo muestra.
- Cuánto habría tardado el mismo trabajo sin delegar.
