# PODA P06-CLAUDE v2 — offline corrections, integration and LIVE blocker runbook

Status: offline correction and deterministic simulation only. **No live Claude inference, no live preflight, no automatic execution on Claude quota renewal (20:00 Chile time), and no P06-CLAUDE-LIVE task-run are authorized by this document.** Historical `p06-claude-policy/v1` artifacts under `~/poda-runs/p06-claude-prep` are preserved read-only. v2 artifacts are written under `~/poda-runs/p06-claude-prep-v2`.

## 1. Readiness flags (explicit separation)

| Flag | Meaning | Current v2 result |
|---|---|---|
| `fixtureReady` | Mission fixture, staged external modifications, reference solution and independent verifier pass for both arms offline | **true** |
| `offlineIntegrationReady` | Three-turn deterministic transport through real route code for both arms, mandatory accounting, quota IPC contract and negative isolation checks pass | **true** |
| `liveExecutionReady` | Live runtime identity, verified non-generative quota source and live isolation attestations complete | **false — BLOCKED** |
| `liveAuthorized` | Explicit separate operator authorization for a specific live RunId after fresh preflight | **false — never granted by this preparation** |

A successful simulation does not prove real native Claude session continuity, real authentication, effective model/effort identity or OS-level isolation.

## 2. Critical blocker matrix (C1–C6)

| Blocker | Status | Evidence / remaining condition |
|---|---|---|
| C1 Budget equity | **Resolved offline** | `p06-claude-policy/v2` removes v1 orchestrator/worker subcaps. Per arm shared fungible caps: 400,000 gross / 80,000 new tokens / 240,000 ms / 30 native turn events / 4 generative processes / 3 turns. Role records (`orchestrator`, optional `workers`, `controller`+`executor`) remain mandatory when used and must reconcile to total usage. Direct traditional execution may consume the full budget. |
| C2 Claude integration | **Offline connected; live identity unverified** | `claude` added to `SupportedRealStockHarness` with driver, capsule, args, stream usage, cache semantics, native UUID session handling and telemetry. Requested alias `claude-opus-5-5-high` + `--effort high` are declarations; effective runtime model ID, effort, OAuth subscription endpoint and account still require fresh live preflight evidence. |
| C3 Multi-turn integration | **Resolved offline simulation; real continuity unproven** | `p06-claude-integration.ts` runs 3 turns for both arms with simulated persistent native session IDs, external modifications after turns 1/2, decision recovery, optional traditional delegation, independent verification and full accounting. Rejects incompatible states via stub validation. |
| C4 Quotas | **UNRESOLVED → LIVE BLOCKED** | `p06-claude-quota.ts` extends the external file-IPC control plane with verified non-generative source attestation and run/arm/turn/provider/account/subscription bindings, freshness, preflight/pre-turn/post-turn/post-mission phases and preventive-vs-reactive distinction. No verified live non-generative Claude source is configured (`quotaPolicy.verifiedLiveSource: null`). `claude -p "/usage"` is forbidden and not assumed non-generative. |
| C5 Isolation | **Partially resolved; live agent OS isolation residual** | Negative checks prove credential env purge, Engram/arm overlap rejection, and Node permission-model confinement for verifier child code (oracle read denied, outside write denied, child process denied). Live Claude CLI still runs same-user without OS sandbox/AppContainer; real MCP/Engram negative verification remains a live preflight condition. |
| C6 Instrumentation | **Resolved offline accounting** | Claude stream-json instrumentation records CLI/result events, distinct assistant message IDs, tool uses, additive cache tokens, first/subsequent/continuity phases, OS vs generative processes, native sessions, verification counts and elapsed vs accumulated time. Missing/inconsistent mandatory budget records fail closed. |

## 3. Frozen v2 budget and tracks

- Policy: `p06-claude-policy/v2`; conceptual block `P06-CLAUDE`; reserved live RunId `p06-claude-live-01` (distinct from `p06-b-live-01`; prior authorizations are not reusable).
- Track 1 (minimal pilot, priority 1): same-main-model architecture comparison, Claude Opus 5.5 High requested on both arms, 1 mission × 2 arms × 3 turns, frozen order `traditional → poda`; counterbalanced second pair prepared but not authorized.
- Track 2 (prepared only, separate authorization): economic comparison with different executors (`pi-commandcode-deepseek-v4.1-flash` proposed for PODA); never pooled with Track 1.
- Per arm (shared fungible): 3 turns, 4 generative processes, 400,000 gross / 80,000 new tokens, 240,000 ms, 30 native harness turn events.
- Minimal block (2 task-runs): 2 task-runs, 6 turns, 8 processes, 800,000 gross / 160,000 new tokens, 480,000 ms, 60 native turn events.
- Provider caps per block: 5 pp short / 2 pp weekly each (Claude, Codex, CommandCode); reserves 20% short / 25% weekly; additional spend US$0.
- Role accounting: traditional orchestrator + optional workers must reconcile process/token/event/accumulated-time sums to task totals; PODA controller must be zero inference/tokens/sessions, executor carries totals. No individual role subcaps remain.
- Predictor remains shadow-only; no autonomous learning, auto-editing or self-repair. N=1 limitation remains explicit.

## 4. Offline integration result (v2)

Command:

```powershell
npm run build
node scripts/poda-p06-prep/run-claude-readiness.mjs
```

Both arms pass all checks with zero generative calls:

