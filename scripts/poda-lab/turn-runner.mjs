// ARM B: one headless turn of the PODA terminal's orchestrator, with idu_do, the fleet and the mochila/armario.
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { getIduHome } from "../../dist/src/config-defaults.js";
import { detectDataFloor } from "../../dist/src/data-tiers.js";
import { idupiAgentPort } from "../../dist/src/poda/terminal/agents.js";
import { namedAgentSlots } from "../../dist/src/poda/terminal/conversation.js";
import { readPodaDelegations } from "../../dist/src/poda/terminal/delegations.js";
import { idupiInfoPort } from "../../dist/src/poda/terminal/info.js";
import { isManosOn } from "../../dist/src/poda/terminal/manos.js";
import { userMessageSources } from "../../dist/src/poda/terminal/mochila.js";
import { idupiOrchestratorPort } from "../../dist/src/poda/terminal/orchestrator.js";
import { TurnUsageReader } from "../../dist/src/poda/terminal/turn-usage.js";
import { PodaTurnOutbox } from "../../dist/src/poda/terminal/user-inbox.js";
import { fail, parseArgs, parseInitEvent, writeJson } from "./common.mjs";

const TURN_GRACE_MS = 3_000;
const POLL_MS = 250;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
	const args = parseArgs(process.argv.slice(2), {
		values: ["workspace", "prompt-file", "stream", "result", "limit-ms", "model", "effort", "fake-claude", "session-id", "terminal-id", "turn-id", "earlier-prompt-file"],
	});
	if (!args.workspace || !args["prompt-file"] || !args.stream || !args.result) fail("turn-runner: faltan argumentos");
	if (process.env.IDU_WORKER) fail("ARM B no arranca con IDU_WORKER en el entorno.");
	const workspace = args.workspace;
	const text = readFileSync(args["prompt-file"], "utf8");
	// As in the terminal, the data floor and the sources come from everything the user said in the conversation.
	const said = args["earlier-prompt-file"] ? [readFileSync(args["earlier-prompt-file"], "utf8"), text] : [text];
	const limitMs = Number(args["limit-ms"] ?? 45 * 60_000);
	const model = args.model ?? "claude-opus-5-6";
	const effort = args.effort ?? "high";
	const terminalId = args["terminal-id"] ?? randomBytes(4).toString("hex");
	const turnId = args["turn-id"] ?? "1";
	const resumeSessionId = args["session-id"] ?? null;
	const resumed = resumeSessionId !== null;
	const parent = `poda-terminal:${terminalId}:${turnId}`;

	const port = idupiOrchestratorPort(
		args["fake-claude"]
			? { launcher: (cliArgs) => ({ command: process.execPath, args: [args["fake-claude"], ...cliArgs] }) }
			: {},
	);
	const info = idupiInfoPort();
	const fd = openSync(args.stream, "w");
	const usageFallback = new TurnUsageReader("claude");
	let lineCount = 0;
	let inventory = null;
	let claudeVersion = null;
	let cancelled = false;
	let timedOut = false;
	let stops = Promise.resolve();
	const stopResults = { stopped: new Set(), unconfirmed: new Set() };

	const isWorking = (run) => run.status === "running" || run.status === "pending";
	const stopTurnRuns = async (turn, graceMs) => {
		const working = () => info.runs(terminalId).filter((run) => run.turnId === turn && isWorking(run)).map((run) => run.runId);
		const until = Date.now() + graceMs;
		let owned = working();
		while (owned.length > 0 && Date.now() < until) {
			await sleep(POLL_MS);
			owned = working();
		}
		if (owned.length === 0) return;
		const unresolved = await info.stopRuns(owned).catch(() => owned);
		for (const id of owned) (unresolved.includes(id) ? stopResults.unconfirmed : stopResults.stopped).add(id);
	};
	const chainStop = (turn, graceMs) => {
		const next = stops.then(() => stopTurnRuns(turn, graceMs)).catch(() => undefined);
		stops = next;
		return next;
	};

	let agentSlots = [];
	try {
		agentSlots = idupiAgentPort().list(workspace).map((agent) => agent.slot);
	} catch {
		// Without a readable fleet, no slot is named.
	}
	const outbox = new PodaTurnOutbox();
	const startedAt = Date.now();
	const call = port.send({
		config: { cli: "claude", profile: "principal", model, effort },
		text,
		sessionId: resumeSessionId,
		workingDir: workspace,
		cleanSpecialists: true,
		terminalId,
		turnId,
		dataFloor: said.some((message) => detectDataFloor({ task: message }).tier === "critico") ? "critico" : "normal",
		inbox: outbox.address,
		manos: isManosOn(workspace),
		namedSlots: namedAgentSlots(text, agentSlots),
		sources: userMessageSources(said),
		onLine: (line) => {
			lineCount += 1;
			try {
				writeSync(fd, `${line}\n`);
			} catch {
				// The stream file is a record, not a reason to stop the turn.
			}
			if (!inventory) {
				inventory = parseInitEvent(line);
				if (inventory?.claudeVersion && !claudeVersion) claudeVersion = inventory.claudeVersion;
			}
			try {
				usageFallback.read(line, Date.now());
			} catch {
				// ignore a line the reader cannot use
			}
		},
		onActivity: () => {},
	});
	const timer = setTimeout(() => {
		timedOut = true;
		cancelled = true;
		call.cancel();
		void chainStop(turnId, 0);
	}, limitMs);
	timer.unref();

	let reply;
	try {
		reply = await call.done;
	} catch (err) {
		reply = {
			ok: false,
			text: err instanceof Error ? err.message : String(err),
			slot: "claude",
			harness: "claude",
			model,
			sessionId: null,
			durationMs: Date.now() - startedAt,
			tokens: null,
			notes: [],
			contextTokens: null,
		};
	} finally {
		clearTimeout(timer);
		closeSync(fd);
	}
	await chainStop(turnId, cancelled ? 0 : TURN_GRACE_MS);
	// Give the broker a moment to write the run records of this turn, as the screen does.
	await sleep(300);

	const wallMs = Math.max(0, Date.now() - startedAt);
	const usage = reply.turnUsage ?? usageFallback.finish({ wallMs, resumed });
	const records = readPodaDelegations().filter((record) => record.parent === parent);
	const runs = records.filter((record) => record.kind === "run");
	let terminalRunIds = [];
	try {
		terminalRunIds = info.runs(terminalId).map((run) => run.runId).filter((runId) => typeof runId === "string" && runId);
	} catch {
		terminalRunIds = [];
	}
	const logsDir = join(getIduHome(), "logs");
	const agentLogs = runs
		.map((record) => record.runId)
		.filter((runId) => typeof runId === "string" && runId)
		.map((runId) => join(logsDir, `${runId}.log`))
		.filter((path) => existsSync(path));
	const turnRecord = {
		v: 1,
		at: new Date().toISOString(),
		kind: "turn",
		parent,
		asked: "",
		slot: null,
		words: [],
		needHash: "",
		files: 0,
		labels: [],
		turn: {
			cli: "claude",
			model,
			effort,
			ok: reply.ok === true,
			cancelled,
			violation: reply.violation === true,
			resumed,
			wallMs,
			usage,
			quota: null,
		},
	};
	writeJson(args.result, {
		terminalId,
		turnId,
		parent,
		cancelled,
		timedOut,
		wallMs,
		lineCount,
		inventory,
		claudeVersion,
		reply,
		usage,
		turnRecord,
		agentRuns: runs,
		agentRecords: records,
		agentLogs,
		terminalRunIds,
		terminalRuns: terminalRunIds,
		stop: { stopped: [...stopResults.stopped], unconfirmed: [...stopResults.unconfirmed] },
	});
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
