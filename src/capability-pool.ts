/**
 * Lazy capability provider pool with allowlisted environment hygiene,
 * Windows `.cmd` spawn normalization, live TOCTOU definition verification hook,
 * and strict no-auto-retry policy for non-idempotent/write/destructive calls.
 *
 * Design patterns adapted (MIT provenance):
 * - Allowlisted `buildSafeEnv`, Windows `.cmd` resolution, lazy idle-TTL pool:
 *   inspired by KGT24k/mcp-tool-search (MIT), hardened with `secretRefs`
 *   resolution and strict idempotency retry safety.
 */
import type { CapabilityDescriptor, CatalogProviderSpec } from "./capability-catalog.js";

export const SAFE_ENV_KEYS: readonly string[] = [
	"PATH",
	"PATHEXT",
	"HOME",
	"USERPROFILE",
	"TEMP",
	"TMP",
	"APPDATA",
	"LOCALAPPDATA",
	"SystemRoot",
	"COMSPEC",
	"NODE_PATH",
	"NODE_ENV",
	"LANG",
	"LC_ALL",
	"TERM",
	"PROGRAMFILES",
	"PROGRAMFILES(X86)",
	"WINDIR",
];

const WINDOWS_CMD_BINS = new Set(["npx", "npm", "pnpm", "yarn", "bunx"]);

export function resolveSpawnCommand(
	command: string,
	platform: NodeJS.Platform = process.platform,
): string {
	if (platform !== "win32") return command;
	return WINDOWS_CMD_BINS.has(command) ? `${command}.cmd` : command;
}

export type SecretResolver = (secretRef: string) => string | undefined;

/**
 * Builds a minimal child environment using an explicit allowlist of OS keys
 * plus ONLY the symbolic `secretRefs` explicitly declared for this provider.
 * Prevents leaking ambient API keys (`ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`,
 * etc.) from the parent shell to unrelated MCP servers.
 */
export function buildSafeEnv(params: {
	secretRefs?: string[];
	resolveSecret?: SecretResolver;
	baseEnv?: Record<string, string | undefined>;
}): { env: Record<string, string>; missingSecrets: string[] } {
	const source = params.baseEnv ?? process.env;
	const env: Record<string, string> = {};
	for (const key of SAFE_ENV_KEYS) {
		const val = source[key];
		if (typeof val === "string" && val.length > 0) {
			env[key] = val;
		}
	}
	const missingSecrets: string[] = [];
	const resolver = params.resolveSecret ?? ((ref) => source[ref]);
	for (const ref of params.secretRefs ?? []) {
		const resolved = resolver(ref);
		if (typeof resolved === "string" && resolved.length > 0) {
			env[ref] = resolved;
		} else {
			missingSecrets.push(ref);
		}
	}
	return { env, missingSecrets };
}

export interface ProviderConnection {
	providerId: string;
	connectedAt: number;
	lastUsedAt: number;
	invoke(
		capabilityName: string,
		args: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<unknown>;
	fetchLiveDescriptor?(capabilityName: string): Promise<CapabilityDescriptor | null>;
	close(): Promise<void>;
}

export type ProviderConnector = (
	spec: CatalogProviderSpec,
	safeEnv: Record<string, string>,
) => Promise<ProviderConnection>;

export type PreInvokeVerifier = (
	expected: CapabilityDescriptor,
	live: CapabilityDescriptor | null,
) => { allowed: boolean; reason?: string };

export interface PoolInvokeResult {
	ok: boolean;
	status: "executed" | "connect_failed" | "toctou_blocked" | "unknown_outcome" | "error";
	retrySafe: boolean;
	attempts: number;
	payload?: unknown;
	error?: string;
}

const TRANSIENT_ERROR_RE = /\b(EPIPE|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|-32000)\b/i;

export function isTransientTransportError(err: unknown): boolean {
	const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err);
	return TRANSIENT_ERROR_RE.test(msg);
}

/**
 * True ONLY when a capability is explicitly attested read-only AND idempotent.
 * Writes, destructive actions, and `idempotent: "unknown"` MUST NEVER be
 * automatically retried after dispatch when outcome is uncertain.
 */
export function isSafeForPostDispatchRetry(capability: CapabilityDescriptor): boolean {
	return capability.intent === "read" && capability.idempotent === true;
}

export class LazyCapabilityPool {
	private readonly active = new Map<string, ProviderConnection>();
	private readonly maxActiveConnections: number;
	private readonly defaultIdleTimeoutMs: number;
	private readonly maxPreDispatchRetries: number;
	private readonly nowFn: () => number;
	private readonly connector: ProviderConnector;
	private readonly resolveSecret?: SecretResolver;
	private readonly baseEnv?: Record<string, string | undefined>;

	constructor(options: {
		connector: ProviderConnector;
		maxActiveConnections?: number;
		defaultIdleTimeoutMs?: number;
		maxPreDispatchRetries?: number;
		nowFn?: () => number;
		resolveSecret?: SecretResolver;
		baseEnv?: Record<string, string | undefined>;
	}) {
		this.connector = options.connector;
		this.maxActiveConnections = Math.max(1, options.maxActiveConnections ?? 20);
		this.defaultIdleTimeoutMs = Math.max(1_000, options.defaultIdleTimeoutMs ?? 5 * 60_000);
		this.maxPreDispatchRetries = Math.max(1, options.maxPreDispatchRetries ?? 2);
		this.nowFn = options.nowFn ?? (() => Date.now());
		this.resolveSecret = options.resolveSecret;
		this.baseEnv = options.baseEnv;
	}

