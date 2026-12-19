# P06-CLAUDE.2 — C2/C4/C5 bounded investigation report

Status: offline investigation and non-generative checks only. **P06-CLAUDE-LIVE remains BLOCKED.** Active policy remains `p06-claude-policy/v2`; `p06-claude-policy/v3-proposal` is a proposal pending review and changes nothing automatically. No Claude inference, installs, global configuration changes or historical artifact edits were performed.

## C2 — Identity and authentication

- Official docs use `claude-opus-5-5` as the full model name and configure effort separately (`--effort high`); `opus` alias resolves Opus 5.5 on Anthropic API. Installed `claude` version observed: `2.1.341` (>= 2.1.280 required for Opus 5.5; >= 2.1.314 for effort error fix).
- `buildWorkerArgs` launch contract offline test with `claude-opus-5-5` + `--effort high` passes: exact flags, `stream-json`, strict MCP config, no `--fallback-model`, no `--dangerously-skip-permissions`. The CLI was not invoked with a prompt.
- `claude auth status` (non-generative JSON, exit 0) sanitized: `loggedIn=true`, `authMethod=claude.ai`, `apiProvider=firstParty`, `subscriptionType=pro`, `planTier=pro`, `accountLabel=claude-2df5a91e04f9`, `loginExpiresAt=2026-12-26T00:14:29.825Z`, config directory present. No raw email/org/path/token fields stored. Attestation checks passed.
- Local settings summary (not modified): no `apiKeyHelper`, no `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN` env in settings, no `fallbackModel`, no `switchModelsOnFlag` override (default unset), statusLine configured globally by operator. Environment has no Anthropic API key/auth token/base URL overrides.
- Requested vs recognized vs served: requested model/effort is documented and build-verified; runtime recognition and effective serving remain unverified without a live request. Served identity must be read from `result.modelUsage` (`modelKey`, `canonicalModel`, `provider`) during live preflight/turns; parser extension added offline and tested with synthetic `ModelUsage`.
- Automatic fallback: docs state Opus 5.5 may re-run safety-flagged cybersecurity/biology requests on Opus 4.8/Opus 5. Proposal v3 requires per-run settings `switchModelsOnFlag=false` (non-interactive flagged requests refuse instead of switching), no `fallbackModel` chain and no `--fallback-model`, plus exact `modelUsage` match. `thinkingTokens` from `modelUsage` is already included in `outputTokens` and never added again.
- Usage conditions: Consumer Terms apply to Pro/Max/Ultra; advertised limits assume ordinary individual Claude Code/Agent SDK usage; OAuth is for subscriber native-app use and no third-party login/credential intermediation. Operator must confirm the local single-operator experiment fits the applicable terms.

## C4 — Quotas

- Official statusLine docs: script runs locally without API tokens; `rate_limits.five_hour` and `rate_limits.seven_day` (`used_percentage`, `resets_at`) appear only for claude.ai Pro/Max/Ultra subscribers and **only after the first API response**; windows may be independently absent and are dropped after reset. Updates are event-driven/debounced with optional `refreshInterval` (min 1 s), not a continuous guarantee. Payload includes `session_id`, `model.id`, `effort.level`, and `prompt_cache` after first response, but no account/subscription binding or rate-limit observation timestamp.
- Print/stream-json statusLine support is not documented on the statusLine or headless pages; not verified and not relied upon. Interactive live statusLine execution was not tested because live Claude execution is not authorized.
- Sanitizer/parser added and tested offline: documented sample sanitizes to remaining 76.5%/58.8%, hashes `session_id`, and strips cwd/transcript path/raw session/display name; absent `rate_limits` fails (`rate_limits_absent_before_first_api_response_or_non_subscriber`). External IPC-shaped output is marked `reactive_after_response_observation` with out-of-band binding and `acceptedAsPreventivePreflightSource=false`.
- Official usage panel `https://claude.ai/settings/usage` is a manual authenticated web UI; no programmatic/private endpoint or credential extraction used. An operator-assisted protocol is recorded only as a future proposal requiring separate authorization and version review, with explicit limitations: manual/non-continuous readings, no pre-first-response quota, no guarantee to prevent already-billed requests.
- **C4 remains BLOCKED.** v2 policy not relaxed.

## C5 — Isolation

- Official docs: sandboxed Bash covers shell commands only (not built-in tools/MCP/hooks), is not a security boundary, and is unsupported on native Windows. Whole-process isolation options are sandbox runtime (`@anthropic-ai/sandbox-runtime`/`srt`, Linux/WSL2/macOS, beta research preview), container, VM, or cloud session.
- Read-only inventory: WSL2 installed (default version 2), only `docker-desktop` distro present and Stopped (no general Linux distro); Docker CLI `29.7.2` and Docker Desktop installed but engine pipe unavailable/daemon not running; `srt`/sandbox-runtime not installed; Windows Sandbox not available; IDU-PI capsule is config-level only.
- Selection: no ready whole-process sandbox mechanism with current inventory. `evaluateP06ClaudeSandboxAvailability` chooses `sandbox_runtime_srt_linux_wsl2` or `docker_container` only when available; current result is `mechanismAvailable=false`, `minimalMechanism=null`, `liveEligible=false`.
- Required profile contract (for future authorization, not active): covers Claude process, built-in file tools, MCP servers, hooks and descendants; denies oracle, foreign credentials, other-arm workspace/Engram and host home secrets; write roots limited to run workspace/config/tmp; network default deny + allowlist; non-generative negative probe executed and passed; identical profile for both arms. Bash-only and config-capsule-only are rejected.
- **C5 remains BLOCKED** for live Claude execution. Existing verifier Node-permission confinement and credential/namespace negative checks remain valid but are not a whole-process sandbox.

## Minimal changes

- `src/poda/p06-claude-c2.ts`: sanitized `claude auth status`/settings summary, auth attestation, launch contract, `modelUsage` served-identity evaluator, v3 model proposal constants.
- `src/poda/p06-instrumentation.ts`: Claude result `modelUsage` parsing (served model/provider, thinkingTokens note).
- `src/poda/p06-claude-c4-statusline.ts`: statusLine capability assessment, sanitizer and IPC-shaped reactive observation.
- `src/poda/p06-claude-c5-sandbox.ts`: read-only inventory evaluation, whole-process profile contract and arm-equivalence checker.
- `src/poda/p06-claude-v3-proposal.ts`: versioned non-active proposal preserving v2 policy and budget.
- `scripts/poda-p06-prep/investigate-claude-c2c4c5.mjs`: non-generative investigation runner/artifact generator; `test/poda-p06-claude-c2c4c5.test.ts`: focused tests.

Artifacts: `C:\Users\elmas\poda-runs\p06-claude-c2c4c5\artifacts\` (`REPORT-C2-C4-C5.md`, `claude-c2-auth-sanitized.json`, `claude-c4-statusline-evaluation.json`, `claude-c5-sandbox-inventory.json`, `investigation-summary.json`, `policy-v3-proposal.json`). Historical v2 and v1 artifacts remain unchanged. Verdict: **C2 documented with versioned proposal; C4 and C5 remain blocked; LIVE stays blocked.**
