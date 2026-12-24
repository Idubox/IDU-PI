# Mensajes del usuario en vivo: Claude, Codex, OpenCode y Pi

## Estado

- **Implementado (sólo Claude)**: camino nativo por `stdin` JSONL (`-p` sin texto, `--input-format stream-json --replay-user-messages`,
  mismos flags limpios y `--resume`), `uuid` de nivel superior por mensaje, un solo camino por turno, `idu_do` en modo nativo no
  toma ni pega el mensaje (sólo corta el `wait` con el aviso), recibo sólo por la línea `user` de replay de nivel superior (no por
  `command_lifecycle`, ni texto, ni `message.uuid`), estados `pending`/`delivered`/`unconfirmed`, varios `result` con uso sumado y
  último coste/modelUsage, cierre de `stdin` tras el primer `result` y caída al camino viejo recordada por proceso ante fallo de
  arranque, versión sin flags, `init` sucio, `EPIPE` o entrada cerrada. El camino de siempre queda intacto cuando está apagado.
- **Encender**: `/mensajes directo` en PODA. Guarda `"claudeLiveMessages": true` en `IDU_HOME/poda/terminal.json`; la variable
  `PODA_CLAUDE_LIVE_MESSAGES` (`0`/`1`) manda sobre el archivo. Por defecto está apagado. Se fija al empezar cada turno.
- **Volver atrás**: `/mensajes normal`, desde el turno siguiente. `/mensajes` a secas dice cuál se usa. Si PODA no llegara a abrir,
  sirve `PODA_CLAUDE_LIVE_MESSAGES=0`.
- **Si falla**: el resto del proceso usa el camino de siempre y PODA lo dice en pantalla. Si la entrada se rompe a mitad de turno, el
  mensaje queda sin confirmar, no se reenvía solo y Claude termina lo que estaba haciendo.
- **En la instalación del usuario**: activado el 2026-12-24, desde el siguiente reinicio de PODA. Falta verlo en un turno real.
- **Verificado**: 24 pruebas nuevas en `test/poda-native-messages.test.ts` (más las de siempre), el harness con Claude falso y, con
  Claude Code **2.1.356** real contra el endpoint Anthropic falso en carpetas aisladas: mensaje en mitad de una herramienta, tres
  seguidos, mensaje durante la respuesta final (dos `result`), cancelar, reanudar (`--resume`) una sesión abierta por el camino
  viejo y primer mensaje de 100 000 caracteres por `stdin`. Resultado en `tmp/stage4/live/result-native-e2e.json`.

Fecha de las pruebas: 2026-12-23 (Windows 11, Node 26.14.0). Este documento no cambia código: sólo
recoge lo medido con un proveedor Anthropic falso local y lo que dicen las ayudas y esquemas instalados
de los otros CLIs.

## Cómo se probó y qué significa cada etiqueta

- **Verificado**: medido en este equipo con el harness de `tmp/stage4/live/`, un endpoint Anthropic falso
  (`lm-fake.mjs`), `CLAUDE_CONFIG_DIR`/`HOME`/`USERPROFILE` aislados dentro de la carpeta temporal y sin
  cuenta, cuota ni proveedor real. Claude Code **2.1.356**.
- **Documentado**: leído en `--help`, en la documentación instalada o en el esquema que genera el propio
  binario. No se ejecutó el flujo real de ese CLI.
- **Supuesto**: inferencia razonable que no está medida; se marca así para no venderla como hecho.

Artefactos de cada prueba: `tmp/stage4/live/result-lm-*.json`; las ejecuciones completas (peticiones,
stdout/stderr, `stdin.jsonl`, `mcp.log`, `pids.txt`) están en `tmp/stage4/live/lm-runs/<nombre>-<sello>/`.
Codex 0.180.0 se documentó con `codex app-server generate-json-schema --experimental --out codex-schema`
(`tmp/stage4/live/codex-schema/`). OpenCode 2.6.7 se consultó con su servidor local (`lm-oc-probe.mjs`)
y su OpenAPI (`tmp/stage4/live/lm-ext-opencode-openapi.json`). Pi 1.11.0 se leyó en su paquete instalado
(`docs/rpc.md`, `docs/rpc-commands.md`, `docs/json.md` y `dist/modes/rpc/rpc-types.d.ts`).

## Tabla comparativa por CLI

