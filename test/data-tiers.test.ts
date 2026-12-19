import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { classifyModelDataPolicy, detectDataFloor, higherTier, isPolicyAllowed } from "../src/data-tiers.js";
import { createFleet, listFleets, resolveEffectiveFleet, setFleetTier, upsertFleetAgent } from "../src/fleets.js";
import { routeFleetByTier } from "../src/tier-routing.js";
import { CrossCliProcessManager } from "../src/process-manager.js";
import { installProfilesConfig } from "../src/setup.js";
import { DEFAULT_PROFILES } from "../src/config-defaults.js";
import { applyOptimization } from "../src/optimizer/runner.js";
import { handleDelegateParallel } from "../src/mcp-handlers.js";
import type { IduProfile } from "../src/types.js";

const CATALOG = {
	"opencode-go": { models: { paid: { id: "paid", cost: { input: 1, output: 2 } } } },
	opencode: { models: { hidden: { id: "hidden", cost: { input: 0, output: 0 } } } },
	"acme-coding-plan": { models: { x: { id: "x", cost: { input: 0, output: 0 } } } },
};
const COMMANDCODE_CATALOG = {
	body: {
		data: [
			{ id: "deepseek/deepseek-v4.1-flash", pricing: { inputCost: 0.15, outputCost: 0.6 } },
			{ id: "acme/gift", pricing: { inputCost: 0, outputCost: 0 } },
		],
	},
};
const PAID: IduProfile = { harness: "opencode", model: "opencode-go/paid", permissions: "read-only" };
const PRIVATE_FREE: IduProfile = { harness: "opencode", model: "opencode-go/muse-ember-1.1-free", permissions: "read-only" };
const OPEN_FREE: IduProfile = { harness: "opencode", model: "opencode/iceman-free", permissions: "read-only" };

/** Isolated IDU_HOME with a fresh price catalog, so no test reads the real machine. */
async function withHome(fn: (ctx: { iduHome: string; project: string }) => void | Promise<void>): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "idu-tiers-test-"));
	const iduHome = join(root, "idu-home");
	const project = join(root, "project");
	mkdirSync(join(iduHome, "cache"), { recursive: true });
	mkdirSync(project);
	writeFileSync(join(iduHome, "cache", "models-dev.json"), JSON.stringify(CATALOG));
	const catalogDir = join(root, ".commandcode", "cache", "model-catalog", "v1");
	mkdirSync(catalogDir, { recursive: true });
	writeFileSync(join(catalogDir, "catalog.json"), JSON.stringify(COMMANDCODE_CATALOG));
	const prev = { home: process.env.IDU_HOME, fleet: process.env.IDU_FLEET };
	// os.homedir() reads these, and Command Code keeps its price catalog there.
	const prevUser = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
	process.env.HOME = process.env.USERPROFILE = root;
	process.env.IDU_HOME = iduHome;
	delete process.env.IDU_FLEET;
	try {
		await fn({ iduHome, project });
	} finally {
		if (prev.home === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = prev.home;
		if (prev.fleet !== undefined) process.env.IDU_FLEET = prev.fleet;
		for (const key of ["HOME", "USERPROFILE"] as const) {
			if (prevUser[key] === undefined) delete process.env[key];
			else process.env[key] = prevUser[key];
		}
		rmSync(root, { recursive: true, force: true });
	}
}

function writeFleet(iduHome: string, name: string, profiles: Record<string, IduProfile>, tier?: string): void {
	const path = name === "default" ? join(iduHome, "profiles.json") : join(iduHome, "fleets", `${name}.json`);
	mkdirSync(join(iduHome, "fleets"), { recursive: true });
	writeFileSync(path, JSON.stringify({ replaceDefaults: true, ...(tier ? { tier } : {}), profiles }));
}

function writeThreeTiers(iduHome: string): void {
	writeFleet(iduHome, "default", { "work-1": PRIVATE_FREE, "explore-1": PAID }, "normal");
	writeFleet(iduHome, "critico", { "work-1": PAID, "explore-1": PAID }, "critico");
	writeFleet(iduHome, "libre", { "work-1": OPEN_FREE }, "libre");
}

/* S1, S4: what each model may see */

