/**
 * PODA's sandbox never grants a folder that holds links, and pnpm builds node_modules out of links. This copies an
 * approved dependency tree into a plain one, laid out as npm would: each package once at the top, and a package
 * nested only where two of them need different copies of the same name. Node finds the copy the same way it finds the
 * original, so what runs inside the sandbox is what the tree approved, and nothing of the source is granted.
 */
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

export interface PodaPlainDependencyTree {
	/** The folder copied into: an ordinary node_modules. */
	readonly path: string;
	/** Each package copied, by where it sits in the copy. */
	readonly packages: readonly { readonly path: string; readonly name: string; readonly version: string | null }[];
	/** What a package declared and the tree does not hold: Node would not find it either. */
	readonly missing: readonly string[];
	readonly files: number;
	readonly bytes: number;
}

/** The sandbox grants at most this many entries in one folder; a bigger tree is refused here, before copying. */
export const PODA_PLAIN_TREE_MAX_FILES = 200_000;

interface Placed {
	/** Where the package sits in the copy, as node_modules-relative folders: ["a", "node_modules", "@s/b"]. */
	readonly at: string;
	readonly real: string;
}

function packageJson(dir: string): { name?: unknown; version?: unknown; dependencies?: unknown; optionalDependencies?: unknown; peerDependencies?: unknown } | null {
	try {
		return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<string, unknown>;
	} catch {
		return null;
	}
}

function names(value: unknown): string[] {
	return value && typeof value === "object" ? Object.keys(value as Record<string, unknown>).filter(validName) : [];
}

/** A package name, and never a path that leaves the folder. */
function validName(name: string): boolean {
	return /^(?:@[a-z0-9][\w.~-]*\/)?[a-z0-9][\w.~-]*$/i.test(name) && !name.split("/").some((part) => part === "." || part === "..");
}

/** The packages a node_modules holds: `name` and `@scope/name`, without pnpm's or npm's own folders. */
function topLevel(nodeModules: string): string[] {
	const found: string[] = [];
	for (const entry of readdirSync(nodeModules, { withFileTypes: true })) {
		if (entry.name.startsWith(".")) continue;
		if (entry.name.startsWith("@")) {
			const scope = join(nodeModules, entry.name);
			if (!statSync(scope).isDirectory()) continue;
			for (const inner of readdirSync(scope)) if (!inner.startsWith(".") && validName(`${entry.name}/${inner}`)) found.push(`${entry.name}/${inner}`);
		} else if (validName(entry.name)) found.push(entry.name);
	}
	return found.sort();
}

function inside(folder: string, path: string): boolean {
	const rel = relative(folder, path);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Node's lookup: the nearest `node_modules/<name>` above a package's own folder, never outside the tree. */
function resolveFrom(packageDir: string, name: string, tree: string): string | null {
	let dir = packageDir;
	while (inside(tree, dir)) {
		if (basename(dir) !== "node_modules") {
			const candidate = join(dir, "node_modules", ...name.split("/"));
			if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
		}
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return null;
}

/**
 * Copies `source` (a node_modules) into `destination`, plain. Throws when the tree is bigger than the sandbox grants,
 * or when what was copied still holds a link.
 */
export function materializePodaPlainDependencyTree(source: string, destination: string): PodaPlainDependencyTree {
	if (!statSync(source).isDirectory()) throw new Error(`${source} is not a folder`);
	const tree = realpathSync(source);
	rmSync(destination, { recursive: true, force: true });
	mkdirSync(destination, { recursive: true });
	const top = new Map<string, string>();
	const placed: Placed[] = [];
	const missing = new Set<string>();
	let files = 0;
	let bytes = 0;
	const count = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			const info = lstatSync(path);
			if (info.isSymbolicLink()) throw new Error(`${path}: the copy still holds a link`);
			files += 1;
			if (files > PODA_PLAIN_TREE_MAX_FILES) throw new Error(`the dependency tree has more than ${PODA_PLAIN_TREE_MAX_FILES} entries`);
			if (info.isDirectory()) count(path);
			else bytes += info.size;
		}
	};
	const copy = (real: string, at: string): void => {
		const to = join(destination, ...at.split("/"));
		mkdirSync(dirname(to), { recursive: true });
		// A package's own nested node_modules is not copied whole: its packages are placed one by one, below.
		cpSync(real, to, {
			recursive: true,
			dereference: true,
			filter: (from) => {
				const rel = relative(real, from);
				const first = rel.split(sep)[0];
				return first !== "node_modules" && basename(from) !== ".bin";
			},
		});
		placed.push({ at, real });
	};
	const queue: Placed[] = [];
	for (const name of topLevel(source)) {
		const real = realpathSync(join(source, ...name.split("/")));
		if (!statSync(real).isDirectory()) continue;
		top.set(name, real);
		copy(real, name);
		queue.push({ at: name, real });
	}
	// Each package's needs, found where Node would find them in the source, placed where Node will find them here.
	const seen = new Set<string>();
	while (queue.length > 0) {
		const pkg = queue.shift()!;
		if (seen.has(pkg.at)) continue;
		seen.add(pkg.at);
		const manifest = packageJson(pkg.real);
		const required = new Set(names(manifest?.dependencies));
		for (const name of [...names(manifest?.dependencies), ...names(manifest?.optionalDependencies), ...names(manifest?.peerDependencies)]) {
			// Its own nested copy wins, then the nearest above it; a package from outside the tree takes the tree's own.
			const real = resolveFrom(pkg.real, name, tree) ?? top.get(name) ?? null;
			if (real === null) {
				if (required.has(name)) missing.add(`${name} (for ${pkg.at})`);
				continue;
			}
			// Where Node, starting at this package in the copy, would look: its own node_modules, then each one above.
			const parts = pkg.at.split("/node_modules/");
			let satisfied = false;
			for (let depth = parts.length; depth >= 0 && !satisfied; depth -= 1) {
				const at = [...parts.slice(0, depth), name].join("/node_modules/");
				const there = placed.find((entry) => entry.at === at);
				if (there) {
					satisfied = true;
					if (there.real !== real) {
						// Another copy of the name is nearer: this one goes in the package's own node_modules.
						const own = `${pkg.at}/node_modules/${name}`;
						if (!placed.some((entry) => entry.at === own)) {
							copy(real, own);
							queue.push({ at: own, real });
						}
					}
				}
			}
			if (!satisfied) {
				copy(real, name);
				top.set(name, real);
				queue.push({ at: name, real });
			}
		}
	}
	count(destination);
	return {
		path: destination,
		packages: placed
			.map((entry) => {
				const manifest = packageJson(join(destination, ...entry.at.split("/")));
				return { path: entry.at, name: typeof manifest?.name === "string" ? manifest.name : entry.at.split("/node_modules/").pop()!, version: typeof manifest?.version === "string" ? manifest.version : null };
			})
			.sort((a, b) => a.path.localeCompare(b.path)),
		missing: [...missing].sort(),
		files,
		bytes,
	};
}
