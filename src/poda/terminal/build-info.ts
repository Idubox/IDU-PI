/**
 * Which PODA did a turn: its version, a hash of its code and the settings that change how a turn goes. It goes in the record of the turn, so
 * that turns are only compared with others measured alike.
 *
 * The code of the screen is the one there was when it opened. That of `idu_do` starts again with every turn, so after a build both can differ.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readPackageVersion } from "../../version.js";

export interface PodaTurnBuild {
	readonly version: string;
	/** Null when the code could not be read. */
	readonly screen: string | null;
	readonly tool: string | null;
	/** How the user's messages reach the orchestrator during the turn: by its own input, or with the next result of `idu_do`. */
	readonly live: "native" | "result";
	readonly manos: boolean;
	readonly clean: boolean;
	readonly cli?: string;
}

const HERE = dirname(fileURLToPath(import.meta.url));
let known: { readonly signature: string; readonly hash: string } | null = null;

/** Hash of the code as it is on disk now. Only read again when a file changed. Null when it cannot be read. */
export function podaCodeHash(folders: readonly string[] = [HERE, join(HERE, "..", "..")]): string | null {
	try {
		const files = folders.flatMap((folder) => readdirSync(folder).filter((name) => /\.(js|ts)$/.test(name) && !name.endsWith(".d.ts")).sort().map((name) => join(folder, name)));
		const signature = files.map((file) => { const { size, mtimeMs } = statSync(file); return `${file}:${size}:${mtimeMs}`; }).join("\n");
		if (known?.signature === signature) return known.hash;
		const hash = createHash("sha256");
		for (const file of files) hash.update(readFileSync(file));
		known = { signature, hash: hash.digest("hex").slice(0, 10) };
		return known.hash;
	} catch {
		return null;
	}
}

let atOpening: { readonly version: string; readonly screen: string | null } | null = null;

/** The version and the code of this screen. Asked first when it opens, before a build can change the files. */
export function podaScreenBuild(): { readonly version: string; readonly screen: string | null } {
	return (atOpening ??= { version: readPackageVersion(), screen: podaCodeHash() });
}
