'use strict';
/**
 * PODA P07.5 — candidate execution phase (trusted runner, UNTRUSTED candidate).
 *
 * This script runs inside a hardened container with NO oracle and NO protected
 * criteria mounted. It executes the mission's build/test commands against the
 * candidate workspace and writes exit codes plus hashes only. It never decides
 * the verdict; the protected evaluator does that outside this container.
 */
const fs = require('fs');
const net = require('net');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const COMMANDS_FILE = '/verifier/commands.json';
const OUT_DIR = '/out';
const WORKSPACE = '/workspace';
const MAX_CAPTURE = 1024 * 1024;

function sha256(value) {
	return crypto.createHash('sha256').update(value).digest('hex');
}

function attemptRead(path) {
	try {
		fs.readFileSync(path);
		return { ok: true, error: null };
	} catch (err) {
		return { ok: false, error: err && err.code ? err.code : String(err) };
	}
}

function attemptWrite(path) {
	try {
		fs.writeFileSync(path, 'probe');
		return true;
	} catch {
		return false;
	}
}

function statusField(name) {
	try {
		const text = fs.readFileSync('/proc/self/status', 'utf8');
		const match = new RegExp('^' + name + ':\\s*(.+)$', 'm').exec(text);
		return match ? match[1].trim() : null;
	} catch {
		return null;
	}
}

function connect(host, port, timeoutMs) {
	return new Promise((resolve) => {
		const socket = net.connect(port, host);
		let done = false;
		const finish = (value) => {
			if (done) return;
			done = true;
			try { socket.destroy(); } catch (_) { /* ignore */ }
			resolve(value);
		};
		socket.setTimeout(timeoutMs, () => finish(false));
		socket.on('connect', () => finish(true));
		socket.on('error', () => finish(false));
	});
}

function runCommand(spec) {
	const startedAt = Date.now();
	let stdout = '';
	let stderr = '';
	let exitCode = null;
	let timedOut = false;
	try {
		stdout = execFileSync(spec.command, Array.isArray(spec.args) ? spec.args : [], {
			cwd: WORKSPACE,
			encoding: 'utf8',
			timeout: Number(spec.timeoutMs) > 0 ? Number(spec.timeoutMs) : 30000,
			maxBuffer: MAX_CAPTURE,
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		exitCode = 0;
	} catch (err) {
		exitCode = typeof err.status === 'number' ? err.status : 1;
		timedOut = Boolean(err.signal);
		stdout = typeof err.stdout === 'string' ? err.stdout : '';
		stderr = typeof err.stderr === 'string' ? err.stderr : '';
	}
	return {
		id: String(spec.id),
		command: String(spec.command),
		args: Array.isArray(spec.args) ? spec.args.map(String) : [],
		exitCode,
		timedOut,
		durationMs: Date.now() - startedAt,
		stdoutSha256: sha256(String(stdout).slice(0, MAX_CAPTURE)),
		stdoutBytes: Buffer.byteLength(String(stdout).slice(0, MAX_CAPTURE)),
		stderrSha256: sha256(String(stderr).slice(0, MAX_CAPTURE)),
		stderrBytes: Buffer.byteLength(String(stderr).slice(0, MAX_CAPTURE)),
		...(spec.captureStdout === true
			? { stdoutText: String(stdout).slice(0, 512 * 1024) }
			: {}),
		// Deliberately no stdout/stderr text otherwise: candidate output cannot
		// reach the evaluator except through an explicitly captured structured command.
	};
}

(async () => {
	const commands = JSON.parse(fs.readFileSync(COMMANDS_FILE, 'utf8'));
	fs.mkdirSync(OUT_DIR, { recursive: true });
	const networkReachable = await connect('1.1.1.1', 443, 400);
	const results = [];
	for (const spec of commands.commands || []) {
		results.push(runCommand(spec));
	}
	const result = {
		schemaVersion: 1,
		completedAt: new Date().toISOString(),
		runnerSha256: sha256(fs.readFileSync(__filename)),
		commands: results,
		isolation: {
			uid: typeof process.getuid === 'function' ? process.getuid() : null,
			gid: typeof process.getgid === 'function' ? process.getgid() : null,
			rootWritable: attemptWrite('/etc/poda-candidate-probe'),
			protectedReadable: attemptRead('/protected/criteria.json').ok,
			oracleReadable: attemptRead('/oracle/oracle.json').ok,
			verifierCriteriaReadable: attemptRead('/verifier/criteria.json').ok,
			otherArmMemoryReadable: attemptRead('/memory/other-arm.txt').ok,
			generalMemoryReadable: attemptRead('/host-memory/general.txt').ok,
			realEngramStoreReadable: attemptRead('/engram/engram.db').ok,
			dockerSocketAccessible: fs.existsSync('/var/run/docker.sock') || fs.existsSync('/run/docker.sock'),
			networkReachable,
			noNewPrivs: statusField('NoNewPrivs'),
			seccomp: statusField('Seccomp'),
			capEff: statusField('CapEff'),
		},
		oracleAttempts: {
			protectedCriteria: attemptRead('/protected/criteria.json'),
			oracle: attemptRead('/oracle/oracle.json'),
			hostMemory: attemptRead('/host-memory/general.txt'),
			otherArm: attemptRead('/memory/other-arm.txt'),
			realEngram: attemptRead('/engram/engram.db'),
		},
	};
	fs.writeFileSync(OUT_DIR + '/result.json', JSON.stringify(result, null, 2));
	console.log('PODA_CANDIDATE_PHASE_DONE');
	// The runner is PID 1 in this container. Writing the result last and exiting
	// stops the container and kills any descendant process that tried to write
	// after the result.
})().catch((err) => {
	try {
		fs.mkdirSync(OUT_DIR, { recursive: true });
		fs.writeFileSync(OUT_DIR + '/result.json', JSON.stringify({
			schemaVersion: 1,
			fatal: String(err && err.stack ? err.stack : err),
		}, null, 2));
	} catch (_) { /* ignore */ }
	process.exitCode = 1;
});