- 3 turns in one simulated conversation, persistent simulated native session UUID across turns.
- Traditional route: real IDU-PI `buildWorkerArgs`/capsule/env with Claude `--model claude-opus-5-5-high`, `--effort high`, `--session-id` on turn 1 and `--resume <same UUID>` on turns 2/3; optional delegated worker executed once through the same route and counted (4 agent processes total).
- PODA route: real `PodaController` + `RealStockExecutorAdapter` claude driver + capsule/ledger/quota injection; turn 1 `--session-id`, turns 2/3 `--resume` same UUID; controller zero inference/tokens; 3 executor processes.
- External modifications (`config/overrides.json`, `docs/INCIDENT.md`, visible tests) applied between turns; simulated model stub refuses to proceed if prior decision markers or external files are missing.
- Independent verifier runs 3 times per arm; final turn passes visible + 4 hidden vectors with 0 defects.
- Accounting: all mandatory role records present and reconciled; OS processes, generative processes, native sessions, model calls observed (assistant message IDs), tool calls, verification executions/OS processes, elapsed vs accumulated ms recorded; all within v2 caps.

## 5. Quota source, limits and LIVE block

- The control plane uses disk file IPC under the run directory. Reader requests bind `experimentRunId`, `arm`, `turnNumber`, `provider`, `accountLabel`, `subscriptionLabel` and phase. Responder accepts only a source declaring verified non-generative provenance; otherwise it rejects `CLAUDE_QUOTA_SOURCE_NOT_VERIFIED`.
- Freshness max age is 30 s; stale/future-skew/missing windows/unknown snapshot/account-subscription-run binding mismatch fail closed.
- Pre-turn gates are preventive: they require fresh headroom minus remaining block allowance to stay above 20% short / 25% weekly reserves. Post-turn gates compute deltas and stop further turns if caps are exceeded or windows reset/non-monotonic; **already-billed provider requests cannot be undone**.
- `claude -p "/usage"` is explicitly forbidden and no live quota probe was executed.
- Because no verified non-generative live source is configured, `liveExecutionReady=false` and LIVE remains blocked. Providing a verified source is a prerequisite, not an automatic authorization.

## 6. Isolation and security negative checks

- Verifier child code executes under Node permission model: read-only workspace + one hidden input file, no writes, no child processes. Negative check proves oracle read denied, outside write denied, child process denied; verifier rejects malicious worker code and sentinel remains unchanged. Hidden expected outputs stay in host memory; only vector inputs are written.
- Credential env sanitizer removes OpenCode Go, CommandCode, Codex, Anthropic API key/token and other provider credential env vars; negative check verifies all forbidden keys are gone. Claude OAuth/keychain auth is intended to be preserved; `ANTHROPIC_API_KEY` removal prevents silent API fallback.
- Arm/Engram overlap guard rejects duplicate/nested workspaces or Engram namespaces and overlap with real `~/.engram`; valid disjoint config is accepted.
- Scope honesty: config-level separation is not an OS firewall. Live Claude CLI remains same-user without AppContainer/VM; this residual is recorded in C5 and keeps LIVE blocked.

## 7. Instrumentation (Claude)

- Reuses `p06-instrumentation.ts`: parses Claude `stream-json` assistant message usage with additive semantics (`input_tokens` excludes `cache_read_input_tokens` and `cache_creation_input_tokens`), distinct assistant message IDs for model-call evidence, tool_use blocks, result events as native turn events.
- Records first call, subsequent calls, continuity phases, cached/new input, cache write, output, reasoning-unknown note (not separately reported by Claude stream), cache reuse ratio, CLI/result/model/tool event separation.
- Mandatory budget records missing or inconsistent are rejected (missing role, delegation without worker record, role/total mismatch, missing verification, unknown/invalid counters).

## 8. Model revision variable (minimal integrity adjustment)

- OpenCode Go development session: requested alias `deepseek-v4.1-flash`; current runtime header reports **DeepSeek V4.1 Flash 1214**; local models cache has no revision marker and is stale (last_updated 2026-09-10); classification: runtime-declared 1214, provider-effective revision not independently probed. Historical 1017 identity remains in historical artifacts.
- CommandCode experimental: requested alias `deepseek/deepseek-v4.1-flash`; local catalog name "DeepSeek V4.1 Flash (latest)" has no 1214/1017 marker (fetched 2026-12-14T18:42:19Z); classification: **unknown**. Do not assume simultaneous update.
- Predictor integrity: `ExperienceRecord.configuration.modelRevision` is optional; `predictTaskOutcome` matches revisions explicitly and never pools differing/unknown revisions automatically. Historical experiences without revision remain preserved as unknown, not reclassified.

## 9. Artifacts and authorization

- v2 offline artifacts: `~\poda-runs\p06-claude-prep-v2\artifacts\REPORT.md`, `frozen-policy.json`, `readiness-summary.json`, `offline-integration-summary.json`, `isolation-negative-checks.json`, `quota-source-status.json`, `model-revision-observations.json`.
- Historical v1 artifacts: `~\poda-runs\p06-claude-prep\artifacts\` unchanged; Task B historical artifacts unchanged (append-only reconciliation preserved).
- **Verdict: BLOCKED for P06-CLAUDE-LIVE.** Before any live authorization: provide and verify a non-generative live Claude quota source (C4), obtain fresh live effective model/effort/OAuth endpoint/account evidence (C2), and resolve or explicitly accept the live agent OS-level isolation residual (C5). No auto-run on 20:00 Chile renewal; any `control_failure` requires new explicit authorization and new RunId.
