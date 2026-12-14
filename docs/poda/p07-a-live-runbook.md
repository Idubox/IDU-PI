# PODA P07-A LIVE — prepared operational runbook (not authorized)

Status: **prepared only; do not run**. Active policy `p07a-policy/v1` is blocked by unknown CommandCode revision; `p07a-policy/v2-proposal` is inactive. LIVE execution requires a reviewed/activated new versioned policy, explicit separate operator authorization and explicit budget activation. No live CLI script is shipped; the prepared operational entry point is `runP07LiveBlock` in `src/poda/p07-live-runner.ts` and must only be invoked by a separately authorized harness after activation.

## 1. Preconditions

- Policy: approved active version (not v1 blocked, not `v2-proposal` inactive), with exact preserved P07.1 budget, mandatory controls, profiles and frozen task/profile order.
- Authorization: explicit `authorizationReference`, new RunId, operator, ISO `authorizedAt`; `budgetActivated: true`.
- Revision observation: non-generative observation. If revision unknown, only the active bounded service-window policy is allowed and it must be recorded as not pinned; never ask the model.
- Provider binding: sanitized account/subscription labels, credential env isolation verified, exact Pi 1.10.0 / CommandCode `provider=commandcode` / endpoint `https://api.commandcode.ai/provider/v1` / alias `deepseek/deepseek-v4.1-flash`, effort null; no fallback.
- External quota control plane directory/account running with fresh snapshots; worker environment free of OpenCode Go development credentials.
- Fresh non-generative catalog correlation before block; no testCommandOverride/simulated transport.

## 2. Operational flow (prepared in `runP07LiveBlock`)

1. Evaluate activation gate; if closed return `blocked_before_execution` before creating workspaces, reading credentials, probing quota or spawning.
2. Build baseline service-identity snapshot from fresh official catalog metadata (`GET /provider/v1/models`); require stable model metadata hash (volatile `created` excluded), provider/endpoint/account/subscription/alias/harness/version/config/effort/announced revision/observed revision/fallback checks.
3. Iterate frozen runs: Task A I0, Task A I1, Task B I1, Task B I0 (two turns each; no concurrency; never reorder).
   - Before each task-run: fresh catalog metadata snapshot + identity comparison against previous snapshot + fresh quota control-plane snapshot + `evaluateP07BlockStart`.
   - Execute through real `RealStockExecutorAdapter` Pi path (no override), isolated workspace/state/home/IDU home/Engram per run, independent session persisted across two turns, independent hidden verifier outside workspace, frozen shadow hook before execution, external verification reconciliation.
   - Turn 1 → runner applies equivalent external fixture modification (`fixtures/forced.json` for A, `fixtures/limits.json` for B) → Turn 2.
   - Record materialized/exposed/consulted/applied/benefit lifecycle for skill per turn; never force skill consultation.
   - After task-run: fresh catalog metadata snapshot, stable identity comparison, response identity metadata stability, quota/budget/accounting checks. Any observable identity/config/revision/fallback change stops block immediately.
4. Failure rule:
   - Functional verified pass/fail is a valid experimental result; no retry, no hiding, no order change. Pair partner may complete only when all control/security/quota/identity/isolation/accounting invariants are clean and next gate allows.
   - `control_failure`, security/quota/identity/isolation/accounting/budget failure stops block; preserve results; require new explicit authorization and new RunId before any subsequent generative execution.
5. Write `live-block-result.json`, `service-identity-snapshots.json`, per-run artifacts. Do not apply shadow proposals or promote active policy.

## 3. Isolation and stopping limits

- Pi capsule is config isolation (`stock_with_residuals`), not OS kernel sandbox; `osKernelSandboxActive: false` is recorded. Existing controls are not weakened.
- Hidden verifier/oracle stays in host module; no oracle values in workspace/prompts.
- Stop on missing freshness, unknown quota, accounting gap, provider/account mismatch, fallback echo, metadata change, budget/reserve breach, or interrupted process.
- Even unchanged before/after observable metadata does not prove absence of a silent unobservable upstream update; service-window experiences cannot be evidence of a specific revision or promote active policies.
- Preserve main, prior artifacts, global configs and subscription separation; no autonomous self-improvement/edit/repair.
