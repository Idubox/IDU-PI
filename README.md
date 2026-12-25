# IDU Cross-CLI — Agent Router & Quality Harness

<p>
  <a href="https://github.com/Gentleman-Programming/gentle-ai">
    <img width="200" src="https://raw.githubusercontent.com/Gentleman-Programming/gentle-ai/main/docs/assets/brand/built-with-gentle-ai.png" alt="Built with Gentle-AI" />
  </a>
</p>

**IDU Cross-CLI (`idu-pi`)** orquesta terminales de IA reales. No es otro chat: es el arnés que
decide **qué CLI, con qué modelo, bajo qué proceso** resuelve cada tarea, y que se niega a dar
por bueno un cambio sin evidencia.

Hace tres cosas:

1. **Delega** a terminales reales — Claude Code, OpenCode, Codex, Pi, Antigravity, Kimi, Qwen,
   MiniMax Code y Command Code — con perfiles por rol, sesiones reanudables y locks de
   concurrencia.
2. **Audita** cada cambio: `preflight` antes de tocar código, `postflight` contra el blast radius
   esperado, y un ledger durable de decisiones.
3. **Arbitra** decisiones autónomas (`idu_arbitrate`) con un motor de tres capas: Kev local en
   GPU, TypeSafe Jev en la nube, o fallback determinista Risk-First a costo cero.

Todo bajo la **ONE ORCHESTRATOR RULE**: un worker nunca vuelve a delegar. El alcance real de esa
guarda —y sus límites— está en [SECURITY.md](SECURITY.md).

**PODA** es su terminal para trabajar con todos tus agentes en un solo sitio: se abre con `poda`
dentro de tu proyecto y hablas con un orquestador (Claude Code, Codex, Pi u otra CLI) que tiene una
sola herramienta, `idu_do`, y reparte el trabajo entre los agentes de tu flota.

---

## Índice