| CLI / versión | Canal | Grado | Steer / cola | Interrumpir | Reanudar | Recibo |
|---|---|---|---|---|---|---|
| Claude Code 2.1.356 | stdin JSONL (`{"type":"user",...}`) con `-p` sin texto, `--input-format stream-json --replay-user-messages`; inventario limpio habitual | **Verificado** en local/Windows | No hay un comando `steer` con nombre propio: lo escrito durante un tool llega tras el `tool_result`; si llega durante la respuesta final abre otro turno interno; varios seguidos se fusionan en un mensaje `system` | `control_request` con `request.subtype:"interrupt"` cierra el turno con `result subtype:"error_during_execution"` e `is_error:true`, conservando coste y uso; el proceso sigue vivo hasta cerrar stdin | `--resume` funciona en ambos sentidos (stream→`-p` y `-p`→stream) con el mismo inventario limpio | `uuid` de nivel superior → eventos `command_lifecycle` (`queued`/`started`/`completed`) y línea `user` de replay con el mismo `uuid`; un `message.uuid` se ignora y el CLI inventa otro; no hay aviso negativo si algo no entra |
| Codex 0.180.0 | `codex app-server`, JSON-RPC; `turn/start`, `turn/steer` (`expectedTurnId`, `input[]`, `clientUserMessageId`), `thread/queue/*` | **Documentado** (esquema instalado); sin prueba de ejecución | `turn/steer` mientras hay turno activo; error `activeTurnNotSteerable` cuando no se puede; `codex queue` de consola sólo encola, no tiene `--steer` | `turn/interrupt` (`threadId`, `turnId`) | `thread/resume` y `thread/fork` en el esquema | `clientUserMessageId` y notificaciones `thread/queue/changed`, `turn/completed`, `item/*`; **supuesto** que el eco sea inmediato y suficiente para un recibo exacto |
| OpenCode 2.6.7 | `opencode serve`, HTTP/OpenAPI; `Authorization: Basic base64("opencode:"+password)`; `POST /api/session/{sessionID}/prompt` (`text`, `delivery`, `id`, `resume`), `GET/PATCH/DELETE .../inbox`, `POST .../interrupt`, `GET /api/event`, `POST /api/experimental/session/{id}/wait` | **Documentado**; sólo se verificó el HTTP y la autenticación, no la entrega | `delivery:"steer"` (por defecto; entra antes de la siguiente llamada al modelo aunque haya herramientas) o `"queue"` (tras terminar, de a una); `resume:false` deja el mensaje en la bandeja sin arrancar el agente | `POST /api/session/{sessionID}/interrupt`; evento `session.execution.interrupted {reason}` | `PromptInput.resume` documentado (`false` guarda en bandeja); rutas de sesión en el OpenAPI; no probado | El `prompt` devuelve un `Session.Inbox.User` con `id` reutilizable de forma idempotente (mismo `id` devuelve el original; reutilizarlo en otra sesión u otro tipo da 409); eventos `session.inbox.enqueued/delivered/cancelled` y `session.inbox.delivery.changed` |
| Pi 1.11.0 | `pi --mode rpc`, comandos JSONL por stdin; `prompt` con `streamingBehavior:"steer"|"followUp"`, `steer`, `follow_up`, `abort`, `clear_queue`, `set_steering_mode`, `get_state` | **Documentado** (paquete instalado); sin prueba de ejecución | `steer` entra después de que el turno assistant actual termine sus herramientas, antes de la siguiente llamada al modelo; `followUp` espera a que el agente pare; `streamingBehavior` es obligatorio durante streaming si no se usa un comando de extensión; `set_steering_mode`: `"all"` o `"one-at-a-time"` | `abort` y esperar el evento `agent_settled {aborted}` (no confundir con `agent_end`) | Opciones normales de sesión de la CLI y `switch_session` por RPC (`sessionPath`); no probado | Respuesta del comando con `data.disposition` (`handled`/`queued`/`started`) y eventos `queue_update {steering, followUp}`; **supuesto** que alcance como recibo de entrega efectiva, porque el propio documento avisa de que `queued` no garantiza que siga en cola |

### Qué costaría adoptarlo en los otros tres CLIs

- **Codex**: es el más cercano a lo que ya hace PODA si se acepta cambiar de `-p` a `app-server`. Hay que
  abrir un proceso JSON-RPC, guardar `threadId` y `turnId`, mandar `turn/steer` con `expectedTurnId` y un
  `clientUserMessageId` por mensaje, escuchar notificaciones y manejar `activeTurnNotSteerable`. Coste
  medio: adaptador de transporte y de eventos, más pruebas de concurrencia; el recibo exacto por
  `clientUserMessageId` es **supuesto** hasta probarlo.
