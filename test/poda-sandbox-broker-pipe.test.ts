import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startPodaOperationalBroker, type PodaOperationalBroker } from "../src/poda/p07-5-operational-broker.js";
import { PODA_BROKER_BASE_URL, PODA_BROKER_RELAY_ENV, PODA_BROKER_ROUTE_SCRIPT, writePodaBrokerRoute } from "../src/poda/sandbox/broker-route.js";
import { podaSandboxAvailable, runInPodaSandbox } from "../src/poda/sandbox/windows-sandbox.js";

const ready = process.platform === "win32" && podaSandboxAvailable();
const skip = ready ? false : "needs Windows and poda-sandbox.exe";
const fixtures = resolve(process.cwd(), "test", "fixtures", "poda-transport");
const model = "deepseek/deepseek-v4.1-flash";

function brokerOptions(missionDir: string, token: string) {
	return {
		missionId: "poda-broker-pipe",
		sessionId: "session-broker-pipe",
		executionId: "exec-broker-pipe",
		expectedModel: model,
		workerToken: token,
		tokenExpiresAtEpochMs: Date.now() + 120_000,
		deadlineEpochMs: Date.now() + 120_000,
		budget: { maxGrossTokens: 20_000, maxNewTokens: 8_000 },
		requestLimits: { maxBytes: 262_144, maxConcurrent: 1, maxRequests: 5 },
		missionDir,
		isolation: "poda-sandbox" as const,
	};
}

/** A Pi-like run: the transport fixture's client, with the route to the broker, in a sandbox with one relay. */
async function runClient(root: string, broker: PodaOperationalBroker, token: string) {
	const dir = join(root, "client");
	mkdirSync(dir, { recursive: true });
	copyFileSync(join(fixtures, "client.cjs"), join(dir, "client.cjs"));
	// The route's own folder holds the package.json that stops Node looking above.
	const route = writePodaBrokerRoute(dir);
	const relay = `poda-relay-${Date.now().toString(36)}`;
	const result = await runInPodaSandbox({
		args: ["--require", route, join(dir, "client.cjs")],
		cwd: dir,
		env: { [PODA_BROKER_RELAY_ENV]: `\\\\.\\pipe\\${relay}`, PODA_BROKER_URL: PODA_BROKER_BASE_URL, PODA_WORKER_TOKEN: token, PODA_TEST_MODE: "success" },
		readDirs: [dir],
		pipes: [{ name: relay, target: broker.pipeTarget()! }],
	});
	const line = result.stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? "{}";
	return { result, output: JSON.parse(line) as { status?: number; text?: string; error?: string } };
}

