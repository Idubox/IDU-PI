# PODA P07.4 — Inference/execution split and offline fictitious transport

Status: **mechanism identified and demonstrated offline with fictitious transport only**. No real Pi or CommandCode inference was performed; this is **not validation of real Pi behavior**.

## 1. Problem

A `--network none` worker container cannot reach CommandCode. Giving the execution worker general Internet egress or the real provider credential would violate P07.4. Pi needs its existing workspace tools (`read`, `edit`, `write`, `bash`) and HTTP streaming model calls.

## 2. Selected minimal Pi-compatible mechanism

**Execution worker container runs Pi with existing tools unchanged; a separate inference broker container owns provider transport/credential.**

- The execution worker runs Pi/workspace tools against the sanitized workspace and has **no real provider key** and **no general Internet**. It has only an internal-network route to the broker and a short-lived local capability token.
- Pi's base URL/model config points to the local broker endpoint (for example `http://broker:8787/provider/v1`); Pi receives a local capability token, never the real CommandCode key.
- The broker container holds the provider credential (in production via stdin/memory, analogous to `src/lab-runner.ts`) and is the only component with provider-bound egress. For live execution this should reuse the `lab.ts` allowlisted CONNECT proxy pattern for `api.commandcode.ai` only, never general Internet.
- Broker binds each request to execution identity, session identity, model alias and deadline; it enforces cancellation, streaming relay, token accounting and budget attribution. Controller/budget ledger remain authoritative.
- The arbitrary code in the worker can still attempt calls to the broker with its local capability token; this token does not expose the real credential or Internet. The controller/broker must scope the token to the execution/session/deadline and stop/account on cancellation. This is an explicit residual limitation, not hidden.

### Why not reuse the existing lab agent/code split unchanged

The existing `src/lab.ts` pattern (agent container with credential + `code` container reachable through custom `lab` HTTP shell wrapper) is strong for OpenCode/CommandCode CLI prompts, but Pi's existing `read/edit/write/bash` tools target its own container/workspace. Redirecting them through a custom wrapper would require wrapping/replacing Pi tools and changes behavior. The broker mechanism leaves Pi tools semantics intact while removing the real credential/general egress from the worker.

### Reused lab components

- `src/lab.ts`: internal Docker network pattern (`--internal`, isolated gateway), fixed-host proxy allowlist (`PROXY_SCRIPT`), label-based cleanup (`LAB_LABEL`, `removeLab`), offline environment concept.
- `src/lab-runner.ts`: provider credential read in memory/stdin hygiene.
- `src/lab-project.ts`: sanitized workspace copy primitives.
- `src/worker-memory.ts` / `src/engram-readonly-shim.ts`: read-only worker Engram boundary and proposals.
- Existing lab was **not** assumed compliant: it lacks P07.4 read-only rootfs/tmpfs/process-memory-CPU limits and immutable local image pinning, and its CLI-specific exec bridge is not Pi-transparent.

## 3. Platform, session and cache considerations

- **Windows/Linux:** Docker Desktop Linux containers see Linux paths; host workspace/session directories must be explicitly bind-mounted at a fixed container path; line endings/permissions must be normalized when artifacts cross the boundary. Host Windows paths must not leak into worker env/evidence.
- **Session persistence:** Pi native session JSONL must live in a dedicated isolated session directory/volume mounted only into that run/arm worker; new task-runs get separated session dirs; no shared session dir across arms.
- **Cache continuity:** warm cache depends on Pi preserving its native session/history and broker forwarding stable session/request identity. A new session or changed system/tools prompt is expected to be cold. The offline demo only simulates cold/warm cached-token accounting; real Pi cache behavior remains unverified.
- **Deadline/cancellation:** broker streaming must be abortable by controller deadline/operator cancellation; in-flight stream must stop and be accounted as cancelled; worker/container termination must be verified separately (Docker probe covers termination).

## 4. Offline demonstrated route (fictitious transport)

`src/poda/p07-inference-split.ts` implements a local HTTP/SSE fictitious broker and client. `src/poda/p07-docker-transport-probe.ts` runs the same minimal protocol across two real hardened Docker containers on an isolated internal network using the local immutable `node:24` digest and fictitious secrets only.

Observed evidence:

- **In-process fake transport demo:**
  - wrong worker capability token rejected HTTP 401; wrong model rejected HTTP 403;
  - two real SSE streaming requests returned 3 chunks each with identity echo `provider=commandcode`, `model=deepseek/deepseek-v4.1-flash`;
  - usage accounted cold (`input=18`, `cached=0`, `output=3`, `total=21`) and warm (`cached=9`);
  - session cache continuity cold → warm observed;
  - cancellation via AbortController after first chunk stopped stream and broker recorded `status="cancelled"`;
  - broker-only fake provider secret never appeared in any worker result; worker token was never echoed into broker accounting; `providerCredentialUsedByBrokerOnly=true`;
  - `realProviderCalls=0`.
- **Real Docker two-container fake transport probe:**
  - broker and worker containers both from verified local `node:24@sha256:8fa962...`, read-only rootfs, user `1000:1000`, no-network except dedicated `--internal` Docker network with isolated gateway, cap-drop ALL, no-new-privileges, builtin seccomp, no Docker socket, no host-home mount;
  - broker env held the fictitious broker-only secret; worker env held only the fictitious worker capability token and `brokerSecretPresentInEnv=false`;
  - worker reached broker (`READY`, wrong-token 401, wrong-model 403, streaming cold/warm, cancellation) over internal network;
  - worker external network attempts to `1.1.1.1:443`, `8.8.8.8:53`, `host.docker.internal:445` all failed;
  - broker accounting recorded 6 records: route rejection during readiness probe, capability-token rejection, model-mismatch rejection, 2 completed streams with cold/warm cache continuity, 1 cancelled stream with 1 chunk sent;
  - broker-only credential provenance marked on all records;
  - cleanup removed both containers and internal network; no leftovers.

## 5. Blockers / what is NOT validated

- No real CommandCode HTTP/SSE details (retry semantics, rate limits, error schema, provider headers, actual streaming format) validated; needs a separately authorized integration when LIVE is considered.
- No real Pi run or real Pi tool behavior through broker URL/capability token validated; broker URL rewrite and token injection need concrete Pi config wiring and review.
- Broker container real credential handling/allowlisted egress proxy is designed but not executed; current offline broker has no external egress at all.
- Worker capability token replay/abuse by arbitrary code inside the same worker remains possible; controller/broker token scoping, budget/deadline/cancel enforcement must be exercised in the future authorized LIVE path.
- Real Pi session persistence/cache across Windows host and Linux container boundary remains to be validated with real Pi when authorized.

Artifacts: `C:\Users\elmas\poda-runs\p07-4-isolation\artifacts\inference-transport-evidence.json`.
