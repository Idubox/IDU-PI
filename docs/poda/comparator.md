# Comparador de rutas (#795): trabajar directo, delegar o abstenerse

**Estado: consulta opcional.** No arranca agentes, no usa la red, no cambia ajustes y nada del despacho de la terminal lo lee. Se usa solo cuando
alguien escribe el comando. Política `poda-advisor/v0.3`.

## Usarlo

```
idu-pi replay --dataset synthetic      # 14 casos inventados, con la respuesta esperada
idu-pi replay --dataset experimental   # T01 y T02, corridas reales de diciembre
idu-pi replay --dataset local          # el historial de delegaciones de este equipo, solo lectura
idu-pi advise --scenario SYN-13-small-lookup-same-quality-direct
idu-pi advise --input caso.json --budget-usd 0.5 --reserve-5h 20 --reserve-week 25 --fail-closed-quota
```

**Encender o apagar**: no hay nada que apagar. Sin escribir el comando, PODA funciona igual. `all` nunca incluye `local`, para que dé lo mismo en
cualquier equipo.

## Cinco decisiones, por separado

| Decisión | Quién la toma hoy | Qué aporta el comparador |
| --- | --- | --- |
| ¿Delegar o hacerlo directo? | El orquestador | `decisions.delegateVsDirect`, con motivo y mejor alternativa descartada |
| ¿A quién? | El orquestador si nombra un agente; el reparto por rol si pide un rol | `decisions.target` |
| ¿Auditar? | El orquestador | `decisions.audit`: consejo, nunca obligación |
| ¿Abstenerse? | PODA, cuando nadie del rol puede trabajar | `decisions.abstain`, límite por límite |
| ¿Trabajar directo? | El orquestador | Sale de la primera |

La elección aprendida entre agentes (`learning.ts`) es otra pieza y sigue en sombra: ver `adaptive-learning.md`.

## Reglas

1. **Primero los límites, después el orden.** Permisos, nivel de datos, disponibilidad, recursos necesarios, cuenta agotada o bajo su reserva, tope de
   gasto y de tiempo, calidad mínima. Quien incumple uno no compite.
2. **Desconocido no es cero.** Una ruta sin costo conocido va detrás de las que lo tienen. Si no dice un sobrecosto que otra sí declara, se le carga
   el peor declarado. Un límite obligatorio que no se puede garantizar cuenta como incumplido.
3. **Si nadie cumple, se abstiene** y dice qué límite falló en cada ruta.
4. **El dinero se cuenta una vez**: lo cobrado si se conoce; si no, el equivalente API. Nunca los dos. El retrabajo, también una vez.
5. **Lo gratuito no gana por ser gratuito**: compite por su equivalente, salvo que se pida `preferFree`.
6. **Rehacer un trabajo es la misma tarea con retrabajo**, no dos terminadas. Una auditoría de varias corridas del mismo trabajo se le carga entera.
7. **Lo que no se sabe se dice.** Un aislamiento desconocido se rechaza. Una suscripción sin cuenta real declarada, o una ruta sin revisión, retrabajo o
   clasificación, lo muestra en `unknownFields`. A igual puntuación gana la que declara su sobrecosto.

**Recomendar no es ejecutar.** El comparador solo recomienda. Cuando PODA arranca un agente, vuelve a mirar pausa, cuota y bloqueos en ese momento, también
al reanudar una sesión. Antes de arrancar solo se lee la cuota de Claude, Codex, Antigravity y Command Code. Con OpenCode Go, OpenRouter y Vercel, que piden
abrir su clave, el agente arranca, falla si no queda cuota, y desde ahí queda bloqueado. La vista de cuotas sí puede leerlos; el reparto no usa esa lectura.

**Una cuota desconocida nunca se presenta como garantizada.** El motivo de la recomendación dice `Its quota is NOT guaranteed` y qué falta, en lugar de
contarla entre los límites superados. Con `--fail-closed-quota`, esa ruta se rechaza, sea de suscripción, de saldo o gratuita, y también si calla qué
cuenta usa. Solo se libra lo que no sale del equipo.

## Resultados

**Inventados (14 casos).** Comprueban las reglas; no demuestran ahorro, porque los casos se escribieron para eso.

