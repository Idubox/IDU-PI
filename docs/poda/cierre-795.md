# Cierre de la issue #795: estado punto por punto

2026-12-24, rama `feat/poda-turn-ledger`. **Fusionada después en `main` (PR #857), después de la versión 2.5.0; la issue está cerrada.** Lo que sigue
es el informe tal como se escribió antes de fusionar. Índice de toda la documentación: `README.md` de esta carpeta.

## Veredicto

**Lista para cerrar cuando revises y fusiones la rama.** Los cinco criterios originales están cumplidos con simulaciones y con registros reales, sin
consumir cuota. De los 32 puntos de consolidación, 26 están hechos y 6 parciales; ninguno de los seis es un criterio original ni impide
cerrarla (qué frena a cada uno, en «Los seis parciales»). Cerrarla antes de que
el código esté en `main` dejaría la issue cerrada sin su solución.

**Lo que este cierre no afirma:** que el consejo ahorre. Faltan trabajos comprobados para saberlo (158 de 171 no tienen comprobación), y por eso la
elección aprendida sigue en sombra.

Cómo está comprobado: **S** simulación o prueba local, **H** registros históricos reales, **R** uso real.

## Criterios originales

| # | Criterio | Estado | Evidencia |
| --- | --- | --- | --- |
| 1 | A igual calidad, lo pequeño directo; lo grande delegado si protege la reserva y pasa la verificación | Cumplido | S: casos SYN-02, 13 y 14 |
| 2 | Una revisión fallida es retrabajo, no otra tarea; rehacerlo puede invertir la recomendación | Cumplido | S: SYN-04 y 10. H: el historial agrupa el reintento con su trabajo |
| 3 | Nada agotado ni excluido se recomienda; desconocido no es cero; si nadie cumple, explica y se abstiene | Cumplido | S: SYN-03, 05, 06, 07, 08, 09 y 12; prueba «What a route does not say never helps it». También en el reparto real por rol |
| 4 | Repetición offline de directo, despacho actual y consejo, con todas las medidas y lo que falta | Cumplido | S: 14 casos. H: T01, T02 y 171 trabajos locales. Tablas en `comparator.md` |
| 5 | No arranca ni gasta nada, no cambia ajustes, y sin usarlo todo sigue igual | Cumplido | S: la carpeta de datos queda idéntica byte a byte; ningún archivo del despacho de la terminal lo importa |

## Los 32 puntos

### A. Requisitos para cerrar

| Punto | Estado | Qué se hizo | Archivo o commit | Comprobado | Falta |
| --- | --- | --- | --- | --- | --- |
| A1 Tres fases | Hecho | Tabla S0/S1 por CLI; prueba nueva de sesión reanudada; qué cubre `idu_do` | `comparator.md`, `303ea56` | S | Command Code es parcial: su CLI no deja quitar los MCP |
| A2 Tres decisiones | Hecho | Delegar, a quién, auditar y abstenerse salen aparte, con motivo, alternativa y datos ausentes | `1f9b141` | S, H | — |
| A3 Límites antes del orden | Hecho | Se añadieron disponibilidad, recursos, cuenta real y límites que no se pueden garantizar | `1f9b141` | S | — |
| A4 Contar una vez | Hecho | Se quitó el doble conteo de dinero y de retrabajo | `1f9b141` | S, H | Coordinar y revisar no se reparten entre trabajos reales: desconocido |
| A5 Sin consumo | Hecho | Observado, simulado y desconocido separados | `1f9b141` | S, H | — |
| A6 Informe reproducible | Hecho | Todas las medidas pedidas; el costo por tarea queda desconocido si falta un dato | `1f9b141` | S, H | — |
| A7 Reversible | Hecho | Prueba de que no escribe y de que el despacho no lo usa | `1f9b141` | S | — |

### B. Aprendizaje y auditorías

| Punto | Estado | Qué se hizo | Archivo o commit | Comprobado | Falta |
| --- | --- | --- | --- | --- | --- |
| B1 Agente de un rol | Hecho | Nadie agotado sale elegido; si no queda ninguno, no arranca a nadie; quien se recupera vuelve; `wait` nombra al suplente | `c33c76e`, `67a331d` | S | — |
| B2 Separar por dimensiones | **Parcial** | Rol, CLI, modelo y forma de contar sí; tabla de lo que no | `adaptive-learning.md` | H | Riesgo, versión de CLI y primer token: no se añaden con tan pocos trabajos comprobados |
| B3 Terminado, verificado, disponible | **Parcial** | Cinco veredictos, gravedad, atribución; prueba de que editar después no demuestra nada | `5759f4c`, `303ea56` | S, H | Los falsos positivos no se pueden comprobar solos |
| B4 Cobertura de 30 días | **Parcial** | Se amplió la lectura a 8 MB y se avisa si no llega | `5759f4c` | S, H | De memoria, repeticiones y recursos se cuentan usos, no el trabajo que evitaron |
| B5 En sombra | Hecho | Elección y consejo de auditoría no actúan; umbrales sin cambios | `adaptive-learning.md` | H | Activarla es otra decisión |

### C. Consolidación

| Punto | Estado | Qué se hizo | Archivo o commit | Comprobado | Falta |
| --- | --- | --- | --- | --- | --- |
| C1.1 Cierre de procesos ajenos | Hecho | Solo se cierra lo que se prueba propio | `5e3e9bd`, `process-ownership.md` | S con procesos reales propios | La consola de un agente no es una frontera de seguridad |
| C1.2 Plazos de OpenCode | Hecho | 20 s y 10 min; retrasaron hasta 17.287 s en 22 de 788 sesiones | `turn-time-2026-12.md` | S, H | Verlo en un cierre tardío real |
| C1.3 Contrastar esperas | **Parcial** | Reparto del turno; la prueba colgada, principal causa, ahora se nombra y se corta | `303ea56`, `turn-analysis-2026-12-24.md` | S, H | Cuánto aguantan una espera las otras CLI |
| C1.4 #842 y #834 | Hecho | Corrección, dos revisiones independientes y una corrida real con Pi | `000d64e`, `55f0be0` y los de esta etapa | S, y #834 R | Fusionar. #834: solo está probado en real el formato de chat |
| C2.1 Mensajes nativos de Claude | Hecho | Activados y con vuelta atrás | `ae9ce0e`, `live-messages.md` | S | Verlos en tu uso normal |
| C2.2 Mapa de instrucciones | Hecho | Mapa y sincronización global con copia | `edae6b1`, `instructions-map.md` | R | — |
| C2.3 Conciliar turnos | Hecho | 19 frente a 25: sin desfase. Diferencia del 3,9 %, explicada | `turn-analysis-2026-12-24.md` | H | — |
| C2.4 `/resultados` | Hecho | Por tarea, función y versión; con tarifa, fecha y datos ausentes | `5759f4c`, `spend-telemetry.md` | S, H | — |
| C3.1 Compatibilidad | **Parcial** | Command Code por Pi, OpenCode y su CLI; Codex en lectura; Antigravity en lectura y como orquestador | `67a331d`, `pending-work.md`, `continuity.md` | R | Broker con Docker, OpenCode Go en enero, Qwen |
| C3.2 Versiones | **Parcial** | Inventario, compatibilidad y recuperación preparados | `pending-work.md` | S | Aplicarlas con PODA cerrado |
| C3.3 Temporales | Hecho | Limpiador simulado; las corridas nuevas limpian lo suyo; `Microsoft/` era solo la caché de PowerShell y se borró | `edae6b1`, `temp-folders.md` | S, H | Borrar los antiguos te toca a ti |
| C4.1 Borg, Dracula, Batatui | Hecho | Investigación cerrada: no se adopta ninguna | `external-references.md` | — | — |
| C4.2 Recuperación | Hecho, diseño | Sesión, tarea y proceso por separado; qué comprobar antes de repetir | `context-compactions.md` | — | Mostrar al volver las ejecuciones sin final |
| C4.3 Compactaciones | Hecho, en sombra | 19 medidas; tres políticas comparadas | `7680ddb`, `context-compactions.md` | H y S | Requisitos perdidos: desconocido |
| C4.4 #625 | Hecho | Sigue aparte | — | — | — |

### D. Pruebas y cierre

| Punto | Estado | Evidencia |
| --- | --- | --- |
| D1 Pruebas | Hecho | Suite completa aislada sobre el código final de esta etapa; ver abajo |
| D2 Piloto frente a Gentle AI | Hecho, sin ejecutar | `competition-design.md`: cuatro tareas, juez, costo y parada |
| D3 Documentos e índice | Hecho | `README.md` de esta carpeta |
| D4 Informe final | Hecho | Este documento |
| D5 Veredicto | Hecho | Arriba |

### Los seis parciales

| Punto | Qué lo frena | ¿Bloquea #795? |
| --- | --- | --- |
| B2 | Pocos trabajos comprobados por celda: separar más daría promedios de un caso | No; depende del uso |
| B3 | Nadie dice cuándo una revisión se equivocó | No; se anota si lo dices |
| B4 | No existe registro de lo que habría pasado sin la memoria o la mochila | No; exigiría comparar en paralelo |
| C1.3 | Medir cuánto espera cada CLI a una herramienta | No |
| C3.1 | Docker apagado; la cuenta de OpenCode Go se renueva hacia el 2027-01-05; adaptar Qwen | No |
| C3.2 | Aplicarlas con PODA cerrado | No; lo haces tú |

## Pruebas

| Qué | Resultado |
| --- | --- |
| `pnpm test` (compila y corre `scripts/run-tests-isolated.mjs`), código final | **2.180 pruebas: 2.107 bien, 0 fallos, 73 omitidas**, 214 s |
| Corrida anterior, sobre `a47d79e` | 2.179 pruebas: 2.106 bien, 0 fallos, 73 omitidas |
| Primera corrida de la CI del PR #857 | Fallos que en el PC no se ven: dos pruebas exigían la copia de Pi de los pilotos en vez de omitirse, dos simulaban en Linux algo que solo pasa en Windows, y `idu_do test` no admitía en Linux una ruta con `\`. CodeQL señaló dos líneas de los scripts del laboratorio. Corregido |
| Tras quitar Engram del PC | Una prueba dependía de que el equipo lo tuviera configurado en OpenCode. Ahora usa una configuración propia |
| Corrida anterior del mismo día | 2.172 pruebas: 2.099 bien, 0 fallos, 73 omitidas |
| Dos corridas completas anteriores del mismo día | Un fallo cada una, distinto, de la prueba y no del producto, los dos corregidos: el broker que cierra corta la conexión antes de contestar si la máquina está cargada (nunca admite la petición), y una comprobación contaba como suyo cualquier OpenCode abierto en el PC |
| Corrida anterior, sobre `303ea56` | 2.167 pruebas: 2.094 bien, 0 fallos, 73 omitidas |
| Entorno | Node 26.14.0, Windows 11, Git 2.45.1 |
| Las 73 omitidas | 67 piden Docker o contenedores Linux, que estaban apagados; 3, permisos de enlaces en este Windows; 1, una consola POSIX; 1 solo corre cuando falta el aislamiento; 1 no dice por qué |
| Segunda corrida, para leer los motivos | 1 fallo, del montaje y no de PODA: la lancé dentro de otra prueba, la ruta temporal quedó más larga y el aviso de borrado la recortó. La misma prueba pasa con la carpeta temporal normal y falla siempre con la anidada (`poda-run-tmp-roles.test.ts`) |
| Primera corrida completa | 1 fallo real: un retrabajo conocido solo como porcentaje dejó de contar. Corregido y repetida entera |
| Revisiones independientes de la etapa anterior | Dos, con otro modelo: 9 hallazgos, 8 corregidos |
| Revisiones independientes de esta etapa | Cuatro, de toda la consolidación y de sus correcciones: 7 hallazgos en procesos, avisos y esperas; 3 en #842; 9 en comparador, costos y cuotas; y #834 con Antigravity. Todo lo que podía ocurrir en el uso normal está corregido; lo demás consta en `pending-work.md`. Las correcciones de la última revisión las cubren pruebas, no otra revisión |
| Antigravity en solo lectura, real | Contesta, dice que no pudo usar la consola y termina. Antes acababa en silencio |
| Pi con solicitudes validadas (#834), real | Usó `idu_do`, siguió tras el resultado y contestó en 7 s, sin violaciones |
| Continuidad entre Claude, Antigravity y OpenCode, real | 5 de 5 datos en los cinco traspasos; nada en otro proyecto. Ver `continuity.md` |

El hallazgo que no se corrigió entero: si leer las cuotas tarda más de 3 s, un agente agotado puede salir elegido por rol. idu-pi lo vuelve a
comprobar antes de arrancarlo y pone a otro o se niega, así que no gasta. Las pausas sí se saben siempre.

## Última revisión antes de fusionar

| Punto | Resultado |
| --- | --- |
| Media por turno de `/resultados` | Era un error. La cabecera leía la cifra cruda del registro: solo contaba los turnos que la tenían, y en los registros antiguos de Claude esa cifra era el acumulado de toda la sesión. Ahora sale de la misma cuenta que la fila del orquestador y dice sobre cuántos turnos se calcula cada media. Prueba con sesiones antiguas, sesiones reanudadas, registros sin costo y un turno guardado dos veces. Ver `spend-telemetry.md` |
| Horas distintas entre la fila y la espera | No era un error: la espera se compara solo con los turnos que la midieron. Ahora la línea dice cuántos no lo hicieron y cuánto duraron |
| Cuotas de OpenCode Go, OpenRouter y Vercel | Limitación confirmada: el reparto no las lee. El comparador tenía dos defectos frente al criterio 3, corregidos: el motivo contaba la cuota entre los límites superados aunque fuera desconocida, y en modo estricto una ruta de saldo o gratuita que callaba su cuenta no se rechazaba. Ver `comparator.md` |
| Dos alertas de Dependabot | `github.com/klauspost/compress` 1.18.0, que usa `tools/poda-sh`: GHSA-259r-337f-4rfw (corregida en 1.18.7) y GHSA-fpmh-frq8-7rj8 (en 1.20.2). Subida a 1.20.2. Afectan a los paquetes `s2` y `zstd`, que `poda-sh` no incluye: solo usa `flate`. Compila sin cambiar otras dependencias; comprimir y descomprimir da el mismo archivo; pruebas del sandbox: 31 bien y 1 omitida. Las alertas se cierran al llegar a `main`. `pnpm audit`: ninguna |
| Limpieza de Gentle AI y Engram en el PC | Terminada. Siguen funcionando IDU-PI, las tres flotas, las cinco CLI, la memoria de PODA y la guía del orquestador en cada CLI. El repositorio no perdió ningún archivo |

## Qué está en sombra o en pausa

- Elección aprendida entre agentes y consejo de auditoría: se calculan y se anotan; no actúan.
- Compactaciones: se miden; no se toca cuándo ocurren.
- Comparador: solo si alguien lo pide.
- audit-2: sin pausa desde el 2026-12-24, tras su prueba real.

## Antes y después

| | Antes | Ahora |
| --- | --- | --- |
| Enter sobre un agente en `/agentes` | Solo le escribía; editarlo pedía saberse Ctrl+G | Abre todo lo que se puede hacer con él, también cambiar su función sin tocar sus permisos. Ver `guia-de-uso.md` |
| Rol con todos agotados | Arrancaba el primero de la lista | No arranca a nadie y dice por qué |
| Agente de Antigravity en solo lectura | Colgado hasta 11 min | Contesta sin la herramienta (real) |
| Prueba colgada | 10 min sin saber cuál | Nombre a los 4 min; corte a los 9 |
| Ruta sin costo conocido | Ganaba, como si costara cero | Va detrás |
| Dinero de un trabajo | Cobrado y equivalente, sumados | Uno de los dos |

## Costo y tiempo de esta etapa

| | Costo equivalente |
| --- | ---: |
| Implementación (2 agentes) | 0,31 USD: 0,20 informado y 0,11 estimado |
| Exploración (1) | 0,31 USD, informado |
| Auditorías (2) | 0,62 USD, estimado |
| Commits | 0,02 USD, informado |
| Orquestador | Se conoce al terminar el turno: `/resultados` |

Los agentes trabajaron unos 2.300 s, varios a la vez; el orquestador los esperó unos 1.000 s. Las pruebas ocuparon unos 2.140 s en 34
corridas, con tres suites completas y una prueba colgada a propósito que reveló un fallo del propio arreglo.

## Plan de pruebas reales

La 1 y la 3 están hechas, con el resultado esperado. Las demás esperan tu permiso, salvo las que ocurren con el uso normal.

| # | Prueba | Cómo | Resultado esperado | Presupuesto |
| --- | --- | --- | --- | --- |
| 1 | Antigravity en solo lectura | Quitar `paused` de audit-2, reiniciar PODA y pedirle que lea un archivo y ejecute `git status` | Contesta, dice que no pudo usar la consola, y termina en menos de 3 min | Una petición corta de la suscripción; máximo 3 min |
| 2 | Mensajes nativos de Claude | Escribir a PODA mientras trabaja | El mensaje pasa a «recibido» y se atiende en ese turno | Nada extra |
| 3 | Pi con solicitudes validadas (#834) | Un encargo corto a un agente de Pi | Contesta sin rechazo del broker | Menos de 0,01 USD |
| 4 | Broker en un piloto aislado | Encender Docker y correr primero las pruebas omitidas, que no gastan; después una misión mínima | 0 fallos; la misión lleva identificador de sesión | Pruebas: 0. Misión: sin estimación fiable; tope de 0,50 USD |
| 5 | OpenCode Go | Desde el 2027-01-05, comando en `pending-work.md` y un encargo corto | Contesta | Cuota mensual de esa cuenta |
| 6 | Datos para el aprendizaje | Pedir roles y no nombres cuando dé igual, y auditar algunos trabajos | 30 elecciones por rol, seguridad > 0,7, 40–60 % de acierto en tiempos | Nada extra, salvo las auditorías: unos 0,30 USD cada una |
| 7 | Primera ronda frente a Gentle AI | `competition-design.md` | Que se mide bien; no decide quién gana | 6–30 USD equivalentes |

**Ninguna de las que quedan hace falta para cerrar la issue.**

## Volver atrás

| Qué | Cómo |
| --- | --- |
| Un cambio de código | `git revert <commit>`; cada tema tiene el suyo |
| Quitar la pausa de audit-2 | Restaurar los dos archivos de la copia en `<IDU_HOME>/backups/` |
| Mensajes nativos de Claude | `/mensajes normal` |
| Comparador y medición de compactaciones | No usarlos: no tienen estado |
