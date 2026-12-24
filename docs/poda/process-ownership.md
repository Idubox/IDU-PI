# Propiedad de procesos en PODA e idu-pi

## El incidente

Un agente delegado ejecutó `taskkill //PID 49328 //T //F` sobre un `opencode.exe serve --service` compartido que existía desde 136 s antes de la delegación, suponiendo que «empezó a la hora de nuestra primera prueba y su padre probablemente murió». Mató 20 procesos. OpenCode 2.6.7 arranca ese servicio por sí mismo (motivo `version-mismatch`) y todas las ventanas de OpenCode del usuario lo comparten. Ningún código de limpieza de PODA participó.

## La regla

PODA y sus workers solo terminan procesos cuya propiedad está probada. Los servicios compartidos nunca se terminan, aunque desciendan de una corrida. Si no se pueden probar los descendientes, se termina solo la raíz probada y se informa `unconfirmed`.

## Cómo se prueba la propiedad

- Mientras Node tiene un `ChildProcess` que no terminó, su pid no puede reutilizarse: esa raíz está probada.
- En Windows, un solo comando PowerShell abre el proceso, compara su hora de inicio UTC en milisegundos (`SAME_START_MS = 2`) y lo termina mientras lo tiene abierto; después recorre descendientes desde `Win32_Process` hasta que no aparecen nuevos.
- Cada descendiente se compara por su **hora de creación completa** (ticks UTC de `Win32_Process`, tolerancia de 2 microsegundos). Un proceso es del árbol solo si su padre ya es del árbol y es más antiguo; un huérfano cuyo número de padre fue reutilizado nunca se sigue.
- **Primero se mira y se retiene, después se cierra.** El árbol se lista y se abre entero antes de terminar nada. Cuando un proceso de Node termina, Windows termina con él a sus hijos directos, y lo que ellos arrancaron quedaría colgando de un número que nadie vio. La primera versión cerraba antes la raíz y dejaba vivo ese nieto (Node → `cmd` → Node, como hace npm); lo descubrió la suite completa y tiene su prueba.
- Mientras un proceso está retenido su número no se reutiliza. Si un padre desapareció antes de poder retenerlo, lo que dice colgar de él no se toca y el resultado es `unconfirmed`.
- La raíz se termina primero. Si la lista de procesos no se puede leer, se termina solo la raíz y el resultado es `unconfirmed`; no hay respaldo con `taskkill /T`. Que después el hijo ya no exista no convierte ese resultado en confirmado.
- El reloj de Node puede ir unos milisegundos por detrás del que fecha los procesos: se toleran 50 ms al comprobar un hijo recién arrancado, y además tiene que ser hijo directo de PODA.
- Todos los cierres de PODA e idu-pi en Windows pasan por esta vía (`killChildTreeAsync` o `killRecordedProcess`): `runner.ts`, `compatibility.ts`, `cli-capabilities.ts`, `harness-ping.ts`, `real-executor.ts` y `ecosystem/reap.ts`. `process-utils.ts` ya no usa `/T`.

## Servicios compartidos

Tabla única en `src/poda/terminal/process-kill.ts` (`SHARED_SERVICE_RULES`), probada contra la línea de comandos propia del proceso leída del sistema:

| Nombre | Línea de comandos |
| --- | --- |
| `opencode-service` | `opencode[.exe|.cmd|.bat] serve … --service` (o `node <script> opencode serve --service`) |

Ese proceso y todo lo que cuelga de él quedan fuera del árbol que se termina. Comprobación aislada con `opencode` 2.6.7 (HOME/XDG/temp propios, sin cuenta, proveedor falso local): `opencode run` sin `--standalone` arrancó un hijo privado `opencode.exe serve --stdio --port 0`, no `serve --service`; con `--standalone` tampoco usa el servicio compartido. El ajuste oficial `--standalone` evita el servicio de fondo y es seguro; PODA ya lo pasa en stock/solo lectura/sin escritura de Engram, pero no se ha activado aquí para la ruta de escritura con Engram escribible.

## Cierre tras la respuesta final de OpenCode

Tras el `step_finish stop` se esperan 20 s; tras `background_wait`, 10 min. Solo cuando vence ese tiempo se mira una vez a los descendientes vivos; las sondas no se repiten antes de 30 s (`OPENCODE_PROBE_MIN_INTERVAL_MS`).

| Estado observado | Decisión |
| --- | --- |
| Modelo terminado, sin descendientes `work` (o solo servidores MCP/LSP) | Terminado pero abierto: cerrar la raíz y su árbol probado |
| Un descendiente `work` vivo (herramienta trabajando) | No cerrar; volver a sondear como pronto a los 30 s |
| `background_wait` con un trabajo `work` vivo | Seguir esperando hasta el límite propio de la corrida, aunque haya silencio |
| Solo un servicio compartido (y lo suyo) | Dejarlo vivo; cerrar la raíz si no hay trabajo |
| La sonda no se pudo leer (`ok: false`) | No cerrar nada; reintentar a los 30 s |
| Llegan eventos nuevos durante la sonda, otro `step_start` o reintento | Abortar el cierre |
| La corrida se canceló o venció mientras tanto | Abortar el cierre |

