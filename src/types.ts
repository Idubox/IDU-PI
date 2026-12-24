import type { AdmissionDecision } from "./ecosystem/admission.js";

export type HarnessEngine = "claude" | "opencode" | "pi" | "codex" | "kimi" | "qwen" | "antigravity" | "commandcode" | "cmdc" | "gentle-shell" | string;

export type PermissionLevel = "read-only" | "workspace" | string[];

export type ReasoningEffort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** Which models may see a task's data; see `data-tiers.ts`. */
export type DataTier = "critico" | "normal" | "libre";

export interface IduProfile {
	harness: HarnessEngine;
	provider?: string;
	model?: string;
	effort?: ReasoningEffort;
	permissions?: PermissionLevel;
	description?: string;
	timeoutMs?: number;
	idleTimeoutMs?: number;
	hardCapMs?: number;
	startupGraceMs?: number;
	streams?: boolean;
	/** Why the slot takes no work for now. It keeps everything else; removing this brings it back. */
	paused?: string;
}

export interface CliDefinition {
	command: string;
	argsTemplate: string[];
}

export interface OneOrchestratorRule {
	enabled: boolean;
	allowRecursiveDelegation: boolean;
	/**
	 * Whether a config file can turn the guard off. Always false now: both keys
	 * are retired and the guard reads no config. Present so `idu status` can say
	 * "not configurable" instead of printing an ENABLED/DISABLED that a stale
	 * config file could contradict. Optional so older mock configs still compile.
	 */
	configurable?: boolean;
}

export interface TypeSafeConfig {
	apiKey?: string;
	endpoint?: string;
}

/** Exact model route whose data policy the owner verified with a source and date. */
export interface VerifiedModelRoute {
	/** Full normalized route, e.g. `provider/model`; never a wildcard. */
	route: string;
	policy: "paid" | "free-private";
	/** Where the owner verified the terms (URL or explicit attestation). */
	source: string;
	/** ISO date of the verification; stale evidence must be re-checked. */
	verifiedAt: string;
}

export interface IduConfig {
	version: string;
	oneOrchestratorRule: OneOrchestratorRule;
	clis: Record<string, CliDefinition>;
	defaultTimeoutMs: number;
	maxConcurrentWorkers: number;
	typesafe?: TypeSafeConfig;
	typesafeApiKey?: string;
	/** Owner-verified data policies for custom gateways absent from public catalogs. */
	verifiedModelRoutes?: VerifiedModelRoute[];
}

export interface ProfilesConfig {
	profiles: Record<string, IduProfile>;
	/**
	 * When true, the user file at ~/.idu/profiles.json is the complete profile set
	 * and DEFAULT_PROFILES are not merged in. Lets a curated fleet stay exactly as
	 * written instead of being padded with built-in profiles.
	 */
	replaceDefaults?: boolean;
	/** Optional human-friendly name for named fleet files under ~/.idu/fleets/. */
	name?: string;
	/** Optional description explaining what project or orchestrator style this fleet targets. */
	description?: string;
	/** Data tier this fleet serves. Unset: the fleet takes no part in tier selection. */
	tier?: DataTier;
	/** ISO timestamp of the last modification to this fleet. */
	updatedAt?: string;
	/** Set when the file could not be read: why. Its slots are then the default ones, not the user's. Never written to disk. */
	damaged?: string;
}

export interface FleetRegistry {
	/** Name of the globally active fleet ("default" or a slug under ~/.idu/fleets/). */
	activeFleet?: string;
	/** Optional mapping from normalized workspace directory path to fleet name. */
	projectBindings?: Record<string, string>;
}

export interface FleetSummary {
	name: string;
	path: string;
	isActive: boolean;
	isDefault: boolean;
	agentCount: number;
	replaceDefaults: boolean;
	description?: string;
	tier?: DataTier;
	updatedAt?: string;
}

export interface ResolveProfilesOptions {
	fleet?: string;
	workingDir?: string;
}

export type RunStatus = "pending" | "running" | "completed" | "failed" | "timeout";

