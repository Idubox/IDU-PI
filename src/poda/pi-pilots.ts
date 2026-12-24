/**
 * Where the isolated PODA pilots find their own Pi 1.10.0, apart from the global Pi.
 *
 * The historical pilots (P05, P06, P07) were authorized and measured with exactly
 * `@earendil-works/pi-coding-agent@1.10.0`. A global update must not change what they run,
 * so they use a pinned copy under `<IDU_HOME>/pi-pilots/1.10.0`. Machines that still have
 * 1.10.0 installed globally keep working, and a wrong copy is refused instead of silently used.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getIduHome } from "../config-defaults.js";

const PACKAGE_NAME = "@earendil-works/pi-coding-agent";
const PILOT_PI_VERSION = "1.10.0";
const INSTALL_COMMAND = "node scripts/install-pi-pilots.mjs";

function readPackage(dir: string): { readonly name: string | null; readonly version: string | null } | null {
	const packageJsonPath = join(dir, "package.json");
	if (!existsSync(packageJsonPath)) return null;
	try {
		const parsed = JSON.parse(readFileSync(packageJsonPath, "utf8")) as { name?: unknown; version?: unknown };
		return {
			name: typeof parsed.name === "string" ? parsed.name : null,
			version: typeof parsed.version === "string" ? parsed.version : null,
		};
	} catch {
		return { name: null, version: null };
	}
}

function requirePilotPackage(dir: string): string {
	const pkg = readPackage(dir);
	if (!pkg || pkg.name !== PACKAGE_NAME || pkg.version !== PILOT_PI_VERSION) {
		const found = pkg ? `${pkg.name ?? "missing"}@${pkg.version ?? "missing"}` : "no readable package.json";
		throw new Error(
			`Refusing Pi pilots package at "${dir}": expected ${PACKAGE_NAME}@${PILOT_PI_VERSION}, found ${found}.\n` +
				`Reinstall the pilots' own copy with:\n  ${INSTALL_COMMAND}`,
		);
	}
	return dir;
}

function globalNodeModulesCandidates(): string[] {
	const candidates: string[] = [];
	if (process.env.APPDATA) candidates.push(join(process.env.APPDATA, "npm", "node_modules"));
	const home = homedir();
	candidates.push(
		join(home, "AppData", "Roaming", "npm", "node_modules"),
		join(home, ".npm-global", "lib", "node_modules"),
		"/usr/local/lib/node_modules",
		"/usr/lib/node_modules",
	);
	return [...new Set(candidates)];
}

/**
 * Package folder of the pilots' Pi 1.10.0.
 *
 * Order: the real pilots' place passed explicitly by the isolated suite
 * (`IDU_PI_PILOTS_PACKAGE_DIR`), then `<IDU_HOME>/pi-pilots/1.10.0/node_modules/<package>`,
 * then a global 1.10.0. A copy in the first two places with another version is refused.
 */
export function resolvePilotsPiPackageDir(): string {
	const explicit = process.env.IDU_PI_PILOTS_PACKAGE_DIR?.trim();
	if (explicit && existsSync(explicit)) return requirePilotPackage(explicit);

	const pilotDir = join(getIduHome(), "pi-pilots", PILOT_PI_VERSION, "node_modules", ...PACKAGE_NAME.split("/"));
	if (existsSync(pilotDir)) return requirePilotPackage(pilotDir);

	const seen: string[] = [];
	for (const nodeModules of globalNodeModulesCandidates()) {
		const candidate = join(nodeModules, ...PACKAGE_NAME.split("/"));
		const pkg = readPackage(candidate);
		if (!pkg) continue;
		if (pkg.name === PACKAGE_NAME && pkg.version === PILOT_PI_VERSION) return candidate;
		if (pkg.version) seen.push(`${pkg.version} at ${candidate}`);
	}
	throw new Error(
		`No Pi ${PILOT_PI_VERSION} package for the PODA pilots was found at "${pilotDir}" or in the global npm folders` +
			`${seen.length > 0 ? ` (found ${seen.join("; ")})` : ""}.\n` +
			`Install the pilots' own copy with:\n  ${INSTALL_COMMAND}\n` +
			`It installs ${PACKAGE_NAME}@${PILOT_PI_VERSION} under <IDU_HOME>/pi-pilots/${PILOT_PI_VERSION} and leaves the global Pi untouched.`,
	);
}
