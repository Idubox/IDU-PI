# PODA v0.1 — LIVE 001 diagnóstico y corrección focalizada

Branch: feat/issue-795-stock-capsule. Offline correction only; no real inference, no P07-A, no autonomy, main/global config untouched.

## Specs

S1. Preserve LIVE 001 evidence untouched and classify the run as preventive infrastructure cancellation, not model-quality failure.
S2. Diagnose exact quota reset-window failure against real CommandCode reader, `readPodaQuotaWindows` and `p07-5-live-billing.ts`; compare with P05/P053 successful readers; do not assume response format.
S3. Minimal fix: adapt billing window validation to observed format (weekly epoch-ms reset present; 5h percentages valid with resetAt absent/null), no invented reset dates, no zero substitution, no gate weakening, fail closed on ambiguous resets; add focused fixtures/tests.
S4. Fix cleanup classification: distinguish resource not created / created and removed / created and not removed / unknown; do not treat never-created worker as cleanup failure; do not hide effective failures.
S5. Prepare LIVE 002 with exact same budget and new one-time authorization/RunId without executing; old authorization cannot be reused; prove corrected route offline.
S6. Deliver diagnosis, fix, evidence, commit, focused tests, gates, Engram and idu_decide.

## Tasks
- T1 S1 inline done — copied LIVE 001 mission artifacts to `C:\Users\elmas\poda-runs\p07-5\live-001` with SHA-256 manifest; original untouched.
- T2 S2–S3 inline done — observed P053 + LIVE 001 shape; billing fix in `p07-5-live-billing.ts`; tests in `quota.test.ts` and `poda-p07-5-b1-b6-controls.test.ts`.
- T3 S4 inline done — `classifyPodaLiveCleanup` and runtime top-level `cleanup` evidence; acceptance checks resource states.
- T4 S5 inline pending after commit — prepare new LIVE 002 contract/template, offline acceptance on clean corrected HEAD, operator command without real authorization creation.
- T5 S6 inline pending — docs, commit, full tests/gates, Engram, idu_decide.

## Log

L1. Operator reported LIVE 001 cancelled by billing_gate with quota 5h 100%, weekly 96.83%, zero tokens/calls/turns/$0; requested focal diagnosis/fix and LIVE 002 preparation.
L2. Root cause identified: real CommandCode snapshot has valid 5h percent with null resetAt (same in P053) and weekly epoch-ms reset; P07.5 required both reset timestamps. Cleanup false negative because worker never created.
L3. Implemented observed-shape billing validation and four-state cleanup classification with focused tests; full offline acceptance pending commit.
