# PODA terminal

`idu-pi poda terminal [--root <folder>]` opens PODA's own screen. You type to an orchestrator, PODA starts it clean, and the rest of
idu-pi is a tool at its side.

## The session

The first screen is a conversation with the **orchestrator**: a CLI, a model and an effort that you choose.

- **Alt+T** or `/terminal` picks the CLI of the ten that idu-pi knows (claude, opencode, codex, pi, gentle-shell, kimi, qwen,
  antigravity, commandcode, mcode), with a mark for those that are installed. **Alt+M** or `/modelo` picks the model, or takes the one you
  type. **Shift+Tab** or `/esfuerzo` cycles the effort. `/agentes` lists the fleet: Enter on an agent opens all that can be done
  with it (write to it, use it as orchestrator, model, effort, function, CLI, permissions), Esc goes back one list. Another CLI is
  chosen together with one of its models, and both are saved in one change: most models belong to one CLI, so either alone is refused.
- Choosing a CLI opens a **stock/clean session**: no user MCP servers, user skills, user plugins, user hooks, user slash commands, or personal memory. Where a CLI cannot strip harmless built-in/internal helpers (such as `codex`, `mcode`, `commandcode`, or `antigravity`), those stock internal tools are allowed alongside `idu_do`. A change of model or effort keeps the session.
- **All 10 CLIs (`claude`, `opencode`, `pi`, `gentle-shell`, `codex`, `mcode`, `commandcode`, `antigravity`, `kimi`, `qwen`) are supported.** Each recipe was measured with a local fake endpoint (no API spend):

  | CLI | What it sends when isolated as far as its flags/APIs go | Verdict |
  |---|---|---|
  | opencode | `idu-pi_idu_do` alone, its own prompt of 1,675 characters | opened |
  | claude | `mcp__idu-pi__idu_do` alone, 0 slash commands, 0 skills, 0 plugins | opened |
  | pi / gentle-shell | `idu_do` alone via `pi-idu-do.js` request/inventory verification | opened |
  | codex | isolated `CODEX_HOME`, `auth.json` linked, `view_image`/`apps`/`shell_tool`/`goals`/`web_search` off; `idu_do` + harmless MCP resource/message helpers | opened |
  | mcode | isolated `MINIMAX_DATA_DIR`, minimal YAML disables 20 file/shell/web tools; `idu_do` + internal `task_*`/`tool_search`/`mcp_invoke` | opened |
  | commandcode | `--no-skills --no-plugins --mod cmdc-idu-do.js` sets active tools to `["idu_do"]`; `idu_do` + `search_tools` placeholder | opened |
  | antigravity | isolated `agy acp --stdio` via `agy-acp-bridge.js` with `--include-default-customizations=false`, isolated `--gemini-dir` (only auth dirs junctioned) & `--app-data-dir`, local HTTP `idu-pi` MCP; `idu_do` + built-ins | opened |
  | kimi | isolated `KIMI_CODE_HOME` with `credentials`/`config.toml` linked, empty `--skills-dir`, v2 `--agent-file` with `tools: [mcp__idu-pi__idu_do]` | opened |
  | qwen | isolated `HOME`/`USERPROFILE`/`QWEN_RUNTIME_DIR`, OAuth files linked if present, `--core-tools none --exclude-tools ... --extensions __none__ --allowed-mcp-server-names idu-pi`; `idu_do` alone | opened |

  For `kimi` and `qwen`, credentials remain in the user's home and are linked without reading secrets into PODA memory; each CLI still requires a valid login/key configured by the user (`kimi login`/provider, `qwen auth`/API env, etc.).

**opencode.** Its configuration folder is replaced by a private one (`XDG_CONFIG_HOME`) that declares only the server of idu_do and turns
every tool off but that one, with `OPENCODE_DISABLE_CLAUDE_CODE` and `OPENCODE_DISABLE_PROJECT_CONFIG`; any `OPENCODE_*` variable of the
parent is removed so that it cannot be merged back. Its data folder, where the logins are, is left alone, so nothing is copied. The models
offered are listed by opencode under that same clean configuration (682 here, from the accounts the user logged into); a provider that
exists only in the user's own opencode configuration is not available. The message goes after `--`, so a text that starts with a dash is
text. A turn whose session did something a clean one does not (another tool, an answer from another session) is refused and that session
is not resumed: the next message opens a new one. It starts in an
empty folder of PODA's own (`<IDU_HOME>/runtime/poda-terminal/cwd-opencode`), the same each time because opencode ties a session to its
folder; if something appears in it, PODA refuses to start rather than read it. A title is given so that it makes no second call to name
the session. The check is detective, like Claude's: the stream is read and a session that runs any other tool is stopped.

