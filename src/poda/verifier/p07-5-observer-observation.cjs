'use strict';
/**
 * PODA — preload observation hooks for the candidate observer child process.
 *
 * These hooks are OBSERVATIONAL, not an OS isolation boundary. Effective
 * external controls are the verifier container (`--network none`, read-only
 * rootfs, no credentials) plus the separate protected evaluator process.
 */
const observation = {
	networkCalls: 0,
	childProcessCalls: 0,
	fsWriteCalls: 0,
	events: [],
};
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
	}
	const net = require('net');
	const tls = require('tls');
	for (const mod of [net, tls]) {
		const original = mod.connect;
		mod.connect = function () {
			mark('network', 'connect');
			return original.apply(this, arguments);
		};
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
	for (const name of ['writeFileSync', 'appendFileSync', 'writeFile', 'appendFile', 'createWriteStream']) {
		const original = fs[name];
		if (typeof original === 'function') {
			fs[name] = function () {
				mark('fs_write', name);
				return original.apply(this, arguments);
			};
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
