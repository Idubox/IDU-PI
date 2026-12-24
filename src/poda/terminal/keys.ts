/**
 * PODA terminal — provider keys registered once.
 *
 * On Windows the key is encrypted with DPAPI for the current user, so a copy of
 * the file is useless in another account or computer. A program that runs as this
 * user can still decrypt it: that is the same trust as any saved login. Elsewhere
 * the file is only readable by its owner.
 *
 * The key leaves this module for the standard input of the mission process and
 * nothing else: never arguments, environment, logs or the worker container.
 */
import { execFile, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getIduHome } from "../../config-defaults.js";

/** Providers whose key a PODA mission can use today. */
export const PODA_KEY_PROVIDERS = Object.freeze([{ id: "commandcode", label: "Command Code" }] as const);
export type PodaKeyProviderId = (typeof PODA_KEY_PROVIDERS)[number]["id"];

type Protection = "dpapi-current-user" | "owner-only-file";

interface StoredKey {
	readonly protection: Protection;
	readonly sealed: string;
	readonly registeredAt: string;
}

interface KeyFile {
	readonly schemaVersion: 1;
	readonly keys: Readonly<Record<string, StoredKey>>;
}

export interface PodaKeySealer {
	readonly protection: Protection;
	seal(plain: string): string;
	open(sealed: string): string;
	/** `open` without blocking, for one that takes long. */
	openLater?(sealed: string): Promise<string>;
}

/** The Windows PowerShell of the system, by its full path: a program of the same name in another folder must not receive the key. */
export const PODA_POWERSHELL_PATH = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
/** Canonical only: what decodes and encodes back to itself, and is not empty. */
const BASE64 = { test: (value: string): boolean => value.length > 0 && Buffer.from(value, "base64").toString("base64") === value };
const looksLikeKey = (value: string): boolean => value.length >= 12 && /^[\x21-\x7e]+$/.test(value);

type DpapiOperation = "Protect" | "Unprotect";
/** A PowerShell that does not answer must not hold whoever waits for a key. */
const DPAPI_DEADLINE_MS = 15_000;

function dpapiCall(operation: DpapiOperation): { readonly args: string[]; readonly env: NodeJS.ProcessEnv } {
	if (!existsSync(PODA_POWERSHELL_PATH)) throw new Error("No encuentro el Windows PowerShell del sistema para cifrar la clave.");
	const script = [
		"$ErrorActionPreference='Stop'",
		"[void][Reflection.Assembly]::LoadWithPartialName('System.Security')",
		"$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())",
		`[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${operation}($bytes,$null,'CurrentUser')))`,
	].join(";");
	// A PowerShell 7 parent leaves a module path that Windows PowerShell cannot use.
	const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "psmodulepath"));
	return { args: ["-NoProfile", "-NonInteractive", "-Command", script], env };
}

function dpapiAnswer(operation: DpapiOperation, ok: boolean, stdout: string): string {
	if (!ok || !BASE64.test(stdout.trim())) {
		throw new Error(operation === "Protect" ? "Windows no pudo cifrar la clave." : "Windows no pudo descifrar la clave: regístrala de nuevo.");
	}
	return stdout.trim();
}

function dpapi(operation: DpapiOperation, base64: string): string {
	const { args, env } = dpapiCall(operation);
	const result = spawnSync(PODA_POWERSHELL_PATH, args, { input: base64, encoding: "utf8", windowsHide: true, env });
	return dpapiAnswer(operation, result.status === 0, result.stdout ?? "");
}

/** The same, without holding the screen while PowerShell starts. */
async function dpapiLater(operation: DpapiOperation, base64: string): Promise<string> {
	const { args, env } = dpapiCall(operation);
	const [ok, stdout] = await new Promise<[boolean, string]>((done) => {
		const child = execFile(PODA_POWERSHELL_PATH, args, { encoding: "utf8", windowsHide: true, env, timeout: DPAPI_DEADLINE_MS }, (err, out) => done([!err, out]));
		child.stdin?.on("error", () => {});
		child.stdin?.end(base64);
	});
	return dpapiAnswer(operation, ok, stdout);
}

export function defaultPodaKeySealer(): PodaKeySealer {
	if (process.platform === "win32") {
		return {
			protection: "dpapi-current-user",
			seal: (plain) => dpapi("Protect", Buffer.from(plain, "utf8").toString("base64")),
			open: (sealed) => Buffer.from(dpapi("Unprotect", sealed), "base64").toString("utf8"),
			openLater: async (sealed) => Buffer.from(await dpapiLater("Unprotect", sealed), "base64").toString("utf8"),
		};
	}
	return {
		protection: "owner-only-file",
		seal: (plain) => Buffer.from(plain, "utf8").toString("base64"),
		open: (sealed) => Buffer.from(sealed, "base64").toString("utf8"),
	};
}

