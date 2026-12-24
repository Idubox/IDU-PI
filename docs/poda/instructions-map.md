# Mapa de instrucciones por contexto

Qué instrucciones recibe cada sesión, desde dónde y cuándo. La fuente canónica de la skill es
`skills-bundle/idu-pi-parent-protocol/` (y sus espejos `.agents/skills/` y `.pi/skills/`, idénticos
byte a byte).

## Qué recibe cada contexto

| Contexto | Qué recibe | Desde dónde | Cuándo |
|---|---|---|---|
| Orquestador clásico (7 herramientas MCP `idu-pi`: `idu_project`, `idu_worker`, `idu_delegate`, ...) | `AGENTS.md` + `SKILL.md` (8 678 bytes) y solo las referencias que necesite | Proyecto (`AGENTS.md`) y skill instalada o espejo local | Al empezar la sesión; cada referencia se lee bajo demanda por la tabla «Read this file when…» |
| Orquestador PODA (su única herramienta es `idu_do`) | Instrucciones de PODA; **no** carga esta skill | PODA | `AGENTS.md` le dice explícitamente que no la cargue |
| Trabajador delegado (`IDU_WORKER=true` o prompt que dice que es trabajador) | Su prompt de tarea; **no** carga esta skill (0 herramientas MCP) | `idu_delegate` / PODA | `AGENTS.md` y la propia skill le dicen que deje de leer y ejecute |
| Persona o CLI sin herramientas `idu-pi` | `AGENTS.md` con reglas del proyecto (3–4 líneas) | Proyecto | Trabaja normalmente; la skill no le aplica |

`AGENTS.md` solo pide cargar `idu-pi-parent-protocol` a una sesión que tiene las herramientas
MCP `idu-pi` y no se inició como trabajador. Los trabajadores y las CLI sueltas siguen las reglas
del proyecto.

## Tamaños

| Archivo | Antes | Después |
|---|---:|---:|
| `skills-bundle/idu-pi-parent-protocol/SKILL.md` | 25 912 bytes | 8 678 bytes |
| `AGENTS.md` | 2 614 bytes | 2 971 bytes |

Detalle que antes estaba en `SKILL.md` y ahora se lee solo cuando hace falta (bytes):

| Referencia | Bytes |
|---|---:|
| `references/delegation.md` | 8 097 |
| `references/recovery.md` | 2 655 |
| `references/providers.md` | 3 968 |
| `references/memory.md` | 1 307 |
| `references/diagnostics.md` | 2 667 |
| `compatibility.md` (sin cambios) | 7 720 |

## Fuente y sincronización

- Canónico: `skills-bundle/idu-pi-parent-protocol/{SKILL.md,compatibility.md,references/*.md}`.
- Espejos idénticos: `.agents/skills/idu-pi-parent-protocol/` y `.pi/skills/idu-pi-parent-protocol/`.
- Sincronizar y copiar a los 9 destinos locales de los harnesses:
  `node scripts/install-protocol-skill.mjs`
- Limitar comprobación o copia a una sola skill del bundle:
  `node scripts/install-protocol-skill.mjs --only idu-pi-parent-protocol` (sirve también con
  `--check`; las demás skills no se tocan).
- Comprobar sin escribir: `node scripts/install-protocol-skill.mjs --check` (también
  `npm run test:protocol-install`). Los chequeos de tool y parámetros:
  `npm run test:protocol-drift`, `npm run test:protocol-params`, `npm run test:tool-handlers`.

## Qué se quitó de `SKILL.md` y por qué

- **Audiencia por agente concreto** («Claude Code, OpenCode, Pi, Codex, Antigravity…»): ahora es
  por rol (orquestador clásico con las 7 herramientas) y dice quién debe dejar de leer. El nombre
  del harness solo queda donde el prefijo de herramienta lo exige.
- **Tabla de flota con 26 slots y modelos fijos** (y `DEFAULT_PROFILES` / `profiles-init`): era
  una lista que cambia con la máquina y la flota; se lee la flota efectiva con
  `idu_project(action: "capabilities")`. Los roles y límites están en `references/delegation.md`.
- **Ejemplos de modelos concretos en rutas** (`minimax-m3.1-flash`, `deepseek-v4-flash`, etc.):
  se cambiaron por patrones (`nan/<model>`, `openai/<id>`); la flota efectiva manda.
