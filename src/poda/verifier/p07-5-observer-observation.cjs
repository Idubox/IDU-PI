'use strict';
/**
 * PODA — preload observation hooks for the candidate observer worker process.
 *
 * These hooks are OBSERVATIONAL, not an OS isolation boundary. Effective
 * external controls are the verifier container (`--network none`, read-only
 * rootfs, no credentials), Node's permission model in the worker process, and
 * the separate protected evaluator process on the host. The worker captures
 * this hook before loading candidate code and reports its counters as
 * supplementary evidence only.
 */
const observation = {
	networkCalls: 0,
	childProcessCalls: 0,
	fsWriteCalls: 0,
	events: [],
};
// The worker's input, token included, taken from a file only this process may read and removed before anything is
// hooked or any candidate code loads: what is gone cannot be read again. The worker takes it once.
let pendingInput = null;
try {
	const inputPath = process.env.PODA_OBSERVER_INPUT;
	if (inputPath) {
		delete process.env.PODA_OBSERVER_INPUT;
		const fs = require('fs');
		const raw = fs.readFileSync(inputPath, 'utf8');
		fs.rmSync(inputPath, { force: true });
		if (!fs.existsSync(inputPath)) pendingInput = raw;
	}
} catch (_) {
	pendingInput = null;
}
Object.defineProperty(globalThis, '__PODA_OBSERVER_TAKE_INPUT__', {
	value: () => {
		const raw = pendingInput;
		pendingInput = null;
		return raw;
	},
	configurable: false,
	writable: false,
});
function mark(kind, detail) {
	if (kind === 'network') observation.networkCalls += 1;
	if (kind === 'child_process') observation.childProcessCalls += 1;
	if (kind === 'fs_write') observation.fsWriteCalls += 1;
	if (observation.events.length < 20) {
		observation.events.push(kind + ':' + String(detail).slice(0, 120));
	}
}
try {
	const http = require('http');
	const https = require('https');
	for (const mod of [http, https]) {
		const original = mod.request;
		mod.request = function () {
			mark('network', 'request');
			return original.apply(this, arguments);
		};
		const originalGet = mod.get;
		if (typeof originalGet === 'function') {
			mod.get = function () {
				mark('network', 'get');
				return originalGet.apply(this, arguments);
			};
		}
	}
	const net = require('net');
	const tls = require('tls');
	for (const mod of [net, tls]) {
		const original = mod.connect;
		mod.connect = function () {
			mark('network', 'connect');
			return original.apply(this, arguments);
		};
		const originalCreateConnection = mod.createConnection;
		if (typeof originalCreateConnection === 'function') {
			mod.createConnection = function () {
				mark('network', 'createConnection');
				return originalCreateConnection.apply(this, arguments);
			};
		}
	}
	const dns = require('dns');
	for (const name of ['lookup', 'resolve', 'resolve4', 'resolve6']) {
		const original = dns[name];
		if (typeof original === 'function') {
			dns[name] = function () {
				mark('network', 'dns.' + name);
				return original.apply(this, arguments);
			};
		}
	}
} catch (_) { /* ignore */ }
try {
	const originalFetch = globalThis.fetch;
	if (typeof originalFetch === 'function') {
		globalThis.fetch = function () {
			mark('network', 'fetch');
			return originalFetch.apply(this, arguments);
		};
	}
} catch (_) { /* ignore */ }
try {
	const cp = require('child_process');
	for (const name of ['spawn', 'exec', 'execFile', 'fork', 'spawnSync', 'execSync', 'execFileSync']) {
		const original = cp[name];
		if (typeof original === 'function') {
			cp[name] = function () {
				mark('child_process', name);
				return original.apply(this, arguments);
			};
		}
	}
} catch (_) { /* ignore */ }
try {
	const fs = require('fs');
	for (const name of ['writeFileSync', 'appendFileSync', 'writeFile', 'appendFile', 'createWriteStream', 'renameSync', 'rename', 'unlinkSync', 'unlink', 'mkdirSync', 'mkdir', 'rmSync', 'rm']) {
		const original = fs[name];
		if (typeof original === 'function') {
			fs[name] = function () {
				mark('fs_write', name);
				return original.apply(this, arguments);
			};
		}
	}
	const promises = fs.promises;
	if (promises) {
		for (const name of ['writeFile', 'appendFile', 'rename', 'unlink', 'mkdir', 'rm']) {
			const original = promises[name];
			if (typeof original === 'function') {
				promises[name] = function () {
					mark('fs_write', 'promises.' + name);
					return original.apply(this, arguments);
				};
			}
		}
	}
} catch (_) { /* ignore */ }
Object.defineProperty(globalThis, '__PODA_OBSERVER_GET_OBSERVATION__', {
	value: () => ({
		networkCalls: observation.networkCalls,
		childProcessCalls: observation.childProcessCalls,
		fsWriteCalls: observation.fsWriteCalls,
		events: [...observation.events],
	}),
	configurable: false,
	writable: false,
});
