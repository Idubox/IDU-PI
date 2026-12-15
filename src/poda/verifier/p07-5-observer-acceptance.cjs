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
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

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
	const executorA = `exec-${suffix}-alpha`;
	const executorB = `exec-${suffix}-beta`;
	const sessionOne = `session-${suffix}-one`;
	const sessionTwo = `session-${suffix}-two`;
	const responseA = `public response ${suffix} alpha`;
	const responseB = `public response ${suffix} beta`;
	const toolA = `tool-${suffix}-read`;
	const toolB = `tool-${suffix}-write`;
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
	const incrementalAt = '2026-06-01T00:00:02.000Z';
	const incrementalEvent = {
		schemaVersion: 1,
		at: incrementalAt,
		missionId,
		type: 'tool_event',
		data: {
			turn: 2,
			executorId: executorB,
			toolName: `incremental-${suffix}`,
			path: `src/updated-${suffix}.ts`,
			isError: false,
		},
	};

	if (name === 'full') {
		return {
			input: {
				missionId,
				status: 'running',
				events,
				costs: {
					accumulatedApiEquivalentUsd: known(1.2345),
					additionalSpendUsd: known(0),
					includedCreditsUsd: known(36.33),
					quotaRemainingPct: known(100),
					quotaResetAt: known('2026-06-02T00:00:00.000Z'),
				},
				usage: {
					gross: known(4419),
					newTokens: known(451),
					input: known(300),
					output: known(151),
					cacheRead: known(3968),
					cacheWrite: known(0),
					conservativeReservations: known(1802),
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
					skills: known([`skill-${suffix}-plan`]),
					mcp: known([`mcp-${suffix}-docs`]),
					capabilities: [
						{ id: `cap-${suffix}-exposed`, state: 'exposed', evidence: known(`evidence-${suffix}-exposed`) },
						{ id: `cap-${suffix}-omitted`, state: 'omitted', evidence: known(`evidence-${suffix}-omitted`) },
						{ id: `cap-${suffix}-unknown`, state: 'unknown', evidence: unknown() },
					],
				},
				changes: [
					{ path: `src/feature-${suffix}.ts`, status: 'modified', authorized: true, diff: known(`diff-${suffix}-authorized`) },
					{ path: `scratch-${suffix}.tmp`, status: 'added', authorized: false, diff: unknown() },
				],
				evidence: [
					{ kind: 'journal', ref: known(`journal:${suffix}:1`), status: 'present' },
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
							reason: known(`reason-${suffix}`),
							constraints: ['authorized-paths-only', `constraint-${suffix}`],
						},
					],
				},
				pellizco: {
					verdict: known('pass'),
					defects: [],
					reasons: [`verified-${suffix}`],
					evidenceRefs: [`pellizco-evidence-${suffix}`],
				},
			},
			incrementalEvent,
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
					gross: known(1383),
					newTokens: known(103),
					input: known(1325),
					output: known(58),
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
							reason: known(`reason-${suffix}`),
							constraints: [],
						},
					],
				},
				pellizco: {
					verdict: known('failed'),
					defects: [{ id: `defect-${suffix}`, reason: `blocked-${suffix}` }],
					reasons: [`failure-${suffix}`],
					evidenceRefs: [`evidence-${suffix}-failure`],
				},
			},
			incrementalEvent,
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
			incrementalEvent: {
				...incrementalEvent,
				data: { ...incrementalEvent.data, executorId: executorA },
			},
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
		incrementalEvent: {
			...incrementalEvent,
			data: { ...incrementalEvent.data, executorId: executorA },
		},
	};
}

function runScenario(name, scenario, candidatePath, workerPath, observationPath) {
	return new Promise((resolve) => {
		const token = crypto.randomBytes(16).toString('hex');
		const input = scenario.input;
		const incrementalEvent = scenario.incrementalEvent;
		const payload = JSON.stringify({ token, input, incrementalEvent });
		const args = [
			'--permission',
			'--disallow-code-generation-from-strings',
			'--allow-fs-read=/workspace',
			'--allow-fs-read=/verifier',
			'-r',
			observationPath,
			workerPath,
			candidatePath,
		];
		const childEnv = {
			PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
			HOME: '/tmp',
			NODE_NO_WARNINGS: '1',
		};
		const child = spawn(process.execPath, args, {
			stdio: ['pipe', 'pipe', 'pipe'],
			env: childEnv,
			detached: process.platform !== 'win32',
			windowsHide: true,
		});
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
				incrementalEvent,
				candidateResult,
				worker: {
					exitCode: typeof child.exitCode === 'number' ? child.exitCode : null,
					signal: child.signalCode ?? null,
					timedOut,
					stdoutBytes: Buffer.byteLength(stdout),
					stderrBytes: Buffer.byteLength(stderr),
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
		child.stdout.on('data', (chunk) => {
			if (Buffer.byteLength(stdout) < maxBytes) stdout += chunk.toString('utf8');
		});
		child.stderr.on('data', (chunk) => {
			if (Buffer.byteLength(stderr) < 64 * 1024) stderr += chunk.toString('utf8');
		});
		child.on('error', () => finish());
		child.on('close', () => finish());
		try {
			child.stdin.end(payload);
		} catch (_) {
			finish();
		}
	});
}

async function main() {
	const tag = argValue('--tag', null) || makeTag();
	const candidatePath = argValue('--candidate', '/workspace/dist/src/poda/observer/index.js');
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