test("model data policy separates paid, private free, data-capturing and unverified models", async () => {
	await withHome(() => {
		const policy = (harness: string, model?: string, provider?: string) =>
			classifyModelDataPolicy({ harness, model, provider } as IduProfile);
		assert.equal(policy("opencode", "opencode-go/paid"), "paid");
		assert.equal(policy("opencode", "opencode-go/paid#max"), "paid");
		assert.equal(policy("antigravity", "gemini-4-neon-xhigh"), "paid");
		assert.equal(policy("claude"), "paid");
		assert.equal(policy("commandcode", "deepseek/deepseek-v4.1-flash"), "paid");
		assert.equal(policy("pi", "x", "acme-coding-plan"), "paid");
		assert.equal(policy("opencode", "opencode-go/muse-ember-1.1-free"), "free-private");
		assert.equal(policy("opencode", "opencode/deepseek-v4.1-flash-free#max"), "free-private");
		// The same model through a route whose terms were not checked is not private.
		assert.equal(policy("opencode", "openrouter/meta/muse-ember-1.1:free"), "open");
		assert.equal(policy("pi", "meta/muse-ember-1.1:free", "openrouter"), "open");
		assert.equal(policy("opencode", "opencode/iceman-free"), "open");
		assert.equal(policy("opencode", "opencode/big-pickle"), "open");
		assert.equal(policy("opencode", "opencode/hidden"), "open", "price 0 without a free name");
		assert.equal(policy("opencode", "opencode-go/muse-spark-1.3-contributor"), "open", "paid but trains on the data");
		assert.equal(policy("opencode", "opencode-go/never-seen"), "unverified");
		assert.equal(policy("opencode"), "unverified");
		// Without a known price nothing proves a model is paid, whatever the gateway.
		assert.equal(policy("pi", "deepseek/deepseek-v4.1-flash", "commandcode"), "paid");
		assert.equal(policy("commandcode", "command-code/deepseek/deepseek-v4.1-flash"), "paid");
		assert.equal(policy("mcode", "custom_provider:opencode-go/paid"), "paid");
		assert.equal(policy("commandcode", "acme/gift"), "open");
		assert.equal(policy("commandcode", "acme/never-seen"), "unverified");
		assert.equal(policy("opencode", "groq/never-seen"), "unverified");
		assert.equal(policy("kilo", "kilo/never-seen"), "unverified");
		assert.equal(policy("pi", "bare-model"), "unverified");
		assert.equal(policy("opencode", "opencode-go/paid #max"), "paid");
	});
});

test("a price catalog past its daily refresh still proves a model is paid", async () => {
	await withHome(({ iduHome }) => {
		const days = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000);
		const catalog = join(iduHome, "cache", "models-dev.json");
		// OpenCode keeps its own, often older, copy that may not know the model yet.
		const openCode = join(iduHome, "..", ".cache", "opencode");
		mkdirSync(openCode, { recursive: true });
		writeFileSync(join(openCode, "models.json"), JSON.stringify({ "opencode-go": { models: { old: { id: "old", cost: { input: 1, output: 1 } } } } }));
		utimesSync(catalog, days(5), days(5));
		assert.equal(classifyModelDataPolicy(PAID), "paid");
		assert.equal(classifyModelDataPolicy({ ...PAID, model: "opencode/hidden" }), "open");
		assert.equal(classifyModelDataPolicy({ ...PAID, model: "opencode-go/never-seen" }), "unverified");
		rmSync(catalog);
		assert.equal(classifyModelDataPolicy({ ...PAID, model: "opencode-go/old" }), "paid", "OpenCode's copy is the fallback");
	});
});

test("critico allows only paid models, normal adds private free ones, libre takes any", () => {
	const allowed = (tier: "critico" | "normal" | "libre") =>
		(["paid", "free-private", "open", "unverified"] as const).filter((p) => isPolicyAllowed(p, tier));
	assert.deepEqual(allowed("critico"), ["paid"]);
	assert.deepEqual(allowed("normal"), ["paid", "free-private"]);
	assert.deepEqual(allowed("libre"), ["paid", "free-private", "open", "unverified"]);
	assert.equal(higherTier("normal", "critico"), "critico");
	assert.equal(higherTier(undefined, "normal"), "normal");
});

/* S3: the floor */

