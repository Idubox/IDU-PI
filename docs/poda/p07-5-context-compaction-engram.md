# PODA P07.5 — Context, native compaction and Engram inventory/contract

Status: inventory and contract prepared; no new compactor, no new memory system, no automatic
configuration changes.

## 1. Native context capabilities (values unchanged)

| Domain | Value / behavior | Status |
|---|---|---|
| Model-family announced context window | Approximately 1 M tokens: 1,000,000 or 1,048,576 depending on provider in Pi's bundled catalog for DeepSeek V4.1 Flash family | **Announced only** (source: Pi 1.10.0 bundled provider catalog for other providers; not a CommandCode endpoint verification) |
| Configured context window | `128000` tokens in `PODA_CONFIGURED_CONTEXT_WINDOW_TOKENS` and Pi `models.json` `contextWindow` | Configured policy value, **not verified model capability** |
| Verified provider context window | `null` / unknown (no provider tokenizer or context probe without authorization) | Unknown |
| Pi automatic compaction | Native, enabled by Pi default; PODA applies no override | Native capability |
| Compaction reserve (`reserveTokens`) | Default `16384` tokens (from Pi compaction reference/settings) | Native default |
| Auto-compaction threshold with configured window | `contextTokens > 128000 - 16384 = 111616` | Derived from configured window + native reserve |
| Recent tokens kept (`keepRecentTokens`) | Default `20000` tokens | Native default |
| Output ceiling | `8192` per request (mission-scoped policy) | Configured, unchanged |
| Engram/memory mount | Worker `/memory` read-only arm; controller owns writes (`memory/worker-proposals.jsonl`, controller memory log); no live Engram process inside worker | Existing P07.5 boundary |

`src/poda/p07-5-context-compaction-contract.ts` exports this frozen inventory plus a read-only
observation helper. It does not mutate `contextWindow`, `reserveTokens`, `keepRecentTokens` or
Pi settings.

## 2. Querying effective occupancy and detecting native compaction

Pi native ways to observe context state:

- **RPC mode:** `get_session_stats` returns `contextUsage` with
  `tokens`, `contextWindow`, and `percent`; `tokens`/`percent` may be `null` immediately after a
  compaction until a fresh post-compaction assistant response reports usage.
- **JSON mode used by the executor:** the latest assistant message `usage` uses Pi's additive
  semantics (`input` + `cacheRead` + `cacheWrite` + `output`; `input` excludes cache reads/writes).
  The read-only observation helper reports `observedContextTokens = input + cacheRead + cacheWrite`
  as an observed usage estimate (`observationSource: latest_pi_assistant_usage_additive`), not a
  tokenizer-verified count. A later error message with zero usage does not replace the last
  non-zero usage observation.
- **Native compaction events:** Pi JSON/RPC emits `compaction_start` (`reason`: `manual`,
  `threshold`, or `overflow`) and `compaction_end` (`aborted`, `willRetry`, optional `errorMessage`,
  and `result` with `tokensBefore`, `estimatedTokensAfter`, `usage`). The executor records only
  sanitized metadata (reason, flags, token counts, error presence) in
  `nativeCompactionEvents`; summary text and private reasoning are not stored.
- **Session JSONL:** native compaction appends a `compaction` entry with `firstKeptEntryId`,
  `tokensBefore`, optional `usage` and system/tool checkpoint; raw entries remain stored and the
  active context begins at the compaction summary + `firstKeptEntryId` range.
- **Threshold observation:** `derivePodaContextUsageObservation` reports
  `nearCompactionThreshold = observedContextTokens > 111616` when usage is known, otherwise
  `null` (unknown), never false as a proven safe margin.

Pi may perform one native compact-and-retry recovery after context overflow or early final
`stopReason: "length"`. That is existing Pi behavior and must be treated as a separate
adaptive-compaction development line, not as a new PODA compactor.

## 3. Engram / memory boundary

- Worker receives only a read-only `/memory` arm mount; it consumes no inference to observe.
- Controller owns writes; worker proposals are collected as unverified records under
  `memory/worker-proposals.jsonl`.
- No live Engram server/MCP is mounted in the worker in P07.5; no new memory system is
  implemented here.
- Future recovery from Engram is a contract-only decision action with explicit availability,
  permission and read-only boundary evidence; workspace changes and user secrets remain outside
  memory writes.

## 4. Future Cerebelo context decision contract

`PODA_CEREBELO_CONTEXT_DECISION_CONTRACT` is **contract-only, not implemented** and lists six
actions with required evidence and guardrails:

1. `continue_session`
2. `compact`
3. `reduce_context`
4. `recover_from_engram`
5. `adjust_effort_or_output`
6. `stop`

No automatic decision is wired into the controller or executor. Future adaptive compaction remains
an independent development line requiring its own authorization and evidence.