**Pi and gentle-shell.** They are started with every extension, skill, prompt template, theme, context file, MCP server and built-in tool
off, project files ignored (`--no-approve`), and one extension of PODA (`pi-idu-do.ts`) loaded with `-e`, which registers `idu_do` in Pi's
own process. That extension checks the run and every request before it leaves:
- before the run, the options of the prompt must be those of a clean Pi (`idu_do` as the only tool; no prompt of its own, appended text,
  section, guideline, skill or context file), and the message must be the one that PODA sent (its SHA-256 goes by environment);
- before each request, the tools must be `idu_do` alone; there must be one system prompt and it must be the one that Pi built for the run
  (nothing beside it, such as a developer message); the first conversation must be only the message of PODA, text alone (a resumed one
  may bring its history, which comes from the session that PODA itself opened); and later requests may only add answers and tool results
  that Pi itself produced in this run, compared by their text with what Pi reported, each once, without changing what came before.
  A refused request never becomes the reference for the next one. A shape of request that it does not know is refused.

Anything else aborts the run. Measured with Pi 1.10: aborting in that hook stops the request before it leaves (0 tokens, stopped as
aborted), while throwing an error in it does not (Pi logs the error and sends the request). The payload is also emptied of tools and
conversation in case it still left. The host refuses the answer too, and refuses a session that runs any tool other than `idu_do`. What
this cannot cover: a provider of Pi that would not call the hook, or another extension that would change the request after it; with
`--no-extensions` the only other code is gentle-shell's own package, which `--no-extensions` does not turn off, and which in the
measured run added nothing to the prompt or the conversation. Measured (DeepSeek V4.1 Flash through Command Code, one short message): Pi 875 tokens and
gentle-shell 879 in the first request; the only difference in the prompt is the path of the documentation of their own copy of Pi. The
models of Pi come from `pi --list-models` (596 here), with the default of its settings first.

What was measured with Claude Code (haiku, one short message, real runs):

| | Context of the first request |
|---|---|
| This development session, with the usual setup | 50,389 tokens |
| PODA's clean session, `CLAUDE.md` of the project off | 5,151 tokens |
| The same with the project's `AGENTS.md` loaded | 6,016 tokens |

The session shows exactly one tool, `mcp__idu-pi__idu_do`, with 0 slash commands, 0 skills and no plugin of yours. It is started with
`--tools ""`, `--strict-mcp-config`, one `--mcp-config` file, `--disable-slash-commands`, `--setting-sources ""` and
`CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`. Your login is kept, so this is not `--bare`.

**Prevented and detected.** What keeps the session clean are the flags above, and they were measured. On top of that PODA reads the
inventory that the CLI prints when it starts, and stops the session if it shows anything else than `idu_do`, a skill, a command, a plugin
of yours or another MCP server; a CLI that prints no inventory is not trusted. That check is **detective, not preventive**: Claude prints
its inventory only when it has the first message (measured), so there is no moment to look before it can contact the model. If a future
version ignored a flag, the first turn would be stopped, but a request may already have left.

**What `idu_do` is.** The one tool of the orchestrator is served by PODA (`delegate-server.ts`), not by idu-pi's own MCP server. Its
schema is `idu_do(look?, need, agent?, files?, resources?, skills?, context?, maxSeconds?, action?, run?, edit?)` and its description is under 400 characters. With `agent` it delegates: it
runs that agent of the fleet (a slot such as `work-1`, a role such as `audit`, or a CLI), waits for it, and returns only its answer plus
its CLI, model, time and tokens. With `look` PODA itself shows a file or folder of the project (inside it, links followed): no agent
starts and nothing is spent, so a small check does not cost a delegation. With neither it returns the project as it is (its top entries,
or that it is empty or missing; git branch, changes and remotes, or that there is no repository) and the table of the fleet, so the list
costs context only when the orchestrator asks for it. Several
delegations can run at once, and when the orchestrator goes away or is cancelled, the agents it started are stopped. The orchestrator
names the agent: PODA does not choose it yet (the probabilistic predictor is the next step).

