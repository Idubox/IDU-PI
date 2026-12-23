# PODA: rendimiento de la terminal y de las delegaciones (diciembre de 2026)

Medido en Windows 11 con Node 26 y la máquina en uso normal (PODA y agentes abiertos). Antes es el commit `e6109f4`; después es este cambio. Todo se midió con el mismo equipo y sin otros trabajos propios en marcha.

## Causas encontradas

- **La conversación se volvía a dibujar entera en cada fotograma.** Con 1000 entradas, un fotograma llamaba 375 veces a `markdownRows` (105 691 caracteres), 625 a `wrap` y 93 951 a `podaTextWidth`. Ahora cada entrada guarda sus filas por anchura y forma de dibujarla; el mismo fotograma hace 0 llamadas a Markdown y `wrap`, y 1452 a `podaTextWidth`.
- **La terminal trabajaba de más aunque nada visible cambiara.** Se redibujaba cada 70 ms mientras alguien trabajaba, el ratón volvía a disponer la pantalla en cada movimiento y cada arrastre, y se escribía la pantalla entera cada segundo. Ahora los segundos se dibujan cada 250 ms (el primer dibujo sigue a 70 ms), hay al menos 16 ms entre fotogramas, `move` no hace nada y el ratón solo vuelve a disponer la pantalla si el estado o el tamaño cambiaron. La pantalla entera se reescribe cada 5 s.
- **Se leía git demasiado a menudo.** Se consultaba cada 6 s siempre, también en reposo, y se lanzaba `git status` y `git diff` aunque no hubiera cambios. Ahora se lee cada 6 s mientras se trabaja, cada 30 s en reposo y al terminar el trabajo; si `git status` no devuelve nada, no se llama a `git diff`.
- **Los registros de otras pantallas y los ya terminados se abrían en cada consulta.** Con 400 registros temporales (200 de esta pantalla y 200 de otra), la primera llamada tarda lo mismo en ambos lados (hay que saber de quién es cada uno), pero las siguientes pasan de 308 ms a 4 ms.
- **Cada delegación arrancaba procesos de más.** Al empezar se lanzaban dos PowerShell para la identidad y dos más para la hora de inicio; ahora la identidad se pide una vez por proceso y ya da la hora. `tasklist` se llamaba cada 15 s; ahora se llama una vez a los 15 s y después aproximadamente cada minuto.

## Antes y después

### Fotograma y eventos de la terminal (ms; mediana / p95, la mejor ronda de 3)

`scripts/poda-bench/render-bench.mjs`, 120 × 40, 50 repeticiones por ronda. La prueba no clona las entradas: usa la caché nueva cuando corresponde.

| Entradas | Medida | Antes | Después |
| ---: | --- | ---: | ---: |
| 20 | fotograma completo | 1,57 / 2,43 | 0,43 / 0,77 |
| 20 | movimiento | 1,96 / 2,66 | 0,44 / 0,78 |
| 20 | arrastre | 4,74 / 5,29 | 0,95 / 1,67 |
| 20 | rueda | 4,20 / 5,38 | 0,84 / 1,54 |
| 20 | tecla | 1,70 / 2,87 | 0,44 / 0,77 |
| 200 | fotograma completo | 12,41 / 16,52 | 0,56 / 0,98 |
| 200 | movimiento | 11,47 / 16,61 | 0,54 / 0,84 |
| 200 | arrastre | 22,19 / 32,45 | 1,18 / 1,85 |
| 200 | rueda | 21,60 / 32,71 | 1,12 / 1,94 |
| 200 | tecla | 12,23 / 16,67 | 0,56 / 0,93 |
| 1000 | fotograma completo | 57,06 / 72,07 | 1,11 / 1,96 |
| 1000 | movimiento | 57,68 / 69,88 | 1,12 / 2,04 |
| 1000 | arrastre | 116,83 / 132,01 | 2,33 / 4,10 |
| 1000 | rueda | 117,57 / 141,29 | 2,34 / 3,95 |
| 1000 | tecla | 57,36 / 70,56 | 1,14 / 2,03 |

### Bucle de eventos durante 20 s de turno trabajando (1000 entradas)

Simulación con `PodaTerminalApp`: un tick cada 70 ms, una entrada de herramienta nueva cada segundo, 150 eventos de arrastre en 5 s (30/s), y el programa de dibujo de cada versión (16 ms mínimo entre fotogramas en la nueva).

| Medida | Antes | Después |
| --- | ---: | ---: |
| retraso p50 | 22,92 ms | 15,84 ms |
| retraso p95 | 60,75 ms | 16,18 ms |
| retraso máximo | 3525,31 ms | 18,60 ms |
| CPU del proceso | 93,2 % | 2,0 % |
| fotogramas dibujados | 193 | 108 |

### `info.runs()` con 400 registros temporales (ms)

