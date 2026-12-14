# P05.3 - Offline resolution of the two preflight blockers

Date: 2026-12-14. Base: `96dfb8d`. Scope: offline only, `US$0.00` experimental spend, zero experimental workers or quota consumption. No live P05.3 or P06 executed. Prior report: `docs/poda/p05-3.md`.

## A. Live dual-executor binding

- `pi-cockpit-runtime.ts` now registers the existing `CodexRealStockExecutorAdapter` (`isolated_codex_home`, real sandbox/approval defaults, scoped credentials, GPT-6.3-Astra requested effort `medium` / service tier `fast`, observed fields remain `null` unless the provider proves them) alongside the existing Pi `RealStockExecutorAdapter` when the authorized config supplies `executorPlan: ["pi","codex"]` and `liveWorkerConfig.codex`.
- The predefined schedule restricts each turn's candidate list to one harness (Turn 1 Pi, Turn 2 Codex, never predictor-chosen). Turn 3 or an unknown harness fails closed before dispatch. Both paths still use `PodaController`, `buildCrossExecutorHandoffArtifact`, the existing executors, and the existing capsule/quota gates.
- The handoff carries all seven required categories. The deterministic `P053DispatchVerifierAdapter` verifies the synthetic D0 `dispatch.json` oracle outside the workspace after each turn (zero model inference), and workspace snapshots supply honest `changes_made` entries instead of a placeholder.
- The cockpit network preload keeps its narrow policy: only the existing CommandCode billing GET paths remain allowed; the Codex quota host stays blocked (regression test asserts this).

## B. External control-plane quota reader

- `p05-3-control-plane.ts` is the cockpit-facing, credential-free client. It sends private file-IPC requests under the run directory and validates responses strictly: schema, request/run/executor/quota-harness/account binding, allowed provenance source (`external_codex_quota_source` or `external_commandcode_billing_gate`), transport, source ID, timestamp freshness (not older than the request, within max age, no future skew), `stale === false`, `unknownReason === null`, and whitelist sanitization rejecting any unexpected field (including credential-like fields).
- `p05-3-external-quota.ts` is the external control-plane responder. Its default sources reuse `codexQuotaSource.read()` and `createCommandCodeQuotaReaderForP051()` inside the external process only; it serves fresh snapshots, records a sanitized audit trail, and rejects bad requests/stale/unknown/unsanitizable measurements. The cockpit never imports this module and receives no provider credentials through quota measurements.
- Missing responses time out and fail closed; the adapters' existing `quotaReader`/`validateLiveQuotaSnapshot` gates then refuse spawn or mark post-turn attribution uncertain.

## Verification (exact)

- `npm run build`: PASS.
- Focused: `node --test dist/test/poda-p05-3.test.js dist/test/poda-p05-3-rpc.test.js` -> 6/6 pass:
  - D0 oracle rejection cases; Codex candidate contract; deterministic verifier.
  - External control-plane reader/responder: fresh sanitized bound measurement for Pi/CommandCode and Codex/Codex; 4 measurements across the RPC run (2 pre/post per executor); audit has no credential fields.
  - Stale source, stale/old timestamp, wrong account, wrong run, wrong provenance, secret extra field, unknown quota, stale flag, unsanitizable source, and missing responder timeout all rejected.
  - Real Pi v1.10.0 RPC cockpit (generated extension, real process) with scripted worker transports provokes Turn 1 `pi-commandcode-deepseek-v4.1-flash` then Turn 2 `codex-gpt-6.3-astra-isolated`; two independent native sessions; `sessionContinuityOutcome: executor_switch`; all seven handoff categories present/complete with requirement/decision/restriction/change/verification/pending/fact content; both turns `real_stock_executor` with deterministic verifier pass; third turn fails closed; `verifyCockpitZeroGenerativeRequests` true (0 native assistant messages, 0 provider usage events, 0 blocked requests, 0 credential leaks, preload active).
  - Network policy regression: `api.commandcode.ai/v1/billing/credits` still allowed in the generated `live_allow_billing_get` preload; `chatgpt.com/backend-api/wham/usage` still blocked.
- Legacy Pi-only cockpit recovery: `poda-p05-2-cockpit.test.js` + `poda-p05-2-r-recovery.test.js` -> 12/12 pass (old live config without `executorPlan` keeps prior behavior).
- Full isolated suite (`node scripts/run-tests-isolated.mjs`, process-local PowerShell module path fix only): `919` total, `914` pass, `0` fail, `5` skipped.
- Five repository gates: `test:protocol-drift`, `test:tool-handlers`, `test:protocol-params`, `test:protocol-install`, `test:repo-hygiene` -> 5/5 PASS.
- Postflight: PASS across the intended files; `main` untouched (`pnpm-lock.yaml` pre-existing modification preserved); no global config or disabled MCP changed.

## Prepared live preflight (not executed; no grant implied)

1. Obtain fresh operator attestations: Pi `1.10.0` + CommandCode active subscription/exact model/billing gate, Codex `0.177.4` + model availability + plan/no extra credits, fresh 5h/weekly snapshots with the authorized reserves (20% short / 25% weekly), and the verified `isolated_codex_home` probes. Prior snapshots/tariffs are not reusable.
2. Start the external control plane with real sources (`createExternalControlPlaneQuotaResponder` defaults, or injected `codexQuotaSource`/CommandCode readers) bound to the authorized accounts and `experimentRunId`; keep it alive for the cockpit run. Do not enable `testOnlySimulatedTransport` in a live run.
3. Build the live spec with `executorPlan: ["pi","codex"]`, `controlPlaneQuotaDir`, `verifierMode: "p05.3-dispatch-d0"`, the P05.3 budget ceilings (2 workers total; per-turn 400k gross / 80k new / 150s; cumulative 800k/160k/300s; 5/2 pp caps per provider; $0 extra), Codex account/model/effort/serviceTier/capsule/ledger fields, and a fresh `PODA_LIVE_AUTH_TOKEN`.
4. Run both prompts exclusively through one Pi RPC cockpit conversation, capture native sessions and sanitized transcript, run external verification/reconciliation, and keep development vs worker quota accounting separate. Any missing/stale/incompatible quota response must stop before spawning; no retry/fallback/extension.

This document records offline readiness only; P05.3 live execution and P06 remain pending.