**Agents the orchestrator does not wait for.** With `action: "start"` the same request returns a run id at once. `list` names the agents
at work and the answers nobody took; `check` says of one `run` its time, its last activity, its last actions and its tokens when its CLI
tells them; `wait` waits for it 30 seconds at most; `stop` ends that one and no other. A stop is told as confirmed, as too late (it had
finished) or as not confirmed, never as done when PODA could not check it; an agent whose stop is not confirmed keeps its place among the
4. No activity for 5 minutes, or the same action 10 times in a row, is pointed out and nothing is stopped for it. A request that the CLI
cancels stops only its own agent. The agents still at work when the turn ends are stopped: by `idu_do` as it leaves and, three seconds
later, by the screen, which looks for any that is left.

**What is learned of each run.** An agent that you stop from the screen (`/detener`, or `c` twice) is told to the orchestrator as stopped by
you, with what it had written, what may be left on disk and that its task is not to be repeated unless you ask. The record of delegations
says how each run ended: finished, incomplete, failed, stopped (by whom) or not started. One that never started or was stopped does not
count against its agent; starts that fail again and again are shown apart, as availability; an incomplete one never counts as good; and
spending far more than usual is only noted. Problems found by an audit and your corrections do count. A run is verified only by a finished
audit of it that reports nothing and says so. Older records are read as they are: what they do not say is unknown.

**Writing to the orchestrator while it works.** A message for the orchestrator written during its turn is taken and shown as waiting. If
the orchestrator waits for an agent in `idu_do`, every wait ends at once: one of the results carries the message, marked as the user's, and
the run ids of the agents, which go on and keep their answers. If it does not wait, the next result of `idu_do` carries it. What the turn
did not read is sent as the next message when it ends, all together and in order; after Ctrl+C or `/nueva` nothing is sent by itself and
it returns to the editor (or stays in the history, if you are typing). The two processes talk through a folder of that turn
(`user-inbox.ts`) with a random name, up to 20 messages and 20,000 characters, signed with a key of the turn and removed at its end. `idu_do` drops the folder and
the key from its environment before it starts any agent. It is not a wall against an agent with a shell that searches your own files: it
runs as you do. Secrets and commands never enter it, and a message that asks for paid models raises the floor of the turn that goes on.

**When a message counts as delivered.** Two processes cannot promise that something arrives exactly once: a pipe may take a result that
its reader never processes. The rule is that no message is lost in silence and none is sent twice by itself.
- *Delivered* (`✓ entregado`): the result carries a receipt that only the screen and `idu_do` can make, and the screen saw it in what the
  orchestrator prints. Nothing else counts, not even that the pipe accepted the result.
- *Nobody took it*: it goes as the next message, or returns to the editor after Ctrl+C or `/nueva`.
- *Not confirmed* (`⚠ entrega sin confirmar`): `idu_do` took it and no receipt was seen before the turn ended. PODA says so, does not send
  it again, and `↑` brings it back. A CLI that does not print the results of its tools always ends here: the bridge of antigravity does
  not print them.
- A message that cannot be read for a moment holds those after it, so that they arrive in order; a file that the screen did not write is
  ignored.

**What the orchestrator may do is what you allow, not what it asks for.** It is a model, and it reads text that can steer it.
- *Writing.* Agents that write are part of the fleet and the orchestrator uses them directly: there is no switch and nobody is asked
  first (`/escritura` was removed on 2026-12-21, because it stopped every task that needed changes). A CLI named without a slot picks its
  agent that writes. What an agent may touch is still its profile's, as idu-pi resolves it.
- *Files.* `files` must lie inside the folder of the project, links followed, with a path of up to 500 characters and no control
  characters.
- *Data.* If anything you said asks for paid models only (a password, a key, a customer), every later delegation of the session goes to
  the paid fleet, however the orchestrator words it. It can go up, never down.
- *Spend.* Up to 4 delegations at once and 12 attempts in a turn (a refused one counts), and anything returned to the orchestrator, an
  answer or an error, is cut at 60,000 characters.
