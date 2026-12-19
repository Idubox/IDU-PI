# PODA v0.1 — LIVE 003: primera inferencia real y diagnóstico del verificador

Branch: feat/issue-795-stock-capsule at 453e15e. Offline correction only; no real inference, no LIVE 004, no auth reuse, no Claude/Astra, no autonomy/observer mission, main/global config untouched.

## Specs

S1. Preserve LIVE 003 originals and byte-identical copy with SHA-256 manifest; preserve LIVE 001/002; record as first confirmed real generative PODA v0.1 execution with integral mission rejected.
S2. Diagnose El Pellizco failure (evaluator minBytes, negativeProbePassed, contract/harness/transfer/evaluator/isolation) with exact evidence; do not weaken criteria/isolation; preserve failure if model violated a correct contract.
S3. Reconcile executor/ledger tokens from the three broker requests individually vs Pi JSONL; determine semantic/aggregation errors; do not double count; no 1214 attribution.
S4. Preserve billing snapshots; distinguish immediate no-variation from zero consumption/cost.
S5. Minimal fix only for confirmed defects; add positive/negative regression tests reproducing LIVE 003; correct accepted output must pass while empty/incomplete/wrong/manipulated outputs fail; keep conservative fallback controls.
S6. Deliver causal diagnosis, reconciled metrics, tests, gates, commit, Engram, idu_decide; keep exact budget; no real inference; do not prepare LIVE 004.

## Tasks
- T1 S1 inline done — 34-file copy + manifest at `C:\Users\elmas\poda-runs\p07-5\live-003`; original untouched; LIVE 001/002 preserved.
- T2 S2 inline done — output 16 bytes exact nonce; minBytes 20 contract contradiction; negativeProbePassed mapped from verification.passed; isolation probes all passed.
- T3 S3 incremental done — broker 3 requests reconciled; executor additive semantics bug (gross omitted cacheRead, new double-subtracted); broker cancellation ignored observed usage; fixes + tests.
- T4 S4 done — billing snapshots unchanged; no zero-cost claim.
- T5 S5–S6 done — fixes + LIVE003 regression tests + real transport cancellation-after-usage; docs; commit/suite/gates/memory pending execution.

## Log

L1. Operator reported LIVE 003 first real generative execution: executor OK, El Pellizco rejected with evaluator too-small/minBytes and negativeProbePassed; requested focal diagnosis/fix.
L2. Evidence: nonce `00bf6555abd1f975` 16 bytes exact output/sha match; criteria minBytes 20 (`nonce.length+4`) false failure; `requiredFileContainsText=true`; isolation probes all denied; negativeProbePassed wrongly mapped to verification.passed.
L3. Token reconciliation: req1 1364/1364 observed; req2 cancelled before end but Pi recorded usage 127/65/cache1280 total1472 -> real 1472/192 vs conservative ledger 1802/1802; req3 1516/236 observed. True total 4352/1792; executor old 1792/128 due semantic aggregation bug; broker cancelled branch ignored raw usage.
L4. Fixed minBytes=nonce.length, isolation-derived negativeProbePassed, Pi additive usage aggregate, broker observed-usage cancellation settlement, neutral verifier limitation; added LIVE003 regression test (positive/negative) and transport cancellation-after-usage case; focused P07.5 tests pass. Full suite/gates pending.