export class PodaKeyStore {
	public readonly filePath: string;
	private readonly sealer: PodaKeySealer;

	public constructor(options: { readonly filePath?: string; readonly sealer?: PodaKeySealer } = {}) {
		this.filePath = options.filePath ?? join(getIduHome(), "poda", "keys.json");
		this.sealer = options.sealer ?? defaultPodaKeySealer();
	}

	private read(): KeyFile {
		if (!existsSync(this.filePath)) return { schemaVersion: 1, keys: {} };
		let parsed: KeyFile | null = null;
		try {
			parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as KeyFile;
		} catch {
			// The error of the parser could quote part of the file.
		}
		const records = parsed?.keys && typeof parsed.keys === "object" && !Array.isArray(parsed.keys) ? Object.values(parsed.keys) : null;
		const valid = (record: unknown): boolean => {
			const entry = record as Partial<StoredKey> | null;
			return (
				!!entry && typeof entry === "object" &&
				(entry.protection === "dpapi-current-user" || entry.protection === "owner-only-file") &&
				typeof entry.sealed === "string" && BASE64.test(entry.sealed) &&
				typeof entry.registeredAt === "string" && Number.isFinite(Date.parse(entry.registeredAt))
			);
		};
		if (parsed?.schemaVersion !== 1 || !records || !records.every(valid)) {
			throw new Error(`El archivo de claves está dañado: ${this.filePath}`);
		}
		// Without DPAPI the file is the only protection.
		if (process.platform !== "win32" && (statSync(this.filePath).mode & 0o077) !== 0) {
			throw new Error(`El archivo de claves lo pueden leer otros usuarios: ${this.filePath}. Cámbiale los permisos (chmod 600).`);
		}
		return parsed as KeyFile;
	}

	private write(file: KeyFile): void {
		mkdirSync(dirname(this.filePath), { recursive: true });
		const temporary = `${this.filePath}.${randomBytes(8).toString("hex")}.tmp`;
		try {
			writeFileSync(temporary, `${JSON.stringify(file, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
			chmodSync(temporary, 0o600);
			renameSync(temporary, this.filePath);
		} finally {
			rmSync(temporary, { force: true });
		}
	}

	/** When each key was registered. Never the key or a part of it. */
	public list(): readonly { readonly provider: PodaKeyProviderId; readonly label: string; readonly registeredAt: string | null }[] {
		const { keys } = this.read();
		return PODA_KEY_PROVIDERS.map(({ id, label }) => ({ provider: id, label, registeredAt: keys[id]?.registeredAt ?? null }));
	}

	public register(provider: PodaKeyProviderId, plain: string): void {
		const key = plain.trim();
		if (!looksLikeKey(key)) {
			throw new Error("Eso no parece una clave: es muy corta o tiene espacios.");
		}
		const file = this.read();
		const stored: StoredKey = {
			protection: this.sealer.protection,
			sealed: this.sealer.seal(key),
			registeredAt: new Date().toISOString(),
		};
		this.write({ schemaVersion: 1, keys: { ...file.keys, [provider]: stored } });
	}

	public remove(provider: PodaKeyProviderId): boolean {
		const file = this.read();
		if (!file.keys[provider]) return false;
		const { [provider]: _removed, ...keys } = file.keys;
		this.write({ schemaVersion: 1, keys });
		return true;
	}

	public reveal(provider: PodaKeyProviderId): string | null {
		const sealed = this.sealedKey(provider);
		return sealed === null ? null : this.checked(this.sealer.open(sealed));
	}

	/** `reveal` without holding the screen meanwhile. */
	public async revealLater(provider: PodaKeyProviderId): Promise<string | null> {
		const sealed = this.sealedKey(provider);
		if (sealed === null) return null;
		return this.checked(this.sealer.openLater ? await this.sealer.openLater(sealed) : this.sealer.open(sealed));
	}

	private sealedKey(provider: PodaKeyProviderId): string | null {
		const stored = this.read().keys[provider];
		if (!stored) return null;
		if (stored.protection !== this.sealer.protection) {
			throw new Error("La clave se registró en otro sistema: regístrala de nuevo.");
		}
		return stored.sealed;
	}

	private checked(key: string): string {
		if (!looksLikeKey(key)) throw new Error(`El archivo de claves está dañado: ${this.filePath}`);
		return key;
	}
}