- **OpenCode**: el contrato es el más explícito (idempotencia por `id`, `delivery` con dos modos, bandeja
  consultable/modificable, interrupción y evento SSE). El coste es medio-alto: hay que levantar `serve`,
  autenticarse con Basic, gestionar la sesión y el flujo de eventos, y traducir `resume:false`/bandeja a
  los estados de PODA. La entrega en vivo no está verificada.
- **Pi**: el modo RPC ya está pensado para un cliente que maneja turnos y colas; `steer`/`follow_up`,
  `abort`, `clear_queue` y `queue_update` cubren casi todo. El coste es el más bajo de los tres si PODA
  acepta el protocolo de eventos de Pi (`agent_settled` como fin real, no `agent_end`) y cambiar la
  extensión/inyección actual por el flujo RPC; falta probar el recibo efectivo.

## Los siete puntos

### 1. Mensaje durante la respuesta final y mensaje justo después del `result`

**Verificado.** Sí produce un segundo turno interno: en `s1a` hubo 3 peticiones y **2 `result`** en la
misma sesión (`dbc967eb-…`): `FINAL_ANSWER_1A` (`num_turns:2`, `total_cost_usd:0.0010203`,
`usage` con 230 de entrada, 103 de caché leída y 55 de salida; `modelUsage` del modelo con
`inputTokens:230`, `outputTokens:55`, `cacheReadInputTokens:103`, `cacheCreationInputTokens:0`) y después
`ANSWER_AFTER_MIDFINAL` (`num_turns:1`, `total_cost_usd:0.0016356`, `usage` 130/53/35; `modelUsage.inputTokens`
acumulado 360). El mismo patrón aparece en `s1b` (`FINAL_ANSWER_1B` y `INTERNAL_TURN_2_ANSWER`, resultados
en `rawResultEvents`). El texto de la primera respuesta se queda en el primer `result`; antes del segundo
sale otro `system/init`. Ojo para la contabilidad: dentro de una sesión, `usage` es del resultado/turno,
mientras que `total_cost_usd` y `modelUsage` son acumulados de la sesión (no sumar los dos).
Evidencia: `result-lm-s1a-during-final.json`, `result-lm-s1b-after-result.json`.

### 2. Cerrar stdin justo después del `result`, tras escribir unos milisegundos antes

**Verificado.** No se perdió ninguno de los cuatro huecos probados: `gap90` (escritura 96 ms antes del
`result`), `gap15` (17 ms), `writeclose` (0 ms, escribir y cerrar a la vez) y `post`. En todos hubo 3
peticiones, 2 resultados (`FINAL_ANSWER_2` con `num_turns:2` y `SECOND_INTERNAL_TURN_AFTER_CLOSE` con
`num_turns:1`), salida 0 y `stderr` vacío. Secuencia observada: `result` → `system/init` → línea `user`
de replay → `assistant` → segundo `result`. **No hay señal en stdout que diga con certeza que un mensaje
no fue tomado**: el único recibo positivo es la línea `user` de replay (y, si se envía `uuid` de nivel
superior, `command_lifecycle`). Sin recibo, PODA no debe borrar el mensaje ni darlo por perdido; debe
conservarlo como no confirmado y no reenviarlo solo.
Evidencia: `result-lm-s2-gap90.json`, `result-lm-s2-gap15.json`, `result-lm-s2-writeclose.json`,
`result-lm-s2-post.json`.

### 3. Varios mensajes durante una misma herramienta

**Verificado.** Con tres mensajes A, B y C durante un `idu_do wait` de 5 s (`s3`, sesión
`04b01953-…`) hubo 2 peticiones y un solo `result` (`ANSWER_3`, `num_turns:2`). En la siguiente petición
aparecen, después del `tool_result`, dentro de un mismo mensaje `role:"system"` fusionado, en el orden
A, B, C. Cada mensaje genera su propia línea `user` de replay, también en orden, así que no se pierde la
individualidad para el recibo. A y C llevaban `uuid` de nivel superior y recibieron su `command_lifecycle`
`queued`/`started`/`completed` y un replay con **su mismo `uuid`**; B sólo llevaba `message.uuid`, el CLI
lo ignoró, le puso un `uuid` sintético (`472018fa-…`) y no emitió `command_lifecycle`. Por tanto el
recibo exacto exige un `uuid` de nivel superior elegido por el emisor, nunca `message.uuid`.
Evidencia: `result-lm-s3-several-during-tool.json`.

