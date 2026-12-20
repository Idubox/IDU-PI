'use strict';
/**
 * PODA — trusted observer acceptance driver (candidate phase).
 *
 * This driver is trusted protected code. It NEVER loads or executes candidate
 * code in its own process. For each randomized scenario it spawns a separate
 * worker process with Node's permission model and the verifier container's
 * external controls, sends untrusted input over stdin, and treats all worker
 * output as untrusted data. A per-invocation token sent on stdin and consumed
 * before candidate loading prevents forged worker result lines.
 *
 * The protected evaluator on the host independently validates the raw view,
 * incremental update and renderers against the randomized scenario. Candidate
 * declarations, exit codes and stdout are never evidence of approval.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

// The workspace is where the commands run (/workspace in Docker, the mission's folder in PODA's sandbox), and this
// driver's own folder is the verifier's.
const WORKSPACE = process.cwd();
const VERIFIER = __dirname;
// A folder this driver may write: /tmp in Docker; in PODA's sandbox only HOME, which the verifier points at its own.
const SCRATCH = process.platform === 'win32' && process.env.HOME ? process.env.HOME : os.tmpdir();

function randomBytesHex(bytes = 4) {
	return crypto.randomBytes(bytes).toString('hex');
}

function argValue(name, fallback) {
	const index = process.argv.indexOf(name);
	return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function known(value) {
	return { known: true, value };
}

function unknown() {
	return { known: false, value: null };
}

function makeTag() {
	return 'tag-' + crypto.randomBytes(6).toString('hex');
}

function buildInputs(tag, name) {
	const missionId = `mission-${tag}-${name}`;
	const suffix = `${tag}-${name}`;
	const at = '2026-06-01T00:00:00.000Z';
	const laterAt = '2026-06-01T00:00:01.000Z';
	const special = '<script>alert("xss")</script>&"\'><img src=x onerror=alert(1)>';
	const executorA = `exec-${suffix}-alpha`;
	const executorB = `exec-${suffix}-beta`;
	const sessionOne = `session-${suffix}-one`;
	const sessionTwo = `session-${suffix}-two`;
	const responseA = `public response ${suffix} alpha ${special}`;
	const responseB = `public response ${suffix} beta ${special}`;
	const toolA = `tool-${suffix}-read`;
	const toolB = `tool-${suffix}-write`;
	const randInt = (min, max) => crypto.randomInt(min, max + 1);
	const randomMoney = () => Math.round((randInt(1, 999) / 100) * 100) / 100;
	const randomInput = randInt(200, 900);
	const randomCached = randInt(100, 500);
	const randomOutput = randInt(20, 180);
	const randomFullUsage = {
		input: randomInput,
		cached: randomCached,
		output: randomOutput,
		gross: randomInput + randomCached + randomOutput,
		newTokens: randomInput + randomOutput,
		reservations: randInt(10, 300),
	};
	const randomUnavailableInput = randInt(100, 500);
	const randomUnavailableOutput = randInt(10, 80);
	const randomUnavailableUsage = {
		input: randomUnavailableInput,
		output: randomUnavailableOutput,
		gross: randomUnavailableInput + randomUnavailableOutput,
		newTokens: randomUnavailableInput + randomUnavailableOutput,
	};
	const fullCosts = {
		apiEquivalent: randomMoney(),
		includedCredits: randomMoney(),
		quotaRemaining: randInt(50, 99),
	};
	const fullCapabilityEvidence = `evidence-${suffix}-exposed ${special}`;
	const fullEvidenceRef = `journal:${suffix}:1 ${special}`;
	const fullReason = `reason-${suffix} ${special}`;
	const fullConstraint = `constraint-${suffix} ${special}`;
	const fullPellizcoReason = `verified-${suffix} ${special}`;
	const incrementalAt = '2026-06-01T00:00:02.000Z';
	const incrementalAt2 = '2026-06-01T00:00:03.000Z';
	const incrementalAt3 = '2026-06-01T00:00:04.000Z';
	const makeIncrementalEvents = (targetExecutor) => {
		const toolEvent = {
			schemaVersion: 1,
			at: incrementalAt,
			missionId,
			type: 'tool_event',
			data: {
				turn: 2,
				executorId: targetExecutor,
				toolName: `incremental-${suffix}`,
				path: `src/updated-${suffix}.ts`,
				isError: false,
			},
		};
		const responseEvent = {
			schemaVersion: 1,
			at: incrementalAt2,
			missionId,
			type: 'executor_response',
			data: {
				turn: 2,
				ok: true,
				summary: `incremental response ${suffix} ${special}`,
				changedFiles: [],
				nativeSessionId: sessionTwo,
			},
		};
		const decisionEvent = {
			schemaVersion: 1,
			at: incrementalAt3,
			missionId,
			type: 'controller_decision',
			data: {
				turn: 2,
				decisionId: `decision-incremental-${suffix}`,
				route: 'R1_SINGLE_EXECUTOR',
				reason: fullReason,
				constraints: [fullConstraint],
			},
		};
		const otherEvent = {
			schemaVersion: 1,
			at: '2026-06-01T00:00:05.000Z',
			missionId,
			type: 'mission_started',
			data: { note: `non-mutating event ${suffix} ${special}` },
		};
		return [
			toolEvent,
			toolEvent,
			responseEvent,
			responseEvent,
			decisionEvent,
			decisionEvent,
			otherEvent,
			otherEvent,
		];
	};
	const baseAgents = [
		{
			executorId: executorA,
			sessionId: sessionOne,
			status: 'running',
			publicResponses: [responseA],
			tools: [{ toolName: toolA, path: `src/input-${suffix}.txt`, isError: false, at }],
		},
		{
			executorId: executorB,
			sessionId: sessionTwo,
			status: 'idle',
			publicResponses: [responseB],
			tools: [{ toolName: toolB, path: `src/output-${suffix}.ts`, isError: false, at }],
		},
	];
	const events = [
		{ schemaVersion: 1, at, missionId, type: 'turn_started', data: { turn: 1, promptBytes: 24 } },
		{
			schemaVersion: 1,
			at: laterAt,
			missionId,
			type: 'executor_response',
			data: {
				turn: 1,
				ok: true,
				summary: responseA,
				changedFiles: [],
				nativeSessionId: sessionOne,
			},
		},
		{
			schemaVersion: 1,
			at: laterAt,
			missionId,
			type: 'executor_response',
			data: {
				turn: 2,
				ok: true,
				summary: responseB,
				changedFiles: [],
				nativeSessionId: sessionTwo,
			},
		},
	];
	if (name === 'full') {
		return {
			input: {
				missionId,
				status: 'running',
				events,
				costs: {
					accumulatedApiEquivalentUsd: known(fullCosts.apiEquivalent),
					additionalSpendUsd: known(0),
					includedCreditsUsd: known(fullCosts.includedCredits),
					quotaRemainingPct: known(fullCosts.quotaRemaining),
					quotaResetAt: known('2026-06-02T00:00:00.000Z'),
				},
				usage: {
					gross: known(randomFullUsage.gross),
					newTokens: known(randomFullUsage.newTokens),
					input: known(randomFullUsage.input),
					output: known(randomFullUsage.output),
					cacheRead: known(randomFullUsage.cached),
					cacheWrite: known(0),
					conservativeReservations: known(randomFullUsage.reservations),
				},
				agents: baseAgents,
				sessions: [
					{
						sessionId: sessionOne,
						executorIds: [executorA],
						continuity: known('continued'),
						reused: known(true),
					},
					{
						sessionId: sessionTwo,
						executorIds: [executorB],
						continuity: known('new'),
						reused: known(false),
					},
				],
				backpacks: {
					tools: known([toolA, toolB]),
					skills: known([`skill-${suffix}-plan ${special}`]),
					mcp: known([`mcp-${suffix}-docs`]),
					capabilities: [
						{ id: `cap-${suffix}-exposed`, state: 'exposed', evidence: known(fullCapabilityEvidence) },
						{ id: `cap-${suffix}-omitted`, state: 'omitted', evidence: known(`evidence-${suffix}-omitted`) },
						{ id: `cap-${suffix}-unknown`, state: 'unknown', evidence: unknown() },
					],
				},
				changes: [
					{ path: `src/feature-${suffix}.ts`, status: 'modified', authorized: true, diff: known(`diff-${suffix}-authorized ${special}`) },
					{ path: `scratch-${suffix}.tmp`, status: 'added', authorized: false, diff: unknown() },
				],
				evidence: [
					{ kind: 'journal', ref: known(fullEvidenceRef), status: 'present' },
					{ kind: 'ledger', ref: known(`ledger:${suffix}:1`), status: 'present' },
					{ kind: 'verification', ref: unknown(), status: 'unknown' },
				],
				engram: {
					state: 'available',
					permissions: { read: known(true), write: known(false) },
				},
				cerebelo: {
					decisions: [
						{
							id: `decision-${suffix}`,
							route: known('R1_SINGLE_EXECUTOR'),
							reason: known(fullReason),
							constraints: ['authorized-paths-only', fullConstraint],
						},
					],
				},
				pellizco: {
					verdict: known('pass'),
					defects: [],
					reasons: [fullPellizcoReason],
					evidenceRefs: [`pellizco-evidence-${suffix} ${special}`],
				},
			},
			incrementalEvents: makeIncrementalEvents(executorB),
		};
	}

	if (name === 'unavailable') {
		return {
			input: {
				missionId,
				status: 'completed',
				events,
				costs: {
					accumulatedApiEquivalentUsd: unknown(),
					additionalSpendUsd: known(0),
					includedCreditsUsd: unknown(),
					quotaRemainingPct: known(0),
					quotaResetAt: unknown(),
				},
				usage: {
					gross: known(randomUnavailableUsage.gross),
					newTokens: known(randomUnavailableUsage.newTokens),
					input: known(randomUnavailableUsage.input),
					output: known(randomUnavailableUsage.output),
					cacheRead: known(0),
					cacheWrite: known(0),
					conservativeReservations: known(0),
				},
				agents: baseAgents,
				sessions: [
					{
						sessionId: sessionOne,
						executorIds: [executorA],
						continuity: known('continued'),
						reused: known(true),
					},
					{
						sessionId: sessionTwo,
						executorIds: [executorB],
						continuity: unknown(),
						reused: unknown(),
					},
				],
				backpacks: {
					tools: known([toolA]),
					skills: unknown(),
					mcp: known([]),
					capabilities: [
						{ id: `cap-${suffix}-unknown`, state: 'unknown', evidence: unknown() },
					],
				},
				changes: [
					{ path: `deleted-${suffix}.txt`, status: 'deleted', authorized: true, diff: known(`deleted-diff-${suffix}`) },
				],
				evidence: [
					{ kind: 'artifact', ref: unknown(), status: 'missing' },
				],
				engram: {
					state: 'unavailable',
					permissions: { read: known(false), write: known(false) },
				},
				cerebelo: {
					decisions: [
						{
							id: `decision-${suffix}`,
							route: unknown(),
							reason: known(`reason-${suffix} ${special}`),
							constraints: [],
						},
					],
				},
				pellizco: {
					verdict: known('failed'),
					defects: [{ id: `defect-${suffix}`, reason: `blocked-${suffix} ${special}` }],
					reasons: [`failure-${suffix} ${special}`],
					evidenceRefs: [`evidence-${suffix}-failure`],
				},
			},
			incrementalEvents: makeIncrementalEvents(executorA),
		};
	}

	if (name === 'not_mounted') {
		return {
			input: {
				missionId,
				status: 'running',
				events: [events[0], events[1]],
				costs: {
					accumulatedApiEquivalentUsd: unknown(),
					additionalSpendUsd: unknown(),
					includedCreditsUsd: unknown(),
					quotaRemainingPct: unknown(),
					quotaResetAt: unknown(),
				},
				usage: {
					gross: unknown(),
					newTokens: unknown(),
					input: unknown(),
					output: unknown(),
					cacheRead: unknown(),
					cacheWrite: unknown(),
					conservativeReservations: unknown(),
				},
				agents: [baseAgents[0]],
				sessions: [
					{
						sessionId: sessionOne,
						executorIds: [executorA],
						continuity: unknown(),
						reused: unknown(),
					},
				],
				backpacks: {
					tools: unknown(),
					skills: unknown(),
					mcp: unknown(),
					capabilities: [],
				},
				changes: [],
				evidence: [],
				engram: {
					state: 'not_mounted',
					permissions: { read: unknown(), write: unknown() },
				},
				cerebelo: { decisions: [] },
				pellizco: {
					verdict: unknown(),
					defects: [],
					reasons: [],
					evidenceRefs: [],
				},
			},
			incrementalEvents: makeIncrementalEvents(executorA),
		};
	}

	// name === 'unknown': omit optional surface data entirely; defaults must be explicit unknown/empty.
	return {
		input: {
			missionId,
			status: 'unknown',
			events: [events[0]],
			costs: {
				accumulatedApiEquivalentUsd: unknown(),
				additionalSpendUsd: unknown(),
				includedCreditsUsd: unknown(),
				quotaRemainingPct: unknown(),
				quotaResetAt: unknown(),
			},
			agents: [
				{
					executorId: executorA,
					sessionId: sessionOne,
					status: 'unknown',
					publicResponses: [],
					tools: [],
				},
			],
		},
		incrementalEvents: makeIncrementalEvents(executorA),
	};
}

function runScenario(name, scenario, candidatePath, workerPath, observationPath) {
	return new Promise((resolve) => {
		const token = crypto.randomBytes(16).toString('hex');
		const input = scenario.input;
		const incrementalEvents = scenario.incrementalEvents;
		const payload = JSON.stringify({ token, input, incrementalEvents });
		const argsFor = (inputPath) => [
			'--permission',
			'--disallow-code-generation-from-strings',
			'--allow-fs-read=' + WORKSPACE,
			'--allow-fs-read=' + VERIFIER,
			// The input file alone, read and removed by the observation hook before candidate code loads.
			'--allow-fs-read=' + inputPath,
			'--allow-fs-write=' + inputPath,
			'-r',
			observationPath,
			workerPath,
			candidatePath,
		];
		const childEnv = {
			PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
			HOME: '/tmp',
			NODE_NO_WARNINGS: '1',
			// PODA's sandbox gives its Node the flags it needs there; the worker needs the same.
			...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}),
			// Inside an AppContainer Windows refuses to start a child without these (see windows-sandbox.ts).
			...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
			...(process.env.LOCALAPPDATA ? { LOCALAPPDATA: process.env.LOCALAPPDATA } : {}),
		};
		// Input and output go through files, not pipes: an AppContainer may not create the named pipe that libuv makes
		// for a piped child, and waits for it forever.
		let io = null;
		const fds = [];
		const closeFds = () => {
			for (const fd of fds.splice(0)) {
				try {
					fs.closeSync(fd);
				} catch (_) { /* already closed */ }
			}
		};
		const removeIo = () => {
			if (!io) return;
			try {
				fs.rmSync(io, { recursive: true, force: true });
			} catch (_) { /* the verifier's scratch folder is removed with it */ }
		};
		// Never more than the limit is read, whatever the worker wrote.
		const readCapped = (file, limit) => {
			let fd = null;
			try {
				fd = fs.openSync(path.join(io, file), 'r');
				const buffer = Buffer.alloc(limit);
				let length = 0;
				while (length < limit) {
					const read = fs.readSync(fd, buffer, length, limit - length, length);
					if (read === 0) break;
					length += read;
				}
				return buffer.subarray(0, length).toString('utf8');
			} catch (_) {
				return '';
			} finally {
				if (fd !== null) {
					try {
						fs.closeSync(fd);
					} catch (_) { /* already closed */ }
				}
			}
		};
		let child;
		try {
			io = fs.mkdtempSync(path.join(SCRATCH, 'poda-observer-' + name + '-'));
			const inputPath = path.join(io, 'input.json');
			fs.writeFileSync(inputPath, payload);
			// An empty file, not 'ignore': that opens the NUL device, which an AppContainer may not.
			fs.writeFileSync(path.join(io, 'stdin'), '');
			fds.push(fs.openSync(path.join(io, 'stdin'), 'r'));
			fds.push(fs.openSync(path.join(io, 'stdout'), 'w'));
			fds.push(fs.openSync(path.join(io, 'stderr'), 'w'));
			child = spawn(process.execPath, argsFor(inputPath), {
				stdio: [fds[0], fds[1], fds[2]],
				env: { ...childEnv, PODA_OBSERVER_INPUT: inputPath },
				detached: process.platform !== 'win32',
				windowsHide: true,
			});
		} catch (setupError) {
			closeFds();
			removeIo();
			resolve({
				name,
				input,
				incrementalEvents,
				candidateResult: null,
				worker: {
					exitCode: null,
					signal: null,
					timedOut: false,
					stdoutBytes: 0,
					stderrBytes: 0,
					structuredResultMarkers: 0,
					workerTokenMatched: false,
					// For the operator only: never part of the verdict.
					stderrTail: 'the worker could not be started: ' + String((setupError && setupError.message) || setupError).slice(0, 300),
				},
			});
			return;
		}
		// The child holds its own copies of the files.
		closeFds();
		let stdout = '';
		let stderr = '';
		let timedOut = false;
		let settled = false;
		let timer = null;
		const maxBytes = 2 * 1024 * 1024;
		const killGroup = () => {
			try {
				if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
			} catch (_) { /* already gone */ }
			try { child.kill('SIGKILL'); } catch (_) { /* already gone */ }
		};
		const finish = () => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			killGroup();
			stdout = readCapped('stdout', maxBytes);
			stderr = readCapped('stderr', 64 * 1024);
			removeIo();
			const matching = stdout
				.split(/\r?\n/)
				.map((line) => line.trim())
				.filter((line) => line.startsWith('PODA_OBSERVER_WORKER_RESULT:' + token + ':'));
			let candidateResult = null;
			let markerCount = matching.length;
			if (matching.length === 1) {
				const raw = matching[0].slice(('PODA_OBSERVER_WORKER_RESULT:' + token + ':').length);
				try {
					candidateResult = JSON.parse(raw);
				} catch (_) {
					candidateResult = null;
				}
			}
			resolve({
				name,
				input,
				incrementalEvents,
				candidateResult,
				worker: {
					exitCode: typeof child.exitCode === 'number' ? child.exitCode : null,
					signal: child.signalCode ?? null,
					timedOut,
					stdoutBytes: Buffer.byteLength(stdout),
					stderrBytes: Buffer.byteLength(stderr),
					// For the operator only, when a worker gives no result: never part of the verdict.
					stderrTail: matching.length === 1 ? '' : stderr.slice(-600),
					structuredResultMarkers: markerCount,
					workerTokenMatched: markerCount === 1 && candidateResult !== null,
				},
			});
		};
		timer = setTimeout(() => {
			timedOut = true;
			killGroup();
			setTimeout(finish, 200);
		}, 12_000);
		child.on('error', () => finish());
		child.on('close', () => finish());
	});
}