export interface DelegateRequest {
	task: string;
	profile: string;
	/** Optional named fleet profile ("default" or ~/.idu/fleets/<name>.json). */
	fleet?: string;
	/**
	 * True when the caller explicitly named the profile. When resuming a
	 * session with this false, the session's own profile is inherited
	 * instead of a global default, so a session can never be resumed
	 * blind under a different harness.
	 */
	profileExplicit?: boolean;
	/**
	 * Bypass the harness-affinity guard: allows resuming a session with a
	 * profile whose harness differs from the one that created it. Off by
	 * default because a cross-harness resume silently discards the native
	 * session id and corrupts the turn count.
	 */
	force?: boolean;
	workingDir?: string;
	parentOrchestrator?: string;
	timeoutMs?: number;
	contextFiles?: string[];
	verbose?: boolean;
	sessionId?: string;
	parentSessionId?: string;
	fork?: boolean;
	/** Opt-in escape hatch allowing a delegated worker to write to Engram (default: false / read-only). */
	allowEngramWrite?: boolean;
	/** Bypass ~/.idu/remediations.json (kill-switch; records activeRuleSetHash: null). */
	noRules?: boolean;
	/** Public repo to run in the isolated lab, or "." to attack a copy of this project there. The worker sees nothing else. */
	repo?: string;
	/** Extra Debian packages for the lab, comma-separated. */
	tools?: string;
	/** Opt-in stock worker capsule (S0: zero unrequested MCPs, no global skills/plugins/extensions). */
	stock?: boolean;
	/** Selective MCP server allowlist for S1 stock capsule mode (`idu-pi` is always stripped). */
	allowedMcps?: string[];
	/**
	 * Servers that are not the user's, such as PODA's armario, added to a stock capsule. `tools` stay usable by a
	 * read-only Pi worker, whose tools are otherwise an allowlist.
	 */
	extraMcps?: Record<string, { command: string; args: string[]; tools?: string[]; preapproved?: boolean }>;
	/**
	 * When idu-pi moves the run to another CLI that lacks some of `allowedMcps`, start it without them instead of
	 * refusing. The result's `capsule.resolvedMcps` says what it got.
	 */
	optionalMcps?: boolean;
}

export type CapsuleIsolationLevel =
	| "certified"
	| "stock_with_residuals"
	| "partial"
	| "unsupported";
export type CapsuleMode = "stock" | "stock+mcp";

export interface WorkerCapsuleManifest {
	mode: CapsuleMode;
	harness: string;
	requestedMcps: string[];
	deniedMcps: string[];
	resolvedMcps: string[];
	missingMcps: string[];
	isolation: CapsuleIsolationLevel;
	residuals: string[];
	configHash: string;
}

export interface MemoryCandidateProvenance {
	runId: string;
	profile: string;
	harness: string;
	model?: string;
	workingDir?: string;
	capturedAt: string;
	trustLevel: "untrusted_worker_candidate";
}

export interface MemoryCandidate {
	title: string;
	type: string;
	content: string;
	topic_key?: string;
	provenance?: MemoryCandidateProvenance;
}

/**
 * Token counts a harness reported for one delegation.
 *
 * `null` on a field means the harness did not report it, which is NOT the same
 * as zero. A missing field must never be summed as 0, or the total silently
 * under-reports and nobody can tell "free" apart from "unknown".
 */
export interface TokenUsage {
	inputTokens: number | null;
	outputTokens: number | null;
	/** Reasoning tokens, when the harness separates them from output. */
	reasoningTokens: number | null;
	cacheReadTokens: number | null;
	cacheWriteTokens: number | null;
	/** Harness-reported total, when present. Recomputed only as a last resort. */
	totalTokens: number | null;
}

/**
 * What a harness actually reported, normalised across its own conventions.
 *
 * `harness` is the provenance: it tells the reader which CLI produced these
 * numbers and therefore which conventions to trust. `reportedCostUsd` stays
 * null unless a real price was known; a subscription plan has no per-token
 * price, and inventing one is how a cost figure turns into a lie.
 */
export type ReasoningAccountingMode =
	| "inclusive_in_output"
	| "additive_disjoint"
	| "unknown";