test("keys, login, payments, customer data and security raise the floor to critico; the rest is normal", () => {
	const floor = (task: string, contextFiles: string[] = []) => detectDataFloor({ task, contextFiles }).tier;
	for (const task of [
		"Revisa el login y las contraseñas",
		"Rotate the API key of the gateway",
		"Arregla la pasarela de pagos con Stripe",
		"Exporta los datos de clientes a CSV",
		"Audita la seguridad del servidor",
		"Find vulnerabilities in the upload handler",
		"Lee el archivo .env y dime qué falta",
		"Revisa el inicio de sesión",
		"Exporta datos del cliente",
		"Gestiona los cobros",
		"Arregla el pago con tarjeta",
		"Rota las claves del servicio",
		"Audita la ciberseguridad",
		"Rotate the service keys",
	]) assert.equal(floor(task), "critico", task);
	for (const task of [
		"Escanea el computador y ordena las descargas",
		"Haz git checkout de main y cuenta los tokens usados",
		"Crea una interfaz con animación 3D",
		"Review the author field in the table",
		"Resume los puntos clave del proyecto",
		"Busca la palabra clave del párrafo",
		"Mueve las tarjetas del dashboard",
		"Resume esta sesión de trabajo",
	]) assert.equal(floor(task), "normal", task);
	assert.equal(floor("Resume este archivo", ["config/.env.local"]), "critico");
	assert.equal(floor("Resume este archivo", ["C:\\proj\\certs\\server.pem"]), "critico");
	assert.equal(floor("Resume este archivo", ["src/index.ts"]), "normal");
	assert.equal(detectDataFloor({ task: "sigue", sessionTier: "critico" }).tier, "critico");
	assert.match(detectDataFloor({ task: "Revisa el login" }).reason, /login/i);
});

/* S2, S3, S4, S6: routing */

test("without any tiered fleet, routing changes nothing", async () => {
	await withHome(({ iduHome, project }) => {
		writeFleet(iduHome, "default", { "work-1": OPEN_FREE });
		const routed = routeFleetByTier({ task: "Revisa las contraseñas", profileName: "work-1", workingDir: project });
		assert.equal(routed.effective.fleetName, "default");
		assert.equal(routed.tier, undefined);
	});
});

test("the task moves to the tier it needs by itself, and stays put when the fleet already covers it", async () => {
	await withHome(({ iduHome, project }) => {
		writeThreeTiers(iduHome);
		const route = (task: string, fleet?: string) => routeFleetByTier({ task, fleet, profileName: "work-1", workingDir: project });
		const normal = route("Crea una interfaz");
		assert.deepEqual([normal.effective.fleetName, normal.tier], ["default", "normal"]);
		const critical = route("Revisa las contraseñas");
		assert.deepEqual([critical.effective.fleetName, critical.tier], ["critico", "critico"]);
		assert.match(critical.reason ?? "", /contrasenas|contraseñas/i);
		// Going up on purpose is always allowed.
		assert.equal(route("Crea una interfaz", "critico").tier, "critico");
	});
});

test("an environment or project fleet below the floor is raised, an explicit one is refused", async () => {
	await withHome(({ iduHome, project }) => {
		writeThreeTiers(iduHome);
		const request = { task: "Crea una interfaz", profileName: "work-1", workingDir: project };
		assert.throws(() => routeFleetByTier({ ...request, fleet: "libre" }), /libre.*contenedor/is);
		assert.throws(() => routeFleetByTier({ ...request, task: "Revisa el login", fleet: "default" }), /critico/);
		process.env.IDU_FLEET = "libre";
		try {
			assert.equal(routeFleetByTier(request).effective.fleetName, "default");
		} finally {
			delete process.env.IDU_FLEET;
		}
	});
});

test("a model the tier forbids is refused at dispatch even when the file says otherwise", async () => {
	await withHome(({ iduHome, project }) => {
		writeThreeTiers(iduHome);
		writeFleet(iduHome, "critico", { "work-1": PRIVATE_FREE }, "critico");
		assert.throws(
			() => routeFleetByTier({ task: "Revisa el login", profileName: "work-1", workingDir: project }),
			/muse-ember-1\.1-free.*critico/is,
		);
		writeFleet(iduHome, "default", { "work-1": OPEN_FREE }, "normal");
		assert.throws(
			() => routeFleetByTier({ task: "Crea una interfaz", profileName: "work-1", workingDir: project }),
			/iceman-free.*normal/is,
		);
	});
});