| Llamada | Antes | Después |
| --- | ---: | ---: |
| primera | 345,86 | 354,31 |
| siguientes (mediana) | 307,80 | 4,06 |
| siguientes (p95) | 327,57 | 4,63 |

### Procesos arrancados por minuto

Contados con un contador alrededor de `child_process` cargado en cada proceso Node (no con monitorización externa). En un minuto simulado de terminal; en las delegaciones, un CLI falso que no llama a ningún modelo, con una ejecución de unos 70 s normalizada por minuto.

| Escenario | Antes | Después |
| --- | ---: | ---: |
| terminal en reposo | 20 | 2 |
| terminal con un turno trabajando | 20 | 10 |
| una delegación | 9,4 (11 en 70 s) | 5,1 (6 en 70 s) |
| cuatro delegaciones a la vez | 37,3 (44 en 70 s) | 20,3 (24 en 70 s) |

En una delegación de 70 s, antes había 4 PowerShell al arrancar (2 identidad, 2 hora) y 4 `tasklist`; después hay 2 PowerShell (identidad, que ya da la hora) y 1 `tasklist`. El listado de procesos del cierre del runner (1 por delegación) es igual en ambos.

### Defensa y búsqueda de Windows (muestras de 5 s durante 60 s)

`typeperf` con `\Procesador(_Total)\% de tiempo de procesador`, `\Proceso(MsMpEng)\%`, `\Proceso(SearchIndexer)\%` y `\Sistema\Procesos` (nombres en español). Los porcentajes de un proceso pueden pasar de 100 porque suman todos sus hilos.

| Momento | CPU total (media / máx) | MsMpEng (media / máx) | SearchIndexer (media / máx) | Procesos (media / máx) |
| --- | ---: | ---: | ---: | ---: |
| reposo | 6,29 / 10,43 % | 5,41 / 15,44 % | 0,13 / 1,54 % | 295 / 295 |
| suite completa corriendo | 99,69 / 100 % | 297,59 / 387,14 % | 73,62 / 87,90 % | 335 / 356 |
| `node dist/src/cli.js updates --json` | 13,34 / 26,76 % | 18,75 / 49,48 % | 0,90 / 9,23 % | 295 / 298 |