- *Ownership.* Every run is written with the screen and the turn that started it, so the list of agents, the cost and the cancel only touch
  their own. Cancelling stops the runs of that turn, looks again when the orchestrator has ended, and says what it could not confirm.
  Before it ends a process it checks that the process began when the run did, since the system reuses numbers.

**Direct edit and tests (`/manos`).** On by default. `/manos no` turns it off in a folder, `/manos si` turns it on again and `/manos`
shows its state. It travels to the `idu_do` server of every CLI as `PODA_DO_MANOS` in the turn environment; a model or a file of
the project cannot turn it on. Without it, `edit`, `undo` and `test` answer in one sentence that the user can enable it with
`/manos`. With it, `action: "edit"` replaces exact text once (`old` empty creates a file), keeps CRLF/LF and BOM, writes atomically
inside the project with links/junctions and the parent resolved, and answers one line, `edited file:from-to (+n -m)`, without repeating
the text just sent: that `file:from-to` is what `look` takes, for when the content is needed. There is no limit of lines per change
or of changes per turn: running out half way would leave the project broken. It refuses `.git`, `.env*`, keys/credentials, `.idu`, `node_modules`, `dist`, lockfiles and config that runs code
for other tools (`.claude`, `.mcp*`, `.husky`, `.github/workflows`, hooks), except `package.json` with a warning that `/pruebas`
approvals may change; it also refuses a new secret, an `old` copied from redacted `look` output, a file changed between read and
write, or an agent that is writing now. `action: "undo"` restores the last direct edit of the turn only if the file is still as
it was left. `action: "test"` with `run` executes only a script approved in the screen with `/pruebas` (which lists the scripts of
`package.json` and stores the text fingerprint per folder in `<IDU_HOME>/poda/pruebas.json`); a changed script must be approved
again. It takes no arguments, runs up to 10 minutes in its own `run-tmp` folder, kills its process tree on timeout, and returns
status, duration and only failures or the last 40 lines, redacted and capped at 6,000 characters. Installing stays with an agent or
the user. Every direct edit and test appears in the screen activity and in the delegation ledger as `direct`, never as a
delegation or an agent run; an audit that later cites a directly edited file counts the problem on the orchestrator, not an agent.

**Audits of changes.** When the request to an `audit-*` agent speaks of changes, a diff or a commit, PODA reads them from git itself and
sends them after the request: many read-only auditors cannot run git, and finding that out costs a whole run. It takes the commits or
the range that the request names, or else what is not committed, new files included. Files that `edit` refuses are named and never
shown, ignored files do not appear and secrets are taken out. By its own record of the screen PODA tells the changes of this task from
earlier ones: those are left out and named, unless `files` names them, and a file with both is marked as such. With nothing to hand
over, or more than fits in one request (24,000 characters on Windows, where the task travels in the command line), nobody is started
and the answer says what to do. The record keeps a `verdict`: `clean`, `defects`, `partial`, `inconclusive` or `blocked`; only `clean`
verifies work. Details, limits and measurements: [compact-edits-and-audit-evidence.md](compact-edits-and-audit-evidence.md).

**Who spent what.** The delegation ledger keeps, for each turn and run, the task, the provider, an opaque account and what its quota had
left before and after, read without calling any model. What those readings prove and what stays unknown:
[spend-telemetry.md](spend-telemetry.md).

## The screen

- **Mouse.** The screen takes the mouse, as Pi does in full screen. Dragging selects text inside one window only (the conversation, the
  terminal of an agent, or the inspector), and releasing copies it to the clipboard. Across rows the hour and the name are left out and a
  paragraph cut by the width comes back whole. Dragging past the edge of the conversation scrolls it. A click on `▸` unfolds, on an agent
  of the fleet talks to it, on an agent at work opens its terminal, on a modified file opens its diff, and on the chips (CLI, model,
  effort, agent) opens their list; a click on a list or on the `/` menu chooses. The wheel scrolls what is under it. In Windows Terminal,
  Shift and drag still selects the terminal's own way.