### 4. Espera larga de `idu_do` y combinación con la señal de salida anticipada

**Verificado.** En `s4a`, con un `idu_do wait` de ~14 s, el mensaje escrito en 2445 ms esperó hasta que
terminó el tool: la siguiente petición fue en 16068 ms (13623 ms de espera) y salió un solo
`ANSWER_4A`. En `s4b`, el tool volvió antes por la señal (`mcp.log`: «tool_call returning after 522ms
(signal)»): el mensaje se escribió en 2553 ms, la petición 2 llegó en 2580 ms (27 ms después) y hubo un
solo `ANSWER_4B`. En la petición 2 se ve el `tool_result` con el texto exacto
**`the user wrote to you; the message follows`** y a continuación un mensaje `role:"system"` con el texto
íntegro del usuario precedido de `The user sent a new message while you were working:` y seguido de la
explicación de que Claude Code lo presenta así a mitad de turno. La combinación funciona: el tool no
lleva el texto, sólo avisa, y el nativo llega en la misma siguiente petición.
Evidencia: `result-lm-s4a-long-wait.json`, `result-lm-s4b-early-signal.json`.

### 5. `--resume` en los dos sentidos e inventario limpio

**Verificado.** `5a` (base abierta con stream-json y reanudada con la forma actual `-p <text>`, stdin
ignorado) y `5b` (base abierta con `-p <text>` y reanudada con stream-json) terminan con código 0 y el
mismo inventario limpio en el `system/init`: un solo tool `mcp__idu-pi__idu_do`, un solo MCP
`idu-pi` (`status:"connected"`, `source:"dynamic"`), 0 comandos slash, 0 skills, los mismos agentes
(`claude`, `Explore`, `general-purpose`, `Plan`, `statusline-setup`) y los mismos plugins. La única
diferencia de `capsHash` en el resumen era un artefacto de resumir el init (el resumen de `base` omitía
`capabilities`); los `initRaw` de 5a y 5b coinciden. En 5a el historial se reprodujo bien (primer
mensaje, `tool_use`, `tool_result`, mensaje `system` persistido y respuesta base); 5b hizo 1 petición y
respondió `STREAM_RESUME_ANSWER_5B` (`num_turns:1`) en la sesión `1d323dd7-…`.
Evidencia: `result-lm-s5a-resume-current.json`, `result-lm-s5b-resume-stream.json`, `lm-s5.out.json`.

### 6. `control_request` con `interrupt` por stdin

**Verificado.** Se envió `{"type":"control_request","request_id":"req_…","request":{"subtype":"interrupt"}}`
en dos escenarios (durante una respuesta y durante un tool largo de 15 s). El CLI respondió con
`control_response` y cerró el turno con un `result` **`subtype:"error_during_execution"`,
`is_error:true`**, sin campo `result` de texto. Aun así **conserva las cifras**: `total_cost_usd:0.0004751`,
`usage`, `modelUsage`, `num_turns:3`, `duration_ms` (1345/1220 ms), `session_id` y demás metadatos; el
código de salida fue 0 y el proceso siguió vivo hasta cerrar stdin. Por tanto no es una respuesta normal:
PODA debe tratarlo como cancelación/error y no añadir un segundo mensaje de «turno fallido».
Evidencia: `result-lm-s66a-interrupt.json`, `result-lm-s66b-interrupt.json`.

### 7. Primer mensaje de 100 000 caracteres por stdin frente al límite de Windows

**Verificado.** Con la forma actual (`-p <text>`) y 100 000 caracteres, el proceso ni arranca:
`spawnSync … claude.exe ENAMETOOLONG`. La sonda de límite de línea de comandos midió unos 32 737
caracteres totales de línea (32 675 utilizables en el argumento del hijo). Por stdin stream-json, el
primer mensaje de 100 000 caracteres llegó completo: `sentLength:100000`, `deliveredLength:100000`,
`exact100k:true`, `markerAtEnd:true`, 1 petición, respuesta `ANSWER_100K` en ~2 s y 0 líneas de replay.
Evidencia: `result-lm-s7-size.json`.

