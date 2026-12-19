# PODA v0.1 — final operational activation readiness

Status: **prepared, not activated**. No real CommandCode call, no LIVE budget/policy activation, no P07-A, no autonomy. The real transport, minimal LIVE contract and corrected first mission contract are ready for a focused activation review.

Prepared against code revision `6820eba`. Evidence report: `C:\Users\elmas\poda-runs\p07-5\activation\readiness-report.json`.

## 1. Real Pi + CommandCode transport readiness

`src/poda/p07-5-live-readiness.ts` defines the activation boundary. Activation is an **approved artifact**, never `PODA_ALLOW_REAL_PROVIDER=1` alone.

Required activation fields (validated against the live mission):

- `runId`, `operatorId`, `authorizationReference`, `authorizedAt`;
- `missionId`, canonical `missionContractSha256`;
- `approvedRevisionRef` + 40-hex `approvedRevisionSha` (never main/HEAD);
- `verifierArtifactSha256`, `budgetSha256`, `policySha256`;
- provider identity: `commandcode`, endpoint `https://api.commandcode.ai/provider/v1`, model alias `deepseek/deepseek-v4.1-flash`, subscription, account label, harness 1.10.0;
- model revision: unknown/null, attribution `none` (no “1214” attribution);
- egress: host `api.commandcode.ai`, port 443, no general Internet, worker internal-only, broker proxy-only;
- credential: broker-only, worker access false, OpenCode Go separated;
- fresh quota (captured ≤ 10 min, not stale, 5h/week remaining present);
- budget equal to the mission contract, reserves ≥ 20%/25%, provider caps present;
- controls: no fallback, requested/observed separated, deadline/revocation/termination enforced, conservative interrupted accounting, `service_window_unpinned`, no policy promotion.

The broker container refuses real mode unless `/broker/activation.json` bytes match the configured activation hash and carry the approved fields, and a broker-only CommandCode credential is delivered on stdin (never via env/argv/files). The worker never receives the provider credential. See `p07-5-b1-b6-closure.md` for the B1–B6 closure, including build identity and external operator authorization.

### Egress topology (prepared)

- Worker and broker: dedicated `--internal` Docker network only.
- Egress proxy: separate hardened container using `src/lab.ts` `PROXY_SCRIPT` with `ALLOW=api.commandcode.ai, PORT=8080`; only the proxy joins the bridge network.
- Broker real mode connects through the proxy with a CONNECT tunnel to the fixed host:443; the provider route is fixed.
- No general Internet on worker or broker. The proxy is created only in real mode; P07.5 still runs fake-only.

### Provider accounting

The broker real proxy streams the provider response, parses SSE usage (`prompt_tokens`, `completion_tokens`, `total_tokens`, cached/cache-write variants), records observed provider/model/response id, and distinguishes:
- observed provider usage;
- conservative reservation charge when usage is unobserved or interrupted.

Unobserved completed usage fails the mission. Cache is only reported when observed; no simulated cache is presented as real.

### Quotas and budget

- Fresh CommandCode quota must be read **before every real turn** (`quotaReader` option in the mission runtime); stale/unknown quota aborts before the turn.
- Existing cumulative ledger/provider caps/reserves are reused.
- Activation quota is validated at readiness; per-turn quota is re-read.
- No fallback, no automatic retry/expansion.

## 2. Minimal LIVE test contract

Prepared inactive by:

```bash
idu-pi poda mission prepare-live --approved-revision <sha> --output <dir>
```

`poda-live-minimal-d0`:

- synthetic D0 workspace (`input.txt` only), one turn;
- real Pi in Docker + CommandCode via broker (inactive until activation);
- tools `read/write/edit`; authorized output `live-minimal-output.txt`;
- checks: real generative response, native tool, streaming, input/cached/output usage, response identity, quota before/after, independent verification, container cleanup;
- provenance `service_window_unpinned`; no model-revision attribution/policy promotion;
- activation template written with unknown/stale quota and `PENDING_*` fields; it is rejected by readiness until an operator supplies the approved values.

Proposed minimal budget (`PODA_LIVE_MINIMAL_BUDGET`): 1 turn, 1 generative process, 20k gross / 8k new tokens, 180s wall clock, 20 native events, $0 additional, provider caps 1pp/0.5pp, reserves 20%/25%.

Command (not executed):

```bash
idu-pi poda mission run --mission "<dir>/poda-live-minimal-d0.mission.json" \
  --authorize <AUTHORIZATION_REF> --operator <OPERATOR_ID> --follow
```

## 3. Corrected first mission contract