test("an untiered fleet is judged by the slot's model", async () => {
	await withHome(({ iduHome, project }) => {
		writeThreeTiers(iduHome);
		writeFleet(iduHome, "mia", { "work-1": OPEN_FREE, "explore-1": PAID });
		const request = { task: "Crea una interfaz", fleet: "mia", workingDir: project };
		assert.equal(routeFleetByTier({ ...request, profileName: "explore-1" }).effective.fleetName, "mia");
		assert.throws(() => routeFleetByTier({ ...request, profileName: "work-1" }), /iceman-free/);
	});
});

test("a missing critico fleet or a misspelled tier stops the run instead of lowering the bar", async () => {
	await withHome(({ iduHome, project }) => {
		writeFleet(iduHome, "default", { "work-1": PAID }, "normal");
		const request = { task: "Revisa el login", profileName: "work-1", workingDir: project };
		assert.throws(() => routeFleetByTier(request), /critico.*fleet create/is);
		writeFleet(iduHome, "critico", { "work-1": OPEN_FREE }, "critcio");
		assert.throws(() => routeFleetByTier(request), /critcio/);
	});
});

test("a damaged fleet file that declared a tier stops the run; one without a tier changes nothing", async () => {
	await withHome(({ iduHome, project }) => {
		writeFleet(iduHome, "default", { "work-1": OPEN_FREE });
		const request = { task: "Revisa las contraseñas", profileName: "work-1", workingDir: project };
		const path = join(iduHome, "fleets", "critico.json");
		writeFileSync(path, '{"profiles": {}, roto');
		assert.equal(routeFleetByTier(request).tier, undefined);
		writeFileSync(path, '{"tier": "critico", roto');
		assert.throws(() => routeFleetByTier(request), /critico\.json.*dañado/s);
	});
});

/* S4: the same rule when a slot is saved */

test("a tiered fleet refuses to save a model its tier forbids and leaves the file untouched", async () => {
	await withHome(({ iduHome }) => {
		writeThreeTiers(iduHome);
		const path = join(iduHome, "fleets", "critico.json");
		const before = readFileSync(path, "utf8");
		const files = readdirSync(join(iduHome, "fleets"));
		assert.throws(() => upsertFleetAgent({ fleet: "critico", slotName: "work-1", profile: PRIVATE_FREE }), /critico/);
		assert.equal(readFileSync(path, "utf8"), before);
		assert.deepEqual(readdirSync(join(iduHome, "fleets")), files, "no backup for a refused write");
		upsertFleetAgent({ fleet: "default", slotName: "work-1", profile: PRIVATE_FREE });
		assert.equal(resolveEffectiveFleet({ fleet: "default" }).config.tier, "normal", "saving a slot keeps the tier");
	});
});

test("setFleetTier marks a fleet, lists the slots it will refuse, and createFleet does not copy the tier", async () => {
	await withHome(({ iduHome }) => {
		writeFleet(iduHome, "default", { "work-1": PRIVATE_FREE, "explore-1": PAID });
		assert.deepEqual(setFleetTier("default", "normal").blockedSlots, []);
		createFleet({ name: "critico" });
		assert.equal(resolveEffectiveFleet({ fleet: "critico" }).config.tier, undefined);
		assert.deepEqual(setFleetTier("critico", "critico").blockedSlots.map((s) => s.slot), ["work-1"]);
		assert.equal(listFleets().find((f) => f.name === "critico")?.tier, "critico");
		setFleetTier("critico", null);
		assert.equal(listFleets().find((f) => f.name === "critico")?.tier, undefined);
	});
});

/* S4: the gate sits inside delegate(), before anything is spawned or written */

test("delegate() refuses libre for a project before it writes a session", async () => {
	await withHome(async ({ iduHome, project }) => {
		writeThreeTiers(iduHome);
		const worker = process.env.IDU_WORKER;
		delete process.env.IDU_WORKER;
		try {
			await assert.rejects(
				CrossCliProcessManager.getInstance().delegate(
					{ task: "Crea una interfaz", profile: "work-1", fleet: "libre", workingDir: project },
					true,
				),
				/contenedor/,
			);
		} finally {
			if (worker !== undefined) process.env.IDU_WORKER = worker;
		}
	});
});

