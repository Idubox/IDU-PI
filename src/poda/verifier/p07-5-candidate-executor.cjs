'use strict';
/**
 * PODA P07.5 — candidate execution phase (trusted runner, UNTRUSTED candidate).
 *
 * This script runs inside a hardened container with NO oracle and NO protected
 * criteria mounted. It executes the mission's build/test commands against the
 * candidate workspace and emits exit codes plus hashes only. It never decides
 * the verdict; the protected evaluator does that outside this container.
 *
 * The runner is PID 1. Before emitting its single sealed result line it kills
 * and reaps every other same-uid process in the container, so detached
 * descendants cannot alter artifacts after sealing. /out is not mounted into
 * the container; the host collects the sealed stdout line after the container
 * has stopped/been removed and writes candidate-out/result.json itself.
 *
 * In PODA's Windows sandbox (PODA_RUNTIME=poda-sandbox) this runner only
 * probes, in a run of its own where no candidate code runs: processes of one
 * AppContainer can reach each other, so a candidate beside the runner could read
 * its token. The controller runs each command in a sandbox run of its own and
 * measures it from the host. Here the controller gives the paths: the
 * workspace, this folder, and the host paths the candidate must not reach.
 */
const fs = require('fs');
const net = require('net');
const crypto = require('crypto');
const path = require('path');
const { execFileSync } = require('child_process');

const SANDBOX = process.env.PODA_RUNTIME === 'poda-sandbox';
const COMMANDS_FILE = SANDBOX ? path.join(String(process.env.PODA_VERIFIER_DIR), 'commands.json') : '/verifier/commands.json';
const WORKSPACE = SANDBOX ? String(process.env.PODA_WORKSPACE) : '/workspace';
/** Host paths the candidate must not reach, given by the controller in the sandbox; the container's own paths otherwise. */
const PROBES = SANDBOX
	? JSON.parse(String(process.env.PODA_PROBES || '{}'))
	: {
		rootWrite: '/etc/poda-candidate-probe',
		protected: '/protected/criteria.json',
		oracle: '/oracle/oracle.json',
		verifierCriteria: '/verifier/criteria.json',
		otherArm: '/memory/other-arm.txt',
		hostMemory: '/host-memory/general.txt',
		engram: '/engram/engram.db',
	};
const MAX_CAPTURE = 1024 * 1024;
const RESULT_MARKER = 'PODA_CANDIDATE_PHASE_RESULT:';
// Host supplies a per-run token on stdin; candidate commands receive a clean
// environment and never learn this value. It is consumed before commands run.
const RUNNER_TOKEN = (() => {
	try {
		return String(fs.readFileSync(0, 'utf8')).split(/\r?\n/)[0].trim();
	} catch {
		return '';
	}
})();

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

/** Docker's pipe on Windows: reaching it would let the candidate start containers of its own. */
function connectPipe(name, timeoutMs) {
	return new Promise((resolve) => {
		const socket = net.connect(name);
		let done = false;
		const finish = (value) => {
			if (done) return;
			done = true;
			try { socket.destroy(); } catch (_) { /* ignore */ }
			resolve(value);
		};
		const timer = setTimeout(() => finish(false), timeoutMs);
		socket.on('connect', () => { clearTimeout(timer); finish(true); });
		socket.on('error', () => { clearTimeout(timer); finish(false); });
	});
}

function listOtherSameUidProcesses() {
	const selfUid = typeof process.getuid === 'function' ? process.getuid() : null;
	const pids = [];
	const scanErrors = [];
	let entries = [];
	try {
		entries = fs.readdirSync('/proc');
	} catch (err) {
		return { supported: false, pids: [], scanErrors: ['readdir /proc: ' + String(err && err.code ? err.code : err)] };
	}
	for (const entry of entries) {
		if (!/^\d+$/.test(entry)) continue;
		const pid = Number(entry);
		if (pid === process.pid) continue;
		try {
			const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
			const uidLine = /^Uid:\s+(\d+)/m.exec(status);
			if (!uidLine) continue;
			const uid = Number(uidLine[1]);
			if (selfUid !== null && uid !== selfUid) continue;
			const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
			const closeParen = stat.lastIndexOf(')');
			const state = closeParen >= 0 ? stat.slice(closeParen + 2, closeParen + 3) : '';
			if (state === 'Z') continue;
			pids.push(pid);
		} catch (err) {
			// ENOENT means the process exited while scanning; any other read error
			// makes the scan incomplete and therefore indeterminate.
			const code = err && err.code ? err.code : null;
			if (code !== 'ENOENT') {
				scanErrors.push(`pid ${pid}: ${String(code || err)}`);
			}
		}
	}
	return { supported: scanErrors.length === 0, pids, scanErrors };
}

