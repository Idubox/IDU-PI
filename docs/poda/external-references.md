# Referencias externas: borg, dracula y batatui

Lectura estática de tres clones (solo datos; no se ejecutó, compiló ni instaló nada). Fecha de lectura: 2026-12-23.

| Repo | Commit leído | Lenguaje | Licencia | Tamaño | Actividad |
|---|---|---|---|---|---|
| joydle/borg | `7030d45` (2026-11-18) | Rust (Tokio) | Apache-2.0 / MIT | ~28.6k líneas (borg + borg-loop) | commits hasta 2026-11 |
| danieljvdm/dracula | `8407c63` (2026-12-23) | Blood + C | MIT | ~6.4k líneas Blood + C nativo | HEAD 2026-12-23 |
| orhun/batatui | `148b86c` (2026-12-23) | Blood | MIT | 37 ficheros `.blood`, 6.6k líneas | HEAD 2026-12-23 |

## borg: supervisión, presupuestos, cancelación, recuperación

Qué es: agentes/orquestación en Rust con superviviencia de hijos, presupuestos de sesión y checkpoints. Aviso: la supervisión es casi toda **en proceso** (tareas Tokio), no de procesos del sistema.

- **Prueba de que un proceso es suyo**: no la hay. No compara hora de inicio ni comprueba dueño. `borg-sandbox` solo agrupa el hijo (`process_group(0)`, `tokio_backend.rs:265`) y en Windows mata solo el hijo directo, sin job object (`tokio_backend.rs:54-67`).
- **Reúso de PID**: única defensa, en `GroupKill` (`tokio_backend.rs:136-170`): tras matar el grupo al salir el líder, desarma el `pgid` para no lanzar `killpg` sobre un grupo ajeno. El comentario afirma que el id del grupo no se reutiliza mientras el líder no se cose (`:155-158`). No hay verificación de arranque. `borg-mcp` no verifica nada: `kill_on_drop(true)` (`client.rs:437`), `start_kill()` al exceder línea (`:478`), cierre ordenado: cierra stdin, espera 3 s (`SHUTDOWN_GRACE`, `:51`) y luego `kill().await` (`:541-548`).
- **Cancelación**: token asíncrono propagado padre->hijos (`supervisor.rs:8-10`, `:34-55`). Orden en ejecución: comprueba cancelación en el límite (`executor.rs:790-800`, `:1143-1148`), emite `BorgEvent::Cancelled` con motivo `parent_cancel` y devuelve `BorgError::Cancelled`; al cancelar un proceso: `group.kill()` (SIGKILL al grupo), `child.kill().await`, aborta los lectores (`tokio_backend.rs:298-304`). Es decir: aviso de evento -> SIGKILL grupo -> matar hijo -> cerrar pipes.
- **Presupuestos**: rasgo `Budget` con `remaining()` y `admit_parallel(branches, min)` antes de lanzar ramas (`budget.rs:86-154`); rechaza o admite parcialmente. `ParallelAdmission` evita abrir ramas que no caben. Además `MeltdownPolicy` por defecto 20 reinicios en 60 s compartido entre hermanos (`meltdown.rs:6-22`, `:60-66`), y poseedor del `MeltdownLedger` en `executor.rs:140-144`.
- **Recuperación tras caída**: solo estado lógico de composición. `CheckpointStore` `save/load/delete` (`checkpoint.rs:142-151`); `Snapshot` guarda `HandoffState`, rutas de composición completadas y huella estructural (`checkpoint.rs:12-31`, `:73-92`); políticas `OnLoopIteration` (por defecto), `OnEveryStep`, `Manual`. **No** guarda eventos por paso ni llamadas LLM en vuelo; al reanudar se re-ejecuta el paso interrumpido. **No** recupera procesos hijos del sistema: si el proceso murió, no hay nada que relanzar. `borg-loop` tiene `ActorStore` con `save/load/delete` (`store.rs:39-47`), checkpoint periódico (`runtime.rs:64-68`) y final solo en salida ordenada, saltado en pánico/terminal/suspendido (`runtime.rs:352-366`; inferencia: sin failover de actor).

## dracula: estado durable en SQLite y recuperación

Qué es: motor experimental (Blood) de agentes que "paran, esperan y siguen"; sin release. **No hay SQLite para estadísticas**: la única SQLite es la de estado durable; `usage` viaja dentro del checkpoint (`agent/store.blood:212-213`). El prototipo `lab/` tiene otra SQLite sencilla (tablas `events`, `history_log`; `lab/sqlite/journal.c:41-43`) usada por `lab/recovery.py` para probar caída y reconciliación (fase `Unknown`, `spent==1`), no para métricas.

