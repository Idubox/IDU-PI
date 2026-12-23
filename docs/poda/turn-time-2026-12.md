# En qué se va el tiempo de un turno (diciembre de 2026)

Análisis hecho solo con registros que ya existían: la transcripción de Claude Code, el registro de delegaciones de PODA y la base de
OpenCode. No se llamó a ningún modelo para medir. Cubre 24 turnos del 22 y 23 de diciembre: 62.117 s (17 h 15 min).

**Medido**: tiempos, tokens de cada petición y tamaños. **Estimado**: los tokens por categoría (sus caracteres, repartidos según el
crecimiento medido) y los dólares equivalentes. **Sin dato**: el razonamiento oculto y si un silencio del proveedor fue cola o reintento.

## Dónde está el tiempo

| Parte del turno | Segundos | % |
| --- | ---: | ---: |
| El orquestador solo espera a un agente | 45.237 | 73 |
| El modelo del orquestador trabaja | 8.931 | 14 |
| Pruebas lanzadas por el orquestador (36, casi todas la suite completa) | 7.382 | 12 |

El resto es menos del 1 %. Los agentes trabajaron otros 22.373 s en paralelo, sin retrasar la entrega.

## Causas, por impacto

Las cifras recuperables son máximos y en parte se solapan: no se suman.

| Causa | Coste medido | Recuperable | Estado |
| --- | ---: | ---: | --- |
| Repetir la suite completa dentro de un turno | 7.382 s | hasta 5.176 s | Hecho: `test` acepta `files` |
| Enterarse tarde de que un agente terminó (mediana 17 s, p95 137 s) | 3.174 s | hasta 1.917 s, los que se fueron esperando a otro agente | Hecho: la espera termina con cualquier novedad |
| Peticiones al modelo que solo causó una espera (289) | 1.609 s y 20,8 USD equivalentes | unos 700 s y 12 USD: 230 no traían nada nuevo | Hecho: en Claude una espera dura hasta 5 min |
| Un agente que acabó de escribir y no cerró hasta el límite de 1 h | 2.212 s | 2.212 s, un solo caso | Sin causa conocida |
| Primera respuesta más lenta de OpenDesign | 1,8 s más por paso | unos 50 s por ejecución de 30 pasos | Falta un experimento con la misma tarea |

Lo que esperar a un agente tiene de trabajo real no se recupera acelerando la espera: solo con tareas más cortas o en paralelo.

## Proveedores y work-3

Mismo modelo (`deepseek-v4.1-flash-1214`), CLI (OpenCode) y esfuerzo (high). Mensajes de 200 tokens o más:

| | OpenDesign (work-1, explore-1) | Vercel (work-3, explore-3) |
| --- | ---: | ---: |
| Mensajes | 2.195 | 1.738 |
| Primera parte de la respuesta, mediana / p95 | 2,9 / 4,5 s | 1,1 / 1,8 s |
| Generación, mediana (p10–p90) en tokens/s | 280 (187–431) | 240 (118–430) |
| Petición entera, mediana en tokens/s | 134 | 156 |
| Peticiones por debajo de 40 tokens/s | 0,3 % | 1,0 % |

- Los 28,2 tokens/s vistos en Vercel existen, pero son raros: se concentran sobre las 15 h UTC del 21 y el 23. En una petición entera
  Vercel es algo más rápido, porque empieza a responder antes.
- Duración mediana / p95: work-1, 757 / 3.095 s en 41 ejecuciones; work-3, 444 / 2.671 s en 35; explore-1, 209 / 524 s en 15;
  explore-3, 92 / 574 s en 28; audit-1, 90 / 145 s en 13. Hicieron tareas distintas: no miden cuál es mejor.
- El tiempo de un agente que escribe es, en mediana, 42 % herramientas, 32 % modelo y 18 % huecos.
- **Quién elige a work-3**: el orquestador. 166 de 173 peticiones nombran el agente exacto y 6 solo el rol; IDU-PI no lo cambió. Lo
  empujan la línea del catálogo con sus resultados y los resúmenes de compactación, que lo llamaban fiable.
- **Aprendizaje en sombra**: hubo elección en 73 ejecuciones y solo 2 por rol. Con el agente ya nombrado no hay decisión que comparar.
- **Problemas sin atribuir**: son 15 distintos, de dos auditorías (8 y 7). Los archivos citados los habían cambiado varias ejecuciones. Se
  anotan enteros a cada agente posible, así que las cifras de work-1 (8) y work-3 (15) no se suman.
- **audit-2 y audit-3**: ninguna ejecución terminó bien. audit-2: no arrancó, agotó el tiempo sin actividad y una la detuvo el
  orquestador. audit-3: tres a medias y un error de protocolo. Son fallos de ejecución, no auditorías desfavorables.