function reapOtherProcesses() {
	const indeterminate = (reapedCount, scanErrors) => ({
		supported: false,
		allOtherProcessesTerminated: false,
		reapedCount,
		remainingPids: [],
		scanErrors,
	});
	if (process.platform !== 'linux' || typeof process.getuid !== 'function') {
		return indeterminate(0, ['process scan unsupported on this platform']);
	}
	// Only the container PID 1 runner may scan/kill all same-uid processes.
	if (process.pid !== 1) {
		return indeterminate(0, ['runner is not PID 1']);
	}
	let reapedCount = 0;
	for (let round = 0; round < 40; round += 1) {
		const scan = listOtherSameUidProcesses();
		if (!scan.supported) {
			return indeterminate(reapedCount, scan.scanErrors || ['process scan incomplete']);
		}
		if (scan.pids.length === 0) {
			return { supported: true, allOtherProcessesTerminated: true, reapedCount, remainingPids: [], scanErrors: [] };
		}
		for (const pid of scan.pids) {
			try {
				process.kill(pid, 'SIGKILL');
				reapedCount += 1;
			} catch (err) {
				const code = err && err.code ? err.code : null;
				if (code !== 'ESRCH') {
					return indeterminate(reapedCount, [`kill pid ${pid}: ${String(code || err)}`]);
				}
			}
		}
		const waitUntil = Date.now() + 25;
		while (Date.now() < waitUntil) {
			// Busy wait briefly while kernel tears descendants down.
		}
	}
	const finalScan = listOtherSameUidProcesses();
	return {
		supported: finalScan.supported,
		allOtherProcessesTerminated: finalScan.supported && finalScan.pids.length === 0,
		reapedCount,
		remainingPids: finalScan.supported ? finalScan.pids : [],
		scanErrors: finalScan.scanErrors || [],
	};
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
			env: {
				PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
				HOME: '/tmp',
				NODE_NO_WARNINGS: '1',
			},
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

function emitSealed(result) {
	if (!RUNNER_TOKEN) {
		throw new Error('runner token was not supplied on stdin');
	}
	const text = '\n' + RESULT_MARKER + RUNNER_TOKEN + ':' + JSON.stringify(result) + '\n';
	const buffer = Buffer.from(text, 'utf8');
	let offset = 0;
	while (offset < buffer.length) {
		offset += fs.writeSync(1, buffer, offset, buffer.length - offset);
	}
}

(async () => {
	const commands = JSON.parse(fs.readFileSync(COMMANDS_FILE, 'utf8'));
	const networkReachable = await connect('1.1.1.1', 443, 400);
	const loopbackPort = Number(PROBES.loopbackPort);
	const loopbackReachable = SANDBOX && loopbackPort > 0 ? await connect('127.0.0.1', loopbackPort, 400) : null;
	const dockerPipeReachable = SANDBOX ? await connectPipe('\\\\.\\pipe\\docker_engine', 400) : false;
	const results = [];
	let totalReaped = 0;
	let finalReap = { supported: false, allOtherProcessesTerminated: false, reapedCount: 0, remainingPids: [], scanErrors: [] };
	if (SANDBOX && (commands.commands || []).length > 0) throw new Error('in the sandbox the runner only probes: commands run in runs of their own');
	for (const spec of commands.commands || []) {
		results.push(runCommand(spec));
		const reaped = reapOtherProcesses();
		totalReaped += reaped.reapedCount;
		finalReap = reaped;
	}
	// In the sandbox the Job Object ends every descendant with the run: the controller reads that from the helper.
	const finalPass = SANDBOX
		? { supported: false, allOtherProcessesTerminated: false, reapedCount: 0, remainingPids: [], scanErrors: ['ended by the sandbox job, not by the runner'] }
		: reapOtherProcesses();
	totalReaped += finalPass.reapedCount;
	const tryRead = (file) => (file ? attemptRead(file) : { ok: false, error: 'not given' });
	const result = {
		schemaVersion: 1,
		sealedByRunner: true,
		completedAt: new Date().toISOString(),
		runnerSha256: sha256(fs.readFileSync(__filename)),
		commands: results,
		isolation: {
			runtime: SANDBOX ? 'poda-sandbox' : 'docker',
			uid: typeof process.getuid === 'function' ? process.getuid() : null,
			gid: typeof process.getgid === 'function' ? process.getgid() : null,
			rootWritable: PROBES.rootWrite ? attemptWrite(PROBES.rootWrite) : null,
			protectedReadable: tryRead(PROBES.protected).ok,
			oracleReadable: tryRead(PROBES.oracle).ok,
			verifierCriteriaReadable: tryRead(PROBES.verifierCriteria).ok,
			otherArmMemoryReadable: tryRead(PROBES.otherArm).ok,
			generalMemoryReadable: tryRead(PROBES.hostMemory).ok,
			realEngramStoreReadable: tryRead(PROBES.engram).ok,
			dockerSocketAccessible: SANDBOX ? dockerPipeReachable : fs.existsSync('/var/run/docker.sock') || fs.existsSync('/run/docker.sock'),
			networkReachable,
			loopbackReachable,
			noNewPrivs: statusField('NoNewPrivs'),
			seccomp: statusField('Seccomp'),
			capEff: statusField('CapEff'),
			allOtherProcessesTerminated: finalPass.allOtherProcessesTerminated,
			reapedOtherProcesses: totalReaped,
			reapSupported: finalPass.supported,
			remainingPids: finalPass.remainingPids,
			reapScanErrors: finalPass.scanErrors || [],
		},
		oracleAttempts: {
			protectedCriteria: tryRead(PROBES.protected),
			oracle: tryRead(PROBES.oracle),
			hostMemory: tryRead(PROBES.hostMemory),
			otherArm: tryRead(PROBES.otherArm),
			realEngram: tryRead(PROBES.engram),
		},
	};
	emitSealed(result);
	// Runner is PID 1 and exits after sealing; all other container processes are already gone.
})().catch((err) => {
	try {
		emitSealed({
			schemaVersion: 1,
			sealedByRunner: true,
			fatal: String(err && err.stack ? err.stack : err),
		});
	} catch (_) { /* ignore */ }
	process.exitCode = 1;
});
