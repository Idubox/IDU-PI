import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { resolvePilotsPiPackageDir } from "../src/poda/pi-pilots.js";

function tempDir(t: TestContext, prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
	return dir;
}

function fakePiPackage(root: string, version: string): string {
	const dir = join(root, "node_modules", "@earendil-works", "pi-coding-agent");
	mkdirSync(join(dir, "dist", "bundle"), { recursive: true });
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({ name: "@earendil-works/pi-coding-agent", version, bin: { pi: "dist/bundle/cli.js" } }),
		"utf8",
	);
	writeFileSync(join(dir, "dist", "bundle", "cli.js"), "", "utf8");
	return dir;
}

function withEnv(t: TestContext, values: Record<string, string | undefined>): void {
	const previous = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(values)) {
		previous.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	t.after(() => {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
}

test("pilots' own Pi 1.10.0 wins even when the global Pi has another version", (t) => {
	const root = tempDir(t, "poda-pi-pilots-win-");
	const iduHome = join(root, "idu");
	const fakeHome = join(root, "home");
	const appData = join(root, "appdata");
	mkdirSync(fakeHome, { recursive: true });
	const pilot = fakePiPackage(join(iduHome, "pi-pilots", "1.10.0"), "1.10.0");
	fakePiPackage(join(appData, "npm"), "9.9.9");
	withEnv(t, {
		IDU_HOME: iduHome,
		APPDATA: appData,
		HOME: fakeHome,
		USERPROFILE: fakeHome,
		IDU_PI_PILOTS_PACKAGE_DIR: undefined,
	});
	assert.equal(resolvePilotsPiPackageDir(), pilot);
});

test("a pilots' copy with another version is refused instead of used or silently replaced", (t) => {
	const root = tempDir(t, "poda-pi-pilots-wrong-");
	const iduHome = join(root, "idu");
	const fakeHome = join(root, "home");
	const appData = join(root, "appdata");
	mkdirSync(fakeHome, { recursive: true });
	fakePiPackage(join(iduHome, "pi-pilots", "1.10.0"), "1.10.1");
	fakePiPackage(join(appData, "npm"), "1.10.0");
	withEnv(t, {
		IDU_HOME: iduHome,
		APPDATA: appData,
		HOME: fakeHome,
		USERPROFILE: fakeHome,
		IDU_PI_PILOTS_PACKAGE_DIR: undefined,
	});
	assert.throws(
		() => resolvePilotsPiPackageDir(),
		/Refusing Pi pilots package.*expected @earendil-works\/pi-coding-agent@1\.10\.0.*1\.10\.1.*install-pi-pilots\.mjs/s,
	);
});

test("the explicit place passed by the isolated suite is read from the real IDU_HOME", (t) => {
	const root = tempDir(t, "poda-pi-pilots-env-");
	const iduHome = join(root, "isolated-idu");
	const pilot = fakePiPackage(join(root, "real-idu", "pi-pilots", "1.10.0"), "1.10.0");
	mkdirSync(iduHome, { recursive: true });
	withEnv(t, { IDU_HOME: iduHome, IDU_PI_PILOTS_PACKAGE_DIR: pilot });
	assert.equal(resolvePilotsPiPackageDir(), pilot);
});

test("when neither the pilots' copy nor a global 1.10.0 fits, the error says how to install it", (t) => {
	const root = tempDir(t, "poda-pi-pilots-missing-");
	const iduHome = join(root, "idu");
	const fakeHome = join(root, "home");
	const appData = join(root, "appdata");
	mkdirSync(fakeHome, { recursive: true });
	fakePiPackage(join(appData, "npm"), "1.11.0");
	withEnv(t, {
		IDU_HOME: iduHome,
		APPDATA: appData,
		HOME: fakeHome,
		USERPROFILE: fakeHome,
		IDU_PI_PILOTS_PACKAGE_DIR: undefined,
	});
	assert.throws(() => resolvePilotsPiPackageDir(), /No Pi 1\.10\.0 package.*install-pi-pilots\.mjs/s);
});