- **Summary and suggestion.** After each answer of the orchestrator, a small separate call to Claude haiku writes one line about the
  session (shown after `◇` under the conversation) and a guess of the next message (in grey in the empty editor; Tab or → takes it).
  That call has no tools, no MCP server (an empty config in a private folder of its own, removed after), no settings and no saved session;
  it reads the last six messages, redacted before they are cut, and leaves out any that holds the registered key or looks like a secret.
  A suggestion that would be a command (`/...`) is dropped, so Tab never prepares one. It cost
  about 0.001 dollars and 5 seconds when measured. It is a model, not PODA's probabilistic decider. `/sugerencias` turns it off.
- **Splash.** Every new session, and every start, shows the duck of the reference swimming in from outside, bobbing and leaving a wake,
  while the word PODA fades in behind it with its shadow; a few sparkles light up at the end, and after a few seconds the picture stays
  still. The first message ends it. `/nueva` and a change of CLI clear the old conversation and start again.
- **Inspector** (right). `Alt+B` hides it, which also lets you select text without taking its columns: `Alt`+drag selects a block in
  Windows Terminal, and `/copiar` puts the last answer in the clipboard. Sections: the orchestrator and its clean capsule; **TRABAJANDO**,
  the agents that work now; **CAMBIOS**, the modified files of the project; **FLOTA IDU-PI**, folded at the start, opened with `Alt+F`
  as a table of agent, CLI and model, and scrolled with `Alt+↑` and `Alt+↓`.
- **Agents that work.** `/trabajando` or `Alt+A` lists those that this terminal or its orchestrator started, working ones first. Enter
  opens the terminal of one: its output, refreshed while it runs, and `c` twice stops it. `/ir work-1` goes straight to one, `/detener work-1` stops it and says whether it was stopped, had finished or could not be confirmed (without a name: the only one at work, or a list), an agent with no activity for 5 minutes or the same action 10 times in a row is pointed out once, and a click on it in the inspector
  opens it too.
- **Changes.** `/cambios` lists the files that git sees as modified and opens the diff of one. Git is run for looking only: without the
  file system monitor, external diff or text conversion that the project's own configuration may name, without writing to its index, and
  with names read as they are, so opening a project you do not trust runs none of its programs. `/ramas` shows the branches, and `/issues`
  and `/pr` read GitHub with `gh`.
- **Sessions.** `/resumen` lists the sessions that the CLI in use keeps for this folder and takes one up, with its last messages. Only
  Claude Code is read so far; for the others it says so. A transcript is offered only if it says it belongs to this folder (two folders can
  share a dashed name). A session opened in the CLI itself is marked `[en la CLI]`, and resuming it warns that it carries all the context
  it loaded. Sessions that PODA opens are normal sessions of the CLI, so they also appear in its own history.
- **Cost.** The top bar adds up what the CLIs report, in dollars of the API. It is not what your plan charged, and some CLIs report
  nothing. `/uso` explains it. `/recargar` reads the fleet, the CLIs, the changes and the agents again.

## Updates

`/actualizaciones` (or `/update`) lists the updates of what PODA uses: the idu-pi family, the CLIs and their extensions installed with
npm, the MCP servers the harnesses declare, and the apps they need (git, node, gh, python…). PODA does not find them itself: it runs the
installed `idu-pi updates --json`, about 12 s, and keeps the last list in `<IDU_HOME>/runtime/poda-terminal/updates.json`. It checks by
itself at start when the list is older than 4 h, and again every 4 h while it is open.

Each item opens three actions:
- **Ver novedades**: `idu-pi updates --notes <id>`.
- **Comprobar compatibilidad**: `idu-pi updates --preview <id>` installs the new version in a temporary folder, checks every flag
  idu-pi passes to that CLI and, for the CLIs below, tries it whole. Only what got worse than the installed version counts against it.
  The verdict is compatible, review or unchecked.
- **Aplicar**: only one of the three exact commands idu-pi emits, each bound to its own item, is run, without a shell. Anything else
  is done by hand:
  - `npm install -g <name>@<latest>`, optionally with `--allow-scripts=<name>`, under the same Node;
  - the fixed `winget upgrade --id <id> …`;
  - `idu-pi update --<family>`.

Like Windows, an update waits while something uses what it replaces. A process uses it when:
- for an npm package, its path or command line goes through `node_modules/<name>/`;
- for idu-pi, it is its CLI or its MCP server;
- for an app installed with winget, it is that app's program.

