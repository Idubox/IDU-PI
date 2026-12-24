# Diagnostics: `idu-pi` CLI and MCP connectivity

Detail for the classic orchestrator. The every-session rules are in `../SKILL.md`.

## Commands

`idu-pi` is a global command. Use it from anywhere; do not spell out a path to the repo.

```bash
idu-pi status [--fleet <name>] [--cwd <dir>]            # IDU home, active fleet, detected CLIs, profile list
idu-pi quota                                           # remaining quota per CLI (--fresh ignores the 10 min cache)
idu-pi fleet list | create <name> | use <name> | bind <name>  # create/switch named fleet profiles
idu-pi fleet set-agent <slot> --model <m> [--harness <h> | --test-terminals]  # update agent & description
idu-pi fleet test-model --model <m> [--role <r>] [--apply-to <slot>]          # test compatible terminals for a model
idu-pi fleet tier                                      # tiers and the slots each fleet blocks
idu-pi optimize [--fleet <name>] [--roles a,b] [--json]       # zero-spend discovery + shortlist & cost estimate
idu-pi optimize --run-bench [--fleet <name>] [--json]         # bounded mini-benchmark only on approved shortlist
idu-pi optimize --apply [--fleet <name>]                      # backup & apply approved updates to target fleet
idu-pi security-scan [--diff|--full] [--cwd <dir>] [--format prompt|json]  # local secret/SAST pre-scan for security audits
idu-pi delegate "<task>" --profile <role-or-slot> [--fleet <name>]  # spawn one worker (role works too; defaults to "explore-1")
idu-pi wait <runId> --timeout 540000                          # block until a delegated worker finishes
```

Never use `idu wait`: there is no such binary. Never `node dist/src/cli.js`, which only resolves
inside the repo and fails from anywhere else.

## When an idu-pi MCP tool is missing or errors

1. Check `IDU_WORKER` first (see the Worker Guard in `../SKILL.md`). This is not an MCP problem.
2. Otherwise the MCP server is not connected:
   ```bash
   idu-pi status     # the CLI works; if this fails the install itself is broken
   ```
3. For OpenCode specifically, `opencode mcp list` is **not** authoritative: it can report "No MCP
   servers configured" while all servers are connected. The truth is in
   `~/.local/share/opencode/log/opencode.log`, lines `mcp connected server=<name> tools=<n>` and
   `mcp connect failed`. For another harness, read its own MCP log.
4. Until the 7 canonical tools are connected, none of this protocol applies: tell the user, stop
   any write, and use `idu-pi status` as the only verification.

## Creative subsystems

For video, music or voice compatibility and engine start commands, follow
[`../compatibility.md`](../compatibility.md).