## Diseño mínimo recomendado para Claude

La idea es **un solo camino de entrega por turno**: o el nativo (Claude con stream-json por stdin) o el
actual (texto en `-p` + `idu_do` saca el mensaje de la bandeja y lo pega en el resultado). Nunca los dos
a la vez.

1. **Modo nativo**: en Claude, lanzar con `-p` sin texto, `--input-format stream-json
   --replay-user-messages` y los mismos flags limpios de siempre. La primera instrucción y cada mensaje
   en vivo van como líneas JSON `{"type":"user","uuid":"<uuid>","message":{"role":"user","content":…}}`
   por stdin. El `uuid` lo genera la pantalla y va en el nivel superior (no dentro de `message`).
2. **Un solo camino**: la bandeja de archivos actual sigue siendo el respaldo y la fuente del aviso para
   cortar esperas, pero en modo nativo `idu_do` **no llama a `take()`** ni pega el texto en el
   `tool_result`; sólo avisa «the user wrote to you; the message follows». El archivo se limpia/marca
   cuando llega el recibo nativo. Si el turno no usa modo nativo (bandera apagada, versión sin soporte,
   fallo al lanzar o al validar el `init`), se usa exactamente el camino de hoy.
3. **Recibo exacto**: `PodaTurnOutbox.heard` sólo marca `delivered` cuando llega un evento de stdout
   parseado como JSON de nivel superior con el mismo `uuid`: línea `user` de replay con `isReplay:true`
   o `command_lifecycle` asociado a ese `command_uuid`. Un `message.uuid` no cuenta. Sin recibo no se
   marca entregado ni se borra: el mensaje queda pendiente/no confirmado, como `tellUnconfirmed`; no se
   reenvía automáticamente para no duplicar si entró y el recibo no se vio.
4. **Fin de turno**: al ver el primer `result`, dejar de aceptar mensajes para ese turno y cerrar stdin
   (`child.stdin.end()`); las líneas ya escritas antes del `result` se procesan igual y pueden producir un
   segundo `result` (punto 2). Hay que seguir leyendo hasta `close` y aceptar **varios `result`** en el
   mismo proceso, validando que cada `system/init` nuevo tenga el mismo inventario limpio; no disparar
   la violación «más de un resultado». Los mensajes escritos después del primer `result` pertenecen al
   turno siguiente.
5. **Coste y uso con varios `result`**: sumar `usage` de todos los resultados del proceso; de
   `total_cost_usd`/`modelUsage` tomar el último valor acumulado y, si la sesión está reanudada, restar
   el acumulado previo de la sesión (no sumar los totales de cada resultado). `num_turns` es por
   resultado en lo verificado (2 + 1 en `s1a`); si se muestra el total, sumarlo y comprobarlo en tests.
6. **Esperas largas**: en modo nativo, `idu_do wait` sigue despertando por la llegada del mensaje en la
   bandeja y devuelve el aviso corto, para que el siguiente request lleve el `tool_result` y el mensaje
   nativo en la misma petición (punto 4). Si el modelo sigue trabajando, el mensaje espera al siguiente
   `tool_result`; si la herramienta no es `idu_do` o no está en `wait`, el mensaje espera a que termine
   la herramienta.
7. **Contenido no confiable**: el resultado de una herramienta o de un agente nunca se promueve a
   mensaje de usuario. En modo nativo el `tool_result` no contiene el texto (sólo el aviso), y el recibo
   se obtiene sólo de eventos JSON de nivel superior, nunca buscando subcadenas como `USER_MARK` o
   «The user sent a new message» dentro de texto libre. El camino viejo conserva su marca y su
   saneado. Todo texto de usuario sigue pasando por `isSecret` antes de salir.
8. **Cancelación**: para parar de verdad, `cancel()` puede cerrar stdin/`terminate()` como hoy. Si se
   usa `control_request interrupt`, recordar que el `result` es `error_during_execution` con
   `is_error:true`: hay que marcarlo como cancelado/error (no como respuesta válida) y conservar sus
   cifras de coste; el proceso sigue vivo hasta cerrar stdin, así que después se cierra igualmente.