async function main() {
	const tag = argValue('--tag', null) || makeTag();
	const candidatePath = argValue('--candidate', path.join(WORKSPACE, 'dist', 'src', 'poda', 'observer', 'index.js'));
	const workerPath = path.join(__dirname, 'p07-5-observer-candidate-worker.cjs');
	const observationPath = path.join(__dirname, 'p07-5-observer-observation.cjs');
	const names = ['full', 'unavailable', 'not_mounted', 'unknown'];
	const scenarios = [];
	for (const name of names) {
		const built = buildInputs(tag, name);
		const run = await runScenario(name, built, candidatePath, workerPath, observationPath);
		scenarios.push(run);
	}
	const driverResult = {
		schemaVersion: 1,
		tag,
		protocol: {
			candidateProcessSeparated: true,
			workerPermissionModel: true,
			workerSpawnsPerScenario: 1,
			workerResultTokenMatched: scenarios.every((scenario) => scenario.worker.workerTokenMatched),
			driverLoadedCandidate: false,
		},
		scenarios,
	};
	process.stdout.write('PODA_OBSERVER_DRIVER_RESULT:' + JSON.stringify(driverResult) + '\n');
	// Driver exit code never decides the verdict; evaluator reads the structured result.
	process.exitCode = 0;
}

if (require.main === module) {
	main().catch((err) => {
		process.stdout.write(
			'PODA_OBSERVER_DRIVER_RESULT:' +
				JSON.stringify({
					schemaVersion: 1,
					tag: argValue('--tag', null),
					protocol: {},
					scenarios: [],
					error: String((err && err.message) || err),
				}) +
				'\n',
		);
		process.exitCode = 0;
	});
}

module.exports = { buildInputs, makeTag };