Waiting items are looked at again every 2 minutes. One install runs at a time, and leaving PODA waits for it instead of cutting it.

An install counts as applied only when the list, read again, no longer has that version pending. Every install is appended to
`updates-log.jsonl`.

**Automatic mode** (off by default) applies only what idu-pi checked as compatible, each item when nothing uses it. Everything else
waits for the user.

### When a CLI changed

`idu-pi updates --check [cli ...] [--json]` runs an installed CLI (Pi, Gentle Shell, OpenCode, Codex, Claude Code or Qwen) with the same
command line and clean settings PODA uses, against a fake provider on this machine: a temporary home, a fake key and no way out to the
network. No model is called. It takes from 2 to 21 s and says `ok`, `failed` or `unknown` for: start, answer, tools, resume, read
(an agent that may only read can read), readonly (and cannot write), stop, tokens, cost, session id, isolation and MCP. Code: `src/cli-capabilities.ts` and `src/fake-provider.ts`.

PODA runs it by itself only before the first agent of a CLI whose file, version or PODA contract changed (`src/cli-changed.ts`). Nothing
runs at start. The result is kept in `<IDU_HOME>/cli-capabilities.json` and used until one of those three changes again.

| What failed | What PODA does |
| --- | --- |
| `cost` or `tokens` | That figure is unknown in every run of that CLI. The CLI goes on working. |
| `isolation` or `readonly` | That version is not used, with the reason. The other CLIs go on. |
| Anything else | A warning that names it. |

Quota windows, the models of an account and a real sandboxed command of the provider are not covered: they need the real account.

## Typing

- `/` shows every command with its description, and filters as you type. Tab or Enter completes. `@` shows the agents of the fleet.
- A message goes to the orchestrator. `@work-1 text` talks to that specialist and keeps it until `/principal`. A specialist is one agent
  of the fleet, started through idu-pi, with its own session. `@claude`, `@agy`, `@opencode`, `@cmdc`, `@mcode`, `@kimi`, `@pi` or `@codex`
  pick a slot of that CLI that can write, or the first one; PODA says which.
- Quick access to idu-pi: `/estado` (CLIs and fleet), `/cuota` (reads the 10-minute cache; Claude and Antigravity spend one small call
  when it is empty), `/sesiones`. Also `/capsula`, `/nueva`, `/limpia` (clean capsule of the specialists), `/misiones`, `/claves`,
  `/ayuda`, `/salir`.
- Up and Down go through earlier messages, PageUp and PageDown scroll, Ctrl+C cancels what is running and then leaves. A text can have
  up to 200,000 characters.
- Leaving is one way: after `/salir` or the second `q` nothing new starts. PODA waits for the agent, the authorization and the mission
  to end, up to 10 to 20 seconds, and if it cannot confirm that one stopped it says so after the screen is restored and exits with
  code 1. Ctrl+C once more gives up waiting.

What the agent receives: for the orchestrator, exactly what you typed. For a specialist, what you typed, plus what idu-pi adds to every
worker: its read-only memory policy line and, when you mention commits or branches, a few facts from git.

## Changes since 93d44df

- **Temporary folders and roles.** Each run works in its own temporary folder, cleaned up when it ends; deleting work outside it is
  warned about. Agents whose role is not `work` that change code files are flagged, and roles of the fleet are guarded.
- **Armario.** The pooled predictor is kept in shadow and compared with the active word predictor, which was restored as active.
- **Reading with `look`.** Files can be read by ranges (`file:120-180`), around a line (`file:120`), or searched (`file?text`); large
  files show their first lines and a declaration index. Secrets are redacted.
- **Memory.** Resumed messages keep their complete text within caps, and Claude's transcript is merged with PODA's memory without
  repeating the final message.
- **Token accounting.** One disjoint accounting of cache, input, output and reasoning is used by the screen, the record and the
  orchestrator; old records remain readable through their earlier tokens.
- **`/limite`.** Shows plan and remaining quota per account, and sets a per-turn account ceiling (`/limite <account> <percent|no>`):
  delegations are measured before and after, shared slots are marked, and an unreadable quota does not block.