export interface UsageReport {
	harness: string;
	tokens: TokenUsage;
	/**
	 * Accounting relationship between `tokens.reasoningTokens` and `tokens.outputTokens`
	 * inferred from stream structure / provider totals (when `reasoningTokens > 0`).
	 */
	reasoningAccountingMode?: ReasoningAccountingMode;
	/**
	 * Dollar cost from the harness itself, or null when unknown. Never zero as
	 * a stand-in for "not reported".
	 */
	reportedCostUsd: number | null;
	/** True when at least one token field was read from a harness payload. */
	captured: boolean;
	/** True when some field is missing because that harness never emits it. */
	incomplete: boolean;
}

export type ProtocolAnomalyCode =
	| "HARNESS_ERROR_ENVELOPE"
	| "MALFORMED_TOOL_CALL_TEXT"
	| "EMPTY_TERMINAL_RESULT";

export type StructuredErrorClass =
	| "QUOTA_EXHAUSTED"
	| "AUTH_EXPIRED"
	| "MODEL_NOT_IN_PLAN"
	| "PROVIDER_UNAVAILABLE"
	| "HARNESS_ERROR_ENVELOPE"
	| "MALFORMED_TOOL_CALL_TEXT"
	| "EMPTY_TERMINAL_RESULT"
	| "HARD_CAP_TIMEOUT"
	| "IDLE_TIMEOUT"
	| "EXECUTION_TIMEOUT"
	| "HOST_WINDOWS_FS_OR_DEFENDER"
	| "SPAWN_BINARY_NOT_FOUND"
	| "SPAWN_FAILED"
	| "NONZERO_EXIT";

export type FailureOrigin =
	| "cli_protocol"
	| "provider_or_account"
	| "timeout"
	| "host_os"
	| "worker_exit"
	| "unknown";

export interface CliBinaryFingerprint {
	cliVersion?: string;
	cliBinaryPath?: string;
	cliBinarySha256?: string;
}

export interface DelegateResult {
	runId: string;
	sessionId: string;
	parentSessionId?: string;
	isResumed?: boolean;
	fleet?: string;
	/** Data tier the run executes under, and why; unset when no fleet declares a tier. */
	tier?: DataTier;
	tierReason?: string;
	/** Set when the requested slot could not work and another took the run: from, to and why. */
	fallback?: string;
	/** Set when the model lacks the slot's effort and another one was used. */
	effortNote?: string;
	/** Public repo a lab run examined, and the warning its text must be read with. */
	repo?: string;
	notice?: string;
	profile: string;
	harness: string;
	model?: string;
	status: RunStatus;
	exitCode: number | null;
	stdout?: string;
	stderr?: string;
	summary: string;
	startedAt: string;
	completedAt?: string;
	durationMs?: number;
	logPath: string;
	error?: string;
	partial?: boolean;
	resumeHint?: string;
	lastActivityAt?: string;
	bytesEmitted?: number;
	instruction?: string;
	/** True when a bounded wait slice expired while the worker is still active. */
	stillRunning?: boolean;
	/** True when waitForCompletion returned at its timeout slice rather than on terminal exit. */
	waitTimedOut?: boolean;
	/** Liveness health classification observed when returning status/wait snapshot. */
	health?: RunRecord["health"];
	/** Structured protocol anomaly detected even when the subprocess exited 0. */
	anomalyCode?: ProtocolAnomalyCode;
	/** Why the run failed or was cut, as the runner classified it. */
	errorClass?: StructuredErrorClass;
	failureOrigin?: FailureOrigin;
	/** Structured Engram memory proposals returned by a read-only-memory worker for orchestrator review. */
	memoryCandidates?: MemoryCandidate[];
	usage?: UsageReport;
	/** Sampled child RSS footprint when the runner observed it. */
	resourceFootprint?: ResourceFootprint;
	/** Advisory machine-admission decision attached at delegate time, when available. */
	admission?: AdmissionDecision;
	/** Verified stock capsule manifest when the run launched under `--stock` / `allowed_mcps`. */
	capsule?: WorkerCapsuleManifest;
}

/**
 * Best-effort child memory footprint sampled by the runner watchdog.
 * `samples` is the number of successful RSS readings.
 */
export interface ResourceFootprint {
	peakRssBytes: number;
	avgRssBytes: number;
	samples: number;
}

