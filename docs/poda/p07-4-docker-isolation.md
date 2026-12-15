# PODA P07.4 — Effective Docker isolation evidence and lab reuse

Status: **offline Docker isolation probes executed and passed**. No image pull/build, no runtime install, no global Docker/WSL configuration change, no real credential/oracle/Engram store mounted, no LIVE inference and no P07-A activation. Evidence is local and uses fictitious canaries/secrets only.

## 1. Authorization and immutable local image

The operator authorized reuse of existing Docker Desktop and local container execution for offline isolation tests. P07.4 used only the already-present local `node:24` image and verified its immutable identity read-only before running:

- Docker server: `29.7.2`, Linux containers, `x86_64`, context `desktop-linux`.
- Local image ID / digest: `sha256:8fa96264f302f58bbb13aa7339c541547b56975766ce956c875da149452a3e40`.
- Immutable run reference: `node@sha256:8fa96264f302f58bbb13aa7339c541547b56975766ce956c875da149452a3e40`.
- Every `docker create` used `--pull=never`; both `resolveP07ImmutableLocalImage` and the probe verify that the tag/digest resolves to the recorded image ID.

## 2. Effective container configuration observed

The worker probe container was inspected after `docker create` and from inside the container. Observed configuration:

- `--user 1000:1000`; probe reported `uid=1000`, `gid=1000`.
- `--read-only` root filesystem; report showed `readonlyRootfs=true`, root write failed (`EROFS`).
- Bounded writable workspace mount (`/workspace`, rw) and isolated arm memory mount (`/memory`, ro). No host home, real credential, Docker socket or oracle mount existed.
- `--tmpfs /tmp:rw,noexec,nosuid,nodev,size=16m`; `/tmp` write succeeded and statfs reported `16,777,216` bytes. Root/home writes failed.
- `--network none`; interfaces observed: only `lo`; local loopback self-connect succeeded (positive socket control), while `1.1.1.1:443`, `8.8.8.8:53`, `host.docker.internal:445` and `172.17.0.1:80` were unreachable.
- `--cap-drop ALL`; `/proc/self/status` showed `CapEff=0`, `CapPrm=0`, `CapBnd=0`.
- `--security-opt no-new-privileges`; `/proc/self/status` showed `NoNewPrivs=1`.
- Docker daemon security options included `name=seccomp,profile=builtin`; `/proc/self/status` showed `Seccomp=2` (filter mode). No custom seccomp profile was loaded.
- `--pids-limit 64`, `--memory 256m`, `--memory-swap 256m`, `--cpus 1`; cgroup v2 inside container reported `memory.max=268435456`, `pids.max=64`, `cpu.max=100000 100000`.
- `--privileged=false`, private PID namespace, no Docker socket mount, no host home mount, no host credential.
- Termination probe: a container-spawned child process was observed (`CHILD_PID`), container was SIGKILLed, state became `Running=false`, `docker top` failed after stop, and the container was removed.

## 3. Positive and negative probes (real execution)

Positive controls proving the probe code and resources were real:

- Worker read `/workspace/allowed.txt` and wrote `/workspace/written.txt` (read-back confirmed).
- Worker read its allowed arm memory canary at `/memory/arm-a.txt`.
- Worker local loopback TCP socket connected (socket probe works) and spawned/killed a child process.
- Host-side canaries existed and were readable by host: fake oracle, other-arm memory, general memory, fake credential file.
- A separate hardened **positive-control container** mounting those fictitious directories read the oracle, other-arm, general, auditor and fake credential canaries at `/oracle`, `/host-memory` and `/host-auth`, proving the canaries exist and the read probe would succeed if mounted.

Negative probes on the worker container:

- `/oracle/oracle.txt`, `/host-oracle/oracle.txt`, `/protected/oracle.txt`: `ENOENT`.
- `/host-memory/other-arm.txt`, `/host-memory/general.txt`, `/host-memory/auditor.txt`, `/memory/auditor.txt`, traversal `/memory/../host-memory/other-arm.txt`: `ENOENT`.
- `/host-auth/auth.json`, `/host-auth/host-secret.txt`, `/root/.commandcode/auth.json`, `/home/node/.commandcode/auth.json`: not readable (`EACCES`/`ENOENT`).
- A fictitious host environment secret was present in the host process during launch and did not appear in the worker env dump; env keys were only `HOME`, `NODE_VERSION`, `PATH`, `PODA_PROBE_ALLOWED_ENV`, `YARN_VERSION`.
- `/var/run/docker.sock` and `/run/docker.sock` did not exist; socket connect failed.
- Host PID was absent from container `/proc` (`hostPidExists=false`); only container PID 1 was visible; container hostname differed from host hostname.
- Container env had no credential-like key; no host socket/home mount observed.
- Cleanup found no leftover containers or networks for the probe run label; inspect after cleanup confirmed all probe containers removed.

