# PODA terminal

`idu-pi poda terminal [--root <folder>]` opens PODA's own screen. You type to an orchestrator, PODA starts it clean, and the rest of
idu-pi is a tool at its side.

## The session

The first screen is a conversation with the **orchestrator**: a CLI, a model and an effort that you choose.

- **Alt+T** or `/terminal` picks the CLI of the ten that idu-pi knows (claude, opencode, codex, pi, gentle-shell, kimi, qwen,
  antigravity, commandcode, mcode), with a mark for those that are installed. **Alt+M** or `/modelo` picks the model, or takes the one you
  type. **Shift+Tab** or `/esfuerzo` cycles the effort. `/agentes` takes the CLI, model and effort of a fleet slot (Ctrl+O).
- Choosing a CLI opens a **clean session**: no MCP server, skill, plugin, hook, slash command, memory or built-in tool of yours, and one
  tool, `idu_do`. A change of model or effort keeps the session.
- **Only `claude` is opened today.** The other nine are listed and refused with a message, because PODA has not measured how to leave
  them clean, and opening one with all its context would break the promise.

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

**What `idu_do` is today.** It is the capability manager that idu-pi already had (`discover`, `retrieve`, `invoke`, `resolve_direct`,
`prepare_specialist`). Its catalog is empty here: the orchestrator calls it and gets no capabilities. The behaviour of the reference
design, `idu_do(need)`, where PODA picks the specialist, runs it and returns only the result, is not built yet.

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
- The text of the model is shown without control characters, so it cannot change the screen. The tokens of each request arrive at the
  end of the turn, not while the model writes.
