/**
 * One real turn to a harness with a model, to learn whether the pair works.
 *
 * The ping uses the exact argv a read-only worker would get for that harness
 * and model, and the worker environment, so a pass means delegation would
 * reach the model. It sends the same minimal prompt as the local CLI check,
 * but to a real model. Results go to harness-ping-cache.
 *
 * Pings only run when asked: `idu-pi fleet ping` and `fleet test-model`.
 */
import { spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { redactErrorDetail } from "./arbitration.js";
import { buildWorkerArgs, unwrapCmdExecutable } from "./cmdline.js";
import { loadIduConfig } from "./config.js";
import { formatProfileFieldsForHarness, parseModelSpec } from "./fleets.js";
import { readPingEvidence, recordPingResult } from "./harness-ping-cache.js";
import { killProcessTree } from "./process-utils.js";
import { redactSecretsInText } from "./security-scan.js";
import { canonicalHarnessName } from "./session-policy.js";
import { extractSummaryOutcome } from "./summary.js";
import type { IduConfig, IduProfile, StructuredErrorClass } from "./types.js";

export const PING_TIMEOUT_MS = 45_000;
const MAX_CAPTURE_BYTES = 256 * 1024;
const MAX_REASON_CHARS = 200;
const CANARY_MINIMAL_PROMPT = "Reply with OK";

export interface PingProbeCall {
	command: string;
	args: string[];
	env: NodeJS.ProcessEnv;
	cwd: string;
	timeoutMs: number;
}

export interface PingProbeOutput {
	exitCode: number | null;
	stdout: string;
	stderr?: string;
	error?: string;
	timedOut?: boolean;
}

export type PingProbeFn = (call: PingProbeCall) => Promise<PingProbeOutput>;

export interface PingDeps {
	probe?: PingProbeFn;
	config?: IduConfig;
	iduHome?: string;
	homeDir?: string;
	now?: () => number;
}

export interface PingRequest {
	harness: string;
	modelInput: string;
	/** Ignore a fresh cache entry and spend a real call. */
	refresh?: boolean;
}

export interface PingResult {
	harness: string;
	model: string;
	ok: boolean;
	reason?: string;
	errorClass?: StructuredErrorClass;
	checkedAt: string;
	durationMs: number;
	/** True when the answer came from the cache and nothing was spawned. */
	cached: boolean;
}

/** The worker env of a minimal probe: a worker that cannot delegate or write memory. */
function pingEnv(): NodeJS.ProcessEnv {
	return {
		...process.env,
		IDU_WORKER: "true",
		IDU_ALLOW_DELEGATION: "false",
		IDU_NO_RULES: "1",
		IDU_WORKER_ENGRAM_WRITE: "false",
		ENGRAM_READ_ONLY: "1",
	};
}

const spawnProbe: PingProbeFn = (call) =>
	new Promise((resolve) => {
		let stdout = "";
		let stderr = "";
		let done = false;
		const finish = (out: PingProbeOutput) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			resolve(out);
		};
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(call.command, call.args, {
				cwd: call.cwd,
				env: call.env,
				stdio: ["ignore", "pipe", "pipe"],
				shell: false,
				windowsHide: true,
				// On POSIX the child gets its own process group, so the timeout kill
				// (kill(-pid)) also reaches the harness's own children.
				detached: process.platform !== "win32",
			});
		} catch (err) {
			resolve({ exitCode: null, stdout: "", error: err instanceof Error ? err.message : String(err) });
			return;
		}
		const timer = setTimeout(() => {
			if (child.pid) killProcessTree(child.pid, "harness ping timeout");
			finish({ exitCode: null, stdout, stderr, timedOut: true, error: `ping timed out after ${Math.round(call.timeoutMs / 1000)}s` });
		}, call.timeoutMs);
		child.stdout?.on("data", (chunk: Buffer) => {
			if (stdout.length < MAX_CAPTURE_BYTES) stdout += chunk.toString("utf8");
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			if (stderr.length < MAX_CAPTURE_BYTES) stderr += chunk.toString("utf8");
		});
		child.on("error", (err) => finish({ exitCode: null, stdout, stderr, error: err.message }));
		child.on("close", (code) => finish({ exitCode: code, stdout, stderr }));
	});

const ERROR_LINE_RE =
	/error|no api key|not found|unknown|unavailable|invalid|denied|unauthori[sz]ed|forbidden|expired|failed|cannot|quota|credits|\b(?:40[0-9]|429|5\d\d)\b/i;

/**
 * The line that explains the failure. CLIs print banners and doc links after
 * the error (pi ends with paths to its docs), so the last line that reads like
 * an error wins, and the plain last line is only the fallback.
 */
function errorLine(text: string | undefined): string | undefined {
	const lines = (text ?? "")
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	return lines.filter((l) => ERROR_LINE_RE.test(l)).at(-1) ?? lines.at(-1);
}

