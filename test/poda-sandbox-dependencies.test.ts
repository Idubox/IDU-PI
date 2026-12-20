import test from "node:test";
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { materializePodaPlainDependencyTree } from "../src/poda/sandbox/dependency-tree.js";

function pkg(dir: string, name: string, version: string, dependencies: Record<string, string> = {}, extra: Record<string, unknown> = {}): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version, dependencies, ...extra }));
	writeFileSync(join(dir, "index.js"), `module.exports = ${JSON.stringify(`${name}@${version}`)};`);
}

const link = (target: string, path: string): void => {
	mkdirSync(join(path, ".."), { recursive: true });
	symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
};

function links(dir: string): string[] {
	const found: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (lstatSync(path).isSymbolicLink()) found.push(path);
		else if (entry.isDirectory()) found.push(...links(path));
	}
	return found;
}

test("a pnpm tree is copied plain, as npm would lay it out: each package once, and nested only where versions differ", () => {
	const root = mkdtempSync(join(tmpdir(), "poda-plain-deps-"));
	try {
		// pnpm: the packages live in .pnpm, each beside what it needs, and the top holds only links.
		const store = join(root, "node_modules", ".pnpm");
		pkg(join(store, "a@1.0.0", "node_modules", "a"), "a", "1.0.0", { b: "^1", "@s/c": "^2", gone: "^1" }, { optionalDependencies: { maybe: "^1" } });
		link(join(store, "b@1.0.0", "node_modules", "b"), join(store, "a@1.0.0", "node_modules", "b"));
		link(join(store, "@s+c@2.0.0", "node_modules", "@s", "c"), join(store, "a@1.0.0", "node_modules", "@s", "c"));
		pkg(join(store, "b@1.0.0", "node_modules", "b"), "b", "1.0.0", { "@s/c": "^1" });
		link(join(store, "@s+c@1.0.0", "node_modules", "@s", "c"), join(store, "b@1.0.0", "node_modules", "@s", "c"));
		pkg(join(store, "@s+c@1.0.0", "node_modules", "@s", "c"), "@s/c", "1.0.0", { b: "^1" });
		link(join(store, "b@1.0.0", "node_modules", "b"), join(store, "@s+c@1.0.0", "node_modules", "b"));
		pkg(join(store, "@s+c@2.0.0", "node_modules", "@s", "c"), "@s/c", "2.0.0");
		mkdirSync(join(store, "a@1.0.0", "node_modules", "a", "node_modules", ".bin"), { recursive: true });
		link(join(store, "a@1.0.0", "node_modules", "a"), join(root, "node_modules", "a"));
		link(join(store, "@s+c@1.0.0", "node_modules", "@s", "c"), join(root, "node_modules", "@s", "c"));
		// Outside the tree: never pulled in, even when a package names it.
		pkg(join(root, "gone-outside", "node_modules", "gone"), "gone", "1.0.0");

		const destination = join(root, "plain", "node_modules");
		const tree = materializePodaPlainDependencyTree(join(root, "node_modules"), destination);
		assert.deepEqual(links(destination), [], "the copy holds no link");
		assert.deepEqual(
			tree.packages.map((entry) => `${entry.path}=${entry.version}`),
			["@s/c=1.0.0", "a=1.0.0", "a/node_modules/@s/c=2.0.0", "b=1.0.0"],
		);
		assert.deepEqual(tree.missing, ["gone (for a)"], "a missing optional package is not reported; a missing one it needs is");
		assert.ok(tree.files > 0 && tree.bytes > 0);
		assert.equal(readdirSync(destination).includes(".pnpm"), false);
		// Node resolves in the copy what it resolved in the source.
		const fromA = createRequire(join(destination, "a", "index.js"));
		assert.equal(fromA("@s/c"), "@s/c@2.0.0");
		assert.equal(fromA("b"), "b@1.0.0");
		assert.equal(createRequire(join(destination, "b", "index.js"))("@s/c"), "@s/c@1.0.0");
		assert.equal(JSON.parse(readFileSync(join(destination, "a", "package.json"), "utf8")).name, "a");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a dependency tree that is not a folder is refused before anything is copied", () => {
	const root = mkdtempSync(join(tmpdir(), "poda-plain-deps-"));
	try {
		writeFileSync(join(root, "file"), "x");
		assert.throws(() => materializePodaPlainDependencyTree(join(root, "file"), join(root, "out")), /is not a folder/);
		assert.throws(() => materializePodaPlainDependencyTree(join(root, "absent"), join(root, "out")));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
