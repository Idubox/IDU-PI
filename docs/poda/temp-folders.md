# Carpetas temporales que dejan las pruebas (diciembre de 2026)

PODA, idu-pi y sus pruebas dejan carpetas `idu-…` y `poda-…` en la carpeta temporal de Windows.
El inventario (`scripts/temp-folders-inventory.mjs`) solo mira; el limpiador (`scripts/temp-folders-clean.mjs`)
simula por defecto y solo borra con `--apply`.

## Números

Última simulación real (24/12/2026, 2 días de antigüedad, `tmp/stage5/ops/temp-simulation.json`):

| | Carpetas | MB |
| --- | ---: | ---: |
| Revisadas | 42.164 | — |
| Se podrían borrar | 14.530 | 2.801,46 |
| Se quedan: el programa también crea ese nombre | 17.535 | 2.120,60 |
| Se quedan: contienen `.git` con commits | 4.365 | 1.084,63 |
| Se quedan: escritas en los últimos 2 días | 4.768 | 420,13 |
| Se quedan: el nombre no termina como los de Node | 651 | 53,68 |
| Se quedan: contienen `test-ca.pem` | 143 | 13,69 |
| Se quedan: demasiado profundas o con demasiadas entradas | 27 | 10,42 |
| Se quedan: su origen no está en las pruebas de hoy | 144 | 2,33 |
| Se quedan: contienen `auth.json` | 1 | 0,00 |

La simulación anterior (`tmp/stage4/temp-clean-simulation.json`, 42.160 revisadas) dio 16.333
carpetas y 2.652,19 MB; respecto de aquella, desaparecieron 2.153 de la lista y entraron 350
nuevas, sobre todo por carpetas que pasaron a «escritas en los últimos 2 días» al ejecutarse
pruebas durante la simulación.

La simulación anterior del inventario dio 42.160 revisadas y 20.126 borrables (3.982,88 MB). La diferencia
es sobre todo la regla nueva de seguridad: se quedan 4.350 carpetas con `.git` con commits (1.331,73 MB),
más certificados de prueba, `auth.json` y carpetas demasiado grandes para revisarlas enteras. No se borró nada.

## Reglas del limpiador

Se borra una carpeta solo si se comprueba **en el momento de borrar** que:

- está directamente dentro de la carpeta temporal real (resuelta) y no es un enlace ni una unión;
- su nombre empieza por un prefijo que solo escriben las pruebas o herramientas de este proyecto y termina
  con los 6 caracteres que añade `mkdtemp`;
- nada dentro se escribió en los últimos `--days` días (por defecto 2, mínimo 1), mirando el mtime más
  nuevo de la carpeta y su contenido hasta una profundidad y número de entradas acotados;
- no hay enlaces simbólicos ni uniones que seguir: un enlace interior se borra como enlace y su destino no se toca;
- no contiene credenciales, sesiones ni un `.git` con commits (si los tiene, se queda y se dice por qué);
- ningún proceso abierto la nombra, hasta donde se puede saber;
- una carpeta `poda-trash-…` solo se recoge si tiene la marca interna de PODA (`.poda-trash-mark` con
  `poda-trash-v1`), que el limpiador escribe antes de renombrar; una carpeta del usuario con ese
  nombre pero sin la marca se queda.

Con `--apply` se niega a empezar si detecta PODA o idu-pi en marcha: configuración abierta en
`~/.idu/runtime/poda-terminal`, registros de ejecución `running`/`pending` con pid vivo y hora de inicio
compatible, o procesos cuya línea de comandos menciona `dist/src` de este repositorio. No hay `--force`.
Antes de borrar, escribe la marca `.poda-trash-mark` en la carpeta, la renombra a
`poda-trash-<hora>-<aleatorio>` dentro de la misma carpeta temporal y luego la borra dejando la marca para
el final; si un archivo está abierto, el renombre falla en Windows y la carpeta se queda entera. Los restos
`poda-trash-…` con la marca de una ejecución interrumpida se recogen en la siguiente; los que no la tienen
se quedan. Un archivo bloqueado o en uso
se deja, se cuenta y no se reintenta con insistencia. Ctrl+C detiene el trabajo sin dejar una carpeta a medias
(como mucho queda un resto `poda-trash-…` para la próxima vez).

## Cómo usarlo (PowerShell, con PODA y sus agentes cerrados)

```
cd "C:\Users\elmas\cross cli"
node scripts/temp-folders-clean.mjs
node scripts/temp-folders-clean.mjs --apply
```