9. **Interruptor y vuelta atrás**: bandera de entorno propuesta `PODA_CLAUDE_LIVE_MESSAGES=1` (por
   defecto apagada hasta que pasen las pruebas; encender por configuración). Apagada reproduce al
   detalle el `-p <text>` + bandeja de hoy. Además, si al abrir el modo nativo falta la capacidad/versión
   o el `init` no es limpio, se detiene ese turno y el siguiente vuelve solo al camino actual; como
   `--resume` funciona en ambos sentidos (punto 5), no hay que migrar sesiones ni limpiar estado. Para
   apagar en caliente: poner la variable a `0` y empezar un turno nuevo; el turno en curso se cierra con
   stdin/`terminate()`.

## Dónde cambiaría el código (estimación gruesa)

Los números de línea son del árbol actual (rama `feat/poda-turn-ledger`, con cambios locales ajenos a
esta tarea) y pueden moverse; las líneas son una estimación, no una medición.

| Archivo / zona actual | Cambio propuesto | Líneas aprox. |
|---|---|---|
| `src/poda/terminal/orchestrator.ts:107-140` (`PodaOrchestratorCall`, `params.send`) | Añadir `native`, `deliver(text, uuid)` y `closeInput()`; la interfaz `send` actual queda para el camino viejo | 12–18 |
| `orchestrator.ts:143-158` (`claudeCleanArgs`) | En modo nativo quitar `-p <text>` y añadir `--input-format stream-json --replay-user-messages`; conservar flags limpios y `--resume`/`--session-id` | 8–12 |
| `orchestrator.ts:306-334` (`writeIduDoMcpConfig`) | Pasar `PODA_DO_NATIVE_MSGS=1` al entorno de `idu_do` para que no consuma la bandeja | 2–4 |
| `orchestrator.ts:330-362` (`ClaudeStreamState`, `newClaudeStreamState`) | Lista de resultados, textos por resultado, bandera nativa y uso acumulado por resultado | 10–18 |
| `orchestrator.ts:401-469` (`readClaudeStreamLine`) | Permitir varios `system/init` y varios `result` en nativo; quitar la violación de línea 445; recoger todos los resultados y validar cada inventario | 25–40 |
| `orchestrator.ts:707-805` (política, lanzamiento limpio y `spawn`) | Elegir nativo/actual; `stdio` con stdin `pipe` sólo en nativo; escribir la primera línea JSON con `uuid`; exponer `deliver`/`closeInput`; manejar `EPIPE`/cierre | 35–55 |
| `orchestrator.ts:804-838` (cierre y validación) | Aceptar y combinar varios resultados; esperar `close` tras cerrar stdin; no marcar violación por el segundo `result`; calcular uso final | 20–35 |
| `src/poda/terminal/turn-usage.ts:398-435` (lectura de `result`) | Acumular `usage` de cada resultado y no pisar el anterior; guardar el último acumulado de sesión y el `numTurns` total; `resumedClaude` en `636-665` se mantiene y se aplica al último resultado | 25–40 |
| `src/poda/terminal/user-inbox.ts:87-185` (`PodaTurnOutbox`) | `uuid` por mensaje de nivel superior; `heard` parsea eventos superiores y marca sólo por `uuid`/lifecycle; limpieza del archivo al recibir recibo; conservar HMAC para el respaldo | 35–55 |
| `user-inbox.ts:203-330` (`PodaUserInbox`, `takeUserInbox`, `inboxEnv`) | Bandera nativa; el `watch` sigue avisando pero `take()` no consume/renombra; el respaldo queda intacto cuando la bandera está apagada | 15–30 |
| `src/poda/terminal/delegate-server.ts:1243-1265` (`answerOf`) | Texto del aviso en nativo: sólo «the user wrote to you; the message follows…», sin incrustar el mensaje ni `USER_MARK` | 8–15 |
| `delegate-server.ts:1560-1604` (`USER_MARK`, bandeja de `answerOf`) | En nativo no llamar a `take()`; mantener `watch` y el saneado del camino viejo | 10–18 |
| `delegate-server.ts:2729-2755` (lectura de entorno) | Leer `PODA_DO_NATIVE_MSGS` y pasarlo a opciones; no cambia el formato de los archivos de bandeja | 5–10 |
| `src/poda/terminal/conversation.ts:1990-2018` (envío de usuario) | En vivo nativo, enviar por `deliver` si está abierto; si no, encolar para el siguiente turno | 12–20 |
| `conversation.ts:2307-2423` (`askOrchestrator`, `live`, `onLine`) | Crear el outbox nativo, conectar `deliver`/`closeInput`, marcar recibo por `uuid`, combinar resultados y aplicar el fallback | 35–55 |
| `conversation.ts:405-410` (`cancel`) y `1714-1730` (`newSession`) | Devolver/retener pendientes sin doble envío; cerrar stdin o cancelar el proceso | 8–15 |
| `src/poda/terminal/render.ts:40-42` y `964` | Reutilizar `pending`/`delivered`/`unconfirmed`; como mucho retocar el texto de estado para el nativo | 0–6 |
| `test/poda-live-messages.test.ts` | Ampliar con los casos de la sección siguiente (referencia actual del módulo) | 250–450 |