/* S5: a session remembers its tier across runs, through the real runner and CLI */

const CLI = resolve("dist", "src", "cli.js");
function cli(iduHome: string, args: string[]): { status: number | null; out: string } {
	const env: NodeJS.ProcessEnv = { ...process.env, IDU_HOME: iduHome, IDU_SKIP_VERSION_CANARY: "1" };
	delete env.IDU_WORKER;
	delete env.IDU_FLEET;
	// No harness on PATH: if the gate ever lets one of these through, no real model runs.
	for (const key of Object.keys(env)) if (/^path$/i.test(key)) env[key] = "";
	const run = spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8", windowsHide: true });
	return { status: run.status, out: `${run.stdout}\n${run.stderr}` };
}

test("a resumed or child session of a critical run cannot drop to a lower tier with a bare 'sigue'", async () => {
	await withHome(({ iduHome, project }) => {
		writeThreeTiers(iduHome);
		for (const dir of ["sessions", "logs", "runtime"]) mkdirSync(join(iduHome, dir), { recursive: true });
		const runId = "IDU-TIER-1";
		const path = (dir: string, ext: string) => join(iduHome, dir, `${runId}.${ext}`);
		const base = {
			runId,
			sessionId: "sess-tier",
			command: process.execPath,
			args: ["-e", "process.exit(1)"],
			startedAt: new Date().toISOString(),
			logPath: path("logs", "log"),
		};
		writeFileSync(path("sessions", "json"), JSON.stringify({
			...base,
			request: { task: "Revisa el login", profile: "work-1", fleet: "critico", workingDir: project },
			tier: "critico",
			tierReason: "test",
			profile: PAID,
			status: "running",
			exitCode: null,
		}));
		writeFileSync(path("runtime", "spec.json"), JSON.stringify({
			...base,
			harness: "opencode",
			workingDir: project,
			env: { IDU_HOME: iduHome, IDU_WORKER: "true" },
			sessionPath: path("sessions", "json"),
			pidPath: path("runtime", "pid"),
			runnerPidPath: path("runtime", "runner.pid"),
			specPath: path("runtime", "spec.json"),
			timeoutMs: 30_000,
			hardCapMs: 60_000,
		}));
		spawnSync(process.execPath, [resolve("dist", "src", "runner.js"), "--spec", path("runtime", "spec.json")], {
			env: { ...process.env, IDU_HOME: iduHome },
			windowsHide: true,
		});
		const entry = JSON.parse(readFileSync(join(iduHome, "sessions", "tree.jsonl"), "utf8").trim().split("\n").at(-1)!).entry;
		assert.equal(entry.tier, "critico", "even a failed run marks the session");

		for (const flag of ["--session", "--parent"]) {
			const resumed = cli(iduHome, ["delegate", "sigue", "--profile", "work-1", "--fleet", "default", flag, "sess-tier", "--cwd", project]);
			assert.notEqual(resumed.status, 0, flag);
			assert.match(resumed.out, /necesita el nivel "critico".*sesión/s, flag);
		}
	});
});

test("fleet tier shows, sets and clears tiers; create --tier makes the fleet and names the slots to change", async () => {
	await withHome(({ iduHome }) => {
		writeFleet(iduHome, "default", { "work-1": PRIVATE_FREE, "explore-1": PAID });
		assert.match(cli(iduHome, ["fleet", "tier"]).out, /default\s+sin nivel/);
		assert.match(cli(iduHome, ["fleet", "--help"]).out, /critico: .*pagos.*normal: .*proyectos.*libre: .*contenedor/s);
		assert.match(cli(iduHome, ["fleet", "tier", "default", "normal"]).out, /"default".*"normal"/);
		const created = cli(iduHome, ["fleet", "create", "critico", "--tier", "critico"]);
		assert.equal(created.status, 0, created.out);
		assert.match(created.out, /work-1.*muse-ember-1\.1-free/s);
		assert.doesNotMatch(created.out, /explore-1/);
		const status = JSON.parse(cli(iduHome, ["fleet", "tier", "--json"]).out);
		assert.deepEqual(
			status.map((f: { name: string; tier: string | null; blockedSlots: unknown[] }) => [f.name, f.tier, f.blockedSlots.length]),
			[["default", "normal", 0], ["critico", "critico", 1]],
		);
		const fixed = cli(iduHome, ["fleet", "set-agent", "work-1", "--fleet", "critico", "--model", "opencode-go/muse-ember-1.1-free", "--harness", "opencode"]);
		assert.notEqual(fixed.status, 0, "set-agent refuses the free model");
		assert.match(cli(iduHome, ["fleet", "tier", "critico", "none"]).out, /sin nivel/);
		const bad = cli(iduHome, ["fleet", "create", "otra", "--tier", "critcio"]);
		assert.notEqual(bad.status, 0);
		assert.equal(listFleets().some((f) => f.name === "otra"), false, "an invalid tier creates nothing");
		assert.match(cli(iduHome, ["fleet", "list"]).out, /default/);
	});
});