/** `x-api-key: v`, `token=v`, `"apiKey": "v"`: a labeled value is a secret whatever its length. */
const LABELED_SECRET_RE =
	/\b(x-api-key|api[\s_-]?key|access[_-]?token|token|secret|password|authorization)("?\s*[:=]\s*"?)([^\s"',;&]{3,})/gi;
/** `invalid api key abc123`: an unlabeled value right after the label, only when it looks like a key (has a digit). */
const LOOSE_SECRET_RE = /\b(api[\s_-]?key|token|secret)(\s+)((?=\S*\d)[A-Za-z0-9._~+/-]{6,})/gi;
/** `?key=v` and friends in a URL. */
const QUERY_SECRET_RE = /([?&](?:key|api[_-]?key|token|access_token|secret)=)[^&\s"']+/gi;

/**
 * Short, single-line and with anything credential-shaped removed. The shared
 * redactors only match well-known key formats at full length, and an auth
 * error may echo a short, truncated or custom one, so labeled and URL secrets
 * are removed here too, before the reason reaches the cache or the screen.
 */
function cleanReason(text: string): string {
	const scrubbed = redactSecretsInText(text)
		.replace(QUERY_SECRET_RE, "$1[REDACTED]")
		.replace(LABELED_SECRET_RE, (_m, label: string, sep: string) => `${label}${sep}[REDACTED]`)
		.replace(LOOSE_SECRET_RE, (_m, label: string, sep: string) => `${label}${sep}[REDACTED]`);
	return redactErrorDetail(scrubbed, MAX_REASON_CHARS);
}

export async function pingHarnessModel(request: PingRequest, deps: PingDeps = {}): Promise<PingResult> {
	const spec = parseModelSpec(request.modelInput);
	const harness = canonicalHarnessName(request.harness.trim().toLowerCase());
	const model = spec.provider ? `${spec.provider}/${spec.modelId}` : spec.modelId;
	const now = deps.now ?? Date.now;
	const cacheOpts = { iduHome: deps.iduHome };

	if (!request.refresh) {
		const hit = readPingEvidence(harness, spec, { ...cacheOpts, now: now() });
		if (hit) return { harness, model, ...hit, cached: true };
	}

	const config = deps.config ?? loadIduConfig();
	const formatted = formatProfileFieldsForHarness(harness, spec, { homeDir: deps.homeDir ?? homedir() });
	const profile: IduProfile = {
		harness: formatted.harness,
		...(formatted.provider ? { provider: formatted.provider } : {}),
		model: formatted.model,
		...(spec.effortSuffix ? { effort: spec.effortSuffix } : {}),
		permissions: "read-only",
		streams: formatted.streams,
	};
	const built = buildWorkerArgs(profile, CANARY_MINIMAL_PROMPT, [], config, { allowEngramWrite: false });
	const exec = unwrapCmdExecutable(built.command, built.args);

	const startedAt = now();
	const out = await (deps.probe ?? spawnProbe)({
		command: exec.command,
		args: exec.args,
		env: pingEnv(),
		cwd: tmpdir(),
		timeoutMs: PING_TIMEOUT_MS,
	});
	const durationMs = Math.max(0, now() - startedAt);

	const outcome = extractSummaryOutcome(out.stdout || "", harness, { task: CANARY_MINIMAL_PROMPT });
	const ok = out.exitCode === 0 && !out.error && !outcome.protocolError && !outcome.anomalyCode && !outcome.emptyOutput;
	const rawReason = ok
		? undefined
		: (out.error ??
			outcome.protocolError ??
			errorLine(out.stderr) ??
			(outcome.anomalyCode ? `anomaly ${outcome.anomalyCode}` : undefined) ??
			(outcome.emptyOutput ? "empty output" : `exit code ${String(out.exitCode)}`));
	const entry = recordPingResult(
		harness,
		spec,
		{
			ok,
			...(rawReason ? { reason: cleanReason(rawReason) } : {}),
			...(!ok
				? {
						// A timeout or a spawn failure is known for certain; only otherwise
						// does the harness's own output name the class.
						errorClass: out.timedOut
							? "EXECUTION_TIMEOUT"
							: out.error
								? "SPAWN_FAILED"
								: (outcome.errorClass ?? (out.exitCode !== 0 ? "NONZERO_EXIT" : "HARNESS_ERROR_ENVELOPE")),
					}
				: {}),
			durationMs,
		},
		{ ...cacheOpts, now: now() },
	);
	return { harness, model, ...entry, cached: false };
}

/** Pings several harnesses with one model, at most `concurrency` at a time, in input order. */
export async function pingHarnessModels(
	modelInput: string,
	harnesses: string[],
	deps: PingDeps & { refresh?: boolean; concurrency?: number } = {},
): Promise<PingResult[]> {
	const results: PingResult[] = new Array(harnesses.length);
	const limit = Math.max(1, Math.min(deps.concurrency ?? 3, harnesses.length || 1));
	let next = 0;
	const worker = async () => {
		while (next < harnesses.length) {
			const i = next++;
			results[i] = await pingHarnessModel({ harness: harnesses[i], modelInput, refresh: deps.refresh }, deps);
		}
	};
	await Promise.all(Array.from({ length: limit }, worker));
	return results;
}

function formatAge(ms: number): string {
	const min = Math.max(0, Math.round(ms / 60_000));
	if (min < 1) return "recién";
	if (min < 60) return `hace ${min} min`;
	return `hace ${Math.round(min / 60)} h`;
}

/** One line per terminal: result, whether it was a fresh call or the cache, and the reason when it failed. */
export function formatPingResults(results: PingResult[], now: number): string {
	return results
		.map((r) => {
			const verdict = (r.ok ? "funciona" : "no funciona").padEnd(11);
			const source = r.cached
				? `caché, ${formatAge(now - Date.parse(r.checkedAt))}`
				: `ping real, ${(r.durationMs / 1000).toFixed(1)} s`;
			const reason = r.ok || !r.reason ? "" : ` · ${r.reason}`;
			return `${r.harness.padEnd(12)} ${verdict} ${r.model} (${source})${reason}`;
		})
		.join("\n");
}
