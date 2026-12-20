/**
 * PODA terminal — launching. It runs the existing commands of PODA as processes,
 * so a mission started here passes the same checks as one started by hand. The key
 * travels only through their standard input.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { killProcessTreeAsync } from "./process-kill.js";
import { getIduHome } from "../../config-defaults.js";
import { buildPodaV01DemoMission } from "../p07-5-mission-fixtures.js";
import type { PodaV01MissionSpec } from "../p07-5-mission-runtime.js";
import { podaMissionSandboxAvailable } from "../sandbox/windows-sandbox.js";
import type { PodaPreparedMission, PodaTerminalEvent } from "./model.js";

/** Folder of this copy of PODA: `dist/src/poda/terminal` is four levels below. */
export const PODA_TERMINAL_REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
export const PODA_AUTHORIZATION_REGISTRY = join(homedir(), ".idu", "poda", "live-authorization-registry.json");

export function podaTerminalRevision(repo = PODA_TERMINAL_REPO): { readonly sha: string | null; readonly clean: boolean } {
	const git = (...args: string[]): string => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim();
	try {
		return { sha: git("rev-parse", "HEAD"), clean: git("status", "--porcelain") === "" };
	} catch {
		return { sha: null, clean: false };
	}
}

export interface PodaRunningMission {
	readonly pid: number | undefined;
	cancel(): void;
	/** Literal reasons when PODA refused the mission or it ended without a result. */
	readonly done: Promise<{ readonly status: string; readonly reasons: readonly string[] }>;
}

/** Follows `poda mission run`. Closing its input also cancels: no mission is left spending alone. */
export function followPodaMission(params: {
	readonly args: readonly string[];
	readonly credential: string | null;
	readonly onEvent: (event: PodaTerminalEvent) => void;
}): PodaRunningMission {
	const child: ChildProcess = spawn(
		process.execPath,
		[join(PODA_TERMINAL_REPO, "dist", "src", "cli.js"), "poda", "mission", "run", ...params.args, "--follow", "--json", "--cancel-from-stdin", ...(params.credential ? ["--credential-stdin"] : [])],
		{ cwd: PODA_TERMINAL_REPO, stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
	);
	child.stdin!.on("error", () => {});
	if (params.credential) child.stdin!.write(`${params.credential}\n`);
	let stdout = "";
	const errors: string[] = [];
	child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
		stdout += chunk;
	});
	const reader = createInterface({ input: child.stderr! });
	reader.on("line", (line) => {
		const match = /^\[journal\] (\S+) (\{.*\})$/.exec(line);
		if (!match) {
			if (line.trim()) errors.push(line.trim());
			return;
		}
		try {
			params.onEvent({ at: new Date().toISOString(), type: match[1]!, data: JSON.parse(match[2]!) as Record<string, unknown> });
		} catch {
			errors.push("Un evento de la misión llegó cortado.");
		}
	});
	const readerClosed = new Promise<void>((done) => reader.once("close", done));
	const done = new Promise<{ status: string; reasons: readonly string[] }>((finish) => {
		child.once("error", (err) => finish({ status: "failed", reasons: [err.message] }));
		child.once("close", (code) => {
			void readerClosed.then(() => {
				try {
					const result = JSON.parse(stdout) as { status: string; reasons?: string[] };
					finish({ status: result.status, reasons: result.reasons ?? [] });
				} catch {
					finish({ status: "failed", reasons: errors.length > 0 ? errors.slice(-3) : [`El proceso terminó con código ${code}.`] });
				}
			});
		});
	});
	return { pid: child.pid, cancel: () => child.stdin!.end(), done };
}

const stamp = (): string => new Date().toISOString().replace(/\D/g, "").slice(0, 14);