test("optimize --apply skips a model the fleet's tier forbids and leaves the file untouched", async () => {
	await withHome(({ iduHome }) => {
		writeThreeTiers(iduHome);
		const recommend = (model: string) => ({
			runId: "run-1",
			fleetName: "critico",
			userConfigUntouched: true,
			recommendations: [{
				profileName: "work-1",
				action: "update",
				applyAllowed: true,
				reason: "better",
				current: { harness: PAID.harness, model: PAID.model },
				recommended: { harness: "opencode", model, description: "new" },
			}],
		}) as unknown as NonNullable<Parameters<typeof applyOptimization>[0]>["runResult"];
		const path = join(iduHome, "fleets", "critico.json");
		const before = readFileSync(path, "utf8");
		const options = { fleet: "critico", optimizeDir: join(iduHome, "opt"), ignoreCooldown: true };
		const refused = applyOptimization({ ...options, runResult: recommend(PRIVATE_FREE.model!) });
		assert.deepEqual(refused.updatedProfiles, []);
		assert.match(refused.skippedProfiles[0].reason, /muse-ember-1\.1-free.*critico/);
		assert.equal(refused.backupPath, null);
		assert.equal(readFileSync(path, "utf8"), before);
		const applied = applyOptimization({ ...options, runResult: recommend("opencode-go/paid#max") });
		assert.equal(applied.updatedProfiles.length, 1, "an allowed model still applies");
	});
});

test("a refused task in a parallel batch does not hide the runs already launched", async () => {
	await withHome(async () => {
		const manager = CrossCliProcessManager.getInstance();
		const original = manager.delegate;
		manager.delegate = (async (req: { task: string; profile: string }) => {
			if (req.task === "refused") throw new Error("Delegación bloqueada");
			return { runId: "IDU-OK", profile: req.profile, status: "completed" };
		}) as unknown as typeof manager.delegate;
		try {
			const call = async (tasks: string[]) =>
				(await handleDelegateParallel({ tasks: tasks.map((task) => ({ task, profile: "work-1" })) })) as { content: Array<{ text: string }> };
			const results = JSON.parse((await call(["ok", "refused"])).content[0].text);
			assert.equal(results[0].runId, "IDU-OK");
			assert.deepEqual(results[1], { profile: "work-1", status: "failed", error: "Delegación bloqueada" });
			await assert.rejects(call(["refused"]), /bloqueada/, "with nothing launched the call still fails");
		} finally {
			manager.delegate = original;
		}
	});
});

test("the tier of a session survives while its run is active, from another folder and by its native id", async () => {
	await withHome(({ iduHome, project }) => {
		writeThreeTiers(iduHome);
		const sessions = join(iduHome, "sessions");
		mkdirSync(sessions, { recursive: true });
		const record = { runId: "IDU-LIVE", sessionId: "sess-live", tier: "critico", status: "running", request: { task: "x", workingDir: project } };
		writeFileSync(join(sessions, "IDU-LIVE.json"), JSON.stringify(record));
		writeFileSync(join(sessions, "IDU-TORN.json"), '{"sessionId": "sess-live", "tier"');
		const entry = { sessionId: "sess-old", nativeSessionId: "ses_native", profile: "work-1", harness: "opencode", workingDir: iduHome, tier: "critico", runs: [] };
		writeFileSync(join(sessions, "tree.jsonl"), `${JSON.stringify({ key: `${iduHome}::sess-old`, entry })}\n`);
		const delegate = (...args: string[]) =>
			cli(iduHome, ["delegate", "sigue", "--profile", "work-1", "--fleet", "default", "--cwd", project, ...args]);
		for (const args of [
			["--session", "sess-live", "--fork"],
			["--parent", "sess-live"],
			["--session", "sess-old"],
			["--parent", "ses_native"],
		]) {
			const run = delegate(...args);
			assert.notEqual(run.status, 0, args.join(" "));
			assert.match(run.out, /necesita el nivel "critico".*sesión/s, args.join(" "));
		}
	});
});

