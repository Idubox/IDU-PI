# PODA v0.1 — LIVE 002 diagnóstico del transporte real

Branch: feat/issue-795-stock-capsule at 3497d8f. Offline only; no real inference, no new authorization, no retries, no main/global config changes.

## Specs

S1. Preserve LIVE 002 evidence originals and copy with SHA-256 manifest; classify as infrastructure/transport deadline failure, not model-quality failure; preserve LIVE 001.
S2. Find exact transport failure point from accounting, journal, Pi session, errors and timing; distinguish attempt counter from request actually received by provider.
S3. Compare real broker CONNECT/TLS path with IDU-PI lab and P05.1/P05.3 successful Pi+CommandCode pilots; verify host/port/path, CONNECT, SNI/TLS validation, socket usage, send/close, headers/errors, SSE, cancellation and indefinite waits; do not relax TLS/network isolation.
S4. Reproduce offline with controlled local upstream exercising same real transport code: CONNECT, TLS, HTTP, headers, first byte, SSE, usage, connection errors, cancellation, fictitious credentials.
S5. Reconcile evidence inconsistencies: fictitious/simulated labels in real_provider mode, realProviderCalls=1 vs observed-call acceptance, conservative 1720 reservation vs real tokens.
S6. Minimal fix: confirmed defects only, sanitized transport phase telemetry (no credentials/tokens/private bodies), phase timeouts compatible with global deadline; keep economic controls, authorization, isolation, cancellation intact.
S7. Keep budget exact; do not prepare another real execution until cause identified or bounded; deliver report, evidence, fix, focused tests, offline acceptance, suite, gates, commit, Engram, idu_decide; no Claude/Astra; no real inference.

## Tasks
- T1 S1 inline done — LIVE 002 copied to `C:\Users\elmas\poda-runs\p07-5\live-002\mission` with SHA-256 manifest; original and LIVE 001 untouched.
- T2 S2–S3 inline done — root cause: `https.request(..., createConnection, agent:false)` ignored supplied socket, did DNS in broker container (`EAI_AGAIN api.commandcode.ai`); failure path never responded to Pi causing deadline hang; TLS/HTTP/SSE/usage never reached.
- T3 S4 inline done — new Docker offline transport test with actual broker/proxy scripts + controlled local TLS upstream; success/usage/error/close/timeout/cancel/pre-send failure covered.
- T4 S5–S6 inline done — fixed tunnel HTTP agent, fast sanitized worker error, phase telemetry/timeouts, attempt/sent/response/usage counters and reservation release; mode-aware labels and acceptance reconciliation.
- T5 S7 done — diagnosis doc/task, focused tests (`test/poda-p07-5-real-transport.test.ts`, fixtures), full suite/gates and persistence pending commit execution.

## Log

L1. Operator reported LIVE 002 cancelled by deadline after 184352 ms with getaddrinfo EAI_AGAIN, 0 usage/streaming/tools, quota unchanged, effective cleanup; requested causal diagnosis/fix and offline real-transport test.
L2. Accounting shows failure 103ms after broker accepted request: broker DNS EAI_AGAIN due ignored createConnection with agent:false; broker recorded failure but never sent HTTP error to Pi; Pi hung until deadline; 1720 tokens were conservative reservation, not provider usage.
L3. Implemented broker real transport via pinned TLS socket, phase telemetry/timeouts, fast 502/504 errors, attempt/sent/response/usage fields, pre-send reservation release, proxy 502 error, and mode-aware labels/acceptance. Offline transport Docker tests pass.
L4. Added `docs/poda/p07-5-live-002-transport-diagnosis.md`; offline real-transport Docker test passes success/SSE/usage, missing usage, provider HTTP error sanitization, post-request close, response-header timeout, slow-stream cancellation, and pre-send proxy failure with zero-charge reservation release. No new real execution or authorization prepared; budget preserved.