/** A scripted mission: real isolation (PODA's sandbox where it exists, Docker otherwise), real Pi and real checks, with no model and no key. */
export function preparePodaRehearsal(home = join(getIduHome(), "poda")): { readonly missionId: string; readonly args: readonly string[] } {
	const piPackageDir = process.env.PODA_PI_PACKAGE_DIR ?? join(process.env.APPDATA ?? "", "npm", "node_modules", "@earendil-works", "pi-coding-agent");
	if (!existsSync(piPackageDir)) throw new Error(`Falta Pi en ${piPackageDir}`);
	const root = join(home, "terminal", "rehearsals");
	mkdirSync(root, { recursive: true });
	const folder = mkdtempSync(join(root, `${stamp()}-`));
	// The evaluator has to come from an approved revision, so the rehearsal gets its own small one.
	const verifier = join(folder, "verifier");
	const artifacts = ["p07-5-candidate-executor.cjs", "p07-5-protected-evaluator.cjs"].map((name) => `src/poda/verifier/${name}`);
	for (const artifact of artifacts) {
		mkdirSync(dirname(join(verifier, artifact)), { recursive: true });
		cpSync(join(PODA_TERMINAL_REPO, artifact), join(verifier, artifact));
	}
	const git = (...args: string[]): string => execFileSync("git", ["-c", "user.name=poda", "-c", "user.email=poda@example.invalid", "-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...args], { cwd: verifier, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
	git("init", "-q");
	git("add", ".");
	git("commit", "-qm", "rehearsal verifier");
	const sha = git("rev-parse", "HEAD");
	const missionId = `poda-ensayo-${stamp()}`;
	const spec = buildPodaV01DemoMission({
		missionId,
		verifierRepoRoot: verifier,
		approvedRevisionRef: sha,
		approvedRevisionSha: sha,
		candidateExecutorArtifactPath: artifacts[0]!,
		evaluatorArtifactPath: artifacts[1]!,
		piPackageDir,
		operatorId: "operator",
		authorizationReference: missionId,
		...(podaMissionSandboxAvailable() ? { isolation: "poda-sandbox" as const } : {}),
	});
	const missionFile = join(folder, "mission.json");
	writeFileSync(missionFile, `${JSON.stringify(spec, null, 2)}\n`, "utf8");
	return { missionId, args: ["--mission", missionFile, "--authorize", missionId, "--operator", "operator", "--mission-root", join(folder, "missions")] };
}

function runNode(args: readonly string[], input: string, signal?: AbortSignal): Promise<{ readonly code: number | null; readonly output: string; readonly error: string }> {
	return new Promise((finish, fail) => {
		const child = spawn(process.execPath, args, { cwd: PODA_TERMINAL_REPO, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
		let closed = false;
		const stopAndConfirm = (): void => {
			// The deadline starts first: a kill that hangs cannot hold the caller.
			setTimeout(() => {
				if (closed) return;
				child.stdout.destroy();
				child.stderr.destroy();
				child.unref();
				finish({ code: null, output: "", error: "unconfirmed" });
			}, 10_000).unref();
			void killProcessTreeAsync(child.pid);
		};
		if (signal?.aborted) stopAndConfirm();
		else signal?.addEventListener("abort", stopAndConfirm, { once: true });
		child.once("close", () => {
			closed = true;
			signal?.removeEventListener("abort", stopAndConfirm);
		});
		let output = "";
		let error = "";
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => (error += chunk));
		child.stdin.on("error", () => {});
		child.once("error", fail);
		child.once("close", (code) => finish({ code, output, error }));
		child.stdin.end(`${input}\n`);
	});
}

/**
 * The mission's isolation can start here: PODA's sandbox needs no Docker, and Docker must answer with no container of
 * another mission left.
 */
export function checkIsolationReady(spec: PodaV01MissionSpec, sandboxAvailable = podaMissionSandboxAvailable, containers = leftoverContainers): void {
	if (spec.isolation === "poda-sandbox") {
		if (!sandboxAvailable()) throw new Error("Esta misión corre en el aislamiento de PODA y aquí no está: hace falta Windows con poda-sandbox.exe y poda-sh.exe (pnpm build con Go).");
		return;
	}
	const leftovers = containers();
	if (leftovers.length > 0) throw new Error(`Hay contenedores de otra misión: ${leftovers.join(", ")}`);
}

function leftoverContainers(): string[] {
	let names: string;
	try {
		names = execFileSync("docker", ["ps", "-a", "--format", "{{.Names}}"], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
	} catch {
		throw new Error("Docker no responde. Ábrelo y vuelve a intentarlo.");
	}
	return names.split(/\r?\n/).filter((name) => name.includes("poda-"));
}

/**
 * The approval the user gave on the screen, turned into the authorization that a
 * real mission needs. The existing script reads the quota and checks revision,
 * build, budget and account. Nothing is sent to a model.
 */
export async function authorizePodaMission(params: {
	readonly mission: PodaPreparedMission;
	readonly credential: string;
	/** Only for tests: a fictitious quota instead of the one of the account. */
	readonly offlineFixture?: string;
	readonly outputRoot?: string;
	/** Stops the authorization at any point; nothing is left to launch. */
	readonly signal?: AbortSignal;
}): Promise<{ readonly folder: string; readonly runId: string; readonly args: readonly string[] }> {
	const { mission } = params;
	if (mission.blocked) throw new Error(mission.blocked);
	const bytes = readFileSync(mission.missionPath);
	if (createHash("sha256").update(bytes).digest("hex") !== mission.specSha256) throw new Error("La misión cambió después de mostrarla. Actualiza la lista y revísala de nuevo.");
	checkIsolationReady(mission.spec);
	const { operatorId, authorizationReference } = mission.spec.authorization;
	const runId = `${mission.missionId}-${stamp()}`;
	const folder = join(params.outputRoot ?? join(getIduHome(), "poda", "terminal", "runs"), runId);
	mkdirSync(folder, { recursive: true });
	if (readdirSync(folder).length > 0) throw new Error(`La carpeta ya existe: ${folder}`);
	const missionFile = join(folder, "mission.json");
	writeFileSync(missionFile, bytes);
	writeFileSync(join(folder, "operator-confirmation.json"), `${JSON.stringify({ autoReloadOff: true, approvedOnScreen: true, confirmedAt: new Date().toISOString() })}\n`, "utf8");
	const authorizationFile = join(folder, "authorization.json");
	const created = await runNode(
		[
			join(PODA_TERMINAL_REPO, "scripts", "poda-p07-5", "create-live-authorization.mjs"),
			"--mission", missionFile, "--repo", PODA_TERMINAL_REPO, "--run-id", runId,
			"--operator", operatorId, "--authorization-ref", authorizationReference,
			"--account-label", "commandcode-experimental",
			"--approved-revision", mission.spec.missionContract.independentVerifier.approvedRevisionSha,
			"--output", authorizationFile, "--expires-minutes", "10",
			...(params.offlineFixture ? ["--offline-fixture", params.offlineFixture] : []),
		],
		params.credential,
		params.signal,
	);
	if (created.error === "unconfirmed") throw new Error("No pude confirmar que se detuviera la comprobación de la autorización. Revisa que no quede un proceso de node.");
	if (params.signal?.aborted) throw new Error("Cancelado antes de empezar.");
	if (created.code !== 0) throw new Error(created.error.trim().replace("authorization not created: ", "No se autorizó: ") || "No se pudo crear la autorización.");
	// What was authorized has to be what the operator reviewed, byte for byte.
	let authorizedSha: unknown;
	try {
		authorizedSha = (JSON.parse(created.output) as { specSha256?: unknown }).specSha256;
	} catch {
		authorizedSha = null;
	}
	if (authorizedSha !== mission.specSha256 || createHash("sha256").update(readFileSync(missionFile)).digest("hex") !== mission.specSha256) {
		throw new Error("La misión autorizada no es la que revisaste: no se lanzó.");
	}
	return {
		folder,
		runId,
		args: ["--mission", missionFile, "--authorize", authorizationReference, "--operator", operatorId, "--authorization-file", authorizationFile, "--mission-root", join(folder, "missions")],
	};
}