	public activeProviderIds(): string[] {
		return [...this.active.keys()].sort();
	}

	public async evictIdle(idleOverrides?: Record<string, number>): Promise<string[]> {
		const now = this.nowFn();
		const evicted: string[] = [];
		for (const [providerId, conn] of this.active.entries()) {
			const ttl = idleOverrides?.[providerId] ?? this.defaultIdleTimeoutMs;
			if (now - conn.lastUsedAt >= ttl) {
				this.active.delete(providerId);
				await conn.close().catch(() => {});
				evicted.push(providerId);
			}
		}
		return evicted;
	}

	public async closeAll(): Promise<void> {
		const entries = [...this.active.entries()];
		this.active.clear();
		for (const [, conn] of entries) {
			await conn.close().catch(() => {});
		}
	}

	private async ensureConnected(
		spec: CatalogProviderSpec,
	): Promise<{ conn?: ProviderConnection; attempts: number; error?: string }> {
		const existing = this.active.get(spec.providerId);
		if (existing) {
			existing.lastUsedAt = this.nowFn();
			return { conn: existing, attempts: 0 };
		}

		// Evict least-recently-used connection if pool is full.
		if (this.active.size >= this.maxActiveConnections) {
			let oldestKey: string | null = null;
			let oldestTs = Number.POSITIVE_INFINITY;
			for (const [key, conn] of this.active.entries()) {
				if (conn.lastUsedAt < oldestTs) {
					oldestTs = conn.lastUsedAt;
					oldestKey = key;
				}
			}
			if (oldestKey) {
				const victim = this.active.get(oldestKey);
				this.active.delete(oldestKey);
				await victim?.close().catch(() => {});
			}
		}

		const { env, missingSecrets } = buildSafeEnv({
			secretRefs: spec.secretRefs,
			resolveSecret: this.resolveSecret,
			baseEnv: this.baseEnv,
		});
		if (missingSecrets.length > 0) {
			return {
				attempts: 0,
				error: `Missing declared secretRef(s) for provider "${spec.providerId}": ${missingSecrets.join(", ")}`,
			};
		}

		let lastErr: unknown = null;
		for (let attempt = 1; attempt <= this.maxPreDispatchRetries; attempt++) {
			try {
				const conn = await this.connector(spec, env);
				conn.lastUsedAt = this.nowFn();
				this.active.set(spec.providerId, conn);
				return { conn, attempts: attempt };
			} catch (err) {
				lastErr = err;
				if (!isTransientTransportError(err)) {
					break;
				}
			}
		}
		return {
			attempts: this.maxPreDispatchRetries,
			error: lastErr instanceof Error ? lastErr.message : String(lastErr),
		};
	}

	public async invoke(params: {
		spec: CatalogProviderSpec;
		capability: CapabilityDescriptor;
		args: Record<string, unknown>;
		verifyLive?: PreInvokeVerifier;
		signal?: AbortSignal;
	}): Promise<PoolInvokeResult> {
		const { spec, capability, args, verifyLive, signal } = params;
		const canRetryAfterDispatch = isSafeForPostDispatchRetry(capability);
		const maxExecAttempts = canRetryAfterDispatch ? 2 : 1;

		let execAttempts = 0;
		for (let attempt = 1; attempt <= maxExecAttempts; attempt++) {
			const connected = await this.ensureConnected(spec);
			if (!connected.conn) {
				return {
					ok: false,
					status: "connect_failed",
					// Connection failed BEFORE dispatch: safe for caller to decide whether to retry.
					retrySafe: true,
					attempts: connected.attempts,
					error: connected.error,
				};
			}

			// TOCTOU verification hook before dispatch.
			if (verifyLive) {
				const live = connected.conn.fetchLiveDescriptor
					? await connected.conn.fetchLiveDescriptor(capability.name)
					: null;
				const verdict = verifyLive(capability, live);
				if (!verdict.allowed) {
					return {
						ok: false,
						status: "toctou_blocked",
						retrySafe: false,
						attempts: execAttempts,
						error: verdict.reason ?? "Live capability verification failed (TOCTOU drift).",
					};
				}
			}

			execAttempts += 1;
			try {
				const payload = await connected.conn.invoke(capability.name, args, signal);
				connected.conn.lastUsedAt = this.nowFn();
				return {
					ok: true,
					status: "executed",
					retrySafe: canRetryAfterDispatch,
					attempts: execAttempts,
					payload,
				};
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				const transient = isTransientTransportError(err);
				if (transient) {
					// Drop broken transport connection.
					this.active.delete(spec.providerId);
					await connected.conn.close().catch(() => {});
					if (canRetryAfterDispatch && attempt < maxExecAttempts) {
						continue;
					}
					return {
						ok: false,
						status: "unknown_outcome",
						retrySafe: false,
						attempts: execAttempts,
						error: `Post-dispatch transport failure (${msg}); outcome is unknown and automatic retry is forbidden for non-idempotent/write operations.`,
					};
				}
				return {
					ok: false,
					status: "error",
					retrySafe: canRetryAfterDispatch,
					attempts: execAttempts,
					error: msg,
				};
			}
		}

		return {
			ok: false,
			status: "unknown_outcome",
			retrySafe: false,
			attempts: execAttempts,
			error: "Execution terminated without a confirmed outcome.",
		};
	}
}
