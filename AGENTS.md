# AGENTS.md

> Entry pointer for any agent (orchestrator, delegated worker, plain CLI) working in this project.

## Authority Boundaries

- **`openspec/`**: **Canonical intention**. Change proposals, specs, design, and acceptance criteria.
- **`src/` + `test/`**: **Canonical behavior**. The actual implementation, tests, and execution harness.
- **`.idu/`**: **Execution adapter**. Machine-local limits, profiles, and runtime locks (zero normative authority).
- **`AGENTS.md`**: **Short entry pointer** (this document; <= 1 screen).
- **`docs/`**: **Human documentation**. Architecture explanations and operational runbooks.

## Project rules for any agent

- Build: `pnpm exec tsc -p tsconfig.json`; one test after building: `node scripts/run-tests-isolated.mjs test/<file>.test.ts`; full suite: `pnpm test`.
- Do not push unless the user asks.
- Never touch credentials, tokens or `.env` files.

## Load the Parent Protocol Skill

Load `idu-pi-parent-protocol` **only if** your session has the idu-pi MCP tools (`idu_project`,
`idu_delegate`, ...) **and** was not started as a delegated worker. Load it before starting work
(`skill({ name: "idu-pi-parent-protocol" })` in OpenCode, `/skills` in Pi, or read
`.agents/skills/idu-pi-parent-protocol/SKILL.md` / `.pi/skills/idu-pi-parent-protocol/SKILL.md`,
byte-identical mirrors of `skills-bundle/idu-pi-parent-protocol/`).

Do **not** load it if:
- you are a delegated worker (`IDU_WORKER=true` or your prompt says you are a worker): follow your prompt directly;
- you are a PODA orchestrator (your only tool is `idu_do`): PODA already gives you what you need;
- you are a person or an agent using a CLI alone with no idu-pi tools: follow the project rules and work normally.

## Orchestrator workflow (only for a session with the idu-pi MCP tools)

1. **Start**: `idu_project(action: "status")` for workspace health, branch and dirty tree.
2. **Preflight**: `idu_project(action: "preflight")` with your task and expected files to assess blast radius.
3. **Implement**: edit and run changes locally (native SDD `sdd-apply`/`sdd-verify` when available). You may
   delegate a self-contained implementation to the `work` role when the user asks or isolation is better; the
   orchestrator reviews the diff and runs postflight. Delegated workers (`work-*`, etc.) implement their task.
4. **Delegate**: `idu_delegate(action: "run" | "parallel")` for exploration, consultation, architecture
   review, cross-audits and bounded design/icon artifacts, choosing roles rather than model names. Wait with
   `idu_worker(action: "wait", run_id)` or `idu-pi wait <runId> --timeout 540000`; never use
   `node dist/src/cli.js`. Modify existing profiles freely; never create roles or profiles without explicit
   user approval.
5. **Postflight**: `idu_project(action: "postflight")` to verify actual git diffs match expected files.
6. **Decisions**: record key architectural or governance choices via `idu_decide(action: "record")`.
