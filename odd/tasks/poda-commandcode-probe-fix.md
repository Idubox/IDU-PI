# PODA CommandCode adapter correction after Probe 001

Objective: correct the CommandCode-specific reasoning_effort off mapping (`"off"`), preserve and diagnose Probe 001/aborted attempts with manifests, reuse verified operational helpers, verify with real Pi + simulated provider and pre-inference fake-credential/culture tests, and prepare inactive Probe 002 with new exclusive IDs without executing it.
Branch: feat/issue-795-stock-capsule
Base: 1687de8f2ea8b083b8c9d1356138158b632babb4
Delivery: local commits; no real Probe 002 execution, no real authorization, no R5, no experimental inference, no main/global config changes, no auto-apply/merge, no Astra/Claude.
Test runner: `node node_modules/typescript/bin/tsc -p tsconfig.json`; focused node tests; full `node scripts/run-tests-isolated.mjs`; five gates; PowerShell pre-inference tests in es-CL and en-US.

## Specs

- S1 (A/B): Preserve aborted attempts and Probe 001 with SHA-256 manifests. Confirm authorization consumed, canonical registry, isolation, cleanup and absence of persisted credentials. Recover sanitized original HTTP 400 code/message if it exists; do not claim `none` was the definitive cause without original message. Distinguish 11872 precautionary ledger tokens from unconfirmed real provider consumption; Pi usage=0 after failure is not proof of real zero consumption.
- S2 (C): Modify only the CommandCode-specific profile: logical `off` -> `reasoning_effort:"off"`; keep `low` -> `"low"`. Do not change universal Pi mapping or other providers. Record requested intention, sent parameter, endpoint acceptance, observed effective effort and evidence provenance. Endpoint acceptance and effective behavior remain `unknown` until the corresponding real Probe 002 evidence. Do not change output ceiling, budget or precautionary admission.
- S3 (D): Reuse previously verified operational helpers for dates, canonical hashes, authorization and registry validation avoiding stale copied versions. Test the new procedure integrally up to pre-inference with fictitious credentials and es-CL/en-US cultures. No general architecture refactor.
- S4 (E): With real Pi + simulated provider verify exact `reasoning_effort:"off"`; test simulated acceptance and HTTP 400 rejection; preserve per-request telemetry and `provider_error` classification; ensure failed HTTP response is neither observed context zero nor functional success. Run regressions, full suite, five gates.
- S5 (F): Prepare inactive Probe 002 with same temperature.mjs task, provider/model/harness/budget, new exclusive authorization/runId/reference, corrected mapping, exact procedure path/SHA-256/approval phrase. Do not execute Probe 002, do not create real authorization, no R5, no main/global changes, no budget increase, no Astra/Claude.
- S6 (close): Engram and idu_decide records; preserve service_window_unpinned and no 1214 attribution to experimental executor.

## Tasks

- T1 — Preserve attempt1/attempt2/Probe001 copies + manifests; verify registry 7 consumed entries, cleanup/isolation/no persisted credential, HTTP 400 body unavailability. Route: inline. Status: pending.
- T2 — CommandCode-specific off mapping `"off"`; keep generic/legacy mapping untouched; update broker/telemetry provenance/provider status/failed-usage distinction and context observation error handling. Route: inline. Status: pending.
- T3 — Shared verified operator helpers module (dates/canonical hashes/authorization) + reusable dynamic registry validation module; tests. Route: inline. Status: pending.
- T4 — Update tests/scripts expectations for CommandCode `"off"`; add HTTP 400 real Pi simulated provider test, failed usage/context tests, module tests. Route: inline. Status: pending.
- T5 — Commit, full suite, five gates, offline rehearsals, new Probe 002 baseline + inactive procedure + pre-inference procedure test in es-CL/en-US with fake credentials. Route: inline. Status: pending.
- T6 — Docs update with Probe 001 diagnosis/external precedent/Probe 002 plan; Engram + idu_decide; final report. Route: inline. Status: pending.

## Log

- L1 (user request): "PODA — Corrección específica del adaptador CommandCode. HEAD base: 1687de8f2ea8b083b8c9d1356138158b632babb4. Probe real poda-reasoning-write-probe-20261215-01: FAILED. La solicitud fue admitida por el broker, pero CommandCode respondió HTTP 400. Parámetro efectivamente enviado: reasoning_effort: \"none\"" plus sections A–F and constraints (preserved in conversation verbatim).
- L2 (evidence): Probe 001 broker accounting record `brk-9ff08580-1`: admitted, requestSent true, provider_headers_received statusCode 400, `provider_error_body_ignored` bytes 167 (body not persisted), transport failure `provider_http_status: provider_status_400`; broker/Pi surface HTTP 502 provider_transport_failed; Pi session assistant error usage zeros; ledger charge 11872 gross/new conservative reservation; registry now 7 consumed entries including `live-auth-poda-reasoning-write-probe-20261215-01`; cleanup effective, leftovers false, auth.json `{}`.
- L3 (external precedent): Hermes issue https://github.com/NousResearch/hermes-agent/issues/150566 reports CommandCode deepseek/deepseek-v4.1-flash: `reasoning_effort:"none"` -> 400 expected off/low/medium/high/xhigh/max; `"off"` accepted; `thinking disabled` alone ineffective. Treated as external precedent, not verification of our account. Original Probe 001 400 body unavailable, so `none` is not asserted as definitively proven cause.
- L4 (preservation): manifests created: attempt1 6 files/27036 B sha e95436e1...; attempt2 7 files/32551 B sha 9c26c7d9...; probe001 51 files/397462 B sha 9858bf1d...; allCopiesMatch true.
