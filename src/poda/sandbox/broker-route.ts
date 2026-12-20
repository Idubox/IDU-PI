/**
 * How Pi, in PODA's sandbox, reaches the broker. The sandbox has no network: its only way out is the pipe relay the
 * run is given. Pi builds its own HTTP client and sets it as the global one, so the route goes below it: a script loaded
 * with `--require` sends every connection to the broker's name through the relay. It is a route, not a control: what
 * keeps the run in is the sandbox, and what admits a request is the broker's token.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The broker's name in Pi's base URL. `.invalid` never resolves: without the route, nothing is reached. */
export const PODA_BROKER_HOST = "broker.poda.invalid";
/** Pi's base URL for the broker: the broker serves only this path. */
export const PODA_BROKER_BASE_URL = `http://${PODA_BROKER_HOST}/provider/v1`;
/** The variable that names the relay pipe for the route. */
export const PODA_BROKER_RELAY_ENV = "PODA_BROKER_RELAY";

export const PODA_BROKER_ROUTE_SCRIPT = String.raw`'use strict';
// PODA: in the sandbox, connections to the broker's name go through the run's pipe relay. Every connection Node makes
// goes through net.Socket.prototype.connect, whatever the client, the import or the form of the call.
const net = require('node:net');
const HOST = ${JSON.stringify(PODA_BROKER_HOST)};
const PIPE = process.env.${PODA_BROKER_RELAY_ENV};
if (typeof PIPE === 'string' && /^\\\\\.\\pipe\\poda-[A-Za-z0-9-]+$/.test(PIPE)) {
  const connect = net.Socket.prototype.connect;
  const kept = ['highWaterMark', 'signal', 'timeout', 'noDelay', 'keepAlive', 'keepAliveInitialDelay', 'onread'];
  // A name is the same whatever its case, and with or without its final dot.
  const isBroker = (host) => typeof host === 'string' && host.toLowerCase().replace(/\.$/, '') === HOST;
  net.Socket.prototype.connect = function podaBrokerRoute(...args) {
    let options = args[0];
    let callback = args.find((arg) => typeof arg === 'function');
    // net.connect passes its arguments already normalized, as [options, callback].
    if (Array.isArray(options)) { callback = options[1] || undefined; options = options[0]; }
    // connect(port, host[, callback])
    if ((typeof options === 'number' || typeof options === 'string') && isBroker(args[1])) options = { port: options, host: HOST };
    if (options && typeof options === 'object' && isBroker(options.host)) {
      const routed = { path: PIPE };
      for (const key of kept) if (Object.hasOwn(options, key)) routed[key] = options[key];
      return callback ? connect.call(this, routed, callback) : connect.call(this, routed);
    }
    return connect.apply(this, args);
  };
}
`;

/**
 * Writes the route into `dir`, a folder of its own that the run is given to read, and returns its path, for
 * `--require` before the program's script.
 */
export function writePodaBrokerRoute(dir: string): string {
	mkdirSync(dir, { recursive: true });
	// Node looks for the nearest package.json up the folders, and the sandbox may not read the user's: one here ends it.
	writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}');
	const path = join(dir, "poda-broker-route.cjs");
	writeFileSync(path, PODA_BROKER_ROUTE_SCRIPT, "utf8");
	return path;
}
