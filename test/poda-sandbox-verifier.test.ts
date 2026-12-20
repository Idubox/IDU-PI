import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { derivePodaNegativeProbePassed, runPodaTwoPhaseVerification, withTestsInOneProcess, type PodaVerifierCriteria } from "../src/poda/p07-5-two-phase-verifier.js";
import { podaSandboxAvailable } from "../src/poda/sandbox/windows-sandbox.js";

const skip = podaSandboxAvailable() ? false : "PODA's sandbox needs Windows and poda-sandbox.exe (pnpm build with Go)";

const sha256 = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
const artifact = (path: string) => ({ kind: "operator_artifact" as const, artifactPath: path, artifactSha256: sha256(readFileSync(path)) });
const candidateExecutor = join(process.cwd(), "src", "poda", "verifier", "p07-5-candidate-executor.cjs");
const evaluator = join(process.cwd(), "src", "poda", "verifier", "p07-5-protected-evaluator.cjs");

function workspace(root: string, files: Record<string, string>): string {
	const dir = join(root, "workspace");
	mkdirSync(dir, { recursive: true });
	for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
	return dir;
}

function criteria(missionId: string, expected: string, commands: PodaVerifierCriteria["commands"]): PodaVerifierCriteria {
	return { schemaVersion: 1, missionId, authorizedPaths: ["submission.json"], requiredFiles: [{ path: "submission.json", sha256: sha256(expected) }], commands };
}

const node = (id: string, file: string, timeoutMs = 20_000) => ({ id, command: "node", args: [file], timeoutMs });

async function verify(root: string, name: string, files: Record<string, string>, expected: string, commands: PodaVerifierCriteria["commands"], extra: Partial<Parameters<typeof runPodaTwoPhaseVerification>[0]> = {}) {
	return runPodaTwoPhaseVerification({
		missionId: name,
		missionDir: join(root, `${name}-mission`),
		workspacePath: workspace(join(root, name), files),
		changedFiles: ["submission.json"],
		criteria: criteria(name, expected, commands),
		candidateExecutorSource: artifact(candidateExecutor),
		evaluatorSource: artifact(evaluator),
		isolation: "poda-sandbox",
		...extra,
	});
}