Defender (`MsMpEng`) y Windows Search (`SearchIndexer`) suben a la vez que la suite y que el comando de actualizaciones. La muestra de actualizaciones fue una ejecución de 7 s dentro de los 60 s (la primera en frío tardó 36,6 s). La carpeta temporal y `~/.idu` no tienen el atributo `NotContentIndexed`; el registro de Windows Search tiene reglas `Include=0` para `Users\*\AppData\Local\Temp\` y `Users\<usuario>\.idu\`, así que quedan fuera del índice aunque el atributo no lo diga. No se tocó nada de Defender ni de Windows Search.

### Archivos creados durante la suite

Vigilancia de la carpeta temporal del sistema y de `~/.idu` durante la corrida completa (2035 pruebas, 1962 aprobadas, 73 omitidas, 0 falladas, 186 s): unas 8391 creaciones y 958 MB en la carpeta temporal, dominadas por copias de `node.exe` de 95 MB que hacen las pruebas de la sandbox (varias copias por corrida) y por `typescript` en las verificaciones; en `~/.idu` solo 10 archivos y 44 KB (sesión y algunos archivos de pruebas). Los archivos que se crean y borran entre dos eventos pueden faltar en el conteo.

## Segunda etapa: estabilidad y latencia (2026-12-23)

Mismo equipo. Ninguna medida llamó a un modelo.

| Medida | Antes | Después |
| --- | ---: | ---: |
| Parar una ejecución que está creando procesos: intentos con supervivientes | 15 de 15 (41 procesos) | 0 de 15 |
| Parar esa ejecución, mediana / máx | 144 / 181 ms | 1124 / 1291 ms |
| Parar un árbol quieto de 3 procesos, mediana | 117 ms | 771 ms |
| Comprobación al terminar una delegación sin servidores de lenguaje | 2275 ms, 1,58 s de CPU | 482 ms, 0,09 s de CPU |
| Pantalla detenida al abrir una clave para leer la cuota | 251 a 271 ms | 16 a 22 ms |
| Comprobaciones de actualizaciones en 24 h sin red | 1440 | 12 |
| Predicción de archivos: procesos de git | 6 a 17 | 5 |
| Predicción de archivos, mediana / p95 | 988 / 1449 ms | 371 / 585 ms |
| Memoria con un grupo abierto de 800 acciones | 135 MB | 15 MB |
| Reemplazar un archivo que otro programa tiene abierto unos 100 ms | falla 10 de 10 | falla 0 de 10 |

- **Parar es más lento y ya no deja procesos en la prueba.** `taskkill /T` mira el árbol una sola vez, y lo que nace mientras tanto se escapa. Ahora se vuelve a mirar hasta que no aparece nada nuevo. Ocurre en segundo plano: la pantalla no espera.
- **Si PODA desaparece, sus delegaciones terminan.** Cada una comprueba cada 3 s que PODA siga abierta. Las que se lanzan sin PODA (`idu-pi delegate`, `idu_delegate`) siguen como antes.
- **La predicción da lo mismo.** Con 12 pedidos y sin límite de tiempo, archivos, orden, línea, motivo y puntuación son iguales a los de antes. Con el límite de 1,5 s, los pedidos largos ya no se quedan cortados.
- **La memoria de la pantalla crecía con el cuadrado de las acciones de un turno.** Se guardaba cada tamaño que había tenido el grupo. Una conversación de 1500 a 2000 mensajes con cuatro delegaciones simuladas, 3000 pasos y 120 selecciones termina en 23 MB; 2000 fotogramas más sin mensajes nuevos suman 0,3 MB. Todo lo escrito, desplazado y copiado fue lo esperado, y los fotogramas comparados son idénticos a uno dibujado desde cero.
- **Un turno podía perderse de la memoria del proyecto sin aviso.** Windows no deja reemplazar un archivo que otro programa tiene abierto. Ahora se reintenta durante medio segundo como mucho, ahí y en las ediciones directas.

### Suite de pruebas

| Medida | Antes | Después |
| --- | ---: | ---: |
| Duración | 186 s (2035 pruebas) | 192 s (2053 pruebas) |
| CPU media | 99,7 % | 83,1 % |
| Defender (`MsMpEng`), media | 298 % | 221 % |
| Windows Search, media | 74 % | 60 % |
| Procesos, media / máx | 335 / 356 | 371 / 413 |
| Memoria libre mínima | sin dato | 3200 MB |
| Carpetas `idu-*` y `poda-*` que deja | unas 400 (estimado leyendo las pruebas) | 1 |

La duración no mejora: las copias de `node.exe` pesaban en Defender, no en el tiempo. La escritura temporal no se puede comparar: antes se midieron 958 MB con otro método, y después 1273 MB, de los que unos 570 MB son enlaces que no ocupan disco. Ejecutar menos pruebas a la vez tampoco ayuda: con 6 tarda 227 s y con 8, 204 s, así que se queda el valor de Node.

### Límites conocidos

- Un proceso intermedio que nace, lanza otro y termina entre dos miradas deja a su hijo sin rastro. No ocurrió en las 15 pruebas. Descartarlo del todo exige un Job Object de Windows por ejecución.
- Si Windows da el número de PODA a otro programa en menos de 3 s, la ejecución no nota que PODA se cerró y sigue hasta su propio límite de tiempo.
- `workSnapshot` lee la configuración de git dos veces por foto: unos 70 ms en total en una delegación que dura minutos. No se cambió.

Para repetirlo: `node --expose-gc scripts/poda-bench/long-session-bench.mjs` y `node scripts/poda-bench/need-bench.mjs`.

## Qué queda y por qué

- La primera llamada a `runs()` sigue leyendo los 400 registros porque necesita saber de quién es cada uno; hacerlo persistente abriría la puerta a dueños viejos.
- El fotograma sigue construyendo todas las filas de la pantalla y pintando las visibles; la caché evita el trabajo caro (Markdown, ajuste de línea y recálculo de anchuras), no la copia de filas. Bajar de aquí exigiría diferenciar filas o pintar de forma incremental.
- Cada delegación sigue arrancando el runner, el CLI, dos PowerShell de identidad y un listado de procesos al cerrar; `tasklist` se sigue llamando una vez a los 15 s y luego cada minuto.
- Defender y SearchIndexer siguen el trabajo de la suite y de `updates --json`; no se cambió su configuración ni se añadieron exclusiones.

## Cómo repetir

1. Compilar: `./node_modules/.bin/tsc -p tsconfig.json`.
2. Bancos de fotograma y eventos: `node scripts/poda-bench/render-bench.mjs` (o pasarle la carpeta del repositorio). Imprime contadores por fotograma y medianas/p95 por ronda.
3. Bucle de eventos: simular con `PodaTerminalApp` un tick cada 70 ms, una entrada nueva por segundo y 150 arrastres en 5 s con 1000 entradas; medir `perf_hooks.monitorEventLoopDelay` y `process.cpuUsage`.
4. `runs()`: crear 400 registros temporales en un `IDU_HOME` de prueba (200 de la pantalla llamada y 200 de otra) y cronometrar la primera llamada y las siguientes.
5. Procesos: cargar un contador que envuelva las funciones de `child_process` con `NODE_OPTIONS=--import`, arrancar un minuto simulado de `poll()` en un repo limpio y delegaciones con un CLI falso que duerme; contar las líneas del registro.
6. PC: `typeperf` con esos cuatro contadores, `-si 5 -sc 12`, en reposo, durante la suite y durante `node dist/src/cli.js updates --json`.
