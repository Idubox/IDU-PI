import assert from "node:assert/strict";
import test from "node:test";
import type { PodaAgentCall, PodaAgentInfo, PodaAgentPort, PodaAgentReply } from "../src/poda/terminal/agents.js";
import { callDelegateTool, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import { wordHashes, type PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { asksForChanges } from "../src/poda/terminal/intent.js";

const AGENTS: PodaAgentInfo[] = [
	{ slot: "explore-1", harness: "opencode", model: "m1", effort: null, role: "Exploración", canWrite: false },
	{ slot: "explore-2", harness: "commandcode", model: "m2", effort: null, role: "Exploración", canWrite: false },
	{ slot: "work-1", harness: "opencode", model: "m3", effort: null, role: "Trabajo", canWrite: true },
];

function setup(params: { reply?: Partial<PodaAgentReply>; blocked?: string[]; allowWrite?: boolean } = {}) {
	const sent: { slot: string; text: string }[] = [];
	const records: PodaDelegationRecord[] = [];
	let release: (() => void) | null = null;
	const port: PodaAgentPort = {
		list: () => AGENTS,
		availability: async () => new Map((params.blocked ?? []).map((slot) => [slot, { reason: `${slot} has 0% left`, blocks: true }])),
		send: ({ slot, text }): PodaAgentCall => {
			sent.push({ slot, text });
			const reply: PodaAgentReply = { ok: true, text: `answer ${sent.length}`, slot, harness: "opencode", model: "m", sessionId: null, durationMs: 2000, tokens: { input: 900, output: 30 }, notes: [], runId: `IDU-run-${sent.length}`, ...params.reply };
			const done = new Promise<PodaAgentReply>((finish) => (release = () => finish(reply)));
			return { cancel: () => {}, done };
		},
	};
	const options: DelegateToolOptions = {
		port,
		workingDir: "C:/proyecto",
		clean: false,
		allowWrite: params.allowWrite ?? false,
		parent: "poda-terminal:t:1",
		started: { count: 0 },
		active: new Set(),
		busy: new Map(),
		answered: new Map(),
		hinted: { changes: false },
		ledger: { record: (entry) => void records.push(entry) },
	};
	const finish = async (): Promise<void> => {
		for (let n = 0; n < 50 && !release; n++) await new Promise((resume) => setImmediate(resume));
		const go = release;
		release = null;
		go?.();
	};
	return { options, sent, records, finish };
}

const say = (result: { content: readonly { text: string }[] }) => result.content[0]!.text;

test("foresight: words that ask for changes are told apart from questions about the code", () => {
	for (const request of ["resolvamos lo pendiente y el basurero", "Implementa el botón", "fix the login bug", "agrega un test", "crea una rama"]) assert.ok(asksForChanges(request), request);
	for (const request of ["¿qué hace este módulo?", "explica la arquitectura", "busca dónde se usa la cuota", "lista los archivos"]) assert.equal(asksForChanges(request), false, request);
});

test("foresight: the listing says which agents have no quota, which work now and how many delegations the turn has left", async () => {
	const { options, finish } = setup({ blocked: ["explore-2"] });
	const running = callDelegateTool({ need: "mira el README", agent: "explore-1" }, options);
	const listed = say(await callDelegateTool({ need: "arregla el basurero de la burbuja" }, options));
	assert.match(listed, /This task asks for changes and agents that write are off: ask the user to type \/escritura now/);
	assert.match(listed, /This turn can still start 11 of 12 delegations, at most 4 at once\./);
	assert.match(listed, /explore-1 .* · reads · working now/);
	assert.match(listed, /explore-2 .* · reads · unavailable: explore-2 has 0% left/);
	await finish();
	await running;
});

test("foresight: the answer says the run and what idu-pi changed on the way for it, and the record who really worked", async () => {
	const { options, records, finish } = setup({
		reply: { own: ["explore-1 → explore-3: a opencode le queda 0% de cuota"], ranSlot: "explore-3", notes: ["explore-1 → explore-3: a opencode le queda 0% de cuota", "work-2 → work-3: otra ejecución"] },
	});
	const pending = callDelegateTool({ need: "mira las ramas; la clave es: hunter22 y password=summer2026", agent: "explore" }, options);
	await finish();
	const answer = say(await pending);
	assert.match(answer, /^explore-1 \(opencode · m\) · 2 s · 900 tokens in, 30 out · run IDU-run-1\nidu-pi: explore-1 → explore-3: a opencode le queda 0% de cuota\n\nanswer 1/);
	assert.doesNotMatch(answer, /otra ejecución/, "what idu-pi said about another run is not this run's");
	assert.equal(records.length, 1);
	const record = records[0]!;
	assert.deepEqual(
		{ kind: record.kind, asked: record.asked, slot: record.slot, runId: record.runId, ranSlot: record.ranSlot, labels: record.labels, parent: record.parent, words: record.words },
		{ kind: "run", asked: "explore", slot: "explore-1", runId: "IDU-run-1", ranSlot: "explore-3", labels: ["rerouted"], parent: "poda-terminal:t:1", words: wordHashes(["mira", "ramas", "clave", "password"]) },
	);
	assert.doesNotMatch(JSON.stringify(record), /mira las ramas|hunter22|summer2026/, "neither the request nor what a secret word announces is kept");
});

test("foresight: the same request to agents that read, twice in a turn, starts one agent; sent once more, it goes", async () => {
	const { options, sent, records, finish } = setup();
	// Sent together, as an orchestrator does, three times, to two slots of the role.
	const copies = [
		callDelegateTool({ need: "Mira cómo  se arma el APK", agent: "explore-1" }, options),
		callDelegateTool({ need: "mira como se arma el apk", agent: "explore-2" }, options),
		callDelegateTool({ need: "mira como se arma el apk", agent: "explore" }, options),
	];
	await finish();
	const [a, b, c] = (await Promise.all(copies)).map(say);
	assert.equal(sent.length, 1, "only one agent worked");
	assert.match(a!, /answer 1/);
	for (const copy of [b!, c!]) assert.match(copy, /^Already asked in this turn: explore-1 answered it, and no agent was started for this copy[\s\S]*answer 1/);
	const again = callDelegateTool({ need: "mira como se arma el apk", agent: "explore-2" }, options);
	await finish();
	assert.match(say(await again), /answer 2/, "asked once more on purpose, it runs");
	assert.deepEqual(records.map((record) => [record.kind, record.labels]), [["run", []], ["held", ["repeat"]], ["held", ["repeat"]], ["run", []]]);
	// The same words about other files are another request.
	const other = callDelegateTool({ need: "revisa este archivo", agent: "explore-1", files: ["a.ts"] }, options);
	await finish();
	await other;
	const otherFile = callDelegateTool({ need: "revisa este archivo", agent: "explore-1", files: ["b.ts"] }, options);
	await finish();
	assert.match(say(await otherFile), /answer 4/);
});

test("foresight: a delegation that cannot start gives back its place in the turn", async () => {
	const { options } = setup();
	options.port.send = () => {
		throw new Error("no arrancó");
	};
	for (let n = 0; n < 15; n++) assert.match(say(await callDelegateTool({ need: `mira ${n}`, agent: "explore-1" }, options)), /no arrancó/);
	assert.equal(options.started!.count, 0);
});

test("foresight: a delegation that idu-pi could not start also gives back its place in the turn", async () => {
	const { options, finish } = setup({ reply: { ok: false, text: "idu-pi no pudo arrancar", runId: null } });
	for (let n = 0; n < 15; n++) {
		const pending = callDelegateTool({ need: `mira ${n}`, agent: "explore-1" }, options);
		await finish();
		assert.match(say(await pending), /no pudo arrancar/);
	}
	assert.equal(options.started!.count, 0);
});

test("foresight: no secret announced by a word reaches the record, whatever its shape", async () => {
	const { needWords } = await import("../src/poda/terminal/armario.js");
	const words = needWords('conecta y revisa los key points: DB_PASSWORD=hunter22, {"password": "s3cr3tvalue"}, Bearer token abcdefg, x-api-key: zzyyxx, mi pin 4321, api_key=qwerty, password=secret-hunter33');
	for (const secret of ["hunter22", "s3cr3tvalue", "abcdefg", "zzyyxx", "4321", "qwerty", "secret-hunter33", "hunter33"]) assert.ok(!words.includes(secret), secret);
	assert.ok(words.includes("points") && words.includes("conecta") && words.includes("revisa"), words.join(" "));
});

test("foresight: a request that failed is not held back when sent again", async () => {
	const { options, sent, finish } = setup({ reply: { ok: false, text: "se cortó" } });
	const first = callDelegateTool({ need: "mira el log", agent: "explore-1" }, options);
	await finish();
	await first;
	const again = callDelegateTool({ need: "mira el log", agent: "explore-1" }, options);
	await finish();
	await again;
	assert.equal(sent.length, 2);
});

test("foresight: a task that needs changes, sent to a reader while writing is off, is said once above the answer", async () => {
	const { options, records, finish } = setup();
	const first = callDelegateTool({ need: "Solo lectura: entiende el basurero para luego implementar el cambio", agent: "explore-1" }, options);
	await finish();
	assert.match(say(await first), /^This task asks for changes and agents that write are off: ask the user to type \/escritura now\. Exploring more will not make the change\.\n\nexplore-1/);
	const second = callDelegateTool({ need: "y ahora corrige el header", agent: "explore-2" }, options);
	await finish();
	assert.doesNotMatch(say(await second), /asks for changes/, "once a turn is enough");
	assert.deepEqual(records[0]!.labels, ["changes_while_write_off"]);
	const writing = setup({ allowWrite: true });
	const go = callDelegateTool({ need: "implementa el basurero", agent: "work-1" }, writing.options);
	await writing.finish();
	assert.doesNotMatch(say(await go), /asks for changes/, "with writing on, nothing to say");
});