La primera orden solo simula y no borra nada. La segunda borra. Opciones: `--days 2` (antigüedad mínima en
días), `--out tmp\stage4\temp-clean-simulation.json` (guarda el resultado en JSON), `--temp <carpeta>` y
`--home <carpeta>` para pruebas.

**Las eliminaciones no se recuperan**: no van a la Papelera de Reciclaje. Revisa la simulación antes de usar
`--apply`.

Cómo leer el resumen: `Carpetas revisadas`, `Se podrían borrar` (o `Borradas` y `MB liberados`), `Se quedan`
con el motivo de cada grupo, `Errores` (por ejemplo archivos bloqueados) y, si aparecen, restos `poda-trash`
que se recogerán la próxima vez. En el JSON, `wouldRemove`/`removed` listan las carpetas, `byReason` los
motivos, `errors` los fallos y `deleted.trashRecovered` los restos recuperados.

## Política automática propuesta (no implementada)

Se podría ejecutar como mucho una vez al día, al abrir PODA y solo si no hay ninguna ejecución en marcha,
después de que la pantalla esté lista: solo carpetas de más de 3 días, con un límite por pasada (por ejemplo
60 segundos o 500 carpetas / 300 MB), parando si aparece una ejecución viva y registrando el resultado.
Coste: recorrer las 42.160 carpetas tarda unos 2 minutos de CPU y disco (el inventario y la simulación
tardaron 90–120 s) más una consulta de procesos; una pasada acotada baja de segundos a un minuto, pero
sigue compitiendo por disco al abrir PODA. El arreglo real es que cada prueba limpie lo que crea (o que se
ejecute siempre con `run-tests-isolated.mjs`, que ya redirige `TEMP`/`TMP`/`TMPDIR` a `idu-test-run-…` y lo
borra al terminar); la limpieza automática solo recoge lo que se escape.

## Prefijos que más se escapan hoy (sin tocarlos)

Contados sobre las carpetas borrables del JSON de `tmp/stage4/temp-clean-simulation.json` (53 prefijos en
total). Casi todas vienen de llamadas directas a `mkdtempSync(join(tmpdir(), "…"))` en pruebas: 166 archivos
de `test/` y 620 llamadas; la mayoría no llama a `rmSync` ni tiene un `after` que limpie.

| Prefijo | Carpetas | Prueba que lo crea |
| --- | ---: | --- |
| `idu-startup-` | 2.585 | `test/ecosystem-startup-audit.test.ts` |
| `poda-preventive-pause-` | 2.001 | `test/poda-p07-5-preventive-pause.test.ts` |
| `poda-evidence-` | 1.593 | `test/poda-audit-evidence.test.ts`, `test/poda-p07-5-incremental-missions.test.ts` |
| `poda-project-` | 802 | `test/poda-p07-5-incremental-missions.test.ts` |
| `poda-live003-eval-` | 798 | `test/poda-p07-5-live-003-regression.test.ts` |
| `poda-own-checkpoint-` | 639 | `test/poda-p07-5-incremental-missions.test.ts` |
| `poda-b1-b6-workspace-` | 608 | `test/poda-p07-5-b1-b6-controls.test.ts` |
| `poda-registry-helper-` | 575 | `test/poda-p07-5-operator-helpers.test.ts` |
| `poda-r8-` | 574 | `test/poda-p07-5-r8-close.test.ts` |
| `poda-retry-` | 553 | `test/poda-p07-5-adaptive-mission.test.ts`, `test/poda-retry-decider.test.ts` |
| `poda-context-` | 439 | `test/poda-p07-5-working-context.test.ts`, `test/poda-terminal.test.ts` |
| `poda-r8-project-` | 410 | `test/poda-p07-5-r8-close.test.ts` |
| `poda-sanitized-` / `poda-sanitized-out-` | 258 cada uno | `test/poda-p07-5-sanitized.test.ts` |
| `poda-step-03-` | 232 | `test/poda-p07-5-pending-operation.test.ts` |
| `poda-journal-` | 226 | `test/poda-p07-5-journal.test.ts` |
| `poda-auth-registry-` / `poda-auth-registry-concurrent-` | 176 / 175 | `test/poda-p07-5-b1-b6-controls.test.ts` |
| `idu-test-home-` | 151 | `scripts/run-tests-isolated.mjs` antiguo (hoy usa `idu-test-run-…`) |

El resto son prefijos pequeños de las pruebas `poda-p07-5-*` (por ejemplo `poda-live-workspace-` 169,
`poda-retry-ledger-` 162, `poda-h07-h08-` 137, `poda-verifier-*` 90 cada uno) y `idu-races-` (3),
`idu-ledger-` (1), `idu-damaged-` (1).