test("profiles-init never adds a slot the fleet's tier forbids, and --force keeps the tier", async () => {
	await withHome(({ iduHome }) => {
		const profilesPath = join(iduHome, "profiles.json");
		const read = () => JSON.parse(readFileSync(profilesPath, "utf8"));
		const refused = (name: string) => classifyModelDataPolicy(DEFAULT_PROFILES.profiles[name]) !== "paid";
		const [blocked, allowed] = [true, false].map((want) => Object.keys(DEFAULT_PROFILES.profiles).filter((n) => refused(n) === want));
		assert.ok(blocked.length > 0 && allowed.length > 0);

		writeFleet(iduHome, "default", { "work-1": PAID }, "critico");
		const merged = installProfilesConfig({ profilesPath, merge: true });
		assert.deepEqual(merged.added, allowed.filter((n) => n !== "work-1"));
		assert.match(merged.summary, new RegExp(`critico.*${blocked.find((n) => n !== "work-1")}`));
		assert.deepEqual(Object.keys(read().profiles).filter((n) => n !== "work-1" && refused(n)), []);

		const before = readFileSync(profilesPath, "utf8");
		const again = installProfilesConfig({ profilesPath, merge: true });
		assert.equal(again.status, "exists");
		assert.match(again.summary, /critico/);
		assert.equal(readFileSync(profilesPath, "utf8"), before);

		installProfilesConfig({ profilesPath, force: true });
		assert.equal(read().tier, "critico");
		assert.deepEqual(Object.keys(read().profiles), allowed);
	});
});

test("owner-verified exact route permits a custom gateway at normal tier", async () => {
	await withHome(({ iduHome }) => {
		writeFileSync(join(iduHome, "config.json"), JSON.stringify({
			version: "test",
			oneOrchestratorRule: { enabled: true, allowRecursiveDelegation: false },
			clis: {},
			defaultTimeoutMs: 300_000,
			maxConcurrentWorkers: 1,
			verifiedModelRoutes: [
				{
					route: "open-design-hash/deepseek-v4.1-flash-1214",
					policy: "paid",
					source: "owner attestation: private relay, own API key, paid upstream models",
					verifiedAt: "2026-12-17",
				},
				{ route: "open-design-hash/*", policy: "paid", source: "x", verifiedAt: "2026-12-17" },
				{ route: "open-design-hash/no-source", policy: "paid", source: "", verifiedAt: "2026-12-17" },
				{ route: "open-design-hash/no-date", policy: "paid", source: "owner attestation", verifiedAt: "never" },
				{ route: "open-design-hash/bad-day", policy: "paid", source: "owner attestation", verifiedAt: "2026-02-30" },
				{ route: "open-design-hash/future", policy: "paid", source: "owner attestation", verifiedAt: "2999-01-01" },
			],
		}));
		const policy = (model: string) =>
			classifyModelDataPolicy({ harness: "opencode", model } as IduProfile);

		assert.equal(policy("open-design-hash/deepseek-v4.1-flash-1214"), "paid");
		assert.equal(isPolicyAllowed(policy("open-design-hash/deepseek-v4.1-flash-1214"), "normal"), true);
		assert.equal(policy("open-design-hash/other"), "unverified", "wildcards are not evidence");
		assert.equal(policy("open-design-hash/no-source"), "unverified", "source is required");
		assert.equal(policy("open-design-hash/no-date"), "unverified", "a verification date is a real date");
		assert.equal(policy("open-design-hash/bad-day"), "unverified", "a day that does not exist is not a date");
		assert.equal(policy("open-design-hash/future"), "unverified", "a verification cannot be in the future");
	});
});