| | Directo | Despacho actual | Consejo |
| --- | ---: | ---: | ---: |
| Tareas verificadas | 10 | 7 | 11 |
| Abstenciones | 0 | 0 | 3 |
| Fallos: infraestructura / calidad | 4 / 0 | 5 / 2 | 0 / 0 |
| Casos que incumplen un límite | 7 | 9 | 0 |
| Equivalente API | 4,44 USD | 3,66 USD, faltan 2 | 2,28 USD |
| Tiempo | 356 s | 580 s | 295 s |

**Reales, T01 y T02 (2 tareas, una corrida por ruta).** Las tres opciones terminaron bien las dos.

| | Directo | Despacho actual | Consejo |
| --- | ---: | ---: | ---: |
| Equivalente API | 1,08 USD | 1,63 USD | 0,72 USD |
| Tiempo | 282 s | 139 s | 111 s |
| Revisión y tiempo bloqueante | Desconocido | Desconocido | Desconocido |

Dos tareas no bastan para concluir nada: solo muestran que la herramienta reproduce lo medido. En T02 ya no elige la ruta gratuita T02b: su
equivalente se desconoce, así que va detrás de las que sí lo tienen.

**Historial local (171 trabajos el 2026-12-24).**

| | |
| --- | --- |
| Trabajo directo | Desconocido en los 171: nadie midió al orquestador haciendo lo mismo |
| Terminados sin que nadie los comprobara | **158** |
| Con veredicto | 1 |
| Fallos | 3 de infraestructura, 9 a medias, 1 de calidad |
| Reintentos | 14 |
| El consejo habría elegido | Al mismo agente en 67, a otro en 69, a nadie en 13; en 22 no había historial |

Cuando habría elegido a otro, su resultado es desconocido y así se muestra. **Conclusión:** con estos datos no se puede decir si el consejo mejora el
despacho actual. Lo que falta no es cálculo sino trabajos comprobados.

## Límites

- El historial no guarda nivel de datos ni permisos, así que en `local` esos dos límites no se comprueban.
- El costo de coordinar y de la revisión del propio orquestador no se reparte entre trabajos.
- `src/poda/controller.ts`, el controlador de misiones de los pilotos, usa este mismo evaluador desde antes. No interviene en la terminal, pero hereda
  las reglas corregidas.

## Trabajadores limpios, por CLI (fase 1)

S0: ningún servidor MCP. S1: solo los concedidos. idu-pi se rechaza siempre: un trabajador no puede orquestar.

| CLI | S0 y S1 | Qué hereda todavía | Credenciales |
| --- | --- | --- | --- |
| Codex | Sí | `~/.codex/AGENTS.md` | Las de siempre. El perfil aislado de los pilotos usa una copia de solo lectura sin el token de renovación |
| Claude Code | Sí | `CLAUDE.md` y ajustes administrados | Las de siempre |
| Pi y Gentle Shell | Sí; sin su adaptador, solo S0 | Herramientas propias | Las de siempre; clave por variable |
| OpenCode | Sí | Proveedores y modelos | Las de siempre |
| Command Code | S0 **parcial**; S1 no | MCP del usuario, que su CLI no deja quitar | Las de siempre |
| Antigravity, Mcode, Kimi, Qwen | Sí | Herramientas del espacio de trabajo | Enlazadas, no copiadas |
| Cualquier otra | **Se rechaza** | — | — |

Una sesión reanudada conserva el mismo aislamiento: la cápsula se vuelve a preparar en cada corrida. Probado para Codex, Claude, Pi y Command Code; en
OpenCode el aislamiento va en su configuración y no en los argumentos. `idu-pi delegate --help` solo muestra la ayuda.

**`idu_do` (fase 3)** cubre leer, editar, deshacer, probar, delegar, esperar, detener y el armario. El comparador no está en él a propósito: sumarlo
costaría texto fijo en cada petición y todavía no hay evidencia de que mejore nada.

## Código y pruebas

| Pieza | Archivo | Prueba |
| --- | --- | --- |
| Reglas y orden | `src/routing-advisor.ts` | `test/routing-advisor.test.ts` |
| Casos e informe | `src/offline-replay.ts` | `test/offline-replay.test.ts` |
| Historial local | `src/poda/terminal/local-replay.ts` | `test/local-replay.test.ts` |
| Cápsulas | `src/worker-capsule.ts` | `test/worker-capsule.test.ts` |
