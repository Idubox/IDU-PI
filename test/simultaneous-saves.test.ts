import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { withHomeLock } from "../src/home-lock.js";
import { renameOver } from "../src/json-file.js";
import { assertFolderStaysInside, assertStaysInside } from "../src/project-paths.js";
import { openAccountBreaker } from "../src/remediations.js";
import { defaultDeliveryDeps, deliverToIdupi, readPendingDeliveries, retryPendingDeliveries } from "../src/delivery.js";

const SLOT = { harness: "pi", provider: "x", model: "y", permissions: "read-only" };
const WRITERS = 6;
const EACH = 12;
const url = (name: string): string => JSON.stringify(pathToFileURL(resolve("dist", "src", `${name}.js`)).href);

async function withHome(fn: (ctx: { root: string; home: string; env: NodeJS.ProcessEnv; read: (path: string) => any }) => void | Promise<void>): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "idu-saves-"));
	const home = join(root, "home");
	mkdirSync(join(home, "fleets"), { recursive: true });
	const env: NodeJS.ProcessEnv = { ...process.env, IDU_HOME: home, HOME: root, USERPROFILE: root, IDU_SKIP_VERSION_CANARY: "1" };
	for (const key of Object.keys(env)) if (/^(idu_worker|idu_fleet|idupi_.*)$/i.test(key)) delete env[key];
	try {
		await fn({ root, home, env, read: (path) => JSON.parse(readFileSync(join(home, path), "utf8")) });
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
	}
}