- **Nota de alias legacy** (nombres de una acción enrutados en silencio): lo garantiza el programa
  en `src/mcp-server.ts` (`LEGACY_TOOL_ALIASES`) y lo fija `test/mcp-server.test.ts`.
- **«El schema rechaza parámetros desconocidos» y que postflight exige `expected_files`**: lo
  garantiza la validación del schema en `src/mcp-server.ts` y lo prueba `test/mcp-server.test.ts`.
  Se mantiene el recordatorio de nombres (`request` no es `task`).
- **«Nunca delegar la implementación principal / nunca delegar código»** (en `SKILL.md` y
  `AGENTS.md`): contradecía a la propia skill y a PODA, donde los agentes `work-*` implementan
  código. Ahora el orquestador implementa localmente y puede delegar una tarea autocontenida al
  rol `work` cuando el usuario lo pide o conviene aislarla; el trabajador implementa lo que se le
  encarga.
- **Comandos `idu-pi` y diagnóstico de MCP, memoria Engram, optimización y recuperación**: no se
  borraron; pasaron a `references/` para no cargarlos en cada sesión.
- **`compatibility.md`** se queda en la raíz de la skill para no romper enlaces ni copias ya
  instaladas.

## Copias globales instaladas

`node scripts/install-protocol-skill.mjs` (sin `--check`) recorre la lista fija de archivos de la
skill y la escribe en cada harness detectado bajo tu carpeta de usuario:
`~/.config/opencode/skills`, `~/.claude/skills`, `~/.pi/agent/skills`, `~/.gemini/skills`,
`~/.gemini/antigravity-cli/skills`, `~/.gemini/antigravity/skills`, `~/.codex/skills`,
`~/.qwen/skills` y `~/.agents/skills`, creando subcarpetas (`references/`) si faltan.

- Sobrescribe solo los archivos listados de `idu-pi-parent-protocol` (y de las demás skills del
  bundle) cuando difieren; no borra archivos sueltos que hayas dejado tú.
- Una copia antigua (solo `SKILL.md` y `compatibility.md`) se actualiza agregando
  `references/*.md` y reemplazando `SKILL.md`; `SKILL.md` se copia al final para no dejar una
  skill nueva apuntando a referencias ausentes si la ejecución se corta.
- Para volver atrás: `git checkout <commit-anterior> -- skills-bundle/idu-pi-parent-protocol
  .agents/skills/idu-pi-parent-protocol .pi/skills/idu-pi-parent-protocol` y volver a ejecutar
  `node scripts/install-protocol-skill.mjs`; o borrar la carpeta instalada de la skill en cada
  harness si se quiere retirar.
- Para devolver las copias globales a la versión anterior (copia de seguridad íntegra en
  `<IDU_HOME>\backups\protocol-skill-20261223-task1\<harness>`, con manifiesto de hashes;
  las 8 copias eran la versión de `3f6aeac`, sin `references/`), ejecutar en PowerShell:

```powershell
$b="$env:USERPROFILE\.idu\backups\protocol-skill-20261223-task1"; $rel=@{opencode='.config\opencode\skills';claude='.claude\skills';pi='.pi\agent\skills';gemini='.gemini\skills';'antigravity-cli'='.gemini\antigravity-cli\skills';antigravity='.gemini\antigravity\skills';codex='.codex\skills';qwen='.qwen\skills'}; foreach($h in $rel.Keys){ $d=Join-Path $env:USERPROFILE "$($rel[$h])\idu-pi-parent-protocol"; Copy-Item "$b\$h\SKILL.md" "$d\SKILL.md" -Force; Copy-Item "$b\$h\compatibility.md" "$d\compatibility.md" -Force; Remove-Item "$d\references" -Recurse -Force -ErrorAction SilentlyContinue }
```
- Desde el 2026-12-24 el instalador guarda por su cuenta cada archivo que va a reemplazar en `<IDU_HOME>\backups\skills-<fecha>\<harness>`.
- No ejecutar el instalador contra la carpeta real del usuario en pruebas: usar `HOME` y
  `USERPROFILE` temporales (lo hace `test/install.test.ts`).

## Verificación

Chequeos: `npm run test:protocol-drift`, `npm run test:tool-handlers`,
`npm run test:protocol-params`, `npm run test:protocol-install`. Tests aislados (tras
`pnpm exec tsc -p tsconfig.json`): `node scripts/run-tests-isolated.mjs test/install.test.ts`,
`test/mcp-server.test.ts` y `test/version.test.ts`.