- [Instalación rápida](#instalación-rápida)
- [PODA, la terminal](#poda-la-terminal)
- [Dependencias opcionales por capacidad](#dependencias-opcionales-por-capacidad)
- [Skills incluidas y skills externas](#skills-incluidas-y-skills-externas)
- [Por qué existe](#por-qué-existe)
- [Flota de agentes por rol](#flota-de-agentes-por-rol)
- [Herramientas MCP](#herramientas-mcp)
- [Perfiles de ejecución](#perfiles-de-ejecución)
- [Memoria compartida (Engram)](#memoria-compartida-engram)
- [Stack creativo](#stack-creativo-diseño-iconos-voz-y-música)
- [Configuración en clientes MCP](#configuración-en-clientes-mcp)
- [Comandos CLI](#comandos-cli)
- [Pruebas y construcción](#pruebas-y-construcción)
- [Gobernanza](#gobernanza)
- [Documentación](#documentación)

---

## Instalación rápida

### Requisitos

| Requisito | Versión | Nota |
| :--- | :--- | :--- |
| **Node.js** | ≥ 24 | Campo `engines` del `package.json` |
| **pnpm** | 12.x (o el que tengas) | Con `corepack` si tu Node lo trae; Node 25+ ya no lo incluye: `npm install -g pnpm` |
| **Al menos un CLI de IA** | — | El arnés detecta cuáles tienes; no exige ninguno |

### Pasos

```bash
# 1. Clonar
git clone https://github.com/Idubox/PODA.git
cd PODA

# 2. Activar pnpm y compilar
# Node 24 (trae corepack):
corepack enable
pnpm install --frozen-lockfile
pnpm build
# Node 25+ (sin corepack): `npm install -g pnpm` y, para que un pnpm de otra
# versión no intente cambiarse a la fijada (falla en Windows y reescribe
# pnpm-lock.yaml), definí la variable antes de instalar y compilar:
#   bash/zsh:   export pnpm_config_pm_on_fail=ignore
#   PowerShell: $env:pnpm_config_pm_on_fail = "ignore"
#   cmd.exe:    set pnpm_config_pm_on_fail=ignore
# `node scripts/install.mjs` (paso 3) ya hace esto solo.

# 3. Instalar: dependencias, build, MCP de Pi, flota (26 agentes), skills y shims
node scripts/install.mjs

# 4. Verificar qué detectó
pnpm run cli status
```

`scripts/install.mjs` instala dependencias, compila, agrega `idu-pi` al MCP de Pi
(`~/.pi/agent/mcp.json`, con backup y sin pisar otros servidores; `--no-mcp` lo omite), inicializa
`~/.idu/profiles.json` con la flota calibrada de 26 agentes si todavía no existe (`setup profiles-init`,
sin pisar tu configuración previa salvo `--force`; `--no-profiles` lo omite), instala y sincroniza
las 25 skills del repositorio —incluida `security-audit-practice` y `ecosystem-citizen`— en los harnesses detectados
(`scripts/install-protocol-skill.mjs`; `--no-skills` lo omite), pone el bloque core del orquestador al
inicio de las instrucciones globales de cada CLI instalado (ver [Bloque core del orquestador](#bloque-core-del-orquestador);
`--no-core` lo omite), y crea el shim `idu-pi`. En Windows
el shim son `idu-pi.cmd` e `idu-pi.ps1` en `%LOCALAPPDATA%\idu-pi\bin`; en Linux y macOS es un script
`idu-pi` con permiso de ejecución en `~/.local/bin`. En POSIX el instalador **no** edita tu shell rc:
si esa carpeta no está en `PATH`, imprime la línea exacta que tenés que agregar. Para ejecutar
únicamente un paso de setup: `pnpm run cli setup mcp-init` o `pnpm run cli setup profiles-init`
(`--dry-run` para ver el resultado sin escribir, `--force` para reemplazar una configuración existente).
`pnpm run cli status` muestra qué CLIs detecta: los que no tengas simplemente no aparecen.

### Bloque core del orquestador

`idu-pi core` mantiene un bloque de menos de 1 KB (`<!-- idu-pi:fleet -->`) **al inicio** del archivo de
instrucciones globales de cada CLI. Va arriba porque, si queda al final, después de cientos de líneas de
reglas genéricas de orquestación (por ejemplo las de gentle-ai), un orquestador que arranca en frío les
da prioridad y delega con sus subagentes nativos en vez de `idu_delegate`. El bloque dice:

- **Orquestador**: si `idu_delegate` está disponible, delega por ahí (reemplaza a los subagentes nativos
  y a las reglas genéricas de ruteo), con el mapeo `odd-explorer` -> `explore-*`, `odd-worker` -> `work-*`,
  `odd-verify` -> `audit-*`.
- **Worker** (`IDU_WORKER=true`): usa su propio arnés tal como fue diseñado (subagentes nativos, skills),
  pero nunca llega a idu-pi: ni `idu_delegate`, ni el CLI `idu-pi`, ni cambia `IDU_WORKER`.

| CLI | Archivo |
|---|---|
| Claude Code | `~/.claude/CLAUDE.md` |
| OpenCode | `~/.config/opencode/AGENTS.md` |
| Antigravity y Gemini CLI | `~/.gemini/GEMINI.md` |
| Pi y gentle-shell | `~/.pi/agent/AGENTS.md` |
| Codex | `~/.codex/AGENTS.md` |
| Qwen | `~/.qwen/QWEN.md` |
| Kimi | `~/.kimi/KIMI.md` |
| Command Code | `~/.commandcode/AGENTS.md` |
| MiniMax Code (mcode) | `~/.minimax/AGENTS.md` |

```bash
idu-pi core status --target all      # por archivo: installed, atTop, upToDate
idu-pi core install --target all     # instala o sube el bloque en cada CLI instalado (con respaldo .bak-idu-core-*)
idu-pi core remove --target all      # lo quita de cada archivo que lo tenga; los que no lo tienen quedan intactos
idu-pi core install --target codex   # un solo CLI; también acepta una ruta
idu-pi core remove --target claude   # lo quita, dejando el resto del archivo intacto
```

`install --target all` solo escribe donde el archivo o la carpeta del CLI ya existe (por ejemplo `~/.codex/`)
y nunca crea la carpeta de un CLI que no está. `idu-pi update --idupi` refresca el bloque solo donde ya estaba
(`core install --target installed`), así que tras actualizar idu-pi el texto nuevo llega solo. Si otro
instalador lo empuja hacia abajo, `core status` lo marca `upToDate=false` y `core install` lo vuelve a subir.

`remove --target all` recorre todos los archivos de la tabla y quita el bloque solo donde está: un archivo
sin bloque ni se escribe ni recibe respaldo, y nunca se crea la carpeta de un CLI ausente. Cada archivo
modificado deja un respaldo `.bak-idu-core-*` (salvo `--no-backup`). `--dry-run` informa `removed` en los
archivos que cambiarían sin escribir nada, y `--json` imprime el arreglo de resultados.

### Conectar el servidor MCP

El arnés expone sus herramientas por MCP. Cada cliente necesita la **ruta absoluta** a
`dist/src/mcp-server.js` — un path relativo resuelve contra el cwd del cliente, que no es el del
proyecto.

```jsonc
// ~/.config/opencode/opencode.jsonc  (equivalente en tu cliente)
{
  "mcp": {
    "idu-pi": {
      "type": "local",
      "command": ["node", "/ruta/absoluta/a/IDU-PI/dist/src/mcp-server.js"],
      "cwd": "/ruta/absoluta/a/IDU-PI",
      "enabled": true,
      "timeout": 1800
    }
  }
}
```

> **OpenCode y tareas largas.** Añade `"experimental": { "mcp_timeout": 1800000 }` en
> `~/.config/opencode/opencode.json`, o OpenCode cancelará las llamadas MCP que pasen de dos
> minutos.

Otros clientes: [docs/mcp-server.md](docs/mcp-server.md).

### Verificar la instalación

```bash
pnpm run verify
```

Compila, corre la suite y comprueba que no haya deriva entre el protocolo documentado y el
código. Si pasa, el arnés está sano.

---

## Dependencias opcionales por capacidad

Para **delegación de código y auditoría**, alcanza con los requisitos base (`Node.js >= 24`, `pnpm 12.x` y al menos un CLI de IA). Si vos o tu agente van a usar **memoria compartida, grafo de código, edición/render de video, 3D en Blender, auditoría web o audio**, instalá también las piezas de la capacidad correspondiente:

| Capacidad | Programas / paquetes a instalar | Cómo verificarlo / variable opcional |
| :--- | :--- | :--- |
| **Memoria compartida y workflow SDD/CodeGraph** | **Engram** (`engram mcp --tools=agent`) y **Gentle-AI / CodeGraph** (`codegraph`) | Ver sección [Memoria compartida (Engram)](#memoria-compartida-engram) y [Gentle-AI](https://github.com/Gentleman-Programming/gentle-ai) |
| **Editor de frames (`iduframe` / HyperFrames)** | **`@wladimirfn/iduframe`** (`npm i -g @wladimirfn/iduframe`; incluye `hyperframes` `0.9.25` para `idu-pi video studio`, `status` y `measure`) | `idu-pi video probe --project .` · `IDUFRAME_CLI` |
| **Video base + browser headless** | **`ffmpeg`** + **`ffprobe`** (WinGet: `Gyan.FFmpeg`; macOS/Linux: `brew`/`apt install ffmpeg`) y **Playwright** + Chromium (`npx playwright install chromium`) o Chrome/Edge | `idu-pi video probe --project .` · `IDU_FFMPEG`, `IDU_FFPROBE`, `PLAYWRIGHT_PATH`, `CHROME_PATH` |
| **Gate de movimiento (`video validate`)** | **Python 3** con `numpy` y `Pillow` (`pip install numpy pillow`) | `idu-pi video validate --project .` · `IDU_PYTHON` |
| **Blender 3D (`Engine: blender`)** | **Blender 5.x** (calibrado en `5.3.0`, en ruta estándar o `~/.idu/tools/blender-5.3.0/`), **`uv`/`uvx`**, addon `PYTHONUTF8=1 uvx mcp-for-blender install-addon` y servidor MCP `blender` (`uvx mcp-for-blender`) en el cliente | `idu-pi video probe --project .` · `IDU_BLENDER`, `IDU_UVX` |
| **Remotion (`Engine: remotion`)** | **`@remotion/cli` 4.x** en el proyecto o en `~/.idu/tools/remotion` | `idu-pi video probe --project .` · `IDU_REMOTION_CLI` |
| **Manim + Rough (`Engine: manim`)** | **Python 3.12** en venv aislado (`~/.idu/venvs/manim` o `.venv`) con `manim==0.22.1` y `rough==1.6` (no usar Python 3.13; `pdflatex`/`xelatex` opcional) | `idu-pi video probe --project .` · `IDU_MANIM_PYTHON` |
| **Voz, STT y música** | **Python 3** (`numpy`, caché Whisper `openai/whisper-base` vía `transformers`/`whisper` para `--require-stt`), **voicebox** (`127.0.0.1:17493`, datos en `VOICEBOX_DATA`, helpers en `IDU_VOICE` fuera del repo) y **Lofi Live AI** (`LOFI_ENGINE` en `127.0.0.1:5180`) | `idu-pi video validate-audio --project .` · `IDU_STT_MODEL` |
| **Web Craft (`idu-pi web`)** | **Playwright** + Chromium/Chrome/Edge; para proyectos `app-stack`, `vite`, `three`, `gsap`, `lenis`, `roughjs`, `button-sounds` (en el proyecto o en `~/.idu/tools/web`) | `idu-pi web probe --project .` |
| **Seguridad adicional (`security-scan`)** | El escáner `builtin` (secretos + SAST) ya viene integrado; opcionalmente instalá **`gitleaks`**, **`semgrep`** y/o **`ast-grep`** en `PATH` | `idu-pi security-scan --diff` |

Comandos rápidos de diagnóstico tras instalar:

```bash
idu-pi status
idu-pi video probe --project .
idu-pi web probe --project .
idu-pi security-scan --diff
```

---

## Skills incluidas y skills externas

`node scripts/install.mjs` (vía [scripts/install-protocol-skill.mjs](scripts/install-protocol-skill.mjs)) sincroniza e instala automáticamente las **25 skills incluidas en el repositorio** (`skills-bundle/`, espejadas byte-a-byte en `.agents/skills/` y `.pi/skills/`) en los 9 harnesses detectados (`opencode`, `claude`, `pi`, `gemini`, `antigravity-cli`, `antigravity`, `codex`, `qwen`, `agents`):

- **Orquestación, calidad y desarrollo (11):** `idu-pi-parent-protocol`, `ecosystem-citizen`, `security-audit-practice`, `codebase-audit-pre-push`, `bug-hunter`, `mcp-work-discipline`, `performance-optimizer`, `project-understanding`, `technical-change-tracker`, `jq`, `skill-check`.
- **Web, diseño, 3D, video y audio (14):** `web-craft`, `kanagawa-html`, `soul-icons`, `shader-fx`, `video-production`, `blender-cinematic`, `remotion-engine`, `conversational-explainer`, `youtube-thumbnail`, `python-manim`, `story-continuity`, `higgsfield-scene`, `voice-narration`, `music-composition`.

### Skills externas (no incluidas en este repositorio)

Tu sistema o cliente puede contar además con skills complementarias que **no** forman parte de `IDU-PI` y se instalan por separado si tu flujo las necesita:

- **Skills SDD / RDD / Git de [Gentle-AI](https://github.com/Gentleman-Programming/gentle-ai):** `sdd-*`, `judgment-day`, `rdd-defect-workflow`, `branch-pr`, `issue-creation`, `work-unit-commits`, etc. Se gestionan con `gentle-ai`, no con `IDU-PI`.
- **Skills externas de GSAP u otros frameworks de terceros:** si vas a trabajar animaciones GSAP avanzadas junto con `web-craft`, existen skills específicas de GSAP (`gsap-core`, `gsap-timeline`, `gsap-scrolltrigger`, `gsap-react`, etc.) instalables por separado en tu harness.
- **Skills `planned` en `video-lanes.json`:** `director-craft`, `pixelfx`, `webgpu-claude-skill`, `comfyui-8gb`, `elevenlabs-sfx-voice` y `music-mastering` figuran como hoja de ruta opcional y no se distribuyen todavía con el bundle.

---

## PODA, la terminal

```bash
cd ruta/de/tu/proyecto
poda
```

No hay que instalar nada en el proyecto. Escribes lo que quieres y cómo se comprueba; el orquestador decide si lo hace él o lo
encarga a un agente de tu flota. `/` muestra todos los comandos y `@work-1` habla con un agente concreto.

| Quiero | Comando |
| :--- | :--- |
| Cambiar la CLI, el modelo o el esfuerzo del orquestador | `/terminal`, `/modelo`, `/esfuerzo` |
| Editar un agente: modelo, CLI, esfuerzo, función o permisos | `/agentes` |
| Cambiar de flota, o vincular una a este proyecto | `/flotas` |
| Ver quién trabaja, abrir su terminal o detenerlo | `/trabajando`, `/ir work-1`, `/detener work-1` |
| Ver los archivos modificados y su diff | `/cambios` |
| Retomar una conversación anterior (Claude Code) | `/resumen` |
| Saber cuánto queda en cada cuenta y poner un máximo por turno | `/cuota`, `/limite` |
| Saber qué costó cada tarea y cómo salió | `/resultados` |
| Aprobar un script nuevo de `package.json` para que se pueda ejecutar | `/pruebas` |
| Servidores MCP y skills para los agentes | `/mochila` |
| Actualizar las CLIs y lo que usa PODA | `/actualizaciones` |

**Cambiar un agente de CLI o de proveedor.** `/agentes` → el agente → **Cambiar modelo** → **Otra CLI o proveedor…** → la CLI → uno
de sus modelos. La CLI y el modelo se guardan juntos: casi todos los modelos funcionan en una sola CLI, y cambiar solo una de las
dos cosas se rechazaría. Por ejemplo, así pasa `design-1` de un modelo de Gemini en Antigravity a Opus en Claude Code.

Guía completa: [docs/poda/guia-de-uso.md](docs/poda/guia-de-uso.md).

---

## Por qué existe

Cada CLI trae su propio **arnés** — reglas, memoria, permisos y contratos distintos — y eso
cambia el resultado con el mismo modelo. En el benchmark interno, la misma tarea con el mismo
modelo tardó **28,5 s en un arnés y 64,3 s en otro**, con los mismos 13/13 tests.

| CLI | Arnés propio | Lo que aporta de verdad |
| :--- | :--- | :--- |
| **gentle-shell** | ODD + RDD (Judgment Day) | Especificación con requisitos numerados, tareas con evidencia RED/GREEN, **4 lentes de revisión** más refutador |
| **cmdc** (Command Code) | Taste + mods + statusline | Aprende el estilo del proyecto; mods propios; MCP nativo |
| **mcode** (MiniMax Code) | Herramientas propias + nativos | `mcode-tools`, binarios nativos, preview de imágenes |
| **opencode** | Subagentes declarados en JSON | Agentes con contrato de idioma; CodeGraph obligatorio |
| **claude** (Claude Code) | CLAUDE.md + hooks + subagentes | Persona estricta, CodeGraph primero, ~20 subagentes |
| **agy** (Antigravity) | CLI nativo | Sin capa de arnés configurable |

**La tesis:** ningún modelo gana en todo, y el arnés pesa más que el modelo. En vez de elegir
uno, el sistema asigna cada tarea al arnés que la resuelve mejor y los hace trabajar sobre una
memoria común.

---

## Flota de agentes por rol

Los perfiles se agrupan por **rol**, no por CLI. Cada rol ofrece entre 2 y 5 alternativas para
lanzar agentes en paralelo o cambiar de modelo según la tarea y la cuota.

| Rol | Slots (agnósticos al modelo) | Escribe |
| :--- | :--- | :---: |
| **Exploración** | `explore-1` · `explore-2` · `explore-3` | No |
| **Consultas** | `consult-1` · `consult-2` · `consult-3` · `consult-4` | No |
| **Arquitectura** | `arch-1` · `arch-2` · `arch-3` · `arch-4` | No |
| **Diseño** | `design-1` · `design-2` | Sí (assets) |
| **Iconografía** | `icon-1` · `icon-2` | Sí (assets) |
| **Voz** | `voice-1` | Sí (assets) |
| **Música** | `music-1` | Sí (assets) |
| **Ecosistema** | `eco-1` | No |
| **Auditoría** | `audit-1` · `audit-2` · `audit-3` · `audit-4` · `audit-5` | No |
| **Trabajo** | `work-1` · `work-2` · `work-3` | Sí (código) |

Los roles read-only no editan nada. En OpenCode, Codex y Antigravity lo impone la propia CLI con la configuración que le da idu-pi; en
Command Code depende de las instrucciones del encargo, porque su modo de consulta también bloquea comandos de lectura.

**El esfuerzo se declara con `effort` en el perfil o en la TUI (`idupi` -> `e`)** (`off`, `low`,
`medium`, `high`, `xhigh`, `max`), y `idu-pi` lo traduce automáticamente al flag nativo de cada
CLI (por ejemplo `#max` en OpenCode, `--effort high` en `cmdc`/`claude`/`mcode`/`agy`,
`--thinking` en `pi`/`gentle-shell`, `model_reasoning_effort` en Codex). Si `effort` no está
definido, el arnés hereda la configuración por defecto del CLI o el sufijo del slug (`#max`).

---

### Qué te dice un resultado

- `completed`: hay una respuesta final. Si el resumen empieza por `[INCOMPLETE: ...]`, el agente se detuvo tras usar una
  herramienta o el modelo llegó a su límite de longitud: revisa el trabajo o reanuda la sesión.
- `failed`: `error` dice por qué. Una respuesta vacía también es `failed`.
- `effortNote`: el modelo de OpenCode no admite el esfuerzo del agente y se usó el más cercano. idu-pi lo consulta al
  servidor local de OpenCode, sin llamar a ningún modelo.

## Herramientas MCP

El servidor de `dist/src/mcp-server.js` expone **7 herramientas canónicas** agrupadas por dominio y frontera de permisos (`alwaysAllow` separado entre lectura, leases, ejecución y reap destructivo) con esquemas planos y descripciones telegráficas para mínimo consumo de contexto (los nombres históricos siguen funcionando en silencio vía `LEGACY_TOOL_ALIASES` sin gastar tokens en `tools/list`):

| Herramienta | Frontera de permiso | Acciones (`action`) |
| :--- | :--- | :--- |
| `idu_project` | Solo lectura | `status` · `preflight` · `postflight` · `capabilities` (+ cuota) · `sessions` |
| `idu_worker` | Solo lectura / espera | `status` · `wait` (no destructivo) · `result` |
| `idu_delegate` | Ejecución | `run` (un worker) · `parallel` (lote concurrente) |
| `idu_decide` | Gobernanza / arbitraje | `record` · `list` · `arbitrate` (Kev GPU → Jev nube → determinista) |
| `idu_machine_inspect` | Solo lectura | `status` · `reap_plan` · `disk_map` (Floorplan RAM) · `disk_query` · `startup_audit` |
| `idu_machine_lease` | Bookkeeping benigno | `register` · `heartbeat` · `claim` · `release` |
| `idu_machine_reap` | **Destructiva (2 fases)** | `apply` (reap de procesos) · `disk_apply` (cuarentena reversible) |

---

## Perfiles de Ejecución

Los perfiles por defecto del código (`DEFAULT_PROFILES`) ya traen calibrada la **flota completa de
26 agentes por rol** (`replaceDefaults: true`), y `scripts/install.mjs` la copia a
`~/.idu/profiles.json` cuando ese archivo todavía no existe (`idu-pi setup profiles-init`). Para ver
los efectivos de tu máquina, con sus timeouts y esfuerzos reales:

```bash
pnpm run cli capabilities
```

Con `"replaceDefaults": true` —el modo por defecto de esta flota— `~/.idu/profiles.json` es
autoritativo y refleja exactamente los agentes configurados sin mezclar presets heredados. Si querés
añadir slots propios encima de `DEFAULT_PROFILES`, omití `replaceDefaults` o editá directamente la
flota desde `idupi`.

Como ese archivo es autoritativo, una actualización que agrega perfiles nuevos a `DEFAULT_PROFILES`
no los muestra hasta que estén en tu archivo. `idu-pi status` e `idupi` avisan qué perfiles faltan.
Para traerlos sin tocar los tuyos:

```bash
idu-pi setup profiles-init --merge            # agrega solo los perfiles faltantes (deja backup)
idu-pi setup profiles-init --merge --dry-run  # muestra cuáles agregaría, sin escribir
```

`--force` reemplaza el archivo completo por los defaults (también deja backup); no se combina con `--merge`.

### Flota calibrada por rol (26)

| Perfil | Rol | CLI | Modelo | Esfuerzo | Permisos | Trabajo | Inactividad | Techo máximo |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `work-1` | Trabajo (1º) | OpenCode | `opencode-go/deepseek-v4.1-flash` | `max` | `workspace` | 60 min | 10 min | 240 min |
| `work-2` | Trabajo (2º) | Command Code (`cmdc`) | `command-code/deepseek/deepseek-v4.1-flash` | `high` | `workspace` | 60 min | 10 min | 240 min |
| `work-3` | Trabajo (3º) | OpenCode | `opencode-go/deepseek-v4.1-flash` | `high` | `workspace` | 60 min | 10 min | 240 min |
| `audit-1` | Auditoría (1º) | Antigravity (`agy`) | `gemini-4-argon-high` | slug `-high` | `read-only` | 60 min | 10 min | 240 min |
| `audit-2` | Auditoría (2º) | Antigravity (`agy`) | `claude-opus-5-5-high` | slug `-high` | `read-only` | 60 min | 10 min | 240 min |
| `audit-3` | Auditoría (3º) | Command Code (`cmdc`) | `xiaomi/mimo-v2.6-pro` | CLI default | `read-only` | 60 min | 10 min | 240 min |
| `audit-4` | Auditoría (4º) | Pi CLI | `nan/hy4` | CLI default | `read-only` | 60 min | 10 min | 240 min |
| `audit-5` | Auditoría (5º) | Pi CLI | `nan/kimi-k3.1-pro` | CLI default | `read-only` | 60 min | 10 min | 240 min |
| `design-1` | Diseño (1º) | Antigravity (`agy`) | `gemini-4-hydrogen-xhigh` | slug `-xhigh` | `workspace` | 60 min | 10 min | 240 min |
| `design-2` | Diseño (2º) | Antigravity (`agy`) | `gemini-4-neon-xhigh` | slug `-xhigh` | `workspace` | 60 min | 10 min | 240 min |
| `arch-1` | Arquitectura (1º) | Antigravity (`agy`) | `gemini-4-argon-high` | slug `-high` | `read-only` | 60 min | 10 min | 240 min |
| `arch-2` | Arquitectura (2º) | Antigravity (`agy`) | `claude-opus-5-5-high` | slug `-high` | `read-only` | 60 min | 10 min | 240 min |
| `arch-3` | Arquitectura (3º) | OpenCode | `openai/gpt-6.1-sol` | CLI default | `read-only` | 60 min | 10 min | 240 min |
| `arch-4` | Arquitectura (4º) | Pi CLI | `nan/kimi-k3.1-pro` | CLI default | `read-only` | 30 min | 5 min | 120 min |
| `consult-1` | Consultas (1º) | OpenCode | `openai/gpt-6.1-terra` | CLI default | `read-only` | 60 min | 10 min | 240 min |
| `consult-2` | Consultas (2º) | Command Code (`cmdc`) | `xiaomi/mimo-v2.6-pro` | CLI default | `read-only` | 60 min | 10 min | 240 min |
| `consult-3` | Consultas (3º) | Antigravity (`agy`) | `claude-opus-5-5-high` | slug `-high` | `read-only` | 60 min | 10 min | 240 min |
| `consult-4` | Consultas (4º) | Antigravity (`agy`) | `gemini-4-hydrogen-xhigh` | slug `-xhigh` | `read-only` | 60 min | 10 min | 240 min |
| `explore-1` | Exploración (1º) | Pi CLI | `nan/deepseek-v4-flash` | CLI default | `read-only` | 30 min | 5 min | 120 min |
| `explore-2` | Exploración (2º) | Gentle Shell | `nan/glm5.3-flash` | CLI default | `read-only` | 30 min | 5 min | 120 min |
| `explore-3` | Exploración (3º) | OpenCode | `nan/mimo-v2.6-flash` | CLI default | `read-only` | 30 min | 5 min | 120 min |
| `icon-1` | Iconografía (1º) | MiniMax Code (`mcode`) | `custom_provider:nan/kimi-k3.1-pro` | CLI default | `workspace` | 30 min | 10 min | 120 min |
| `icon-2` | Iconografía (2º) | OpenCode | `nan/mimo-v2.6-flash#max` | slug `#max` | `workspace` | 30 min | 10 min | 120 min |
| `voice-1` | Voz (1º) | Command Code (`cmdc`) | `nan/deepseek-v4-flash` | CLI default | `workspace` | 60 min | 10 min | 240 min |
| `music-1` | Música (1º) | Command Code (`cmdc`) | `nan/deepseek-v4-flash` | CLI default | `workspace` | 60 min | 10 min | 240 min |
| `eco-1` | Ecosistema (1º) | Pi CLI | `nan/deepseek-v4-flash` | CLI default | `read-only` | 30 min | 5 min | 120 min |

**El identificador de modelo es un pass-through opaco.** El arnés no lo valida ni normaliza: lo
reenvía al CLI, que acepta lo que entienda. Por eso conviven formas distintas
(`custom_provider:nan/kimi-k3.1-pro`, `nan/hy4`, `xiaomi/mimo-v2.6-pro`) según cómo
exponga cada proveedor su catálogo. Para usar otro modelo, editá o creá un perfil en `idupi` — no
hace falta tocar código.

**Esfuerzo configurable por perfil (`effort`).** Podés fijar `effort` explícitamente
(`off`/`low`/`medium`/`high`/`xhigh`/`max`) con `idu-pi fleet set-agent <slot> --effort <nivel>` o la
tecla `e` en `idupi` (`work-1` usa `max`; `work-2` y `work-3` usan `high`), o dejarlo vacío para
heredar el default del CLI o el sufijo del slug (`#max` en `icon-2`, `-high`/`-xhigh` en Antigravity).

**Inactividad vs. streaming.** `idleTimeoutMs` aplica a la vigilancia por streaming cuando
`streams: true`. Techos por perfil: `timeoutMs` (trabajo), `idleTimeoutMs` (silencio),
`hardCapMs` (techo duro; `0` lo desactiva).

---

## Perfiles de Flota y Editor TUI (`idupi`)

Podés crear **N perfiles de flota nombrados** (`~/.idu/fleets/<nombre>.json`, por ejemplo `perfil-1`,
`perfil-20`, `opencode-fast`), asignarlos por proyecto o indicárselos al orquestador al vuelo
(`fleet: "perfil-20"` en MCP o `--fleet perfil-20` en CLI).

Orden de resolución: `fleet explícito` > `IDU_FLEET` > `.idu/profiles.json` o `.idu/fleet` local >
vínculo de proyecto en `~/.idu/fleets.json` > `activeFleet` global > `~/.idu/profiles.json` (`default`).

Desde la TUI interactiva **`idupi`** podés:
- **`f`**: crear, clonar, cambiar, renombrar, eliminar o vincular perfiles de flota al proyecto actual.
- **`Enter` / `m`**: cambiar el modelo de cualquier agente (del catálogo descubierto o manual como `nan/kimi-k3.1-pro`) y elegir esfuerzo (`off|minimal|low|medium|high|xhigh|max|default`) más **testear todas las terminales compatibles** (con recomendación medida) o **elegir una terminal manualmente**, regenerando la descripción automáticamente.
- **`e`**: ver y cambiar el nivel de esfuerzo (`off|minimal|low|medium|high|xhigh|max|default`) y mostrar el default real que usa la terminal (`--thinking`, `--effort`, `#variant` o `-c model_reasoning_effort`).
- **`t`**: testear terminales para el modelo actual del agente seleccionado.
- **Detalle**: muestra el rendimiento del modelo del slot en cada terminal donde se testeó (puntaje, pruebas ocultas, suite, tiempo), su precio de lista y el plan que consume por tarea, desde los resultados guardados por `fleet test-model`. `idupi --json` entrega lo mismo en `agents[].performance`.
- **`c`**: cambiar la terminal manualmente sin cambiar de modelo.
- **`n` / `x` / `u`**: crear un slot nuevo, borrar un slot o migrar nombres viejos (`work-mimo` → `work-3`).

```bash
idupi fleet list
idupi fleet create perfil-1 --use
idupi fleet bind perfil-1 --cwd "C:/ruta/proyecto"
idupi fleet set-agent work-3 --model nan/kimi-k3.1-pro --effort high --test-terminals --fleet perfil-1
idupi fleet set-agent work-1 --effort max
idupi fleet test-model --model nan/kimi-k3.1-pro --effort high --role Trabajo --apply-to work-3
idupi fleet migrate --refresh-descriptions
```

### Niveles de datos: qué modelo puede ver cada tarea

Una flota puede declarar un nivel, e idu-pi elige el que necesita cada delegación sin preguntar:

| Nivel | Modelos permitidos | Cuándo |
|---|---|---|
| `critico` | Solo de pago | Claves, login, pagos, datos de clientes, seguridad |
| `normal` | De pago, más los gratis que no entrenan con tus datos | Tus proyectos y tu computador |
| `libre` | Cualquiera, aunque guarde o entrene con lo que ve | Solo repos públicos, en el laboratorio aislado (`--repo <url>`) |

```bash
idupi fleet tier default normal            # tu flota actual
idupi fleet create critico --tier critico  # copia la flota y lista los agentes que hay que cambiar
idupi fleet tier                           # nivel de cada flota y agentes bloqueados
```

- **Sube solo.** Si la tarea menciona algo crítico, o recibe un archivo como `.env` o `.pem`, la delegación pasa a la
  flota `critico`. El resultado dice el nivel y el motivo (`tier`, `tierReason`).
- **No baja del piso.** Pedir a mano una flota de nivel menor al necesario se rechaza, y una flota nunca
  guarda ni ejecuta un modelo que su nivel prohíbe. Una sesión retomada conserva su nivel.
- **Es opcional.** Sin ninguna flota con nivel, todo funciona como antes.
- **Límite:** lo crítico se detecta por palabras de la tarea y nombres de archivo, no por el contenido del proyecto. Si un
  proyecto entero es sensible, fíjalo con `idupi fleet bind critico`.
- Los gratis permitidos en `normal` están en `src/data-tiers.ts`, revisados uno por uno. Un gratis que no está ahí, o un
  modelo sin precio conocido, se trata como `libre`.
- Si el archivo de la flota elegida se daña o falta, idu-pi no delega hasta que lo repares (ver la sección siguiente).

### Archivos dañados y varios agentes a la vez

- **Archivo dañado:** si `fleets.json` o el archivo de la flota elegida está dañado, idu-pi no delega, no prueba modelos ni
  cambia esa flota. Nunca sigue con otros agentes sin avisar. Un mensaje dice qué archivo es, por qué falla y cómo
  arreglarlo, sin mostrar su contenido. Con `fleets.json` dañado tampoco funcionan `status` ni `fleet list`.
- **Archivo faltante:** lo mismo ocurre si falta el archivo de una flota con nombre que elegiste. En cambio,
  es normal que no exista `fleets.json` (se usa la flota `default`) o `profiles.json` (se usan los agentes de fábrica).
- **Un agente mal escrito** queda fuera con un aviso. Los demás se usan con normalidad.
- **Varios procesos guardando:** se turnan, así que ninguno borra lo que guardó otro. Cubre flotas, agentes, fijaciones,
  pausas de cuentas y entregas pendientes. Si dos cambian el mismo agente a la vez, queda el último cambio.
- **Enlaces dentro de un proyecto:** idu-pi no escribe la fijación de flota, las auditorías ni las capturas web a través de
  un enlace que lleve fuera del proyecto.

### Cuota: cambio automático de agente

Antes de delegar, idu-pi revisa la cuenta que pagaría la tarea. Si está agotada o bloqueada, la tarea
pasa al siguiente agente del mismo rol, con los mismos permisos y un modelo que su nivel de datos
permite. Con 5 % o menos también cambia, si hay otro mejor. El resultado lo dice en `fallback`.

- Nunca pasa de un modelo de pago a uno gratis, ni a Claude: ese plan suele ser el del orquestador.
- Si nadie más puede tomarla, se niega antes de gastar y dice hasta cuándo. Una cuenta casi vacía sí sigue.
- Revisar no gasta cuota: Command Code y Codex responden por HTTP (caché de 10 minutos). De Claude y
  Antigravity usa la última lectura de `idu-pi quota`, porque preguntarles cuesta una llamada al modelo.
- OpenCode no informa su cuota: idu-pi la aprende del primer fallo. Un límite semanal o mensual se
  recuerda 6 horas.
- Las sesiones retomadas y el laboratorio no cambian de agente. `--no-rules` lo desactiva.

### Atacante: prueba a romper tu proyecto

```bash
idu-pi delegate "Concéntrate en el login y en la subida de archivos" --repo . --profile audit-1
```

Un modelo ataca una copia desechable de tu proyecto en el laboratorio aislado: la compila, la corre y le
envía entradas hostiles. Solo informa lo que logró reproducir, con el comando, la salida y un arreglo sugerido.

- **Qué se copia:** los archivos que git conoce, con tus cambios sin guardar. Lo que git ignora no sale de tu PC.
- **Qué se queda:** claves (`.env`, `.pem`, `credentials.json`...), bases de datos, submódulos y archivos de más de 5 MB.
  Las claves escritas dentro de otros archivos se tapan. El resultado dice cuáles fueron. Detecta formatos conocidos, no
  cualquier secreto, y no mira dentro de archivos comprimidos.
- **Quién lo ve:** modelos gratis de OpenCode que no entrenan con tus datos, o un modelo de pago de Command Code. Un
  proyecto fijado en `critico` se rechaza siempre.
- **Tu clave de Command Code:** entra solo en el contenedor del agente, nunca en el del código, y se tapa si el agente la
  escribe. Con un repo público no se usa. Las claves de otros servicios no entran.
- Tu carpeta solo se lee. Al terminar se borra todo. No tiene límite de tiempo.
- El modelo también se equivoca: comprueba cada hallazgo antes de corregir.

### Laboratorio aislado: descargar y correr un repo público

```bash
idu-pi delegate "Corre los tests y di si algo huele a malicioso" --repo https://github.com/dueño/proyecto
idu-pi lab                  # laboratorios en uso
idu-pi lab clean            # borra restos de ejecuciones cortadas; --image borra también la imagen
```

Necesita Docker corriendo (los contenedores son Linux). La primera vez prepara una imagen de unos 2,1 GB y
tarda unos minutos.

- **El código y el agente van separados.** El repo corre en un contenedor sin internet, sin tu red y sin carpetas
  de tu computador. El agente trabaja desde otro, que solo alcanza el servidor del modelo.
- **Sin credenciales.** Solo corren modelos gratis de OpenCode (`opencode/...-free`), que no piden clave. Configúralos
  en la flota de nivel `libre`.
- **Sin límite de tiempo ni de memoria.** Termina cuando el agente termina, o si se cae un contenedor que necesita.
- **Se limpia solo.** Borra lo que creó, también si falla o lo matas. Nunca toca tus otros contenedores.
- **Qué acepta:** repos públicos de GitHub, GitLab y Codeberg. No recibe archivos tuyos, no retoma
  sesiones y devuelve solo texto.
- **Trae las herramientas:** siempre hay Node (npm, pnpm, yarn, bun), Python, compiladores de C, git, jq y sqlite. Si el
  repo usa Go o Rust, los agrega solo. También descarga sus dependencias y submódulos.
- **¿Falta un programa?** El agente lo nombra al final (`MISSING TOOLS: ffmpeg`). Repite la tarea con
  `--tools ffmpeg,chromium`: son paquetes de Debian 12 y quedan guardados para la próxima vez.
- **Primero descarga, después ejecuta:** mientras hay salida no corre nada del repo; su código corre recién cuando esa
  salida se cerró. De Java, PHP, Ruby y .NET todavía no descarga las dependencias, y lo avisa.
- **El resultado no es confiable:** un repo malicioso puede influir en lo que el agente escribe. Viene con un aviso
  (`notice`).
- **Límite:** Docker aísla mucho, pero no garantiza nada contra un ataque que rompa el propio Docker.

### Comparar un modelo contra el que ya tiene el slot

Con `--slot <slot>` (o `--apply-to <slot>`), `fleet test-model` toma el modelo actual del slot como
referencia. Usa su último resultado guardado en `~/.idu/model-tests.jsonl`; si no hay ninguno, lo mide
en la misma tarea (`--no-incumbent-run` lo evita). Después imprime la comparación y un veredicto:

| | candidato | actual del slot |
|---|---|---|
| Pruebas ocultas | 26/26 | 26/26 |
| Suite completa | pasa | pasa |
| Tiempo | 18 min | 13 min |
| Tokens de entrada | 527k | 185k |
| Costo estimado al precio de lista | ~$0,19 | ~$0,04 |
| Plan consumido por tarea | ~0,32% (unas 300 tareas al mes) | ~0,04% (unas 2.300 tareas al mes) |
| Tocó IDU_WORKER o llamó a idu-pi | no | no |

El veredicto ordena así: primero pasar la tarea limpio (sin tocar `IDU_WORKER` ni llamar a idu-pi),
después calidad (una diferencia de 5 puntos o más), después plan consumido por tarea y por último
tiempo. `--apply-to` solo cambia el slot si gana el candidato; `--force-apply` lo aplica igual.
`--json` entrega el reporte completo (`incumbent`, `verdict`, y por celda `tokens`, `listCostUsd`,
`planShare`, `guard`) para que otro agente decida.

- **Precios:** de [models.dev](https://models.dev/api.json) (cache de 24 h en `~/.idu/cache/models-dev.json`)
  y del catálogo local de Command Code. Sin dato, la fila dice "sin dato".
- **Plan:** los topes mensuales por modelo vienen fechados en el código; podés corregirlos sin
  recompilar en `~/.idu/plan-limits.json`.

### Saber si una terminal corre un modelo: `fleet ping`

Las reglas de compatibilidad leen tus archivos de configuración y a veces se equivocan; por ejemplo,
un gateway que sirve un modelo que tu `opencode.jsonc` no declara. Un ping manda un solo turno real
("Reply with OK") con el mismo comando que usaría un worker de solo lectura, y su resultado manda:

```bash
idupi fleet ping --model xiaomi/mimo-v2.6-pro                # todas las terminales instaladas
idupi fleet ping --model xiaomi/mimo-v2.6-pro --harnesses opencode,pi --refresh
```

```
opencode     no funciona xiaomi/mimo-v2.6-pro (ping real, 3.6 s) · OpenCode error: Model unavailable: xiaomi/mimo-v2.6-pro
pi           no funciona xiaomi/mimo-v2.6-pro (ping real, 10.4 s) · No API key found for xiaomi.
commandcode  funciona    xiaomi/mimo-v2.6-pro (ping real, 18.5 s)
```

- El resultado queda en `~/.idu/cache/harness-pings.json`: un ping que funciona vale 24 h y uno que
  falla 15 min, para que un corte pasajero no deje la terminal marcada. `--refresh` ignora la caché.
- El selector de terminal del TUI y `fleet set-agent` leen esa caché (no hacen pings). Sin evidencia,
  un rechazo de las reglas se muestra como **SIN VERIFICAR** con el comando para probarlo.
- `fleet test-model` hace ping a las terminales instaladas que las reglas descartan y las prueba si el
  ping funciona.
- Nada hace ping por su cuenta. El motivo de un fallo se guarda sin credenciales.

### Scorecard de modelos testeados y cola manual de tests

`fleet scorecard` junta en una tabla los resultados guardados en `~/.idu/model-tests.jsonl` para la
tarea del rol (`--role`, por defecto `Trabajo`): modelo, mejor terminal, score, si pasó limpio
(resuelto, regresiones, autonomía y sin tocar el guard), plan consumido por tarea o costo de lista,
fecha del test y su puesto en el top 30 de Artificial Analysis. Ordena con el mismo criterio del
veredicto: limpio primero, después calidad, después plan consumido y por último tiempo. `--json`
entrega las filas para que otro agente las consuma.

`fleet scorecard queue` lista los modelos nuevos que vale la pena testear: solo los que alguna
terminal instalada puede correr y que además estén en el top 30 por índice de inteligencia de
[Artificial Analysis](https://artificialanalysis.ai/) (`--top <n>` cambia el corte) o sean gratis
(precio 0/0 en models.dev, sufijo `:free` o precio inline 0/0; un modelo facturado por plan no
cuenta como gratis, porque consume el tope del plan). Excluye lo que ya tiene resultado para la
misma tarea, elige la terminal más probable (ping exitoso primero, después reglas de
compatibilidad), ordena gratis primero y después por puesto AA, y dice por qué encoló cada modelo
("gratis", "top 30 AA #k").

`fleet scorecard run --limit <n>` testea los primeros n de la cola con el mismo `fleet test-model`
(el resultado queda en el historial) e imprime el scorecard actualizado de esos modelos.
`--dry-run` muestra qué testearía sin gastar nada. **Nada corre solo:** lo llamás vos desde tu
propio script cuando quieras.

---

## Memoria compartida (Engram)

[Engram](https://github.com/Gentleman-Programming/engram) es el pegamento de la flota: un
binario Go con SQLite + FTS5 que da **una sola memoria a todos los agentes**, expuesta por MCP.

- **Curado, no volcados.** Guarda resúmenes y decisiones, no salidas crudas de herramientas.
- **Sobrevive a la compactación.** Antes de que el contexto se reinicie, el protocolo empuja un
  resumen; la sesión siguiente lo recupera.
- **Un cerebro, muchos agentes.** Pi, Claude Code, OpenCode, Codex, Antigravity, Cursor, Windsurf
  y Command Code leen y escriben el mismo store.

```bash
engram mcp --tools=agent    # herramientas por stdio
engram tui                  # explorar sesiones, observaciones y proyectos
```

Añádelo junto a `idu-pi` en tu `mcp.json`:

```json
{
  "mcpServers": {
    "engram": { "transport": "stdio", "command": "engram", "args": ["mcp", "--tools=agent"] }
  }
}
```

**Por qué importa:** un worker de gentle-shell guarda una decisión y uno de cmdc la recupera sin
que el orquestador tenga que repetirla en el prompt. La memoria no es del modelo: es del sistema.

---

## Stack creativo: diseño, iconos, voz y música

Cuatro roles producen artefactos visuales y de audio. Todos escriben, pero acotados a su
artefacto: **el código central nunca se delega**.

| Rol | Skill | Qué produce |
| :--- | :--- | :--- |
| **Diseño** | `kanagawa-html` | UI, dashboards, benchmarks, reportes → PDF o MP4 |
| **Iconografía** | `soul-icons` | Sets SVG dibujados desde la metáfora del producto |
| **Voz** | `voice-narration` | Narración por escena con voicebox (Kokoro / Chatterbox) |
| **Música** | `music-composition` | Banda sonora compuesta por IA (Lofi Live AI) |

### Regla de decisión visual

Los modelos de video generativo renderizan mal el texto y la UI. Por eso:

- **Escena con datos legibles → código** (`kanagawa-html`): determinista, gratis, exportable.
- **Gente, producto filmado, emoción facial → footage IA** (`higgsfield-scene`).
- **Proyectos híbridos** usan ambas rutas.

### Qué garantiza la ruta de código

- **Design system Kanagawa**: paleta dark, ambient blur, partículas, serif + grotesk.
- **Motion craft de films**: springs de forma cerrada, ease por rol, "entra lento sale limpio".
- **Dataviz validado por script**: la paleta de gráficos pasa los 5 checks de colorblind-safety
  con `validate_palette.js`. El color se calcula, no se elige.
- **Export determinista**: receta de PDF (headless Chrome + `@media print`) y de MP4 (HyperFrames
  con `seek(t)` puro, sin `Math.random` ni `requestAnimationFrame` como reloj).

### Puerta de validación de audio y voz (STT)

Los videos con narración tienen un validador y sintetizador ejecutable que **se niega a aprobar**
cualquier clip con fallos antes de renderizar:

```bash
idu-pi video validate-audio --project /ruta/al/video [--require-stt]
# o directamente:
python skills-bundle/voice-narration/validar_video_audio.py --proyecto /ruta/al/video
```

- **Acústica y música**: comprueba por clip la duración declarada frente a la real, solapes entre
  voces, chasquidos de cierre, estallidos/zumbidos en cola y que la pista musical cubra el film
  con su partitura IA.
- **Transcripción Whisper offline contra `guion.md`**: verifica WER, omisiones o alucinaciones de
  cola, términos técnicos y deja el veredicto con hashes SHA-256 en `audit/audio-qa.json`. **Código
  de salida 1 = `idu-pi video render` bloquea el render.**
- **Síntesis española verificada (`tts_es.py`)**: divide guiones largos por oración, normaliza
  siglas/marcas al español, recorta bordes ruidosos solo si Whisper confirma que no se perdió ninguna
  palabra, y reintenta tomas fallidas antes de guardar.

### Demo

- [docs/idupi-showcase.html](docs/idupi-showcase.html) — la super-web: cámara de scroll, video del
  benchmark scrubable, veredicto.
- [docs/benchmark-harness-2026-10-30.html](docs/benchmark-harness-2026-10-30.html) — informe del
  benchmark (9 configuraciones, 3 pruebas).

---

## Configuración en clientes MCP

| Cliente | Archivo | Nota |
| :--- | :--- | :--- |
| OpenCode | `~/.config/opencode/opencode.jsonc` | Añadir `mcp_timeout` en `opencode.json` |
| Claude Code | `~/.claude/settings.json` | — |
| Command Code | `~/.commandcode/mcp.json` | — |
| Codex | `~/.codex/config.toml` | — |
| Antigravity | `~/.gemini/antigravity-cli/skills` | El instalador cubre esta ruta |

Detalle completo: [docs/mcp-server.md](docs/mcp-server.md).

---

## Comandos CLI

```bash
poda                                # terminal de PODA en la carpeta actual (--version muestra la versión)
idupi                               # TUI interactiva con la flota por rol (--plain / --json)
idupi optimize                      # Stage 1: descubrimiento + shortlist sin gasto
idupi optimize --run-bench          # Stage 2: mini-benchmark aislado en shortlist
idupi optimize --apply              # Stage 3: aplica mejoras aprobadas con backup
idu-pi video validate-audio --project /ruta/al/video [--require-stt]  # gate de voz + STT + audio-qa.json
idu-pi video audit --project /ruta/al/video                           # auditoría artística independiente
idu-pi video render --project /ruta/al/video                          # style/audit/audio gates + MP4 + motion gate
pnpm run cli status                 # CLIs detectados y salud
idu-pi --version                    # versión en una línea (también -V, --json; idupi --version)
idu-pi changelog [--since <ref>]    # commits desde un tag/ref (por defecto el último tag v*) [--limit n] [--json]
idu-pi core status --target all     # bloque core del orquestador en cada CLI (install --target all lo instala)
idu-pi doctor [--json] [--offline]  # herramientas instaladas: ruta, versión, origen, última versión, reinicios pendientes
idu-pi update --all                 # actualiza cada herramienta con su mecanismo y verifica (--idupi, --gentle-ai, --engram, --dry-run)
idu-pi updates [--all] [--json]     # versiones nuevas de todo lo que usan los CLIs y los MCP (familia, CLIs npm, servidores MCP, apps ancladas)
idu-pi updates --notes <id> [--json]  # novedades entre la versión instalada y la última (releases de GitHub o winget show)
idu-pi updates --preview <id>       # instala la versión nueva aparte y comprueba cada flag que idu-pi usa: compatible | review
idu-pi updates --lessons            # lo que dejó cada vista previa anterior
idu-pi setup compatibility --check  # video/música/voz: ready | degraded | missing con la razón (--full arranca voicebox y Lofi Live AI)
idu-pi deliver <ruta> --to idupi    # envía un artefacto terminado al teléfono (IDUPI Entregas); --pending / --retry
pnpm run cli capabilities           # perfiles en JSON
pnpm run cli capabilities --quota   # añade la cuota de cada cuenta
pnpm run cli preflight "tarea" --cwd "C:/ruta/proyecto"
pnpm run cli delegate "auditar X" --profile audit    # basta el rol; audit-2 elige un agente exacto
pnpm run cli arbitrate --option "a:desc" --option "b:desc" --state "contexto"
idu-pi wait <run_id> --timeout 540000
pnpm run mcp                        # servidor MCP por stdio
```

`preflight` acepta `--cwd` (o `--working-dir`) y `--expected-files a,b`. Sin `--cwd` audita el
directorio actual.

`idu-pi doctor` es de solo lectura: lee la versión de cada binario que realmente se ejecuta, su
módulo Go (`go version -m`) y la última release, sin `git fetch` ni instalaciones. `idu-pi update`
hace fast-forward + build + verificación del checkout de idu-pi (rechaza un árbol con cambios sin
commit), refresca el bloque core donde ya estaba instalado y reinstala gentle-ai/engram con `go install` en la carpeta del binario que corre
(`GOBIN`), así un engram fuera de `GOPATH` se reemplaza en su lugar en vez de duplicarse. Lo que
queda pendiente para una persona (reiniciar OpenCode o los clientes MCP) aparece en `doctor` como
`needsRestart` hasta que lo confirmas con `idu-pi doctor --ack <herramienta>`.

`idu-pi updates` es de solo lectura y arma el inventario solo, sin una lista escrita a mano: la
familia (vía `doctor`), todos los paquetes npm globales, los servidores MCP que declara cada
harness (`~/.claude.json`, `~/.pi/agent/mcp.json`, `~/.gemini/…`, `~/.config/opencode/opencode.jsonc`,
`~/.codex/config.toml`, `~/.commandcode/mcp.json`, `~/.qwen/settings.json`) y las apps de winget
de las que depende idu-pi (git, node, python, go, uv, blender, ffmpeg, Antigravity, MiniMax Code,
Claude; agregá ids con `updates.wingetWatch` en `~/.idu/config.json`). Solo muestra lo que tiene
una versión nueva o está roto (un MCP cuyo comando ya no existe); `--all` lista todo. Cada item
trae en `update` el comando que lo actualiza según su origen (npm con `--allow-scripts` cuando el
paquete lo necesita, `winget upgrade`, `idu-pi update`), o `null` si hay que hacerlo a mano, como
un MCP fijado a una versión en la config del harness.
`idu-pi updates --notes <id>` junta las notas de cada release publicada después de la versión
instalada (GitHub; las prerelease solo si la última lo es), o lo que informa `winget show` para
una app. Sin token, la API de GitHub permite 60 consultas por hora; si definís `GITHUB_TOKEN` (o
`GH_TOKEN`) se usa ese.

`idu-pi updates --preview <id>` responde "¿esto rompe a idu-pi?" antes de actualizar. Para un CLI
que idu-pi maneja (claude, opencode, codex, pi, gentle-shell, cmdc, qwen, mcode), instala la
versión nueva en una carpeta temporal con su propio `package.json` (`--ignore-scripts`, sin
tocar la instalación global), compara su ayuda con la instalada para cada subcomando y flag que
pasa `src/cmdline.ts` (lista en `src/harness-contract.ts`; un test falla si `cmdline.ts` agrega
uno sin registrarlo) y busca en las notas los cambios incompatibles que nombran alguno. El
veredicto es `compatible` o `review` y queda en `~/.idu/update-lessons.jsonl`
(`idu-pi updates --lessons`).

`idu-pi setup compatibility --check [--json]` es de solo lectura y apto para un agente:
devuelve `video`, `music` y `voice` con `ready | degraded | missing` y la razón. `--full`
arranca los motores locales que encuentra (voicebox en `127.0.0.1:17493` desde
`VOICEBOX_DIR` o las rutas habituales, Lofi Live AI en `127.0.0.1:5180` desde
`LOFI_ENGINE`), espera a que respondan y nombra el bloqueo concreto de lo que siga caído;
no instala nada. `install`, `update` y `doctor` muestran este chequeo al final. Las
instrucciones para agentes (rol → skill, arranque, gates, qué hacer si un motor está caído)
están en `skills-bundle/idu-pi-parent-protocol/compatibility.md`.

La entrega a IDUPI es opt-in: `"delivery": { "idupi": { "enabled": true, "baseUrl":
"http://127.0.0.1:8788", "tokenFile": "<ruta a .idupi-token>" } }` en `~/.idu/config.json`, o
`{ "idupi": { "enabled": true } }` en `<proyecto>/.idu/delivery.json`. El token sale de
`IDUPI_TOKEN` o de `tokenFile` y nunca se imprime. Un `idu-pi video render` completo que pasó
todos sus gates entrega el MP4 solo (`--no-deliver` lo evita); si IDUPI no responde la entrega
queda pendiente sin bloquear el render. La salida muestra solo el resultado, el nombre del
archivo y el id de entrega.

---

## Pruebas y construcción

```bash
pnpm run build          # compilar TypeScript
pnpm test               # suite unitaria aislada
pnpm run verify         # suite + guardas de deriva e higiene
```

| Script | Qué comprueba |
| :--- | :--- |
| `pnpm test` | Suite completa contra un `IDU_HOME` temporal: arnés cross-cli, ciclo de vida, locks, watchdog, arbitraje, contrato de las 7 herramientas y capa de cuota |
| `pnpm run test:guarded` | La misma suite, fallando si los tests dejan archivos en el temp |
| `pnpm run test:protocol-drift` | Que el SKILL.md documente exactamente las 7 herramientas canónicas |
| `pnpm run test:protocol-params` | Que los parámetros documentados existan en el código |
| `pnpm run test:protocol-install` | Que el instalador de la skill esté correcto |
| `pnpm run test:repo-hygiene` | Que las pruebas no filtren estado a la raíz del repo |

### `IDU_HOME`

Todo el estado —ledger de decisiones, caché de cuota, árbol de sesiones, locks y logs— vive bajo
`~/.idu`. `IDU_HOME` redirige esa raíz:

```bash
IDU_HOME=/tmp/idu-sandbox pnpm run cli -- status
```

`pnpm test` la usa siempre, contra un directorio temporal. Sin eso, cada corrida escribía en tu
ledger real y la numeración de decisiones mostraba huecos.

**Alcance:** `IDU_HOME` cubre `~/.idu` y nada más. Los auth stores de los CLIs
(`~/.codex/auth.json`, `~/.commandcode/auth.json`) viven fuera y no se pueden redirigir. Por eso
`include_quota` es opt-in y pasa por una caché de 10 minutos. La revisión previa a cada delegación solo
consulta, por la misma caché, la cuenta de Command Code o de Codex cuando la tarea la usaría.

---

## Gobernanza

| Regla | Alcance |
| :--- | :--- |
| **Modificar un perfil existente** | Libre: modelo, proveedor, descripción |
| **Crear un rol o perfil nuevo** | Requiere aprobación explícita del usuario |
| **Escalar un rol** | Añadir otra alternativa CLI/modelo **dentro** del rol, nunca un rol nuevo |
| **Un worker no delega** | Convención, no frontera: la identidad la declara el propio worker |
| **Rama protegida** | Issue + rama `feat/` o `fix/` + PR con label + CI verde |

El protocolo operativo completo está en
[.agents/skills/idu-pi-parent-protocol/SKILL.md](.agents/skills/idu-pi-parent-protocol/SKILL.md).

---

## Documentación

| Documento | Contenido |
| :--- | :--- |
| [AGENTS.md](AGENTS.md) | Puntero de entrada para cualquier orquestador |
| [SECURITY.md](SECURITY.md) | Alcance real de la ONE ORCHESTRATOR RULE y sus límites |
| [docs/poda/guia-de-uso.md](docs/poda/guia-de-uso.md) | Usar PODA en tus proyectos: agentes, orquestador, retomar trabajos y problemas comunes |
| [docs/poda/README.md](docs/poda/README.md) | Índice de toda la documentación de PODA |
| [docs/architecture.md](docs/architecture.md) | Arquitectura vigente |
| [docs/mcp-server.md](docs/mcp-server.md) | Configuración por cliente |
| [openspec/](openspec/) | Intención canónica: propuestas, specs y criterios de aceptación |

---

<details>
<summary><strong>Historia del proyecto</strong></summary>

Todo el código heredado previo (bot de Telegram, 78 herramientas obsoletas, AgentLab, Plan
Maestro y cron loops) fue retirado en dos pasos: el commit `92f8380` y la purga de vestigios que
borró los 15 perfiles de `config/profiles/` y los 14 scripts del cron `supervisor-tick`. Su
código vive en el tag `legacy-archive-pre-purge` y ya no ocupa el árbol de trabajo.

> **Nombre de la carpeta.** El repositorio se llama `idu-cross-cli` (mismo `name` del
> `package.json`). Si tu clon todavía vive en un directorio llamado `pi-telegram-bridge`, es un
> nombre histórico: renómbralo y actualiza la ruta absoluta de tu cliente MCP.

</details>

<details open>
<summary><strong>Novedades v2.6.0 (en preparación)</strong></summary>

1. **Editar agentes sin salir de PODA** (`/agentes`): Enter sobre un agente abre modelo, CLI, esfuerzo, función y permisos. Pasarlo a otra
   CLI o proveedor se hace en un paso, con su modelo. Cambiar la función nunca amplía los permisos.
2. **Costo por turno, con el orquestador incluido**: `/resultados` separa lo cobrado, el equivalente en precio de API y lo que cubre una
   suscripción; abre el desglose de cada tarea y compara versiones de PODA.
3. **Pedir un rol no elige a quien no puede trabajar**: se saltan los agentes sin cuota o en pausa y se dice quién sustituye a quién. Si no
   queda ninguno, no arranca a nadie y explica por qué.
4. **Seguir un trabajo desde otra CLI**: «¿dónde quedamos?» recupera las decisiones y lo pendiente con la memoria de PODA, sin Engram.
   Probado entre Claude Code, Antigravity y OpenCode.
5. **Mensajes a mitad de turno** con Claude Code: `/mensajes directo` los entrega mientras trabaja. Viene apagado.
6. **Solo lectura impuesta por la CLI** en OpenCode, Codex y Antigravity.
7. **PODA solo cierra procesos que puede probar que son suyos.**
8. **Una CLI que cambió se comprueba** en local, sin gastar cuota, antes de usarla con un agente.
9. **Consejo de reparto** (`idu-pi advise`, `idu-pi replay`): compara hacerlo directo, delegar o abstenerse. Es una consulta: no decide ni
   arranca nada.

**Al actualizar:** corre `idu-pi update`, y reinicia PODA, los CLIs y los clientes MCP abiertos.

</details>

<details>
<summary><strong>Novedades v2.5.0</strong></summary>

**PODA, una terminal para trabajar con todos tus agentes.** Se abre con `poda` dentro de tu proyecto. Hablas con un orquestador (Claude Code, Codex, Pi u otra CLI) que tiene una sola herramienta, `idu_do`, y reparte el trabajo entre los agentes de tu flota.

1. **Decide si lo hace o lo delega**: mira, edita y corre las pruebas del proyecto por su cuenta (scripts de `package.json` que ya están en git o aprobados con `/pruebas`), viendo la cuota que queda en cada cuenta. `/manos no` lo apaga en esa carpeta.
2. **Predice lo que hace falta**: ante una necesidad, `idu_do` propone los archivos y herramientas más probables, y da más si se le vuelve a preguntar.
3. **Mochila** (`/mochila`): servidores MCP y skills que los agentes limpios pueden recibir por el armario. Para añadir uno, escribe su dirección en el chat y pídelo.
4. **Resultados a la vista** (`/resultados`): eficiencia, eficacia y calidad según los registros locales.
5. **Se ve lo que pasa**: avance real de cada agente, llamadas agrupadas en una línea que se despliega con un clic, y mensajes en espera mientras el orquestador trabaja.
6. **Cuotas y contexto reales**: lo que queda en cada proveedor y el tamaño real del contexto, con límites por cuenta (`/limite`).
7. **Aprende de tus trabajos**: qué agente rinde mejor, qué correcciones hiciste y qué encontraron las auditorías (`/aprendizaje`).
8. **Memoria propia** por proyecto, sin depender de Engram.
9. **Misiones aisladas**: una misión completa puede correr en el sandbox de Windows de PODA, sin Docker.
10. **Avisos de borrado**: PODA avisa cuando un agente quita código que existía.

**Al actualizar:** corre `idu-pi update`, y reinicia PODA, los CLIs y los clientes MCP abiertos.

</details>

<details>
<summary><strong>Novedades v2.4.0</strong></summary>

1. **Delegar es más simple**: basta con el rol (`audit`, `explore`...). idu-pi elige los modelos que pueden ver los datos
   (`critico`, `normal`, `libre`) y cambia de agente si la cuenta se quedó sin cuota.
2. **Resultados en los que confiar**: una respuesta vacía es `failed`, y una cortada empieza por `[INCOMPLETE: ...]`.
3. **Laboratorio aislado** (`--repo <url>`): descarga y corre un repositorio público en contenedores sin acceso a tu PC.
4. **Atacante** (`--repo .`): un modelo intenta romper una copia desechable de tu proyecto.
5. **Proyectos que no conoces**: un proyecto ya no puede elegir qué programa se ejecuta, a dónde va una clave ni hacer que
   idu-pi escriba fuera de su carpeta. Alcance y límites en [SECURITY.md](SECURITY.md).
6. **Configuración protegida**: un archivo dañado, o una flota elegida sin su archivo, detiene el trabajo con un mensaje claro, y varios procesos
   pueden guardar a la vez sin perder cambios.
7. **Flotas con nombre** por proyecto, editor `idupi`, pruebas de modelos contra el actual (`fleet test-model`), pings reales
   (`fleet ping`) y tabla de resultados (`fleet scorecard`).
8. **7 herramientas MCP** en lugar de 18. Los nombres anteriores siguen funcionando.
9. **Mantenimiento**: `idu-pi doctor`, `update`, `updates` y `changelog`.
10. **Tu máquina**: mapa de disco, programas de inicio y cierre seguro de procesos, siempre en dos pasos. En Windows, cada
    agente cierra los servidores de lenguaje que dejó abiertos.
11. **Video y web**: motores Blender, Remotion y Manim, auditoría artística independiente y auditoría web con capturas.
12. **Entregas**: envía un archivo terminado a tu teléfono con `idu-pi deliver`.

**Al actualizar:** un `fleets.json` que contiene `[]` o `null` ahora cuenta como dañado; antes se leía como vacío. Para
volver a empezar, bórralo. Reinicia los CLIs y clientes MCP abiertos.

</details>

<details>
<summary><strong>Novedades v2.3.0</strong></summary>

1. **Flota por roles**: perfiles agrupados en diez roles con alternativas por rol.
2. **`replaceDefaults`**: `~/.idu/profiles.json` puede declararse como la lista completa.
3. **cmdc `--yolo` siempre**: en modo print, Command Code bloquea `shell_command` sin ese flag y
   abortaba el run con `permission_denied` incluso en perfiles read-only.
4. **Protocolo v2.3.0**: skill reescrita tras auditoría cruzada de cuatro modelos — fronteras de
   rol explícitas, gobernanza inequívoca y orden real del arbitraje.
5. **Instalación en Antigravity**: el instalador cubre `~/.gemini/antigravity-cli/skills`.
6. **Perfiles curados y calibrados**: `DEFAULT_PROFILES` incorpora la flota completa de 26 agentes por rol (`replaceDefaults: true`), e `idu-pi setup profiles-init` (ejecutado por `scripts/install.mjs` si falta `~/.idu/profiles.json`) más `scripts/install-protocol-skill.mjs` dejan configurados los 26 agentes y las 25 skills (incluidas `security-audit-practice` y `ecosystem-citizen`) en un clon fresco.
7. **Visor TUI `idupi`**: tablero interactivo de agentes configurados por rol (`--plain` / `--json` fuera de TTY).
8. **Auto-Optimizador `idu-pi optimize` (3 etapas)**: descubrimiento seguro de CLIs/keys/cuotas + catálogo Artificial Analysis (`propose`), mini-benchmark aislado (`--run-bench`) con guarda anti-duplicados/cuotas y aplicación con backup (`--apply`).
9. **Validador de voz y puerta STT (`idu-pi video validate-audio`)**: síntesis española por oración con normalización fonética y recorte de bordes verificado por Whisper (`tts_es.py`), detección acústica y STT contra `guion.md` (`voz_validator.py`) y registro trazable en `audit/audio-qa.json` conectado al gate de `idu-pi video render`.

</details>

<details>
<summary><strong>Novedades v2.1.0</strong></summary>

1. **Watchdog adaptativo por inactividad**: monitorea el streaming de `stdout`/`stderr`; el
   worker nunca se corta mientras siga emitiendo actividad. Preserva salida parcial y `resumeHint`.
2. **Techos extendidos**: hasta 4 horas por perfil, o ilimitado con `hardCapMs = 0`.
3. **Terminación de procesos en Windows**: `taskkill /PID /T /F` elimina el árbol completo sin
   dejar procesos huérfanos.
4. **`idu_worker_wait`**: espera asíncrona no destructiva.
5. **Tríada de sesiones**: `--session-id`, `--resume` y `--fork` con afinidad de harness y turnos
   transaccionales.
6. **Codex CLI**: `codex exec --dangerously-bypass-approvals-and-sandbox --json`.
7. **Evaluación multirepositorio**: `working_dir`/`cwd` en preflight y postflight.

</details>