## Pruebas que habría que escribir

1. **Argumentos y arranque**: con la bandera encendida, `claudeCleanArgs` no mete `-p <text>`, sí
   `--input-format stream-json --replay-user-messages`, mantiene los flags limpios y `--resume`;
   `spawn` usa stdin `pipe`, escribe la primera línea con `uuid` y el primer mensaje de 100 000
   caracteres no pasa por la línea de comandos.
2. **Recibos del outbox**: sólo un `uuid` de nivel superior con `command_lifecycle` o replay
   `isReplay:true` marca `delivered` una sola vez; un `message.uuid` no vale; sin recibo queda pendiente
   y no se borra ni se reenvía; un recibo sintético o de otro mensaje no marca; el HMAC del camino
   viejo no cambia.
3. **Integración con el proveedor falso** (reutilizando el patrón de `tmp/stage4/live/`): mensaje
   durante un tool corta la espera y en la petición siguiente aparece `tool_result` con el aviso y el
   mensaje `system` nativo; varios mensajes durante un tool se respetan en orden y con recibos
   separados; mensaje durante la respuesta final produce dos `result` y PODA conserva ambos textos y el
   uso/coste correcto; mensaje escrito justo antes de cerrar stdin no se pierde; uno escrito después del
   cierre pertenece al turno siguiente.
4. **Un solo camino**: en nativo `idu_do` no llama a `take()` y el `tool_result` nunca incluye texto del
   usuario; un `USER_MARK` o un texto «The user sent a new message…» fabricado por una herramienta o un
   agente no se convierte en mensaje de usuario ni en recibo; con la bandera apagada, el camino viejo
   sigue sacando y pegando el mensaje como ahora.
5. **Pantalla y estados**: `pending` → `delivered` con recibo; `unconfirmed` no se reenvía solo;
   pendientes al cancelar se devuelven o se guardan para el próximo turno; `newSession` no los manda a
   la sesión nueva; el texto visible es el correcto en nativo y en respaldo.
6. **Varios resultados y coste**: sesión nueva con dos `result` (`usage` se suma; `modelUsage` y
   `total_cost_usd` se toman del último sin sumar); sesión reanudada con dos `result` no cuenta dos veces
   lo anterior; `num_turns` total coherente; el inventario limpio de cada `init` se valida y un inventario
   distinto en el segundo `init` sí corta.
7. **Interrupción y cancelación**: `control_request interrupt` se acepta, llega `control_response` y un
   `result` con `is_error:true`/`error_during_execution`; PODA lo marca cancelado/error, conserva el
   coste, no añade otro error y el proceso se cierra con stdin/`terminate` sin quedar vivo.
8. **Reanudación e inventario**: `--resume` en ambos sentidos conserva el inventario limpio (1 tool, 1 MCP,
   0 slash, 0 skills); los `initRaw` coinciden; los casos de inventario sucio siguen fallando.
9. **Límites y errores de escritura**: 100 000 caracteres por stdin; `EPIPE` o escribir con stdin ya
   cerrado deja el mensaje pendiente para el turno siguiente sin tumbar la pantalla; un fallo al lanzar
   o un `init` inválido cae al camino actual y no deja procesos huérfanos.
10. **Bandera y compatibilidad**: apagada reproduce exactamente los argumentos y el flujo actuales; un
    turno nativo y el siguiente en respaldo comparten sesión y no duplican mensajes; no se toca el
    formato de los archivos `.json`/`.taken`/`.back` existentes.

## Riesgos

- **Dependencia de una versión concreta (verificado)**: todo lo de Claude es de 2.1.356 en Windows. Una
  actualización puede cambiar el formato de `command_lifecycle`, el texto del aviso o la fusión. Mitigación:
  bandera, comprobación de capacidad/versión, y caída al camino actual. Otras versiones o sistemas no
  están probados (**supuesto**).
