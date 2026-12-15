# PODA P07.5 — Probe 001 diagnosis and Probe 002 preparation

Status: Probe 001 FAILED and preserved; CommandCode adapter mapping corrected; Probe 002 prepared
inactive and NOT executed. No R5, no real Probe 002 authorization, no main/global config changes.

## 1. External precedent (not verification of our account)

Reviewed https://github.com/NousResearch/hermes-agent/issues/150566 (Hermes issue #150566,
opened 2026-11-07): on CommandCode `deepseek/deepseek-v4.1-flash`, the report states
`reasoning_effort: "none"` returns HTTP 400 with
`Invalid option: expected one of "off"|"low"|"medium"|"high"|"xhigh"|"max"`, while top-level
`reasoning_effort: "off"` is accepted and returns 0 reasoning tokens; `thinking: {type:"disabled"}`
alone did not disable reasoning on that route. DeepSeek's direct API documents `none`, but that
semantics must not be extrapolated to CommandCode. This is an external antecedent only, not
verification of our account or proof of the exact Probe 001 provider error body.

## 2. Probe 001 observed evidence

RunId `poda-reasoning-write-probe-20261215-01`, authorization reference
`PODA-REASONING-WRITE-PROBE-001`, HEAD `1687de8f2ea8b083b8c9d1356138158b632babb4`.

- Mission FAILED; broker admitted the request and made one real provider call; CommandCode
  returned HTTP 400 at `provider_headers_received`.
- Wire parameter captured by broker from the request body: `reasoning_effort: "none"`.
- Broker transport phases record `provider_headers_received statusCode: 400` and
  `provider_error_body_ignored bytes: 167` at 496 ms; the broker intentionally did not persist
  the provider error body. Therefore the original sanitized error code/message is **not
  available**, and `"none"` is not claimed as definitively proven cause. The broker/Pi-facing
  error was HTTP 502 `provider_transport_failed`; Pi session assistant error content was empty
  with usage zeros.
- Pi usage=0 on the error message is not proof of real provider consumption zero. The ledger
  recorded `11872` gross/new tokens from the broker's **conservative reservation charge**
  (precautionary input ceiling 5114 + effective output reservation 6758), settlement
  `conservative_reservation_charge`; provider usage was unobserved (`usageObserved=false`,
  `usage.observed=false`). Real provider billing/token consumption remains unconfirmed.
- Authorization consumed (`live-auth-poda-reasoning-write-probe-20261215-01`); canonical registry
  now has 7 consumed entries; `pi-agent/auth.json` is `{}`; broker config contains only token
  hash; no raw credential persisted. Isolation: Docker inspected, no host fallback, no real
  credentials in worker, 1 external inference call; cleanup effective (`created_and_removed`,
  leftovers false).

## 3. Preservation manifests

Copies + SHA-256 manifests (allCopiesMatch true) are under
`C:\Users\elmas\poda-runs\p07-5\reasoning-probe\`:

- `preserved-attempt1-budget-aborted`: source `first-real-probe-1687de8-attempt1-aborted-budget`,
  6 files, 27036 bytes, manifest sha256
  `e95436e1c4dfeeef7533ca5cf0572fadac787f8d8c95d756261f88711d3ed47e`.
- `preserved-attempt2-datetime-aborted`: source `first-real-probe-1687de8-attempt2-aborted-datetime`,
  7 files, 32551 bytes, manifest sha256
  `9c26c7d981c62c9c43923fec66c36a314ab8fd702acfe828ac997f40fb40541b`.
- `preserved-probe-001-20261215-01`: source `first-real-probe-1687de8`,
  51 files, 397462 bytes, manifest sha256
  `9858bf1d8b0e734589485fbca275f7d484049093854eb286e92b0e39c74847bc`.

Original Probe 001/attempt directories remain in place; copies are additive.

## 4. CommandCode-specific modular correction

- CommandCode profile only: logical `off` -> `reasoning_effort: "off"`, `low` ->
  `reasoning_effort: "low"`; `PODA_COMMANDCODE_THINKING_LEVEL_MAP`.
- Generic Pi/other-provider mapping (`PODA_WRITING_THINKING_LEVEL_MAP`) remains `"none"`/`"low"`;
  no universal Pi mapping change.
- Capability/telemetry separation remains: requested intention, parameter sent, endpoint
  acceptance (still `unknown`), observed effective effort (`unknown` unless provider evidence),
  evidence provenance; output ceiling 8192, budget and precautionary admission unchanged.
- Per-request telemetry records upstream provider HTTP status / ignored error-body size, preserves
  `provider_error` classification, marks failed response usage as unobserved (null observed usage,
  separate conservative reservation charge) and does not produce a false observed active context
  of zero.
- Operational helpers reused from verified R2/R3/R4 versions:
  `scripts/poda-p07-5/poda-operator-helpers.ps1` (dates, canonical JSON/provider-account hash,
  authorization binding validation) and
  `scripts/poda-p07-5/poda-operator-registry.mjs` (dynamic historical registry validation).
  Pre-inference test script `scripts/poda-p07-5/test-reasoning-probe-preinference.ps1` runs the
  real procedure through step 4 with fictitious credentials, offline fixture quota/billing and
  es-CL/en-US cultures, stopping before inference.

## 5. Probe 002 (inactive, not executed)

Same `temperature.mjs` task, same provider/model/harness/budget/output ceiling, corrected
CommandCode mapping. New exclusive identifiers:

- RunId: `poda-reasoning-write-probe-20261215-02`
- Authorization reference: `PODA-REASONING-WRITE-PROBE-002`
- Procedure path: `C:\Users\elmas\poda-runs\p07-5\reasoning-probe\first-real-reasoning-probe-002.ps1`
- Approval phrase: `APPROVE-REASONING-WRITE-PROBE-002-BUDGET`

Inactive baseline artifacts are prepared under
`C:\Users\elmas\poda-runs\p07-5\reasoning-probe\prepared-probe-002-<shortHead>` and the procedure
is not executed; endpoint acceptance/effective effort remain unknown until Probe 002's real
authorization and observation.
