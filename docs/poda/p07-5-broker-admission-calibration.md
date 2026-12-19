# PODA P07.5 — Broker precautionary admission and future calibration

Status: current admission preserved unchanged; observed overestimation documented; no budget
increase.

## 1. Current policy (preserved)

The broker computes input admission without a verified provider tokenizer:

- `INPUT_TEMPLATE_OVERHEAD_TOKENS = 64`
- `ADMISSION_SAFETY_MARGIN_TOKENS = 128`
- ceiling = serialized request body bytes + 64 tokens, explicitly labelled
  `no_verified_provider_tokenizer_bound; precautionary byte ceiling plus template overhead;
  not a guaranteed token upper bound` with `verifiedUpperBound: false`;
- remaining gross/new budgets subtract the full precautionary input ceiling and the safety
  margin before admitting output;
- no provider cache credit is anticipated: cached input is not assumed to reduce admission
  requirements; quotas, reserves and per-mission budgets are unchanged.

## 2. Observed R4 overestimation

R4 request 4 body size: `61,215` bytes; precautionary input ceiling: `61,279` tokens; requested
output ceiling: `8,192` tokens. The immediately previous completed request (request 3) reported
from the provider: prompt/input `10,349` tokens (with `9,728` cached) and `8,192` output tokens.
The precautionary ceiling was therefore approximately `5.9x` the observed prompt tokens
(`61,279 / 10,349`) and approximately `3.3x` the prompt+output gross of that request. The broker
correctly rejected request 4 with HTTP 402 `budget_exceeded` under the existing preventive rule;
this was not an accounting defect.

A bytes/4 heuristic on the same body would have produced about `15,304` tokens: closer to the
observed prompt, but still an unsupported assumption that could under-estimate JSON/tool schema
overhead, non-ASCII text or a different tokenizer. It is not used.

## 3. Future evidence-based calibration strategy

Only after explicit future authorization and sufficient observed provider evidence:

1. Collect sanitized per-request evidence: body bytes, field distribution (tools/system/user
   messages), provider-reported input/cached/output/reasoning tokens, model identity observed,
   termination and admission outcome. Never persist prompts, credentials or private reasoning.
2. Calibrate per exact model+endpoint only; keep the current precautionary ceiling as a floor
   until evidence supports a conservative, verified bound or a distribution-aware reserve.
3. Keep explicit safety margins and fail-closed rejection when remaining margin cannot prove
   admission; never replace the ceiling with universal `bytes/4`.
4. Do not anticipate prompt-cache credits in admission or new-token budgeting; cache is
   best-effort and unguaranteed.
5. Never increase mission budgets automatically; budget changes remain explicit operator
   decisions with fresh authorization.

`P07_5_BROKER_SCRIPT` admission logic and constants remain unchanged in this correction.