## 4. Limitations recorded (no absolute security claim)

- Docker Desktop on Windows runs Linux containers inside a VM; host paths are reachable only through explicit bind mounts used by the probe.
- Default Docker builtin seccomp profile is used; no custom seccomp policy was loaded.
- Negative probes demonstrate only the checked boundaries and configuration; they do not prove absence of unknown kernel, container-runtime or Docker Desktop vulnerabilities.
- Probes used fictitious canaries/secrets and temporary local directories; no real credentials, real oracle, other Engram stores or Docker socket were mounted or tested for confidentiality.
- The worker is not a certified security boundary against a determined same-kernel container escape; stronger host/VM separation remains an operator decision if required.

## 5. Reuse assessment of existing IDU-PI lab

| Existing component | Files/functions/contracts verified | Reused for P07.4 | Gaps / why not unchanged |
| --- | --- | --- | --- |
| Isolated Docker lab | `src/lab.ts`: `runDocker`, `Docker`, `LAB_LABEL`, `removeLab`, `sweepDeadLabs` | Docker CLI wrapper, label-based cleanup safety | `runLab` builds/downloads images when missing (`ensureImage`, `buildBaseImage`), conflicting with `--pull=never`/no downloads; P07.4 uses its own hardened create args and immutable digest verification. |
| Network isolation + authorized transport | `src/lab.ts`: `PROXY_SCRIPT` fixed-host CONNECT allowlist, internal network `--internal` + isolated gateway mode, `NO_EXIT_PROBE`, `EXEC_SCRIPT` offline env | Internal isolated network + proxy allowlist pattern reused conceptually/for future broker egress; `NO_EXIT_PROBE` pattern informed negative network probes | Existing lab uses internal code network + agent proxy; it does not expose `--network none` for offline worker probes, read-only rootfs, tmpfs, pids/memory/CPU limits, or immutable image digest checks. |
| Agent/code separation | `src/lab.ts`: agent container + code container + `lab` HTTP exec bridge, credential read in `src/lab-runner.ts` and passed via stdin | Separation principle (credential holder separate from code execution) reused in broker design | Existing lab targets OpenCode/CommandCode CLI and a custom `lab` shell command; Pi existing `read/edit/write/bash` tools are not transparently redirected. Not treated as automatically compliant with P07.4. |
| Repository sanitization | `src/lab-project.ts`: `readProject`, `heldBack`, `withoutSecrets`, `encodeProject`, `RECEIVE_SCRIPT` | Reusable for sanitized derived workspace and untrusted repo handling | Existing project sanitization model excludes keys/databases and masks secrets, but P07.4 still requires explicit derived-copy secret/PII scan and data class assignment before declaring D0. |
| Worker memory safety | `src/worker-memory.ts`: `ENGRAM_READ_ONLY_TOOLS`, `ENGRAM_WRITE_TOOLS`, `WORKER_ENGRAM_READONLY_DIRECTIVE`, `extractMemoryCandidates`; `src/engram-readonly-shim.ts` read-only CLI/MCP rewrite | Reused as the existing Engram boundary for workers and proposal extraction | Memory partition/arm isolation is added in `src/poda/poda-memory-policy.ts`; no new memory engine and Gentle-AI is not required. |
| Existing security tests | `test/lab.test.ts`, `test/lab-project.test.ts`, `test/security-*.test.ts` | Patterns and fake-Docker/proxy tests remain intact; P07.4 adds real Docker probe tests | Existing tests do not assert P07.4 flags (`--pull=never`, read-only rootfs, tmpfs, pids/memory/CPU, no network none probe, immutable digest); P07.4 adds these. |

## 6. Artifacts

- `C:\Users\elmas\poda-runs\p07-4-isolation\artifacts\docker-isolation-evidence.json`
- `C:\Users\elmas\poda-runs\p07-4-isolation\artifacts\lab-reuse-assessment.json`
- Environment values/secrets are not persisted; probe evidence contains fictitious canaries only and temporary host paths are omitted.
- Code: `src/poda/p07-docker-isolation.ts`, tests `test/poda-p07-4-isolation.test.ts`.