test("PODA's sandbox: a Pi run reaches the sandboxed broker only through its pipe relay", { skip }, async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-broker-pipe-"));
	const token = `worker-${Date.now()}`;
	const broker = await startPodaOperationalBroker({
		...brokerOptions(join(root, "mission"), token),
		script: [{ type: "message", text: "hello through the pipe", usage: { input: 10, cached: 0, output: 4 } }],
	});
	try {
		await broker.start();
		const target = broker.pipeTarget();
		assert.match(target ?? "", /^container:S-1-15-2-[\d-]+\/poda-broker-[0-9a-f]{32}$/);

		const { result, output } = await runClient(root, broker, token);
		assert.equal(output.status, 200, `${result.stdout}\n${result.stderr}`);
		assert.match(output.text ?? "", /hello/);
		assert.ok(result.cleaned);
		assert.equal(result.report?.pipes?.[0]?.accepted, 1);
		assert.ok(broker.readAccounting().some((record) => record.status === "completed"), JSON.stringify(broker.readAccounting()));

		// Inside the run: the broker's own pipe cannot be opened, and the relay cannot be served by the run.
		const dir = join(root, "probe");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}');
		writeFileSync(
			join(dir, "probe.cjs"),
			`const net = require("node:net");
const [relay, brokerPipe] = process.argv.slice(2);
const opened = (path) => new Promise((done) => { const s = net.connect({ path }); s.on("connect", () => { s.destroy(); done("open"); }); s.on("error", (e) => done(e.code)); });
const served = (path) => new Promise((done) => { const s = net.createServer(); s.on("error", (e) => done(e.code)); s.listen(path, () => { s.close(); done("served"); }); });
(async () => {
  const out = { broker: await opened(brokerPipe), serve: await served(relay) };
  console.log(JSON.stringify(out));
  setTimeout(() => {}, 1500);
})();
`,
		);
		const session = execFileSync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${process.pid}).SessionId`], { encoding: "utf8" }).trim();
		const [sid, name] = target!.slice("container:".length).split("/");
		const brokerPipe = `\\\\?\\GLOBALROOT\\Device\\NamedPipe\\Sessions\\${session}\\AppContainerNamedObjects\\${sid}\\${name}`;
		const relay = `poda-probe-${Date.now().toString(36)}`;
		let fromHost: Promise<string> = Promise.resolve("not tried");
		const probe = await runInPodaSandbox({
			args: [join(dir, "probe.cjs"), `\\\\.\\pipe\\${relay}`, brokerPipe],
			cwd: dir,
			readDirs: [dir],
			pipes: [{ name: relay, target: target! }],
			// A process outside the run is refused by the relay.
			onStart: () => {
				fromHost = new Promise((done) => {
					const socket = net.connect({ path: `\\\\.\\pipe\\${relay}` });
					socket.on("connect", () => socket.write("GET /provider/v1 HTTP/1.1\r\nHost: x\r\n\r\n"));
					socket.on("data", () => done("answered"));
					socket.on("close", () => done("closed"));
					socket.on("error", (error: NodeJS.ErrnoException) => done(error.code ?? "error"));
				});
			},
		});
		const seen = JSON.parse(probe.stdout.trim()) as { broker: string; serve: string };
		assert.notEqual(seen.broker, "open", "the run opened the broker's pipe without its relay");
		assert.notEqual(seen.serve, "served", "the run served its own relay pipe");
		assert.notEqual(await fromHost, "answered");
		assert.ok((probe.report?.pipes?.[0]?.refused ?? 0) >= 1, JSON.stringify(probe.report?.pipes));
		assert.equal(probe.report?.pipes?.[0]?.accepted, 0);
	} finally {
		const evidence = await broker.stop();
		assert.equal(evidence.containerRemoved, true);
		assert.equal(evidence.leftoversFound, false);
		rmSync(root, { recursive: true, force: true });
	}
});

test("PODA's sandbox: the broker reaches the provider only through its fixed egress relay, with TLS end to end", { skip }, async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-broker-egress-"));
	const token = `worker-${Date.now()}`;
	// The provider's stand-in on the host: the fixture's TLS server for api.commandcode.ai, on a port of its own.
	const upstream = spawn(process.execPath, [join(fixtures, "upstream.cjs")], {
		env: { ...process.env, PODA_UPSTREAM_DIR: fixtures, PODA_UPSTREAM_PORT: "0", PODA_UPSTREAM_HOST: "127.0.0.1" },
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	let upstreamLog = "";
	upstream.stdout.on("data", (chunk) => (upstreamLog += chunk));
	upstream.stderr.on("data", (chunk) => (upstreamLog += chunk));
	const port = await new Promise<number>((done, fail) => {
		const timer = setTimeout(() => fail(new Error(`upstream did not start: ${upstreamLog}`)), 10_000);
		upstream.stdout.on("data", () => {
			const match = /UPSTREAM_READY (\d+)/.exec(upstreamLog);
			if (match) {
				clearTimeout(timer);
				done(Number(match[1]));
			}
		});
	});
	const activation = {
		schemaVersion: 1,
		authorizationSource: "approved_activation_artifact",
		runId: "run-broker-egress",
		operatorId: "operator",
		authorizationReference: "PODA-BROKER-EGRESS-OFFLINE",
		missionContractSha256: "a".repeat(64),
		approvedRevisionSha: "b".repeat(40),
		verifierArtifactSha256: "c".repeat(64),
		budgetSha256: "d".repeat(64),
		policySha256: "e".repeat(64),
		provider: { provider: "commandcode", endpoint: "https://api.commandcode.ai/provider/v1", modelAlias: model },
		egress: { allowedHost: "api.commandcode.ai", generalInternet: false },
		credential: { brokerOnly: true, workerAccess: false },
	};
	const missionDir = join(root, "mission");
	const broker = await startPodaOperationalBroker({
		...brokerOptions(missionDir, token),
		script: [],
		upstreamMode: "real_provider",
		activation: activation as never,
		providerCredential: "FAKE_CC_EGRESS_CREDENTIAL",
		egressTarget: `tcp:127.0.0.1:${port}`,
		brokerExtraEnv: { NODE_EXTRA_CA_CERTS: join(missionDir, "broker", "test-ca.pem") },
	});
	copyFileSync(join(fixtures, "ca.pem"), join(broker.brokerDir, "test-ca.pem"));
	try {
		await broker.start();
		const { result, output } = await runClient(root, broker, token);
		assert.equal(output.status, 200, `${result.stdout}\n${result.stderr}\n${upstreamLog}`);
		assert.match(upstreamLog, /SESSION_HEADER/);
		const records = broker.readAccounting();
		assert.ok(records.some((record) => record.status === "completed"), JSON.stringify(records));
	} finally {
		const evidence = await broker.stop();
		upstream.kill();
		assert.equal(evidence.containerRemoved, true);
		rmSync(root, { recursive: true, force: true });
	}
});

test("PODA's sandbox: a failing onStart stops a long run, cleans it, and reaches the caller", { skip }, async () => {
	const dir = mkdtempSync(join(tmpdir(), "poda-onstart-"));
	try {
		writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}');
		writeFileSync(join(dir, "forever.cjs"), "setInterval(() => {}, 1000);\n");
		const started = Date.now();
		await assert.rejects(
			runInPodaSandbox({
				args: [join(dir, "forever.cjs")],
				cwd: dir,
				readDirs: [dir],
				onStart: () => {
					throw new Error("the caller failed at start");
				},
			}),
			/the caller failed at start/,
		);
		assert.ok(Date.now() - started < 60_000, "the run outlived its caller's error");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the broker route sends every form of connection to the broker's name, and only those, through the relay", () => {
	const calls: unknown[][] = [];
	class Socket {
		connect(...args: unknown[]) {
			calls.push(args);
			return this;
		}
	}
	const relay = "\\\\.\\pipe\\poda-relay-test";
	const load = (env: Record<string, string>) => {
		const fakeNet = { Socket };
		Socket.prototype.connect = function (this: Socket, ...args: unknown[]) {
			calls.push(args);
			return this;
		};
		new Function("require", "process", PODA_BROKER_ROUTE_SCRIPT)(() => fakeNet, { env });
		return fakeNet;
	};
	const net = load({ [PODA_BROKER_RELAY_ENV]: relay });
	const socket = new net.Socket();
	const callback = () => {};
	socket.connect({ host: "broker.poda.invalid", port: 80, highWaterMark: 1024, lookup: () => {} }, callback);
	socket.connect([{ host: "BROKER.Poda.Invalid.", port: 80 }, callback]);
	socket.connect(80, "broker.poda.invalid", callback);
	socket.connect({ host: "example.com", port: 443 });
	socket.connect(80, "other.invalid");
	assert.deepEqual(calls[0], [{ path: relay, highWaterMark: 1024 }, callback]);
	assert.deepEqual(calls[1], [{ path: relay }, callback]);
	assert.deepEqual(calls[2], [{ path: relay }, callback]);
	assert.deepEqual(calls[3], [{ host: "example.com", port: 443 }]);
	assert.deepEqual(calls[4], [80, "other.invalid"]);

	// Without a relay of the sandbox's form, nothing is routed.
	calls.length = 0;
	const plain = load({ [PODA_BROKER_RELAY_ENV]: "\\\\.\\pipe\\something-else" });
	new plain.Socket().connect({ host: "broker.poda.invalid", port: 80 });
	assert.deepEqual(calls[0], [{ host: "broker.poda.invalid", port: 80 }]);
});

test("the egress override is for tests only: a port of this machine", async () => {
	const missionDir = mkdtempSync(join(tmpdir(), "poda-egress-override-"));
	try {
		await assert.rejects(
			startPodaOperationalBroker({
				...brokerOptions(missionDir, "token"),
				isolation: "docker",
				script: [],
				egressTarget: "tcp:example.com:443",
				docker: (() => {
					throw new Error("docker must not be reached");
				}) as never,
			}),
			/only tcp:127\.0\.0\.1:<port>/,
		);
	} finally {
		rmSync(missionDir, { recursive: true, force: true });
	}
});