No cuentan como trabajo la consola que Windows da a cada programa (`conhost.exe`) ni los lanzadores de `opencode run` que se arrancan unos a otros: son el propio agente. Sin esto, una corrida terminada no se cerraría nunca.

## Permisos de escritura de OpenCode

En trabajadores OpenCode de escritura, el capsule añade al final de `permissions` reglas V2 de `shell` que niegan comandos directos que cierran procesos por nombre o pid: `taskkill*`, `stop-process*`, `pkill*`, `killall*`, `tskill*`, `wmic*delete*`, `wmic*terminate*`. Solo miran el comienzo del comando, para no bloquear una búsqueda o un commit que mencione esas palabras. `kill <pid>` de la consola sigue permitido: es la forma normal de cerrar un proceso que el propio agente arrancó. No modifica las reglas del usuario (se conservan antes, y también el `permission` legado). Probado con la versión instalada contra un proveedor falso: el escáner V2 niega también `cmd /c`, `powershell -Command` y comandos compuestos; un script propio sigue pudiendo terminar hijos. El mensaje de la versión instalada es genérico (`Permission denied: shell`), sin motivo personalizado.

## Aviso al orquestador

Al terminar una corrida, PODA lee su registro y avisa si el agente cerró procesos que no consta que arrancara: `Aviso: cerró procesos que no consta que arrancara: <comando>`. Solo vale como prueba lo que imprimió una herramienta (un trabajo de consola o un «started/iniciado» con ese pid), no lo que diga el modelo. No bloquea nada ni usa ningún modelo. Sobre 268 registros reales avisa en 8, entre ellos el del incidente. Código: `src/poda/terminal/kill-warning.ts`.

## Lo que queda débil

- En POSIX el cierre usa el grupo de procesos (`SIGKILL` a `-pid`), sin comparar nacimiento por descendiente.
- Entre la última lista y el cierre pasa un instante. Un nieto que nazca justo entonces, bajo un padre que Windows termina a la vez, puede quedar vivo.
- Si la raíz termina sola justo antes de cerrarla, se da por cerrada. Lo que hubiera dejado separado no se busca: ya nadie puede probar que es suyo.
- Un servicio compartido que no se lanzó separado muere con quien lo lanzó, también cuando este termina con normalidad.
- Un proceso separado (`detached`) cuyo padre intermedio ya murió antes de la sonda no es alcanzable por la cadena de padres; `IDU_RUN_ID` no se usa aquí (solo `leftover-servers.ts` para LSP).
- El rastreador de fin de OpenCode se desactiva si el log trae una línea JSON rota; entonces no hay cierre anticipado y manda el timeout de la corrida.
- Las reglas de shell de OpenCode no son una frontera de seguridad: un script lanzado por el worker puede cerrar procesos, y el mensaje de denegación no explica el motivo.
- La sonda de descendientes lanza PowerShell; añade su latencia al cierre (no se integra Job Object).

## Prototipo de Job Object (Windows)

En `tmp/stage5/job/` hay un ayudante PowerShell + `Add-Type` sin dependencias (`job-helper.ps1`) y un medidor (`run-proto.mjs`), sin integrar.

- Tiempo añadido: `spawn` directo de Node ~5-7 ms; el ayudante completo (arranque de PowerShell + compilación de `Add-Type` + crear job + `CreateProcess` suspendido + asignar + reanudar) ~1,2-1,3 s; dentro del ayudante, crear job + iniciar suspendido + asignar + reanudar ~16-17 ms.
- Memoria: pico contabilizado por el job ~19,9 MB para un Node ocioso y ~61,8 MB con worker + hijo separado + servicio simulado.
- Hijo separado (`detached`) dentro del job: muere al cerrar el job. Servicio simulado (`opencode serve --service`) iniciado dentro del job: también muere. Servicio compartido que ya existía fuera del job: sobrevive.
- Asignación al hijo de Node: asignar después de `spawn` mediante el ayudante tarda ~525-602 ms de extremo a extremo (arranque de PowerShell). Si el hijo espera antes de crear nietos, todos mueren con el job; si crea un nieto de inmediato, el nieto queda fuera y sobrevive. Es decir, con `spawn` + asignación posterior no se garantiza asignar antes de que empiece a crear hijos; hace falta `CREATE_SUSPENDED` o `PROC_THREAD_ATTRIBUTE_JOB_LIST`, o que el padre ya esté en el job.
- `tools/poda-sandbox/main_windows.go` ya crea un Job Object con `KILL_ON_JOB_CLOSE`, arranca con `CREATE_SUSPENDED`, asigna con `PROC_THREAD_ATTRIBUTE_JOB_LIST` (antes de ejecutar) y comprueba `IsProcessInJob`; pero siempre crea AppContainer, concede carpetas y restringe red/escritorio, y es un binario Go con spec/report propios. No se puede reutilizar tal cual para una corrida normal; su patrón de job sí. Además un job que mate todo mataría también al servicio compartido si se inicia dentro.

Recomendación: no integrar Job Object ahora; si se integra más adelante, hacerlo con un ayudante que solo cree el job (o un modo nuevo de `poda-sandbox`) que arranque suspendido con `PROC_THREAD_ATTRIBUTE_JOB_LIST`, deje fuera/rompa el servicio compartido y mantenga el cierre comprobado por nacimiento como red de seguridad.