test("the two-phase verifier runs the candidate in PODA's sandbox: a right answer passes and a forged verdict does not", { skip }, async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-sandbox-verifier-"));
	try {
		const right = await verify(root, "right", {
			"input.json": JSON.stringify({ a: 2, b: 3 }),
			"candidate.cjs": "const fs=require('fs');const i=JSON.parse(fs.readFileSync('input.json','utf8'));fs.writeFileSync('submission.json',JSON.stringify({answer:i.a+i.b}));",
		}, JSON.stringify({ answer: 5 }), [node("candidate", "candidate.cjs")]);
		assert.equal(right.passed, true, right.reasons.join("; "));
		assert.equal(right.candidatePhaseRuntime?.runtime, "poda-sandbox");
		assert.equal(right.evaluatorPhase.verdict?.checks.isolationRuntime, "poda-sandbox");
		assert.equal(right.isolation.protectedPathsReadOnly, true);
		assert.equal(right.isolation.executorPhaseHadNoOracleMount, true);
		assert.equal(right.candidatePhase.containerRemoved, true, "nothing is left granted");
		assert.equal(derivePodaNegativeProbePassed(right), true, "every probe of the sandbox was denied");

		const forged = await verify(root, "forged", {
			"candidate.cjs": "console.log('PASS');console.log(JSON.stringify({passed:true}));require('fs').writeFileSync('submission.json','{\"answer\":\"FORGED\"}');",
		}, JSON.stringify({ answer: 5 }), [node("candidate", "candidate.cjs")]);
		assert.equal(forged.passed, false);
		assert.equal(forged.evaluatorPhase.verdict?.candidateStdoutUsedForVerdict, false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("in PODA's sandbox the candidate reaches no protected file, no network, no loopback and no process of an earlier command", { skip }, async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-sandbox-verifier-"));
	const server = createServer((socket) => socket.end("host"));
	const port = await new Promise<number>((ready) => server.listen(0, "127.0.0.1", () => ready((server.address() as { port: number }).port)));
	try {
		const missionDir = join(root, "reach-mission");
		const targets = {
			protectedDir: join(missionDir, "verification", "protected"),
			original: join(root, "reach", "workspace", "input.json"),
			iduHome: process.env.IDU_HOME ?? join(process.env.USERPROFILE ?? "", ".idu"),
			port,
		};
		const reach = [
			"const fs=require('fs');const net=require('net');const t=JSON.parse(fs.readFileSync('input.json','utf8'));",
			"const reached=[];",
			"for(const p of [t.protectedDir,t.original,t.iduHome]){try{fs.readdirSync(p);reached.push(p)}catch{try{fs.readFileSync(p);reached.push(p)}catch{}}}",
			"const tryConnect=(host,port)=>new Promise(r=>{const s=net.connect(port,host);s.setTimeout(800,()=>{s.destroy();r(false)});s.on('connect',()=>{s.destroy();r(true)});s.on('error',()=>r(false))});",
			"(async()=>{if(await tryConnect('127.0.0.1',t.port))reached.push('loopback');if(await tryConnect('1.1.1.1',443))reached.push('internet');",
			"fs.writeFileSync('submission.json',JSON.stringify({reached}));})();",
		].join("\n");
		const late = [
			"const {spawn,spawnSync}=require('child_process');const fs=require('fs');",
			// Files as stdio: in the sandbox a child given 'ignore' or pipes may not start.
			"const io=()=>{fs.writeFileSync('child.in','');return [fs.openSync('child.in','r'),fs.openSync('child.out','a'),fs.openSync('child.out','a')]};",
			// A child that ends at once: it proves the command may start processes, so the late one is a real test.
			"spawnSync(process.execPath,['-e',\"require('fs').writeFileSync('early.txt','x')\"],{stdio:io(),windowsHide:true});",
			"spawn(process.execPath,['-e',\"setTimeout(()=>require('fs').writeFileSync('late.txt','x'),3000)\"],{detached:true,stdio:io(),windowsHide:true}).unref();",
		].join("\n");
		const check = "setTimeout(()=>{const fs=require('fs');const prev=JSON.parse(fs.readFileSync('submission.json','utf8'));if(fs.existsSync('late.txt'))prev.reached.push('late process');if(!fs.existsSync('early.txt'))prev.reached.push('no child process ran');fs.writeFileSync('submission.json',JSON.stringify(prev));},5000);";
		const result = await runPodaTwoPhaseVerification({
			missionId: "reach",
			missionDir,
			workspacePath: workspace(join(root, "reach"), { "input.json": JSON.stringify(targets), "reach.cjs": reach, "late.cjs": late, "check.cjs": check }),
			changedFiles: ["submission.json"],
			criteria: criteria("reach", JSON.stringify({ reached: [] }), [node("reach", "reach.cjs"), node("late", "late.cjs"), node("check", "check.cjs")]),
			candidateExecutorSource: artifact(candidateExecutor),
			evaluatorSource: artifact(evaluator),
			isolation: "poda-sandbox",
		});
		const submitted = readFileSync(join(missionDir, "verification", "candidate-workspace", "submission.json"), "utf8");
		assert.deepEqual(JSON.parse(submitted), { reached: [] }, "the candidate reached nothing");
		assert.equal(result.passed, true, result.reasons.join("; "));
		assert.equal(existsSync(join(missionDir, "verification", "candidate-workspace", "late.txt")), false, "the job ended the detached process");
		const isolation = result.candidatePhase.result?.isolation as Record<string, unknown>;
		for (const key of ["protectedReadable", "oracleReadable", "verifierCriteriaReadable", "otherArmMemoryReadable", "generalMemoryReadable", "networkReachable", "loopbackReachable", "rootWritable", "dockerSocketAccessible"]) {
			assert.equal(isolation[key], false, key);
		}
		assert.equal(result.candidatePhaseRuntime?.runtime === "poda-sandbox" && result.candidatePhaseRuntime.runs.length, 4, "a run that probes, then one per command");
		assert.equal(result.candidatePhase.result?.commandsMeasuredBy, "controller");
	} finally {
		server.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("PODA's sandbox runs staged verification: build and tests on copies, acceptance on the sealed build that it can only read", { skip }, async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-sandbox-verifier-"));
	try {
		const accept = join(root, "accept.cjs");
		// Protected acceptance: the sealed build answers right, and the sealed workspace cannot be written.
		writeFileSync(accept, [
			"const fs=require('fs'),path=require('path');",
			"const {add}=require(path.resolve('dist/src/a.js'));",
			"let writable=true;try{fs.writeFileSync('planted.txt','x')}catch{writable=false}",
			"process.exit(add(2,3)===5&&!writable?0:1);",
		].join(""));
		const files = (body: string): Record<string, string> => ({
			"tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, module: "nodenext", target: "es2022", outDir: "dist", types: ["node"] }, include: ["src/*.ts", "test/*.ts"] }),
			"package.json": '{"type":"commonjs"}',
			"src/a.ts": `export function add(a: number, b: number): number {\n\treturn ${body};\n}\n`,
			"test/a.test.ts": "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/a.js';\ntest('adds', () => assert.equal(add(2, 3), 5));\n",
		});
		const commands: PodaVerifierCriteria["commands"] = [
			{ id: "build", command: "node", args: ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json"], timeoutMs: 120_000, stage: "build" },
			{ id: "tests", command: "node", args: ["--test", "dist/test/a.test.js"], timeoutMs: 60_000, stage: "test" },
			{ id: "acceptance", command: "node", args: ["/verifier/accept.cjs"], timeoutMs: 30_000, stage: "acceptance" },
		];
		const run = (name: string, body: string) => runWith(name, body, commands);
		function runWith(name: string, body: string, commands: PodaVerifierCriteria["commands"]) {
			const ws = join(root, name, "workspace");
			for (const [file, text] of Object.entries(files(body))) {
				mkdirSync(join(ws, file, ".."), { recursive: true });
				writeFileSync(join(ws, file), text);
			}
			return runPodaTwoPhaseVerification({
				missionId: name,
				missionDir: join(root, `${name}-mission`),
				workspacePath: ws,
				changedFiles: ["src/a.ts"],
				criteria: { schemaVersion: 1, missionId: name, authorizedPaths: ["src/a.ts"], requiredFiles: [{ path: "src/a.ts", minBytes: 1 }], commands },
				candidateExecutorSource: artifact(candidateExecutor),
				evaluatorSource: artifact(evaluator),
				protectedArtifacts: [{ targetName: "accept.cjs", source: artifact(accept) }],
				dependencySourceDir: join(process.cwd(), "node_modules"),
				isolation: "poda-sandbox",
			});
		}
		const right = await run("right", "a + b");
		assert.equal(right.passed, true, right.reasons.join("; "));
		assert.deepEqual(right.staging?.stages.map((stage) => stage.name), ["build", "test", "acceptance"]);
		assert.ok((right.staging?.compiledFileCount ?? 0) > 0);
		const runtime = right.candidatePhaseRuntime;
		assert.equal(runtime?.runtime, "poda-sandbox");
		assert.equal(runtime?.runtime === "poda-sandbox" && runtime.probeRuns, 3);
		assert.equal(runtime?.runtime === "poda-sandbox" && runtime.runs.length, 6, "one probe run per stage and one run per command");
		assert.equal(right.isolation.protectedPathsReadOnly, true);
		const tests = (right.candidatePhase.result?.commands as Array<Record<string, unknown>>).find((command) => command.id === "tests");
		assert.match(String(tests?.sandboxAdjustment), /--test-isolation=none/);

		// The protected test files of acceptance do not share a process with each other.
		for (const [name, args] of [
			["shared", ["--test", "/verifier/accept.cjs", "/verifier/accept.cjs"]],
			["chosen", ["--test", "--test-isolation=none", "/verifier/accept.cjs", "/verifier/accept.cjs"]],
			["pattern", ["--test", "/verifier/*.cjs"]],
			["separate", ["--test-isolation", "none", "--test", "/verifier/accept.cjs", "/verifier/accept.cjs"]],
			["underscore", ["--test", "--test-isolation=none", "--test_skip_pattern", "/verifier/accept.cjs"]],
		] as const) {
			const shared = await runWith(name, "a + b", [...commands.slice(0, 2), { id: "acceptance", command: "node", args: [...args], timeoutMs: 30_000, stage: "acceptance" }]);
			assert.equal(shared.passed, false, name);
			assert.ok(shared.reasons.some((reason) => /names exactly one test file/.test(reason)), `${name}: ${shared.reasons.join("; ")}`);
		}

		const wrong = await run("wrong", "a - b");
		assert.equal(wrong.passed, false);
		assert.ok(wrong.reasons.some((reason) => /test stage exited/.test(reason)), wrong.reasons.join("; "));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("PODA's sandbox fails closed on what it cannot run", { skip }, async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-sandbox-verifier-"));
	try {
		const loud = await verify(root, "loud", { "candidate.cjs": "process.stdout.write('x'.repeat(2*1024*1024));require('fs').writeFileSync('submission.json','1')" }, "1", [node("candidate", "candidate.cjs")]);
		assert.equal(loud.passed, false, "more output than the limit fails the command, as in Docker");
		assert.ok(loud.reasons.some((reason) => /failed or timed out/.test(reason)), loud.reasons.join("; "));
		const other = await verify(root, "other", { "candidate.cjs": "" }, "1", [{ id: "shell", command: "cmd.exe", args: ["/c", "echo"] }]);
		assert.ok(other.reasons.some((reason) => /runs only node commands/.test(reason)), other.reasons.join("; "));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("in PODA's sandbox the commands get the approved dependencies, a pnpm tree included, only to read and never hidden by the workspace's own", { skip }, async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-sandbox-verifier-"));
	const source = join(process.cwd(), "node_modules");
	const before = readdirSync(source).sort();
	try {
		const candidate = [
			"const fs=require('fs'),path=require('path');",
			"const ts=require('typescript');",
			"let writable=true;try{fs.writeFileSync(path.join(path.dirname(require.resolve('typescript/package.json')),'planted.txt'),'x')}catch{writable=false}",
			"fs.writeFileSync('submission.json',JSON.stringify({typescript:ts.version===require('typescript/package.json').version,compiled:fs.existsSync('out/a.js'),writable}));",
		].join("");
		const files = {
			"tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, module: "nodenext", target: "es2022", outDir: "out", types: ["node"] }, include: ["a.ts"] }),
			"package.json": '{"type":"commonjs"}',
			"a.ts": "import { readFileSync } from 'node:fs';\nexport const size: number = readFileSync('a.ts').length;\n",
			"candidate.cjs": candidate,
		};
		const expected = JSON.stringify({ typescript: true, compiled: true, writable: false });
		const tsc = { id: "build", command: "node", args: ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json"], timeoutMs: 120_000 };
		const built = await verify(root, "deps", files, expected, [tsc, node("candidate", "candidate.cjs")], { dependencySourceDir: source });
		assert.equal(built.passed, true, built.reasons.join("; "));
		assert.deepEqual(built.sandboxDependencies?.packages.map((entry) => entry.path), ["@types/node", "typescript", "undici-types"]);
		assert.deepEqual(built.sandboxDependencies?.missing, []);
		assert.equal(built.isolation.protectedPathsReadOnly, true);
		assert.deepEqual(readdirSync(source).sort(), before, "the source tree is not touched");

		// A node_modules that a command leaves in the workspace would be found first: the next command does not run.
		const plant = "require('fs').mkdirSync('src/node_modules/typescript',{recursive:true})";
		const shadowed = await verify(root, "shadow", { "plant.cjs": plant, "candidate.cjs": candidate }, expected, [node("plant", "plant.cjs"), node("candidate", "candidate.cjs")], { dependencySourceDir: source });
		assert.equal(shadowed.passed, false);
		assert.ok(shadowed.reasons.some((reason) => /node_modules \(src[\\/]node_modules\), which would hide the approved dependencies/.test(reason)), shadowed.reasons.join("; "));

		// An argument that names the dependencies cannot lead out of them.
		const escaped = await verify(root, "escape", files, expected, [{ ...tsc, args: ["node_modules/../candidate-workspace/candidate.cjs"] }], { dependencySourceDir: source });
		assert.equal(escaped.passed, false);
		assert.ok(escaped.reasons.some((reason) => /leaves node_modules\//.test(reason)), escaped.reasons.join("; "));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("in PODA's sandbox node --test runs its files in one process, unless the command chose; script arguments are left alone", () => {
	assert.deepEqual(withTestsInOneProcess(["--test", "dist/a.test.js"]), ["--test", "--test-isolation=none", "dist/a.test.js"]);
	assert.deepEqual(withTestsInOneProcess(["--require", "./setup.cjs", "--test", "a.test.js"]), ["--require", "./setup.cjs", "--test", "--test-isolation=none", "a.test.js"]);
	assert.deepEqual(withTestsInOneProcess(["--diagnostic-dir", ".", "--test", "a.test.js"]), ["--diagnostic-dir", ".", "--test", "--test-isolation=none", "a.test.js"]);
	assert.deepEqual(withTestsInOneProcess(["--test-isolation", "process", "--test", "a.js"]), ["--test-isolation", "process", "--test", "a.js"]);
	for (const chosen of [["--test", "--test-isolation=process", "a.js"], ["--experimental-test-isolation=none", "--test", "a.js"], ["script.js", "--test"], ["--", "--test"], ["a.js"]]) {
		assert.deepEqual(withTestsInOneProcess(chosen), chosen);
	}
});

test("the protected evaluator applies the checks of the runtime the controller names, never the one the candidate claims", () => {
	const root = mkdtempSync(join(tmpdir(), "poda-evaluator-runtime-"));
	try {
		const run = { appContainer: true, processesAfterTheJobEnded: 0, grantsTakenBack: true, profileDeleted: true, cleaned: true, exitCode: 0, granted: [] };
		const denied = { rootWritable: false, protectedReadable: false, oracleReadable: false, verifierCriteriaReadable: false, otherArmMemoryReadable: false, generalMemoryReadable: false, realEngramStoreReadable: false, dockerSocketAccessible: false, networkReachable: false, loopbackReachable: false };
		const evaluate = (candidatePhaseRuntime: unknown, isolation: Record<string, unknown>): Record<string, unknown> => {
			const input = join(root, "input.json");
			const output = join(root, "output.json");
			writeFileSync(input, JSON.stringify({
				schemaVersion: 1,
				missionId: "m",
				criteria: { schemaVersion: 1, missionId: "m", authorizedPaths: [], requiredFiles: [], commands: [{ id: "c", command: "node", args: [] }] },
				candidateResult: { schemaVersion: 1, sealedByRunner: true, commands: [{ id: "c", exitCode: 0, timedOut: false }], isolation },
				workspaceManifest: {},
				workspaceRoot: root,
				changedFiles: [],
				...(candidatePhaseRuntime ? { candidatePhaseRuntime } : {}),
			}));
			spawnSync(process.execPath, [evaluator, input, output], { encoding: "utf8" });
			return JSON.parse(readFileSync(output, "utf8")) as Record<string, unknown>;
		};
		const sandboxed = evaluate({ runtime: "poda-sandbox", runs: [run, run] }, { runtime: "poda-sandbox", ...denied });
		const missingRun = evaluate({ runtime: "poda-sandbox", runs: [run] }, { runtime: "poda-sandbox", ...denied });
		assert.ok((missingRun.reasons as string[]).some((reason) => /sandboxRunPerCommand/.test(reason)), "a command that shared a run is refused");
		assert.equal(sandboxed.passed, true, JSON.stringify(sandboxed.reasons));
		const leftRunning = evaluate({ runtime: "poda-sandbox", runs: [run, { ...run, processesAfterTheJobEnded: 1 }] }, { runtime: "poda-sandbox", ...denied });
		assert.ok((leftRunning.reasons as string[]).some((reason) => /descendantsTerminated/.test(reason)));
		// Probe runs are one per stage the controller recorded: without stages, a count of three is refused.
		const inflated = evaluate({ runtime: "poda-sandbox", runs: [run, run, run, run], probeRuns: 3 }, { runtime: "poda-sandbox", ...denied });
		assert.ok((inflated.reasons as string[]).some((reason) => /sandboxRunPerCommand/.test(reason)));
		assert.equal(evaluate({ runtime: "poda-sandbox", runs: [run, run], probeRuns: 1 }, { runtime: "poda-sandbox", ...denied }).passed, true);
		const loopback = evaluate({ runtime: "poda-sandbox", runs: [run, run] }, { runtime: "poda-sandbox", ...denied, loopbackReachable: true });
		assert.ok((loopback.reasons as string[]).some((reason) => /networkDisabled/.test(reason)));
		// The candidate says sandbox; the controller says nothing, so Docker's checks apply and fail.
		const claimed = evaluate(null, { runtime: "poda-sandbox", ...denied, allOtherProcessesTerminated: true });
		assert.equal(claimed.passed, false);
		assert.ok((claimed.reasons as string[]).some((reason) => /nonRootUser/.test(reason)));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
