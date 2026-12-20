import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

test("what an npm tree keeps inside a package stays inside it, and a package without package.json keeps its own node_modules", () => {
	const root = mkdtempSync(join(tmpdir(), "poda-plain-deps-"));
	try {
		const source = join(root, "node_modules");
		pkg(join(source, "a"), "a", "1.0.0", { x: "^2" });
		pkg(join(source, "a", "node_modules", "x"), "x", "2.0.0");
		pkg(join(source, "b"), "b", "1.0.0");
		// Kept inside the package without being declared, as bundled packages are.
		pkg(join(source, "a", "node_modules", "vendored"), "vendored", "1.0.0");
		link(join(root, "nowhere"), join(source, "dangling"));
		mkdirSync(join(source, "bare", "node_modules", "y"), { recursive: true });
		writeFileSync(join(source, "bare", "index.js"), "module.exports = require('y');");
		writeFileSync(join(source, "bare", "node_modules", "y", "index.js"), "module.exports = 'y';");
		// Test data that only looks like a package is not one.
		mkdirSync(join(source, "bare", "fixtures", "broken"), { recursive: true });
		writeFileSync(join(source, "bare", "fixtures", "broken", "package.json"), "{ not json");
		// A package that links back to the one that holds it.
		link(join(source, "a"), join(source, "a", "node_modules", "x", "node_modules", "a"));
		const destination = join(root, "plain", "node_modules");
		const tree = materializePodaPlainDependencyTree(source, destination);
		assert.deepEqual(tree.packages.map((entry) => entry.path), ["a", "a/node_modules/vendored", "a/node_modules/x", "b", "bare"]);
		assert.deepEqual(tree.missing, ["dangling (a broken link)"]);
		assert.throws(() => createRequire(join(destination, "b", "index.js"))("x"), /Cannot find module/, "b could not see a's x in the source");
		assert.equal(createRequire(join(destination, "a", "index.js"))("x"), "x@2.0.0");
		assert.equal(createRequire(join(destination, "index.js"))("bare"), "y");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a link that leads outside the tree, or a package.json that cannot be read, stops the copy and leaves nothing behind", () => {
	const root = mkdtempSync(join(tmpdir(), "poda-plain-deps-"));
	try {
		pkg(join(root, "outside", "secret"), "secret", "1.0.0");
		const destination = join(root, "plain", "node_modules");
		// A workspace link of pnpm, to a folder beside the tree.
		const linked = join(root, "linked", "node_modules");
		link(join(root, "outside", "secret"), join(linked, "secret"));
		assert.throws(() => materializePodaPlainDependencyTree(linked, destination), /leads outside the dependency tree/);
		assert.equal(existsSync(destination), false);
		// A link inside a package.
		const inner = join(root, "inner", "node_modules");
		pkg(join(inner, "a"), "a", "1.0.0");
		link(join(root, "outside"), join(inner, "a", "data"));
		assert.throws(() => materializePodaPlainDependencyTree(inner, destination), /leads outside the dependency tree/);
		assert.equal(existsSync(destination), false);
		// A package.json that is a link: it is not read.
		const manifestLink = join(root, "manifest-link", "node_modules");
		mkdirSync(join(manifestLink, "a"), { recursive: true });
		writeFileSync(join(root, "outside", "package.json"), "{}");
		let fileLinks = true;
		try {
			symlinkSync(join(root, "outside", "package.json"), join(manifestLink, "a", "package.json"), "file");
		} catch {
			// Windows lets only some accounts link files; junctions cover the folders.
			fileLinks = false;
		}
		if (fileLinks) assert.throws(() => materializePodaPlainDependencyTree(manifestLink, destination), /leads outside the dependency tree/);
		// A scope folder that is a link.
		const scoped = join(root, "scoped", "node_modules");
		mkdirSync(scoped, { recursive: true });
		link(join(root, "outside"), join(scoped, "@s"));
		assert.throws(() => materializePodaPlainDependencyTree(scoped, destination), /leads outside the dependency tree/);
		// A copy into the tree it copies.
		assert.throws(() => materializePodaPlainDependencyTree(inner, join(inner, "copy")), /overlap/);
		assert.equal(existsSync(join(inner, "a", "package.json")), true, "the source is left as it was");
		const broken = join(root, "broken", "node_modules");
		mkdirSync(join(broken, "a"), { recursive: true });
		writeFileSync(join(broken, "a", "package.json"), "{ not json");
		assert.throws(() => materializePodaPlainDependencyTree(broken, destination), /is not valid JSON/);
		assert.equal(existsSync(destination), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("versions that need each other in a cycle that never settles are refused, not copied until the disk ends", () => {
	const root = mkdtempSync(join(tmpdir(), "poda-plain-deps-"));
	try {
		const store = join(root, "node_modules", ".pnpm");
		const at = (name: string, version: string): string => join(store, `${name}@${version}`, "node_modules", name);
		// a1 -> b1 -> a2 -> b2 -> a1, with a2 and b2 at the top.
		pkg(at("a", "1"), "a", "1", { b: "1" });
		pkg(at("b", "1"), "b", "1", { a: "2" });
		pkg(at("a", "2"), "a", "2", { b: "2" });
		pkg(at("b", "2"), "b", "2", { a: "1" });
		link(at("b", "1"), join(store, "a@1", "node_modules", "b"));
		link(at("a", "2"), join(store, "b@1", "node_modules", "a"));
		link(at("b", "2"), join(store, "a@2", "node_modules", "b"));
		link(at("a", "1"), join(store, "b@2", "node_modules", "a"));
		link(at("a", "2"), join(root, "node_modules", "a"));
		link(at("b", "2"), join(root, "node_modules", "b"));
		const destination = join(root, "plain", "node_modules");
		assert.throws(() => materializePodaPlainDependencyTree(join(root, "node_modules"), destination), /in a cycle/);
		assert.equal(existsSync(destination), false);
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