/** Several processes that start saving at the same moment. `body` sees `w` (the process) and `i` (the save). */
async function race(env: NodeJS.ProcessEnv, imports: string, body: string): Promise<void> {
	const start = Date.now() + 2500;
	const ends = Array.from({ length: WRITERS }, (_, w) => {
		const code = `${imports}\nconst w=${w};while(Date.now()<${start});for(let i=0;i<${EACH};i++){${body}}`;
		const child = spawn(process.execPath, ["--input-type=module", "-e", code], { env, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
		let err = "";
		child.stderr.on("data", (chunk) => (err += chunk));
		return new Promise<string>((done) => child.on("close", (status) => done(status === 0 ? "" : err || `exit ${status}`)));
	});
	assert.deepEqual((await Promise.all(ends)).filter(Boolean), [], "no save fails");
}

test("a file in use for an instant is tried again, and what does not pass is said", () => {
	const failing = (code: string, times: number) => {
		let calls = 0;
		return {
			calls: () => calls,
			rename: () => {
				if (++calls <= times) throw Object.assign(new Error(code), { code });
			},
		};
	};
	for (const code of ["EPERM", "EACCES", "EBUSY"]) {
		const busy = failing(code, 3);
		renameOver("a", "b", busy.rename);
		assert.equal(busy.calls(), 4, code);
	}
	const always = failing("EPERM", Infinity);
	assert.throws(() => renameOver("a", "b", always.rename), /EPERM/);
	assert.equal(always.calls(), 7, "it does not try forever");
	const gone = failing("ENOENT", 1);
	assert.throws(() => renameOver("a", "b", gone.rename), /ENOENT/);
	assert.equal(gone.calls(), 1, "another error does not change by waiting");
});

test("slots, pins and account breakers saved at the same time are all kept", async () => {
	await withHome(async ({ root, home, env, read }) => {
		writeFileSync(join(home, "profiles.json"), JSON.stringify({ replaceDefaults: true, profiles: { "work-1": SLOT } }));
		await race(
			env,
			`import { bindProjectFleet, upsertFleetAgent } from ${url("fleets")}; import { openAccountBreaker } from ${url("remediations")};`,
			`upsertFleetAgent({ slotName: "s-"+w+"-"+i, profile: ${JSON.stringify(SLOT)}, backup: false });
			bindProjectFleet("default", ${JSON.stringify(root)}+"/p-"+w+"-"+i);
			openAccountBreaker({ accountKey: "a-"+w+"-"+i, errorClass: "QUOTA_EXHAUSTED", reason: "x" });`,
		);
		assert.equal(Object.keys(read("profiles.json").profiles).length, WRITERS * EACH + 1, "slots");
		assert.equal(Object.keys(read("fleets.json").projectBindings).length, WRITERS * EACH, "pins");
		assert.equal(Object.keys(read("remediations.json").accountBreakers).length, WRITERS * EACH, "breakers");
	});
});

test("folders the user keeps, marked at the same time are all kept", async () => {
	await withHome(async ({ home, env }) => {
		await race(
			env,
			`import { addDiskExclusions } from ${url("ecosystem/disk/exclusions")};`,
			`addDiskExclusions([{ path: "/keep/"+w+"-"+i }]);`,
		);
		const { loadDiskExclusions } = await import("../src/ecosystem/disk/exclusions.js");
		assert.equal(loadDiskExclusions({ iduHome: home }).length, WRITERS * EACH);
	});
});

test("deliveries that fail at the same time all stay in the queue", async () => {
	await withHome(async ({ root, home, env }) => {
		const file = join(root, "f-");
		for (let w = 0; w < WRITERS; w++) for (let i = 0; i < EACH; i++) writeFileSync(`${file}${w}-${i}`, "x");
		await race(
			{ ...env, IDUPI_TOKEN: "test-token" },
			`import { defaultDeliveryDeps, deliverToIdupi } from ${url("delivery")}; const deps={...defaultDeliveryDeps(),fetch:async()=>{throw new Error("off")}};`,
			`const r=await deliverToIdupi(${JSON.stringify(file)}+w+"-"+i,deps,{force:true}); if(r.status!=="pending"||/could not/.test(r.reason)) throw new Error(r.reason);`,
		);
		assert.equal(readPendingDeliveries(join(home, "deliveries-pending.jsonl")).length, WRITERS * EACH);
	});
});

test("a delivery queued while the others are sent again is not lost", async () => {
	await withHome(async ({ root, home }) => {
		const path = (name: string): string => join(root, name);
		for (const name of ["old", "again", "new", "refused"]) writeFileSync(path(name), "x");
		// The clock does not move: two entries are never told apart by their time.
		const down = { ...defaultDeliveryDeps(), env: { IDUPI_TOKEN: "test-token" }, pendingPath: join(home, "q.jsonl"), now: () => new Date(0), fetch: (async () => { throw new Error("off"); }) as typeof fetch };
		for (const name of ["old", "again", "refused"]) await deliverToIdupi(path(name), down, { force: true });
		const queued = readFileSync(down.pendingPath, "utf8");
		writeFileSync(down.pendingPath, `${queued}${JSON.stringify({ ...JSON.parse(queued.split("\n")[0]), queuedAt: "repeated" })}\nnot readable\n`);
		const up = {
			...down,
			fetch: (async (_url: unknown, init: { body: string }) => {
				const sent = JSON.parse(init.body).name;
				if (sent === "old") for (const name of ["new", "again"]) await deliverToIdupi(path(name), down, { force: true });
				return new Response("{}", { status: sent === "refused" ? 401 : 201 });
			}) as unknown as typeof fetch,
		};
		assert.deepEqual((await retryPendingDeliveries(up)).map((r) => r.status), ["delivered", "delivered", "failed"]);
		const left = readPendingDeliveries(down.pendingPath);
		assert.deepEqual(left.map((e) => e.name).sort(), ["again", "new", "refused"], "what was queued meanwhile stays, what was sent leaves");
		assert.match(readFileSync(down.pendingPath, "utf8"), /^not readable$/m, "a line nobody understands is kept");
		assert.match(left.find((e) => e.name === "refused")?.reason ?? "", /rejected the token/, "with its latest reason");
	});
});

test("a process that dies while saving does not block the next one", async () => {
	await withHome(({ env }) => {
		const run = (body: string) =>
			spawnSync(process.execPath, ["--input-type=module", "-e", `import { withHomeLock } from ${url("home-lock")};${body}`], { env, encoding: "utf8", windowsHide: true });
		assert.notEqual(run(`withHomeLock(() => process.kill(process.pid, "SIGKILL"));`).status, 0);
		const started = Date.now();
		const next = run(`console.log(withHomeLock(() => withHomeLock(() => "saved")));`);
		assert.equal(next.stdout.trim(), "saved", next.stderr);
		assert.equal(next.stderr, "", "and it says nothing");
		assert.ok(Date.now() - started < 5000);
	});
});

test("the turn is given back after an error, and a home has one turn however it is written", async () => {
	await withHome(({ root, home }) => {
		assert.throws(() => withHomeLock(() => { throw new Error("mine"); }, home), /mine/);
		const other = process.platform === "win32" ? home.toUpperCase() : join(root, ".", "home", "..", "home");
		const started = Date.now();
		assert.equal(withHomeLock(() => withHomeLock(() => "saved", other), home), "saved");
		assert.ok(Date.now() - started < 5000);
	});
});

test("a lock file that cannot be used gives one clear line", async () => {
	await withHome(({ root, home, env }) => {
		mkdirSync(join(home, "locks", "saves.sqlite"), { recursive: true });
		const cli = (...args: string[]) => spawnSync(process.execPath, [resolve("dist", "src", "cli.js"), ...args], { cwd: root, env, encoding: "utf8", windowsHide: true });
		for (const damage of [() => {}, () => { rmSync(join(home, "locks", "saves.sqlite"), { recursive: true }); writeFileSync(join(home, "locks", "saves.sqlite"), "not a database ".repeat(100)); }]) {
			damage();
			const { status, stderr } = cli("fleet", "bind", "default");
			assert.equal(status, 1);
			assert.match(stderr, /^Error: No guardé nada: no pude usar .*saves\.sqlite.*Bórralo/);
			assert.doesNotMatch(stderr, /\n\s+at /);
		}
		// What idu-pi notes while it works is still saved.
		openAccountBreaker({ accountKey: "a", errorClass: "QUOTA_EXHAUSTED", reason: "x", iduHome: home });
		assert.ok(JSON.parse(readFileSync(join(home, "remediations.json"), "utf8")).accountBreakers.a);
	});
});

test("nothing is written through a link that leaves the project", async () => {
	await withHome(({ root, env }) => {
		const project = join(root, "project");
		const outside = join(root, "outside");
		for (const dir of [project, outside, join(project, "real")]) mkdirSync(dir);
		// A junction needs no special permission on Windows.
		symlinkSync(outside, join(project, ".idu"), "junction");
		symlinkSync(outside, join(project, "audit"), "junction");
		symlinkSync(join(project, "real"), join(project, "inner"), "junction");
		symlinkSync(join(root, "nowhere"), join(project, "broken"), "junction");
		const cli = (...args: string[]) => spawnSync(process.execPath, [resolve("dist", "src", "cli.js"), ...args], { cwd: project, env, encoding: "utf8", windowsHide: true });
		assert.equal(cli("fleet", "create", "extra", "--empty").status, 0);
		const bind = cli("fleet", "bind", "extra", "--local");
		assert.equal(bind.status, 1, bind.stdout);
		assert.match(bind.stderr, /^Error: No escribo en .*\.idu.*enlace.*fuera del proyecto/);
		assert.equal(existsSync(join(outside, "fleet")), false);

		for (const path of ["audit/visual-qa.json", "audit", "broken/x.json", "broken"]) assert.throws(() => assertStaysInside(project, join(project, path)), /fuera del proyecto/, path);
		for (const path of ["inner/x.json", "real/x.json", "not-yet/x.json"]) assert.doesNotThrow(() => assertStaysInside(project, join(project, path)), path);

		const fresh = join(root, "not", "yet");
		assert.equal(cli("fleet", "bind", "extra", "--local", "--cwd", fresh).status, 0, "a folder that does not exist yet is created, as before");
		assert.equal(readFileSync(join(fresh, ".idu", "fleet"), "utf8"), "extra\n");
		// A hard link is a second name of the same file: the marker gets a file of its own.
		const twin = join(root, "twin");
		linkSync(join(fresh, ".idu", "fleet"), twin);
		assert.equal(cli("fleet", "bind", "default", "--local", "--cwd", fresh).status, 0);
		assert.equal(readFileSync(twin, "utf8"), "extra\n");
	});
});

test("a linked file is replaced, and what it points to is left as it was", async (t) => {
	await withHome(({ root, home, env }) => {
		const victim = join(root, "victim");
		const project = join(root, "project");
		mkdirSync(join(project, ".idu"), { recursive: true });
		writeFileSync(victim, "ORIGINAL");
		try {
			symlinkSync(victim, join(home, "profiles.json"), "file");
		} catch {
			return t.skip("this Windows user cannot create file links");
		}
		symlinkSync(victim, join(project, ".idu", "fleet"), "file");
		const cli = (...args: string[]) => spawnSync(process.execPath, [resolve("dist", "src", "cli.js"), ...args], { cwd: project, env, encoding: "utf8", windowsHide: true });
		assert.equal(cli("setup", "profiles-init", "--force").status, 0);
		assert.equal(readFileSync(victim, "utf8"), "ORIGINAL");
		assert.ok(JSON.parse(readFileSync(join(home, "profiles.json"), "utf8")).profiles);
		assert.equal(cli("fleet", "create", "extra", "--empty").status, 0);
		assert.equal(cli("fleet", "bind", "extra", "--local").status, 1, "a link out of the project is refused");
		assert.equal(readFileSync(victim, "utf8"), "ORIGINAL");
		const own = join(project, "notes.md");
		writeFileSync(own, "MINE");
		rmSync(join(project, ".idu", "fleet"));
		symlinkSync(own, join(project, ".idu", "fleet"), "file");
		assert.equal(cli("fleet", "bind", "extra", "--local").status, 0);
		assert.equal(readFileSync(own, "utf8"), "MINE", "a link inside the project is replaced");
		assert.equal(readFileSync(join(project, ".idu", "fleet"), "utf8"), "extra\n");
		mkdirSync(join(project, "shots"));
		assert.doesNotThrow(() => assertFolderStaysInside(project, join(project, "shots")));
		symlinkSync(victim, join(project, "shots", "metrics.json"), "file");
		assert.throws(() => assertFolderStaysInside(project, join(project, "shots")), /metrics\.json/);
	});
});