- **`idu-pi-parent-protocol`**: la cargó el 25 % de las sesiones delegadas (29 de 118), porque el `AGENTS.md` del proyecto se lo pide a
  quien lo lee. Son unos 25.800 caracteres por vez y casi nada de tiempo, pero es la guía del orquestador, no la de un trabajador.

## Esperas

1.536 llamadas: 1.426 sin novedad, 94 con una respuesta y 6 con un mensaje del usuario. Varias `wait` del mismo paso causan una sola petición
al modelo: fueron 289, de ellas 230 sin nada nuevo.

Cambios:

1. Con Claude, `wait` dura hasta 5 minutos. El registro tenía llamadas de hasta 518 s sin problema. Las otras CLI siguen en 30 s hasta
   medir su límite.
2. Termina en cuanto acaba ese agente, acaba otro o el usuario escribe.
3. Si una llamada del paso ya trajo una novedad, las esperas siguientes del mismo paso no la retienen.

El progreso en pantalla no cambia: PODA lo lee del disco, sin el modelo. Cancelar un agente tampoco cambia.

## Contexto

Turno 22 (7.376 s, compactaciones a 379.781 y 364.816 tokens, medidas). Creció 667.355 tokens; reparto estimado:

| Origen | Tokens | % |
| --- | ---: | ---: |
| Lecturas (`look`) | 458.000 | 69 |
| Resultados de `wait`, con las respuestas de los agentes | 71.000 | 11 |
| Ediciones escritas por el modelo | 62.000 | 9 |
| Resúmenes de las compactaciones | 28.000 | 4 |
| Resto: pruebas, peticiones a agentes, listados | 48.000 | 7 |

Leer archivos enteros o rangos grandes es lo que llena el contexto. Las pruebas casi no pesan.

## Costo del turno 22

| Parte | USD equivalentes |
| --- | ---: |
| Orquestador, Claude Opus 5.6 | 12,53 |
| · pasos que piden lecturas | 5,59 |
| · pasos que escriben ediciones | 4,12 |
| · pasos que piden trabajo a un agente | 1,32 |
| · pasos que solo esperan | 1,27 |
| · respuesta final y pruebas | 0,23 |
| 11 ejecuciones de agentes: Vercel 0,41, OpenDesign 0,36, Codex al menos 0,34 | 1,11 |

La tarifa del orquestador se dedujo de los totales que guarda Claude Code. No es dinero cobrado: usa suscripciones.

## Validación económica

- Ningún turno registrado (17) mezcla modelos: hoy la tarifa única no distorsiona nada. Los agentes tienen registros y tarifas propios.
- El problema real es otro: `claude-opus-5-6` no está en las listas de precios de esta máquina, y PODA descarta el costo que da Claude
  porque es el de toda la sesión. Los 17 turnos quedan **sin costo del orquestador**.
- Antes de la competencia: guardar el total de la sesión que informa Claude y restarle el del turno anterior. Sirve también para
  turnos con varios modelos, porque ese total ya aplica a cada uno su tarifa.

## Velocidad en el aprendizaje, solo en sombra

PODA ya guarda la duración, los tokens y el agente. Falta un dato que no se puede reconstruir en todas las CLI: cuánto tiempo estuvo el
orquestador detenido por esa ejecución. `idu_do` lo sabe sin preguntar a nadie. Con él se puede distinguir una tarea que bloquea, donde la
velocidad importa, de una en paralelo, donde pesa más la calidad. No se ha implementado ni cambia ninguna elección.

## Carpetas temporales

| Motivo | Carpetas | MB |
| --- | ---: | ---: |
| Se podrían borrar | 20.126 | 3.982,88 |
| Se quedan: el programa también crea carpetas con este nombre | 17.534 | 2.778,51 |
| Se quedan: escritas en los últimos 2 días | 3.708 | 672,25 |
| Se quedan: su nombre no termina como Node termina los suyos | 648 | 55,3 |
| Se quedan: su origen no está en las pruebas de hoy | 144 | 2,48 |

Se miraron 42.160 carpetas y se podrían borrar 20.126 (3.982,88 MB). Su última escritura va del 6 al 23 de diciembre de 2026.
Se elige una carpeta solo si es una carpeta real, su nombre es un principio de las pruebas más los seis caracteres que pone Node, ese principio no está escrito en el programa, nada dentro se escribió en los últimos 2 días y ningún proceso abierto la nombra; además, se vuelve a mirar al final.
No se borró nada y el script no tiene código para borrar. Las carpetas cuyo nombre también usa el programa deben esperar a que PODA y sus agentes estén cerrados.

## Repetir las medidas

```
node scripts/poda-bench/turn-anatomy.mjs <transcripción.jsonl> [turno | all] [salida.json]
node scripts/temp-folders-inventory.mjs --days 2 --out <salida.json>
```