export interface RunRecord {
	runId: string;
	sessionId: string;
	parentSessionId?: string;
	isResumed?: boolean;
	request: DelegateRequest;
	/** Data tier the run executes under, and why; unset when no fleet declares a tier. */
	tier?: DataTier;
	tierReason?: string;
	/** Set when the requested slot could not work and another took the run: from, to and why. */
	fallback?: string;
	/** Set when the model lacks the slot's effort and another one was used. */
	effortNote?: string;
	/** Warning a lab run's text must be read with. */
	notice?: string;
	profile: IduProfile;
	command: string;
	args: string[];
	pid?: number;
	runnerPid?: number;
	/** When the system created each of those processes, as `startText` of process-start.ts writes it: a date, or boot and ticks on Linux. Runs recorded before this existed, or whose runner could not ask, lack it. */
	pidStartedAt?: string;
	runnerPidStartedAt?: string;
	status: RunStatus;
	exitCode: number | null;
	startedAt: string;
	completedAt?: string;
	elapsedMs?: number;
	logPath: string;
	resultSummary?: string;
	/** The CLI ended well but the worker left no finished answer; `resultSummary` says why. */
	incomplete?: boolean;
	error?: string;
	/** Structured protocol anomaly detected during runner finalization or status recovery. */
	anomalyCode?: ProtocolAnomalyCode;
	/** Closed runner/parser-computed failure enum (never substring-mined from untrusted worker text). */
	errorClass?: StructuredErrorClass;
	/** High-level origin separating CLI protocol, provider/account, timeout, host OS, and generic exits. */
	failureOrigin?: FailureOrigin;
	/** CLI version string captured per run (mtime/size-cached). */
	cliVersion?: string;
	/** SHA-256 of the resolved CLI executable captured per run (detects silent auto-updates). */
	cliBinarySha256?: string;
	/** Actual model string reported inside the CLI structured output stream, if emitted. */
	reportedModel?: string;
	/** Short SHA-256 of normalized request.task so bad briefs can be distinguished from bad CLIs. */
	briefHash?: string;
	/** Active remediation/rule set hash applied to this run ("none" if none active, null when --no-rules is set). */
	activeRuleSetHash?: string | null;
	/** IDs of active remediations matched during dispatch. */
	matchedRuleIds?: string[];
	lastActivityAt?: string;
	bytesEmitted?: number;
	secondsSinceLastActivity?: number;
	health?: "pending" | "healthy" | "completed" | "interrupted";
	/**
	 * Persisted so the numbers survive a reread of the session. Without this,
	 * usage is only ever visible in the first response and disappears on every
	 * later `getResult` or `getStatus`.
	 */
	usage?: UsageReport;
	/** Sampled child RSS footprint captured by the runner watchdog in `finalize()`. */
	resourceFootprint?: ResourceFootprint;
	/** Advisory machine-admission decision attached when the delegate started. */
	admission?: AdmissionDecision;
	/** Verified stock capsule manifest when the run launched under `--stock` / `allowed_mcps`. */
	capsule?: WorkerCapsuleManifest;
}

export interface RunnerSpec {
	runId: string;
	sessionId: string;
	parentSessionId?: string;
	harness: string;
	command: string;
	args: string[];
	workingDir: string;
	env: Record<string, string>;
	logPath: string;
	sessionPath: string;
	pidPath: string;
	runnerPidPath?: string;
	specPath?: string;
	lockPath?: string;
	/** Token of the session lock this run owns; release happens only when it matches. */
	lockToken?: string;
	startedAt?: string;
	timeoutMs?: number;
	idleTimeoutMs?: number;
	hardCapMs?: number;
	startupGraceMs?: number;
	streams?: boolean;
	verbose?: boolean;
	noRules?: boolean;
	/** Isolated lab run: the runner removes its containers on every exit. */
	lab?: boolean;
	/** Ephemeral stock capsule directory under `<iduHome>/runtime/capsules/` cleaned up on exit. */
	capsuleDir?: string;
	/** The process that follows the run and stops it. Once it is gone the run ends too. Without it, the run outlives who started it. */
	ownerPid?: number;
}

export interface SessionTreeEntry {
	sessionId: string;
	parentSessionId?: string;
	nativeSessionId?: string;
	profile: string;
	harness: string;
	workingDir: string;
	createdAt: string;
	lastActiveAt: string;
	turnCount: number;
	runs: string[];
	/** Highest data tier any run of this session had; a resume never goes below it. */
	tier?: DataTier;
	/** The session lived in lab containers that no longer exist, so it cannot be resumed. */
	lab?: boolean;
}

