# Shared memory — Engram

Detail for the classic orchestrator. The every-session rules are in `../SKILL.md`.

The active orchestrator owns curated reads and writes through Engram's MCP server. Delegated
workers run with Engram in **read-only mode by default** (`IDU_WORKER_ENGRAM_WRITE=false`,
enforced via per-harness tool/MCP overrides plus a native OS `engram` shim): workers can read
prior decisions and return structured `memory_candidates` in their output for the orchestrator
to review and persist (pass `allow_engram_write: true` only when an explicit worker write is
justified).

- Binary: `~/.engram` (SQLite + FTS5). MCP: `engram mcp --tools=agent` (23 tools).
- cmdc already registers it in `~/.commandcode/mcp.json` next to `idu-pi`.
- Save **curated summaries and decisions**, never raw tool output: the value is in what survives
  compaction.
- `mem_context` first on resume; then `mem_search` scoped to the project;
  `mem_get_observation` for the full record. Never infer active work from the newest global
  memory.
- Compaction survival: before a context reset, push the session summary so the next session
  recovers it.

Use it whenever a decision is made that a future session would otherwise re-derive:
architecture choices, rejected approaches, and the reason a workaround exists.