- **Audit attribution.** Writing runs record the files they changed (git status and bounded content fingerprints) and whether another
  writer overlapped them. Audit problems are attributed by their cited files, or all to a run id named in the request, and can split
  across runs. Unattributed problems are counted and visible, without blame; a role with recent unattributed problems is not called
  "best lately" and affected agents get a short "N problems unattributed" note.
- **Progress.** Claude's assistant text blocks are shown as progress during the turn and the final answer is shown once. A fixed,
  one-row status shows the orchestrator's last step, or while waiting the most recent agent with elapsed time, last action and age
  (plus "+N"), read at the existing cadence and redacted.
- **`idu_do` schema.** `action` and `run` remain declared over stdio. Claude Code 2.1.354 records a conversation's request shape and
  reuses it on resume, so a session opened before those fields existed keeps the old schema until a new conversation (`/nueva`).

## Missions

`/misiones` lists real, prepared and rehearsal missions, with the detail of the selected one, and replays any of them from its journal.
`e` runs a rehearsal: real Docker, real Pi and real verification, with a scripted model, no key and no quota.

A real mission needs two things on the screen, typed by hand: the confirmation that auto-reload is off, and the word `APROBAR`. A paste
never counts. PODA then calls the existing `create-live-authorization.mjs` and `poda mission run`, so revision, clean build, quota,
budget, account and single-use authorization are checked as before. The authorization has to carry the hash of the file you reviewed.
A mission approved for another version of PODA is listed but cannot be launched. Closing the screen, or pressing `c` twice, stops the
authorization and the mission; `poda mission run --cancel-from-stdin` is what makes a dead screen stop a running mission.

## The key

- Written once, in `<IDU_HOME>/poda/keys.json`. On Windows it is encrypted with DPAPI for the current user, through the Windows
  PowerShell of the system by its full path. Elsewhere only the owner can read the file, and PODA refuses it if others can.
- Any program that runs as the same user could ask Windows to decrypt it. That is the same trust as the saved login of other tools.
- The key goes to the standard input of three processes and nowhere else: the PowerShell of DPAPI, the authorization script and the
  mission. Never an argument, an environment variable, a log line or a file of the mission, and the agent's container never gets it.
- A message or a command that contains the registered key, or anything that looks like a secret, is dropped before it reaches the
  history or any agent, and it is shown as dots while it is typed or pasted. The key is found whatever surrounds it (a full stop, a
  quote, letters), at any length of text. PODA keeps only a digest of the key, by length, for that comparison. If a registered key cannot
  be read, messages are refused until it is registered again; commands still work.

## Limits

- One mission and one agent message at a time per screen. Two screens open together are not coordinated.
- Specialists run as idu-pi runs them, on this machine. Only PODA missions run in Docker so far.
- What idu-pi says while it starts a specialist is collected from the console, which is shared by the process; it cannot be told apart
  by caller.
- PODA does not yet predict the agent, the MCP servers or the skills of a message: you choose. The next step is to record what was
  chosen and how it ended, as the retry decider does, so that a probabilistic model can propose it.
- The missions it launches use Command Code only.
- The screen needs 60 × 16 and says so when the window is smaller.
- Git can still run the `clean` filters that a repository configures, to compare a file with the index: PODA turns off the monitor,
  the external diff, the text conversion and the pager, not the filters. Do not open a project you do not trust.
- A process of an agent is stopped only if it is the very one that the runner recorded: the same number, created at the same moment (on
  Linux, the same boot and the same tick of its clock; with `ps`, the same second, recorded once that second is over). Where that moment is not known (a run started by an earlier version, or a system that did not say) nothing is ended, and the stop is reported
  as not confirmed.
- Files are read up to a limit (400 KB of a log, 200 KB of a transcript or of a new file), links are not followed, and the log of a run is
  read only from the folders where idu-pi keeps them.
- The mouse works in the conversation screen only; the screens of missions and keys use the keyboard. Inside a bracketed paste nothing is a
  click. A selection whose rows change while you drag (an answer arrives, the window is resized) is dropped. Only what the screen shows is
  copied: a row cut by the width is copied with its `…`.
- Specialists run through idu-pi, so a delegation that the orchestrator starts is subject to the same data tiers and quotas as any other.
- The text of the model is shown without control characters, so it cannot change the screen. The tokens of each request arrive at the
  end of the turn, not while the model writes.