`poda-first-selfdev-readonly-observer` is now a real, executable-in-shape contract, prepared inactive:

- real provider identity (`commandcode`, model alias) and `real_provider` upstream; activation `null` → runtime rejects before Docker;
- required files with `minBytes`:
  - `src/poda/observer/index.ts`
  - `src/poda/observer/observer-model.ts`
  - `src/poda/observer/observer-render.ts`
  - `src/poda/observer/observer-html.ts`
  - `test/poda-observer.test.ts`
- authorized paths only `src/poda/observer/**` + `test/poda-observer.test.ts`;
- protected commands: TypeScript build, observer unit tests, protected randomized acceptance;
- protected acceptance artifact (`src/poda/verifier/p07-5-observer-acceptance.cjs`) loaded from the approved revision and mounted only in the verifier phase;
- generated `dist/**` excluded from changed-source checks.

The protected acceptance rejects:

- empty/missing modules or exports;
- files below `minBytes`;
- incomplete surfaces (top bar, side cards, conversation, per-agent streams, tools, quotas, tokens, cache, memory, Cerebelo, Pellizco);
- hardcoded/fictitious output (randomized executor ids, responses and tools must appear);
- unknown values rendered as zero/fake;
- cost conflation (API-equivalent, real spend and quota must stay separate);
- any observer-inference side effect (`inferenceConsumedByObserver` must be false).

## 4. Sanitized workspace closure

`PODA_OBSERVER_WORKSPACE_PLAN` copies only:

- `package.json`, `tsconfig.json`;
- `src/poda/poda-observer-contract.ts`, `src/poda/poda-event-journal.ts`;
- `docs/poda/poda-mission-contract.md`.

`node_modules` is mounted **read-only** at `/workspace/node_modules` from the approved dependency store. Protected verifier artifacts, secrets, private memories, the rest of the repository and `dist` are never copied. The derived copy receives D0 only after a clean secret/PII scan.

Preflight (real Docker, hardened, network none):

```bash
idu-pi poda mission preflight --workspace "<dir>/workspace" --dependencies "<repo>/node_modules"
```

Observed: BUILD PASS, uid 1000, read-only rootfs, network none, `/workspace/node_modules` read-only, container removed, no leftovers.

## 5. Cockpit ↔ mission experience

- `idu-pi poda cockpit` remains the interactive Pi cockpit.
- `idu-pi poda mission run` is the operational mission entry point.
- `--follow` streams sanitized journal events while the mission runs.
- `idu-pi poda mission watch --dir <missionDir>` tails an existing mission and prints the operator report when it finishes.
- The operator does not manage Docker/Pi/broker processes manually.

No full visual observer UI is built here; that remains the first real mission.

## 6. Commands

```bash
# Prepare the first mission plan (no execution)
idu-pi poda mission prepare --source <repo> --approved-revision <sha> --output <dir>

# Prove the sanitized workspace and dependency mount build
idu-pi poda mission preflight --workspace "<dir>/workspace" --dependencies "<repo>/node_modules"

# Prepare the synthetic minimal LIVE contract + inactive activation template
idu-pi poda mission prepare-live --approved-revision <sha> --output <dir>

# Open the cockpit
idu-pi poda cockpit

# Submit only after explicit activation/authorization
idu-pi poda mission run --mission <file> --authorize <ref> --operator <id> --follow
```

## 7. Remaining blockers before first real connection

1. Operator-approved activation artifact with real RunId, account label, fresh CommandCode quota and broker-only credential.
2. Approved revision/hash after committing the corrected first-mission contract and protected acceptance script.
3. First real provider stream/usage/identity observation (unknown until executed; `service_window_unpinned`).
4. Separate LIVE budget/policy activation; P07.5 budget remains inactive.
5. Independent activation review.

Not activated: real provider calls, P07-A LIVE, autonomy/self-repair, real Engram store mounts, full UI implementation.

## 8. Evidence

- B1–B6 closure and safe authorization procedure: `docs/poda/p07-5-b1-b6-closure.md`
- `src/poda/p07-5-live-readiness.ts`, `src/poda/p07-5-first-mission.ts`, `src/poda/p07-5-workspace-preflight.ts`, `src/poda/verifier/p07-5-observer-acceptance.cjs`
- tests: `test/poda-p07-5-live-readiness.test.ts`, `test/poda-p07-5-broker.test.ts` (real-mode refusal), `test/poda-p07-5-mission.test.ts` (existing fake operational path)
- `mission prepare` writes the plan + inactive executable contract; `mission prepare-live` writes the minimal LIVE contract + activation template; `mission preflight` writes build evidence.