- **Varios `result` y contabilidad (verificado)**: `usage` es por resultado; `total_cost_usd`/`modelUsage`
  son acumulados de sesión. Sumar ambos o tratar el segundo `result` como violación rompe el turno o
  duplica coste. Hay que diferenciar el acumulado en sesiones reanudadas y cubrirlo con tests.
- **Carrera al cerrar stdin (verificado en parte / supuesto en el resto)**: en los cuatro huecos probados
  no se perdió nada, pero no existe aviso negativo; si el cierre o la muerte del proceso ocurren antes de
  que la línea salga del pipe, el mensaje puede perderse. Mitigación: conservar el pendiente, no
  reenviarlo solo sin recibo y devolverlo al editor o al turno siguiente.
- **Fusión de mensajes (verificado)**: varios mensajes seguidos llegan al modelo dentro de un mismo
  `system` con el preámbulo de Claude Code, aunque los recibos sean individuales. No hay que contar el
  preámbulo como mensaje del usuario ni asumir un bloque separado por mensaje.
- **Contenido no confiable (supuesto/diseño)**: aunque el CLI separa los eventos JSON, cualquier recibo
  basado en buscar texto dentro de salidas de herramientas sería falsificable. Hay que parsear sólo
  eventos de nivel superior y mantener el saneado del camino viejo.
- **`interrupt` no es una respuesta normal (verificado)**: devuelve `is_error:true` y
  `error_during_execution`, sin texto de respuesta; conserva coste/uso y deja el proceso vivo. Tratarlo
  como éxito o como fallo genérico añade mensajes erróneos.
- **Herramientas que no son `idu_do` (verificado por diseño)**: el mensaje espera a que terminen; sólo
  `idu_do` en espera puede cortar antes por la señal. Un `wait` que no mire la bandeja puede bloquear
  hasta minutos.
- **Línea de comandos de Windows (verificado)**: el modo nativo resuelve el primer mensaje por stdin,
  pero los argumentos de configuración/MCP y las rutas siguen en la línea de comandos; no conviene
  meter textos grandes ahí. En otros sistemas el límite es distinto (**supuesto**).
- **Procesos y pipes (supuesto)**: dejar stdin abierto o no cerrarlo tras el primer `result` puede dejar
  el proceso vivo; si el cierre de stdin no basta, hace falta el `terminate()` con plazo actual y
  limpiar listeners. Es un riesgo de fuga de recursos y de turnos colgados.
- **Otros CLIs (documentado)**: Codex, OpenCode y Pi tienen protocolos distintos y no están probados en
  ejecución; sus costes de adopción son medios o altos y el recibo exacto de Codex/Pi es **supuesto**.
- **Seguridad (diseño)**: el mensaje nativo entra directo al modelo; debe seguir pasando por `isSecret`,
  y el `uuid`/recibo no debe poder inyectarse desde una herramienta. Los permisos del directorio de
  bandeja y el HMAC del respaldo se mantienen.

## Cómo apagarlo

- **Interruptor propuesto**: `PODA_CLAUDE_LIVE_MESSAGES=0` en el entorno del proceso que lanza PODA.
  Apagado, el orquestador usa `-p <text>` y `idu_do` consume la bandeja como hoy; no hay cambio de
  formato ni de sesión. Para volver a encenderlo, `=1` y un turno nuevo.
- **Caída automática por turno**: si la bandera está encendida pero Claude no acepta los flags, el
  `system/init` no es limpio o el arranque falla, se detiene el intento y el turno siguiente se abre con
  la forma actual; `--resume` es compatible en ambos sentidos (punto 5).
- **Apagado en caliente**: poner la variable a `0` y, si hay un turno en curso, cancelarlo con el
  `cancel()` actual (cierre de stdin/`terminate()`) para que no quede el proceso esperando; los mensajes
  pendientes se devuelven o se guardan para el próximo turno.

## Alcance y lo que no se probó

No se tocó `src/`, `test/` ni `scripts/`, ni se hizo commit. No se usó cuenta, cuota ni proveedor real:
todo Claude pasó por el endpoint falso local. No se probó la ejecución real de Codex, OpenCode ni Pi
(sólo sus ayudas/esquemas/OpenAPI), ni otros sistemas operativos, ni cargas concurrentes de varias
pestañas. Las etiquetas **Documentado** y **Supuesto** de la tabla indican exactamente hasta dónde llega
cada afirmación.
