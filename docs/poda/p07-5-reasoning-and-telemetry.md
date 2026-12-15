# PODA P07.5 — Modular reasoning capabilities and per-request telemetry

Status: implemented and offline-verified; no experimental inference, no real authorization, no R5 execution.

## 1. Why the previous Pi configuration was wrong

R3 and R4 generated `pi-agent/models.json` with `"reasoning": false` while the executor intended
`thinking_level=off`. In Pi 1.10.0, a non-reasoning model (`reasoning: false`) clamps thinking to
`off` and never emits an OpenAI-compatible reasoning control parameter. The absence of
`reasoning_effort` was therefore **not** proof that reasoning was disabled: the provider default
still produced reasoning.

Observed R4 evidence (preserved copy/manifest, read-only diagnosis):

- Request 1: input 1435, cached 0, output 175, 5 successful `read` tool calls, `stopReason=toolUse`.
- Request 2: output 8192, `reasoning=8192`, `stopReason=length`, no public text, no tool calls.
- Request 3: output 8192, `reasoning=3819`, `stopReason=length` with a truncated `write` tool call
  (`argumentsError: Unterminated string in JSON`); Pi refused to execute it as an error result.
- Request 4: broker rejected with HTTP 402 `budget_exceeded` under the existing precautionary
  admission rule; a later Pi error message (`stopReason=error`) overwrote the turn-level
  `lastAssistantStopReason`, hiding request 3's historical `length` in the old aggregate view.

## 2. Capability representation (separate domains)

`src/poda/p07-5-reasoning-profile.ts` represents, without conflating them:

| Domain | Fields / meaning |
|---|---|
| Announced capabilities | `capabilities.announced`: model family reasoning support, reasoning parameter support, supported efforts and source. A model-family catalog announcement on other providers is labelled as such, never as a CommandCode endpoint verification. |
| Verified capabilities | `capabilities.verified`: endpoint acceptance of `reasoning_effort`, Pi harness controls, OpenAI-compatible emission verification and source. CommandCode endpoint acceptance remains `unknown` until a real authorized probe observes it. |
| Requested configuration | `requested.effort` (`off` or `low` for writing profiles) and the expected wire parameter (`reasoning_effort: "none"` or `"low"`). |
| Effective Pi configuration | `pi`: native Pi `models.json` fields `reasoning`, `thinkingLevelMap`, `compat.supportsReasoningEffort`, `compat.thinkingFormat`, plus the `--thinking` CLI flag recorded in executor evidence. |
| Observed behavior | Per-request `observedThinkingLevel` / `observedProviderThinkingLevel`, usage, stop reason, public text presence, tool-call counts and broker wire capture. |
| Unknown values | Explicit `capabilities.unknown` entries (for example `commandcode_endpoint_reasoning_effort_acceptance`, `commandcode_effective_effort_observability`, `effective_provider_effort`). |

The profile is mission-scoped and bound into `executorIdentitySha256`. It is not a universal
preference: only the writing-task profiles expose `off` and `low`; a future mission can provide a
different compatible profile.

## 3. Pi native wiring

The executor writes the profile into Pi's native `models.json` model entry:

```json
{
  "reasoning": true,
  "thinkingLevelMap": {
    "off": "none",
    "minimal": null,
    "low": "low",
    "medium": null,
    "high": null,
    "xhigh": null,
    "max": null
  },
  "compat": {
    "supportsReasoningEffort": true,
    "thinkingFormat": "openai"
  }
}
```

and passes `--thinking <off|low>` to Pi. Pi 1.10.0 then:

- `off`: emits `reasoning_effort: "none"` through the OpenAI-compatible completions route;
- `low`: emits `reasoning_effort: "low"`;
- when the profile declares the endpoint parameter unsupported (`supportsReasoningEffort: false`),
  Pi omits the parameter and the profile reports `wireParameter: null` with an explicit
  `unknown`/omitted status. Absence of the parameter is never recorded as proof of disabled
  reasoning.

The 8192 per-request output ceiling and existing mission budgets are unchanged.

## 4. Off vs low evaluation for the writing task

Both `off` and `low` were evaluated offline through the real Pi harness and a simulated
OpenAI-compatible provider:

- **off**: minimal output-budget risk, deterministic small write, explicit `reasoning_effort: "none"`.
  Chosen for the future observer mission profile and the minimal D0 probe.
- **low**: explicit `reasoning_effort: "low"`, available as a mission-scoped alternative profile
  and verified at the Pi request-body level. It is not imposed as a default and remains subject to
  the same budget/admission controls and unknown CommandCode acceptance.

The simulated provider captures only sanitized request metadata: output limit field/value,
`reasoning_effort` presence/field/value, usage and termination. Prompt/message bodies and private
reasoning text are never written into accounting telemetry.

## 5. Per-request telemetry

The broker records one accounting row per HTTP request with:

- `maxTokens`: requested/effective/clamped/admitted (rejected budget requests record requested
  limit with `effective: null`, `admitted: false`);
- `outputLimitRequest`: field name (`max_completion_tokens` or `max_tokens`) and client value;
- `reasoning`: requested effort, exact sanitized wire parameter evidence (`present`, `field`,
  `value`, `fields`), endpoint acceptance metadata and `effectiveEffort` (`unknown` unless
  provider evidence exists);
- usage (`input`, `cached`, `cacheWrite`, `output`, `reasoning` when provider reports it, `gross`,
  `newTokens`), settlement and budget-rejection reason.

Pi's assistant `message_end` events produce one `PodaPiRequestObservation` per provider request:
responseId, stop/raw/finish reasons, error HTTP status only (no raw error/prompt body), public
text presence/bytes, private-reasoning block presence boolean only, usage, complete/truncated/
executed/rejected tool-call counts, observed `thinkingLevel`/`providerThinkingLevel`.

`src/poda/p07-5-request-telemetry.ts` merges Pi observations with broker rows by `responseId`
(ordered fallback for rejected requests whose Pi error message has no responseId), preserving
historical rows. Mission results and `request_telemetry` journal events expose the merged list.

Distinct termination classes:

- `generation_limit_exhausted`: a specific request terminated with `length` and produced no
  public text and no tool calls. An earlier successful read request does not mask it.
- `truncated_tool_call`: a request terminated with `length` with tool-call content that Pi
  refused to execute (or argumentsError / truncated message handling).
- `budget_admission_rejected`: broker rejected a request under precautionary admission
  (`budget_exceeded` / input-bound admission rejection), with the rejection reason recorded.
- `no_verifiable_progress`: two consecutive failed attempts without verifiable progress and with
  identical normalized defect signature (existing stagnation stop).

A later Pi error message (for example HTTP 402) is a separate record; it never erases an earlier
request's stopReason. Private reasoning content is never stored; only its presence boolean and
reported token counts are recorded.
