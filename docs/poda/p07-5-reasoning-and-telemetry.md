# PODA P07.5 — Modular reasoning capabilities and per-request telemetry

Status: implemented and offline-verified; Probe 002 (2026-12-15) completed with bounded
CommandCode `reasoning_effort:"off"` HTTP acceptance evidence; no R5 execution, no real R5
authorization.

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
| Verified capabilities | `capabilities.verified`: endpoint acceptance of `reasoning_effort`, Pi harness controls, OpenAI-compatible emission verification and source. Probe 002 (2026-12-15) observed CommandCode HTTP 200 acceptance of `reasoning_effort:"off"` on two requests with reported reasoning tokens 0 in both; this bounded evidence is recorded in `endpointObservationEvidence` and manifest-bound. It applies to `off` only: `low`, other effort values, effective internal effort and general model reasoning capability remain unknown/not demonstrated. |
| Requested configuration | `requested.effort` (`off` or `low` for writing profiles) and the expected wire parameter (CommandCode profile: `reasoning_effort: "off"` or `"low"`; generic/other-provider writing mapping remains `"none"`/`"low"`). |
| Effective Pi configuration | `pi`: native Pi `models.json` fields `reasoning`, `thinkingLevelMap`, `compat.supportsReasoningEffort`, `compat.thinkingFormat`, plus the `--thinking` CLI flag recorded in executor evidence. |
| Observed behavior | Per-request `observedThinkingLevel` / `observedProviderThinkingLevel`, usage, stop reason, public text presence, tool-call counts and broker wire capture. |
| Unknown values | Explicit `capabilities.unknown` entries. For CommandCode `off` after Probe 002 these include `commandcode_effective_effort_observability`, `commandcode_supported_effort_values`, `commandcode_other_effort_value_acceptance`, `commandcode_other_provider_capability` and `effective_provider_effort`; `commandcode_endpoint_reasoning_effort_acceptance` remains present for `low` and other unprobed efforts. |

The profile is mission-scoped and bound into `executorIdentitySha256`. It is not a universal
preference: only the writing-task profiles expose `off` and `low`; a future mission can provide a
different compatible profile.

## 3. Pi native wiring

The executor writes the profile into Pi's native `models.json` model entry:

```json
{
  "reasoning": true,
  "thinkingLevelMap": {
    "off": "off",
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

- CommandCode profile `off`: emits `reasoning_effort: "off"` through the OpenAI-compatible
  completions route. The code keeps this CommandCode-specific mapping isolated from the generic
  Pi/other-provider mapping (`off` -> `"none"`), which is unchanged. External precedent
  (Hermes issue 150566) reports CommandCode rejects `"none"` with HTTP 400 and accepts `"off"`;
  this is treated only as external precedent, never as verification of our account.
- `low`: emits `reasoning_effort: "low"` (CommandCode acceptance remains unknown; Probe 002 `off`
  evidence is not extrapolated);
- when the profile declares the endpoint parameter unsupported (`supportsReasoningEffort: false`),
  Pi omits the parameter and the profile reports `wireParameter: null` with an explicit
  `unknown`/omitted status. Absence of the parameter is never recorded as proof of disabled
  reasoning.

The 8192 per-request output ceiling and existing mission budgets are unchanged. Probe 001
(2026-12-15) was admitted by the broker but CommandCode returned HTTP 400; the broker persisted
only the status and 167-byte ignored error-body size (not the original message), so `"none"` is
not claimed as definitively proven cause. See `docs/poda/p07-5-probe-001-diagnosis-and-probe-002.md`.

### Probe 002 observed endpoint acceptance (bounded)

Probe 002 ran on 2026-12-15 with RunId `poda-reasoning-write-probe-20261215-02`, authorization
reference `PODA-REASONING-WRITE-PROBE-002`, approved revision
`ff0eaf3f3df5da8b3cd4fb33a7fd327b366d0add`, model `deepseek/deepseek-v4.1-flash`, provider
`commandcode`, harness Pi `1.10.0`, endpoint
`https://api.commandcode.ai/provider/v1/chat/completions`.

- Both observed requests (2 of 2) returned HTTP 200 with broker wire capture confirming
  `reasoning_effort: "off"` was sent.
- Reported reasoning tokens were `0` on both requests (broker accounting and Pi usage agree);
  the independent behavioral acceptance passed for the written `temperature.mjs`.
- Totals reconciled: `2998` gross, `1718` new, `1280` cached, `168` output; 1 turn, 1 process,
  3 native events, 0 cap violations; authorization consumed and cleanup effective.
- Preserved evidence manifest SHA-256:
  `08d82b9943e2aeaabc6a24492f1efcb792be0b3bed6550260f5781fa4172496c`
  (`preserved-probe-002-20261215-02`, 53 files, 467930 bytes, all copies match).

This establishes HTTP acceptance of `reasoning_effort:"off"` by that endpoint under those observed
conditions, and observed behavior compatible with reasoning disabled. The internal effective
effort remains unknown, general model reasoning capability is not demonstrated, and the evidence
does not extrapolate to `low`/`high`/`max`, other effort values, other models/accounts or other
providers. `off` is not converted into a universal preference; the profile remains
mission-scoped and bound into `executorIdentitySha256`.

## 4. Off vs low evaluation for the writing task

Both `off` and `low` were evaluated offline through the real Pi harness and a simulated
OpenAI-compatible provider:

- **off**: minimal output-budget risk, deterministic small write, CommandCode profile sends
  `reasoning_effort: "off"` (generic/other-provider off mapping remains `"none"`). Probe 002
  observed HTTP 200 acceptance and reported reasoning tokens 0 for this value on CommandCode under
  its recorded conditions, with effective internal effort still unknown and no general capability
  claim. Chosen for the prepared inactive R5 observer mission profile and the minimal D0 probes;
  this is mission-scoped, not a universal preference.
- **low**: explicit `reasoning_effort: "low"`, available as a mission-scoped alternative profile
  and verified at the Pi request-body level. It is not imposed as a default and remains subject to
  the same budget/admission controls and unknown CommandCode acceptance; Probe 002 `off` evidence
  is not extrapolated to `low`.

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

Each merged request includes reasoning `provenance` (requested from mission profile, sent
parameter from broker request-body capture, endpoint acceptance from profile evidence—Probe 002
HTTP 200 off-only manifest evidence when the recorded acceptance is `supported`, otherwise
profile metadata not endpoint verified—effective effort from Pi `providerThinkingLevel` or
absent/unknown, and profile source), plus
`providerHttpStatus` / `providerErrorBodyBytes` when broker transport phases recorded an upstream
HTTP error. A failed HTTP response with Pi error usage `0` is recorded as
`observedProviderUsage: false` with `input/cached/output/reasoning/gross/newTokens` null and a
separate `conservativeReservationCharge` from accounting; it is never presented as real zero
consumption, and such a failed response does not produce an observed active context size of zero
(`contextObservation` stays `unknown`/null).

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