- **Almacén** (`agent/store.blood`): `Record{collection,id,group,revision,data,done}`, escrituras optimistas `expected: Option<u64>`, flux `Entry` solo al final del stream (`at == longitud`), `StoreError{NotFound,Stale,Unavailable,Corrupt}`; un solo escritor por store vía `flock` sobre `<db>.lock` (`native/sqlite/bindings.c:94-95`). SQLite WAL + `synchronous=FULL`, `user_version=3` (`:115-133`).
- **Transacción**: `Store.commit` agrupa escrituras y entradas; `ab_write` falla si `changes != 1`; `SET_DONE` solo toca `done` si cambia (`bindings.c:33-39`, `:215-235`). `INSERT`/`APPEND` con condición de posición y clave de conversación inmutable (`:28-36`).
- **Qué se persiste y en qué orden**: aceptación (binding, input, request key) una vez; historia append-only compartida por conversación; checkpoint JSON pequeño con fase, usage, lote de herramientas y hijos (`docs/limits.md` "Storage"; `agent/store.blood:267-290`, `:303-337`).
- **Caída**: al cargar, `recover` convierte `ModelInFlight` en `Ready`; un lote `Tools` se valida contra la respuesta guardada; operaciones despachadas sin resultado pasan a `Unknown` (nunca repetir) o `Pending` si el spec es idempotente/reintentable (`agent/engine.blood:61-87`). `docs/limits.md`: solo `ReadOnly` e `Idempotent` se repiten; un `Never` incierto necesita resolución humana; errores de store nunca asientan el run, se recarga el último checkpoint; sin supervisor de fondo ni failover de lease; un solo hilo escritor; max 64 hilos.
- **Mínimo para recuperar en PODA**: hoy hay registro atómico por run con `sessionId`, `pid`, `pidStartedAt`, `runnerPidStartedAt`, log y worktree (`src/process-manager.ts:795-827`, `:1160-1210`; `src/runner.ts:474-535`). Recuperables: el run y su sesión CLI si el proceso murió, porque `sessionId` y worktree persisten y `resumeHint` ya lo sugiere (`process-manager.ts:1202`). No recuperables sin cambio: el proceso hijo (se mata y se marca `failed`), el paso en curso y el lote de herramientas en vuelo; haría falta un checkpoint por paso con fase, uso, lote y clave de idempotencia, y al cargar decidir repetir solo lecturas/idempotentes y marcar inciertas las demás.

## batatui: interfaz

Qué es: porta experimental de Ratatui a Blood (widgets y apps). No tiene supervisión ni persistencia; no aplica a esos problemas. `REPORT.md` mide encuadre: a 80x24 Rust ganó los seis widgets; a 120x40 Blood ganó tabla 6.5% y gráfico 5.5%, diferencia de lienzo 2.7% con rangos solapados; una vela vacía cuesta ~50% más (`REPORT.md:7`, `:46-63`), y esas cifras incluyen `TestBackend` y copia completa del buffer, sin ANSI ni entrada. Ganancia medible sobre el renderer propio de PODA (~1 ms/fotograma, `src/poda/terminal/render.ts`, 1660 líneas hechas a mano): ninguna; el renderer de PODA no gasta ese milisegundo en el motor de widgets, y migrar a Blood añadiría un lenguaje y toolchain. Solo referencia.

## Comparación con PODA

| Aspecto | borg | dracula | batatui | PODA hoy |
|---|---|---|---|---|
| Proceso es propio | no; solo grupo Unix | no aplica (sin hijos OS) | no | comprueba inicio (`process-kill.ts:149-157`) |
| Reúso de PID | desarma pgid tras cosechar | n/a | n/a | compara hora de arranque |
| Cancelar | token -> evento -> SIGKILL grupo -> hijo | entre llamadas a `drive` | n/a | `run-stop.ts`: espera, `STOP_CONFIRM_MS`, reporta no confirmado |
| Presupuesto | `Budget` + admisión paralela + meltdown 20/60 s | `BudgetReservation` lineal + checkpoint; límites por run | n/a | ledger propio con baseline y topes (`poda-budget-ledger.ts`) |
| Durable | checkpoint por paso + huella | aceptación + historia append + checkpoint JSON | n/a | run atómico + `tree.jsonl` + journal JSONL |
| Caída | reanuda composición; no hijos | recarga checkpoint; `Unknown`/`Pending` | n/a | mata hijos, marca fallo, `resumeHint` de sesión |

## Qué haría y qué no

- **Ahora**: nada. PODA ya limita las delegaciones (4 a la vez y 12 por turno) y no relanza agentes en bucle, así que la admisión de ramas y el contador de reinicios de borg no resolverían un problema que exista.
- **Más adelante, solo si se pide reanudar tareas a medias**: de dracula, separar aceptación, historia y checkpoint pequeño, con una clave por operación y los estados `Pending`/`Unknown`, en TypeScript (~250-400 líneas más un cargador).
- **No**: migrar renderer a Batatui/Blood, meter SQLite para estadísticas (no lo necesita nadie aquí), adoptar Tokio o el modelo de actores de borg-loop. El bloqueo por PID propio, reúso y aviso de parada no confirmada ya es más fuerte en PODA que en borg; no cambiarlo por `killpg`.
- **Referencia**: borg para diseño de checkpoints con huella y políticas; dracula para el contrato de recuperación y `docs/limits.md`; batatui solo como curiosidad.
- **Descartar**: `lab/sqlite` de dracula (prototipo), `borg-sandbox` como "sandbox" (no lo es), y toda la capa de UI.