export interface CapabilitiesResult {
	installedClis: Array<{
		name: string;
		command: string;
		available: boolean;
	}>;
	/** Active fleet name resolved for this call ("default" or ~/.idu/fleets/<name>.json). */
	activeFleet?: string;
	/** Source that selected activeFleet ("explicit", "env", "project-local", "project-binding", "active", "default"). */
	fleetSource?: string;
	/** All available fleet profile names on this machine. */
	availableFleets?: string[];
	profiles: Record<string, IduProfile>;
	oneOrchestratorRule: OneOrchestratorRule;
	/**
	 * Quota for the accounts behind the installed CLIs, read on demand.
	 *
	 * Probing is a deliberate act, never a side effect of delegating: two of
	 * the sources cost a model call to answer, so `getCapabilities()` fills this
	 * only when asked, and `delegate()` never triggers it.
	 */
	quota?: QuotaSnapshot[];
}

/**
 * One time window on a meter, always in REMAINING.
 *
 * Direction is fixed once and never varies. Claude reports "9% used" and agy
 * reports "98% remaining" for the same account state, and a reader that has to
 * know which CLI produced a number is one refactor away from shipping a number
 * that is backwards.
 */
export interface QuotaWindow {
	/** 0-100 remaining. Null when the source did not report it. */
	remainingPercent: number | null;
	/** When the window resets, ISO 8601. Null when unreported or unparseable. */
	resetsAt: string | null;
	/**
	 * Seconds until the reset, measured at `capturedAt`. Carried alongside the
	 * absolute time so a consumer cannot recompute it later against a clock that
	 * has moved, and so human output can say "in 4h 31m" without a date library.
	 */
	resetsInSeconds: number | null;
	/** Length of the window in seconds, when the source names it. */
	windowSeconds: number | null;
}

/** Per-model availability inside a meter, when a source reports it. */
export interface QuotaModelAvailability {
	available: boolean | null;
	note: string | null;
}

/**
 * A separate pool the account draws from.
 *
 * This is distinct from a window, and the distinction is load-bearing. One
 * account can have several pools: antigravity reports "Gemini Models" and
 * "Claude and GPT models" as separate meters inside a single binary, and both
 * have a 5h window. Flattening them into keys like "Gemini Models:5h" would
 * make `windows["5h"]` undefined for that harness, and would bury the axis a
 * caller actually needs to reason about.
 */
export interface QuotaMeter {
	/** Stable id within the snapshot, e.g. "gemini-models". */
	id: string;
	/** The source's own spelling, for display. */
	label: string;
	/** Windows keyed by a stable label ("5h", "week"), never by index. */
	windows: Record<string, QuotaWindow>;
	/**
	 * Availability per model inside this meter. Only codex answers with this
	 * today, and it is the one place that knows whether a specific model is
	 * usable right now, which is more actionable than a percentage.
	 */
	models?: Record<string, QuotaModelAvailability>;
}

/**
 * What one CLI reports about its own account, as observed at one moment.
 *
 * `unknownReason` exists so that "this CLI cannot tell us" is a value the
 * caller can read and pass along. Every configured CLI produces a snapshot,
 * including the ones with no probe, so absence is never ambiguous: a snapshot
 * with no numbers and no stated reason is the failure mode this type exists to
 * prevent.
 */
export interface QuotaSnapshot {
	/** Stable id of the source, e.g. "codex". */
	source: string;
	/** The CLI whose credentials and endpoint were used. */
	harness: string;
	/**
	 * Which meter this is. A subscriber plan and a metered API account are the
	 * same vendor with different counters, so they must never share a bucket.
	 * Null when the source does not say which one it is.
	 */
	billingModel: "plan" | "api" | "subscription" | null;
	/** Plan name when the source names one, e.g. "plus". */
	plan: string | null;
	meters: Record<string, QuotaMeter>;
	/** When this observation was made. Never a file mtime, never the reset time. */
	capturedAt: string;
	/** True when this came from cache rather than a live call. */
	stale: boolean;
	/** Why there are no numbers, when there are none. */
	unknownReason: string | null;
}
