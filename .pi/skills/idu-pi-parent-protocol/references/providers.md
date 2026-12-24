# Fleets, effort and routing quirks

Detail for the classic orchestrator. The every-session rules are in `../SKILL.md`.

## Named fleets and the effective fleet

Multiple named **fleet profiles** (`~/.idu/fleets/<name>.json`) let different projects or
orchestrators run separate model configurations simultaneously: pass `fleet: "<name>"` to
`idu_project(action: "capabilities")` or `idu_delegate`, bind a project with
`idu-pi fleet bind <name>`, or switch the active fleet with `idu-pi fleet use <name>`.
`~/.idu/profiles.json` is the global `default` fleet; create/use named fleets with
`idu-pi fleet create <name>` when projects or orchestrators need isolated configurations.

`idu_project(action: "capabilities")` returns the **effective** set for the resolved fleet
(`explicit fleet > IDU_FLEET > project-local .idu/ > project binding > active fleet >
~/.idu/profiles.json`). A fleet can opt out of built-in defaults with `"replaceDefaults": true`.
Always treat the effective list as authoritative — if a slot is not there, it is not delegable.
Read the effective fleet instead of relying on model lists written in instructions: they change
with the machine, fleet and accounts.

## Effort

`effort` is an optional profile field (`off | low | medium | high | xhigh | max`), set via
`idu-pi fleet set-agent <slot> --effort <level>` or `e` in `idupi`. When set, idu-pi maps it to
each CLI's native flag (`#<variant>` on opencode, `--thinking` on pi/gentle-shell, `--effort` on
claude/cmdc/mcode/agy, `model_reasoning_effort` on codex); when unset, the CLI falls back to its
local config or model slug convention (`#max`, `-high`, `-xhigh`).

## Quota probes by harness

Only `claude`, `antigravity`, `commandcode` and `codex` expose a quota probe, and one harness may
meter model families separately (e.g. Gemini vs Claude inside antigravity). `mcode`, `opencode`
and `gentle-shell` have no headless probe and always report `unknownReason` — treat them as
off-plan alternatives. Their limits are learned from the first failure. Do NOT pass `fresh_quota`
reflexively: codex and commandcode answer over HTTP for free, while claude and antigravity each
spend one model call.

## Routing quirks

- **mcode** needs the full id `custom_provider:<provider>/<model>` in `model` and **no**
  `provider` field (idu-pi prepends `provider/` and breaks the route). Some models are
  route-restricted on mcode; run them on cmdc instead.
- **cmdc** ignores `provider` (it only passes `-m <model>`); do not copy the `provider` + bare
  `model` pattern into opencode or mcode.
- **cmdc resolves models through its own global provider**, set in
  `~/.commandcode/config.json`. The two routes are mutually exclusive:
  - `provider: "command-code"` serves the gateway ids — `deepseek/...`, `xiaomi/...`,
    `minimax/...`, `nan/...` — and rejects OpenAI ids with `403 MODEL_NOT_IN_PLAN`.
  - `provider: "codex"` serves bare OpenAI ids and `nan/...`, but the gateway ids fail with
    `400 Provider not available`.
  Because of that, **OpenAI models run on opencode** (`openai/<id>`) and cmdc keeps the gateway
  models. Never put an `openai/...` id in a cmdc profile.
- **kimi** ignores `provider` (it passes `-m <model>`); use `nan/<model>` defined in
  `~/.kimi-code/config.toml` and no `provider` field.
- **pi** uses `provider: "nan"` + bare `<model>` defined in `~/.pi/agent/models.json`.
- **opencode** uses `nan/<model>` ids, which do not always match the bare model names used by
  other harnesses; do not copy a bare id across harnesses blindly.
- **qwen** with `provider: "nan"` passes `--openai-base-url https://api.nan.builders/v1`
  without injecting `OPENAI_API_KEY`; ensure `OPENAI_API_KEY` is exported before delegating.
- **cmdc** read-only workers still get `--yolo` (idu-pi always passes it), because print mode
  blocks `shell_command` otherwise and a blocked tool aborts the whole run. The read-only
  guarantee comes from the worker prompt, not the flag.
