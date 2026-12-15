# PODA v0.1 — final operational activation preparation

Branch: feat/issue-795-stock-capsule at b4611fa + 43e645e. Local independent commits; full suite + gates. No real inference, no LIVE activation, no P07-A, no autonomy.

## Specs

S1. Prepare real Pi + CommandCode transport reusing Docker executor, broker, ledger, controller, IDU-PI lab and El Pellizco. Complete only pending real-transport pieces: egress limited to api.commandcode.ai; CommandCode credential broker-only; OpenCode Go separated; account/provider/endpoint/alias/subscription identity; fresh quota before each turn and cumulative limits; observed provider accounting; conservative cancellation reservations; no fallback; requested/observed identity separated; deadline/revocation/termination. A `PODA_ALLOW_REAL_PROVIDER=1` env flag is insufficient; bind activation to contract, approved revision, hashes, RunId, budget and operator. Do not activate.

S2. Prepare a minimal LIVE test: synthetic D0, no real repo access, real Pi in Docker + CommandCode via broker; verify one real generative response, native tool, streaming, input/cache/output accounting, response identity, quota before/after, independent verification and container cleanup. Propose minimal budget/reserves. Unknown revision = `service_window_unpinned`, no 1214 attribution, no policy promotion. Do not execute.

S3. Correct `poda-first-selfdev-readonly-observer`: current skeleton uses fake upstream/model, empty requiredFiles and node --version only. Prepare an executable (inactive) version with required files and verifiable acceptance criteria. El Pellizco must reject empty delivery, incomplete UI and fictitious-only output.

S4. Sufficient sanitized workspace: identify minimal observer dependency closure; include needed contracts/schemas/event journal/existing visual components; provide approved read-only dependencies; do not deliver whole repo, credentials, private memories or protected verifiers. Verify base workspace can run proposed checks. D0 only for sanitized/rescanned copy.

S5. First PODA interface (PODA implements, not this agent): Gentle Shell aesthetic; top bar with executors and accumulated API-equivalent cost; collapsible side cards; central conversation; per-agent observation; streaming public responses; tools/events; quotas/tokens/cache/memory; Cerebelo and El Pellizco. Unknown values render unknown; equivalent cost, real spend and quotas separated; observation consumes no inference, alters no context, interrupts no session. Define independent acceptance tests.

S6. UX: distinguish `idu-pi poda mission run` from interactive cockpit. Ensure operator can submit a mission and observe progress from PODA without manually managing internal processes; add minimal cockpit↔mission connection reusing existing components if missing. Do not build the full UI.

S7. Delivery: real transport readiness; minimal LIVE contract/budget; corrected first mission contract; verifiably sufficient workspace; independent acceptance criteria; exact commands; remaining blockers; proportional tests; commit, Engram, idu_decide. No experimental inference, no LIVE budgets/policies, no Claude/Astra implementation, no P07-A, no observer development outside PODA, no autonomy/self-repair; preserve main/history/global config.

## Tasks
- T1 S1 inline pending — activation envelope validator, broker activation artifact, real proxy/egress plan, credential/quota/accounting checks.
- T2 S2 inline pending — minimal LIVE contract, budget, activation template, command.
- T3 S3 inline pending — corrected first mission contract with required files/minBytes and protected acceptance.
- T4 S4 inline pending — observer dependency closure, sanitized plan, read-only dependency mount, build preflight.
- T5 S5 inline pending — acceptance criteria/protected randomized tests for UI surfaces, unknown values, cost separation, read-only observation.
- T6 S6 inline pending — `--follow`/`watch` cockpit-to-mission visibility; command distinction.
- T7 S7 inline pending — build, focused/full tests, gates, independent commits, Engram, idu_decide, docs.

## Log
L1. Operator approved P07.5 (b4611fa/43e645e, Engram #8420/#8421, idu_decide #1333) and requested final operational activation preparation without activation, sections 1-7.
L2. Implemented activation readiness (`p07-5-live-readiness`), broker real-mode activation gate + allowlist CONNECT proxy + SSE usage accounting, first-mission/minimal-LIVE builders (`p07-5-first-mission`), observer acceptance script, workspace preflight, and CLI prepare/prepare-live/preflight/watch/follow.
L3. Workspace closure reduced to package/tsconfig + observer contract + event journal + mission contract doc; node_modules read-only mount; real Docker preflight BUILD PASS; derived copy D0 with 5 files.
L4. Prepared first mission is executable-in-shape but inactive: real provider identity, activation null, required files/minBytes, build/unit/protected acceptance commands; runtime rejects before Docker. Minimal LIVE contract + stale/unknown activation template written for operator completion.
L5. Independent commit `6820eba`; final artifacts generated against that revision under `C:\Users\elmas\poda-runs\p07-5\activation\`; first-mission and minimal-LIVE runs rejected before Docker (`dockerUsed=false`); workspace preflight BUILD PASS; full suite 1000/995 pass/5 skip/0 fail; five gates pass.
