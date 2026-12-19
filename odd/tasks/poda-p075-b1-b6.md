# PODA v0.1 — cierre de bloqueos B1–B6 y verificación del observador

Branch: feat/issue-795-stock-capsule. Offline only; no real inference, no LIVE activation, no P07-A, no autonomy, no observer implementation.

## Specs

S1 (B1). Connect real CommandCode quota reader + existing P051 billing gate + experimental credential + fresh snapshot to runtime and broker via the real CLI entry point; credential input secure on Windows PowerShell (stdin only, never argv/env/history/file/log); offline tests with fictitious credentials.

S2 (B2). Remove `PODA_PROVIDER_CREDENTIAL` from `docker create` env; deliver credential via stdin/memory; prove fake secret absent from docker inspect, argv, worker env, journal, ledger, persistent files and diagnostics; separate worker/broker and broker/proxy networks.

S3 (B3). Reuse P051 billing/quota readers: baseline, fresh before/after each turn, 5h/week cumulative deltas, window IDs, 20%/25% reserves, 1pp/0.5pp caps, account-credential binding, `purchasedCredits===0`, `belowThreshold===false`, sufficient monthly credits, fail closed on incomplete/ambiguous resets/excess; no guarantee of $0 additional (auto-reload 404); separate included credits, extra spend and API-equivalent.

S4 (B4). Explicit `node dist/src/cli.js` worktree build; bind activation/authorization to revision SHA, build ID, artifact manifest hash, RunId and expected tree state; record in `mission_started`; reject stale/modified/unapproved builds.

S5 (B5). External operator authorization artifact independent of spec, binding full raw spec hash, contract, budget, policy, tools, workspace manifest, verification, executor, provider/account, RunId, operator and expiry; recalculate hashes from effective bytes; require `approved_revision` verifier; one-time concurrency-safe protected registry; executor cannot self-authorize; test mutations/expiry/reuse/identity mismatches.

S6 (B6). Minimal LIVE acceptance: random nonce input, protected criterion, native tool read+write, output tied to input, generative response, observed usage, observed identity only if provider supplies it (null/unknown otherwise), independent verification, cleanup; preserve `service_window_unpinned`, no 1214 attribution.

S7. Broker fixes: separate worker-broker and broker-proxy networks; conservatively charge failed-after-send/stream requests; broker imposes `max_tokens` from remaining budget.

S8 (observer correction, separate commit). Reproduce empty candidate, `process.exit(0)`, modified `process.exitCode`, false zero-inference declaration; candidate must not load in verdict process; structured untrusted-execution/protected-evaluation protocol; do not trust exit code/claims; protect result from later writes/descendants; external observation/effective controls for no inference/context/session changes; do not claim Node hooks are OS isolation; do not implement observer.

S9. Preserve exact minimal LIVE budget: 1 turn, 1 process, 20,000 gross, 8,000 new, 180s, 20 native events, $0 additional, 1pp 5h, 0.5pp weekly, 20%/25% reserves.

S10. Delivery: matrix B1–B6 positive+negative evidence, offline integral acceptance via real entry point/worktree build, exact PowerShell commands, safe authorization procedure, fake credential flow evidence, quota/budget adversarial tests, residual blockers, build/suite/gates, Engram, idu_decide; end requesting only differential review B1–B6 + corrected verifier.

## Tasks
- T1 S1–S4 inline done — commit 6ef4f8e (quota/billing readers, credential stdin, broker networks/stdin, billing cycle, build identity, runtime/CLI wiring).
- T2 S5–S7 inline done — commit 6ef4f8e (external authorization + one-time registry, B6 nonce acceptance, broker token clamp/failure charge).
- T3 S8 inline done — commit fa5ff9c (separate child driver/harness/observation, protected evaluation, adversarial tests).
- T4 S9–S10 inline in progress — docs/procedure, build, suite, gates, offline acceptance report, prepared artifacts, memory/decision.

## Log

L1. Operator requested implementation of B1–B6, broker fixes and observer acceptance correction offline only through the real CLI, with independent commits, tests, Engram and idu_decide; end requesting only differential review B1–B6 + corrected verifier.
L2. Implemented B1–B6 core and broker controls; offline P07.5 suite and full suite passed; fixed build-identity fail-closed, offline-rehearsal guard, credential source `broker_stdin_only`, spec/activation operator/reference coherence, broker token clamp and proxy post-cancel guard.
L3. Split commits: `6ef4f8e` B1–B6; `fa5ff9c` observer acceptance correction with separate child candidate execution and structured protected evaluation; adversarial cases empty, exit(0), exitCode mask and false zero-inference captured in `test/poda-p07-5-observer-acceptance.test.ts`.
