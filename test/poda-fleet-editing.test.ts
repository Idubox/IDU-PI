/** Editing an agent from PODA, with the real idu-pi command and a fleet of its own in a temporary home. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { spawnSync } from "node:child_process";
import { nextAvailableSlotName, upsertFleetAgent } from "../src/fleets.js";
import { idupiAgentPort } from "../src/poda/terminal/agents.js";

const PROFILE = { harness: "pi", provider: "nan", model: "kimi-k3.1-pro" };

function temporaryFleet(t: TestContext, replaceDefaults = true) {
	const root = mkdtempSync(join(tmpdir(), "poda-fleet-editing-"));
	const home = join(root, "home");
	const project = join(root, "project");
	const before = { home: process.env.IDU_HOME, fleet: process.env.IDU_FLEET };
	t.after(() => {
		if (before.home === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = before.home;
		if (before.fleet === undefined) delete process.env.IDU_FLEET;
		else process.env.IDU_FLEET = before.fleet;
		rmSync(root, { recursive: true, force: true });
	});
	delete process.env.IDU_FLEET;
	process.env.IDU_HOME = home;
	mkdirSync(join(home, "fleets"), { recursive: true });
	mkdirSync(project);
	const profiles = {
		"work-1": { ...PROFILE, permissions: "workspace", description: "ROL TRABAJO (1º): implementación." },
		"audit-1": { ...PROFILE, permissions: "read-only", timeoutMs: 1234567, description: "ROL AUDITORÍA (1º): revisión." },
		"consult-1": { ...PROFILE },
	};
	const file = join(home, "fleets", "prueba.json");
	const other = join(home, "profiles.json");
	writeFileSync(file, JSON.stringify({ name: "prueba", replaceDefaults, profiles }));
	writeFileSync(other, JSON.stringify({ replaceDefaults: true, profiles }));
	writeFileSync(join(home, "fleets.json"), JSON.stringify({ activeFleet: "prueba" }));
	const read = (path: string) => JSON.parse(readFileSync(path, "utf8")) as { profiles: Record<string, Record<string, unknown>> };
	return { project, other, otherBefore: readFileSync(other, "utf8"), saved: () => read(file).profiles };
}

test("a new function moves the agent to a name of that role, with its model and permissions, and only in this fleet", async (t) => {
	const f = temporaryFleet(t);
	const start = f.saved();
	const result = await idupiAgentPort().configureAgent!({ slot: "audit-1", workingDir: f.project, role: "Trabajo" });
	assert.deepEqual([result.ok, result.slot], [true, "work-2"], result.message);
	const now = f.saved();
	assert.deepEqual(Object.keys(now).sort(), ["consult-1", "work-1", "work-2"]);
	assert.deepEqual([now["work-1"], now["consult-1"]], [start["work-1"], start["consult-1"]], "nobody else changes");
	assert.deepEqual([now["work-2"]!.permissions, now["work-2"]!.model, now["work-2"]!.provider, now["work-2"]!.timeoutMs], ["read-only", PROFILE.model, PROFILE.provider, 1234567], "a worker that only read still only reads");
	assert.match(String(now["work-2"]!.description), /^ROL TRABAJO \(2º\)/);
	assert.equal(readFileSync(f.other, "utf8"), f.otherBefore, "the other fleet is not touched");
	// Another port, as after a restart, reads the same; and the way back gives the old name again.
	const listed = idupiAgentPort().list(f.project).find((agent) => agent.slot === "work-2")!;
	assert.deepEqual([listed.role, listed.canWrite], ["Trabajo", false]);
	const back = await idupiAgentPort().configureAgent!({ slot: "work-2", workingDir: f.project, role: "Auditoría" });
	assert.deepEqual([back.ok, back.slot, f.saved()["audit-1"]!.permissions], [true, "audit-1", "read-only"], back.message);
});

test("a profile that does not say its permissions does not get those of its new role", async (t) => {
	const f = temporaryFleet(t);
	const port = idupiAgentPort();
	assert.equal(port.list(f.project).find((agent) => agent.slot === "consult-1")!.canWrite, false);
	const result = await port.configureAgent!({ slot: "consult-1", workingDir: f.project, role: "Trabajo" });
	assert.deepEqual([result.slot, f.saved()["work-2"]!.permissions], ["work-2", "read-only"], result.message);
});

test("a window with an old list does not change the agent that now has that name, nor brings back one that moved", async (t) => {
	const f = temporaryFleet(t);
	const port = idupiAgentPort();
	const seen = port.list(f.project).find((agent) => agent.slot === "work-1")!;
	assert.equal((await port.configureAgent!({ slot: "work-1", workingDir: f.project, effort: "high", seen })).ok, true);
	const before = f.saved();
	const other = await port.configureAgent!({ slot: "audit-1", workingDir: f.project, permissions: "workspace", seen });
	assert.equal(other.ok, false);
	assert.match(other.message, /ya no es el que viste/);
	assert.throws(() => upsertFleetAgent({ fleet: "prueba", slotName: "audit-9", profile: { ...PROFILE, permissions: "read-only" } as never, mustExist: true }), /ya no está en la flota/);
	assert.deepEqual(f.saved(), before);
});

test("the command alone does not widen permissions either, and a name that still means an older slot is not taken", (t) => {
	const f = temporaryFleet(t);
	const cli = join(process.cwd(), "dist", "src", "cli.js");
	const ran = spawnSync(process.execPath, [cli, "fleet", "set-agent", "consult-1", "--role", "Trabajo", "--rename", "--fleet", "prueba"], { encoding: "utf8", windowsHide: true });
	assert.equal(ran.status, 0, ran.stderr);
	assert.equal(f.saved()["work-2"]!.permissions, "read-only");
	assert.equal(nextAvailableSlotName("Trabajo", { "work-mimo": PROFILE, "work-1": PROFILE, "work-2": PROFILE }), "work-4", "work-3 still finds work-mimo");
});

test("effort keeps the name, and what cannot be is explained and changes nothing", async (t) => {
	const f = temporaryFleet(t);
	const port = idupiAgentPort();
	const effort = await port.configureAgent!({ slot: "work-1", workingDir: f.project, effort: "high" });
	assert.deepEqual([effort.ok, effort.slot, f.saved()["work-1"]!.effort], [true, "work-1", "high"], effort.message);
	const before = f.saved();
	const wrong = await port.configureAgent!({ slot: "work-1", workingDir: f.project, harness: "claude" });
	assert.equal(wrong.ok, false);
	assert.match(wrong.message, /"claude" sin verificar para .*Claude Code solo habla/, "the reason reaches the screen");
	assert.equal((await port.configureAgent!({ slot: "work-1", workingDir: f.project, role: "--inventado" })).ok, false);
	assert.deepEqual(f.saved(), before);
});

test("another CLI alone is refused when it cannot run the model; with a model of its own both are saved, and the way back too", async (t) => {
	const f = temporaryFleet(t);
	const port = idupiAgentPort();
	const google = await port.configureAgent!({ slot: "audit-1", workingDir: f.project, harness: "antigravity", model: "gemini-helium-high" });
	assert.equal(google.ok, true, google.message);
	const alone = await port.configureAgent!({ slot: "audit-1", workingDir: f.project, harness: "claude" });
	assert.equal(alone.ok, false, "the model of Google stays, and Claude cannot run it");
	const seen = port.list(f.project).find((agent) => agent.slot === "audit-1")!;
	const both = await port.configureAgent!({ slot: "audit-1", workingDir: f.project, harness: "claude", model: "opus", seen });
	assert.equal(both.ok, true, both.message);
	const now = f.saved()["audit-1"]!;
	assert.deepEqual([now.harness, now.provider, now.model, now.permissions, now.timeoutMs], ["claude", "anthropic", "opus", "read-only", 1234567]);
	const back = await port.configureAgent!({ slot: "audit-1", workingDir: f.project, harness: "antigravity", model: "gemini-helium-high" });
	assert.deepEqual([back.ok, f.saved()["audit-1"]!.harness, f.saved()["audit-1"]!.provider], [true, "antigravity", undefined], back.message);
});

test("an agent that comes with idu-pi is not moved in a fleet that would bring it back", async (t) => {
	const f = temporaryFleet(t, false);
	const before = f.saved();
	const result = await idupiAgentPort().configureAgent!({ slot: "audit-1", workingDir: f.project, role: "Trabajo" });
	assert.equal(result.ok, false);
	assert.match(result.message, /viene de fábrica/);
	assert.deepEqual(f.saved(), before);
});
