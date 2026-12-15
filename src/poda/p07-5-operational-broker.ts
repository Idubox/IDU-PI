/**
 * PODA v0.1 — minimal operational inference broker.
 *
 * The broker is the only component that may talk to a model provider. During
 * P07.5 it runs with a fictitious scripted upstream only; the real provider
 * route is prepared but refuses to activate without an explicit operator flag
 * and a broker-only credential. The execution worker receives only a short
 * capability token and an internal-network address.
 *
 * The broker runs as a separate hardened Docker container. Its control channel
 * and accounting ledger live in host directories mounted only into the broker,
 * never into the execution worker.
 */
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LAB_LABEL, removeLab, runDocker, type Docker } from "../lab.js";
import { buildP07HardenedDockerCreateArgs, resolveP07ImmutableLocalImage } from "./p07-docker-isolation.js";

const PROVIDER_ROUTE = "/provider/v1/chat/completions";
const BROKER_PORT = 8787;

export const P07_5_BROKER_SCRIPT = String.raw`'use strict';
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CONFIG_PATH = process.env.PODA_BROKER_CONFIG || '/broker/config.json';
const STATE_DIR = process.env.PODA_BROKER_STATE || '/state';
const CONTROL_DIR = process.env.PODA_BROKER_CONTROL || '/control';
const CONFIG = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
const ROUTE = '/provider/v1/chat/completions';
const ACCOUNTING_FILE = path.join(STATE_DIR, 'accounting.jsonl');
const STATUS_FILE = path.join(STATE_DIR, 'status.json');
const CONTROL_FILE = path.join(CONTROL_DIR, 'commands.jsonl');
const PORT = Number(CONFIG.port) || 8787;

fs.mkdirSync(STATE_DIR, { recursive: true });
fs.mkdirSync(CONTROL_DIR, { recursive: true });
if (!fs.existsSync(CONTROL_FILE)) fs.writeFileSync(CONTROL_FILE, '');

let revoked = false;
let cancelled = false;
let closeRequested = false;
let cancelReason = null;
let controlOffset = 0;
let requestCounter = 0;
let stepIndex = 0;
let active = 0;
let totalRequests = 0;
let rejectedRequests = 0;
let completedRequests = 0;
let cancelledRequests = 0;
let realProviderCalls = 0;
const settled = { gross: 0, newTokens: 0 };
const reserved = { gross: 0, newTokens: 0 };
const inFlight = new Set();

function nowIso() { return new Date().toISOString(); }
function sha256(value) { return crypto.createHash('sha256').update(value).digest('hex'); }

function writeStatus() {
  const status = {
    schemaVersion: 1,
    missionId: CONFIG.missionId,
    sessionId: CONFIG.sessionId,
    executionId: CONFIG.executionId,
    provider: 'poda-fake-upstream',
    expectedModel: CONFIG.expectedModel,
    upstreamMode: CONFIG.upstream.mode,
    realProviderCalls,
    tokenExpiresAtEpochMs: CONFIG.tokenExpiresAtEpochMs,
    deadlineEpochMs: CONFIG.deadlineEpochMs,
    revoked,
    cancelled,
    cancelReason,
    closeRequested,
    active,
    requests: { total: totalRequests, completed: completedRequests, cancelled: cancelledRequests, rejected: rejectedRequests },
    budget: {
      maxGrossTokens: CONFIG.budget.maxGrossTokens,
      maxNewTokens: CONFIG.budget.maxNewTokens,
      settledGross: settled.gross,
      settledNewTokens: settled.newTokens,
      reservedGross: reserved.gross,
      reservedNewTokens: reserved.newTokens,
      remainingGross: Math.max(0, CONFIG.budget.maxGrossTokens - settled.gross - reserved.gross),
      remainingNewTokens: Math.max(0, CONFIG.budget.maxNewTokens - settled.newTokens - reserved.newTokens)
    },
    updatedAt: nowIso()
  };
  const tmp = STATUS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(status, null, 2));
  fs.renameSync(tmp, STATUS_FILE);
}

function record(entry) {
  const line = JSON.stringify({ schemaVersion: 1, at: nowIso(), ...entry });
  fs.appendFileSync(ACCOUNTING_FILE, line + '\n');
  writeStatus();
}

function sendJson(res, code, obj) {
  try {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(obj));
  } catch (_) { /* connection gone */ }
}

function takeBody(req, maxBytes) {
  return new Promise((resolve) => {
    let raw = '';
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return;
      raw += chunk;
      if (raw.length > maxBytes) {
        tooLarge = true;
        raw = raw.slice(0, maxBytes);
      }
    });
    req.on('end', () => resolve({ raw, tooLarge, bytes: Buffer.byteLength(raw) }));
    req.on('error', () => resolve({ raw, tooLarge, bytes: Buffer.byteLength(raw) }));
  });
}

function stopInFlight(reason) {
  for (const item of inFlight) {
    try { item.abort(reason); } catch (_) { /* ignore */ }
  }
}

function pollControl() {
  try {
    if (!fs.existsSync(CONTROL_FILE)) return;
    const text = fs.readFileSync(CONTROL_FILE, 'utf8');
    if (text.length <= controlOffset) return;
    const chunk = text.slice(controlOffset);
    controlOffset = text.length;
    for (const line of chunk.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let cmd;
      try { cmd = JSON.parse(trimmed); } catch (_) { continue; }
      if (cmd.cmd === 'revoke') { revoked = true; }
      else if (cmd.cmd === 'cancel') {
        cancelled = true;
        cancelReason = typeof cmd.reason === 'string' ? cmd.reason : 'controller_cancel';
        stopInFlight(cancelReason);
      } else if (cmd.cmd === 'close') {
        closeRequested = true;
        stopInFlight('broker_close');
        setTimeout(() => process.exit(0), 120);
      }
      writeStatus();
    }
  } catch (_) { /* control channel best effort */ }
}
setInterval(pollControl, 50).unref();

function authTokenFrom(req) {
  const header = req.headers && req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

function tokenMatches(token) {
  if (!token) return false;
  const digest = crypto.createHash('sha256').update(token).digest();
  const expected = Buffer.from(CONFIG.tokenSha256, 'hex');
  return digest.length === expected.length && crypto.timingSafeEqual(digest, expected);
}

function selectStep(body) {
  const script = Array.isArray(CONFIG.script) ? CONFIG.script : [];
  if (script.length === 0) {
    return { type: 'message', text: 'PODA fake upstream: no script configured.', usage: { input: 10, cached: 0, output: 3 }, finishReason: 'stop', scriptIndex: -1 };
  }
  const index = Math.min(stepIndex, script.length - 1);
  stepIndex += 1;
  return Object.assign({ scriptIndex: index, scriptExhausted: stepIndex >= script.length }, script[index]);
}

function estimateInputTokens(raw) { return Math.max(1, Math.ceil(Buffer.byteLength(raw) / 4)); }
function tokenCapFromBody(body) {
  const requested = typeof body.max_completion_tokens === 'number'
    ? body.max_completion_tokens
    : typeof body.max_tokens === 'number'
      ? body.max_tokens
      : CONFIG.modelMaxTokens;
  return Math.min(Number.isFinite(requested) && requested > 0 ? requested : CONFIG.modelMaxTokens, CONFIG.modelMaxTokens);
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function streamStep(res, step, reservation, accountingBase, inputEstimate) {
  let finished = false;
  let abortedReason = null;
  let chunksSent = 0;
  const usage = step.usage && typeof step.usage === 'object'
    ? {
        input: Math.max(inputEstimate, Number(step.usage.input) || 0),
        cached: Math.max(0, Number(step.usage.cached) || 0),
        output: Math.max(0, Number(step.usage.output) || 0)
      }
    : { input: inputEstimate, cached: 0, output: 10 };
  const settleCompleted = () => {
    const gross = usage.input + usage.output;
    const fresh = Math.max(0, usage.input - usage.cached) + usage.output;
    reserved.gross -= reservation.gross;
    reserved.newTokens -= reservation.newTokens;
    settled.gross += gross;
    settled.newTokens += fresh;
    completedRequests += 1;
    record({
      ...accountingBase,
      status: 'completed',
      httpStatus: 200,
      chunksSent,
      usage: { input: usage.input, cached: usage.cached, output: usage.output, gross, newTokens: fresh, simulated: true },
      cacheSimulated: true,
      reservation,
      settlement: 'observed_simulated_usage',
      budgetAfter: { settledGross: settled.gross, settledNewTokens: settled.newTokens }
    });
  };
  const settleInterrupted = (reason, status) => {
    reserved.gross -= reservation.gross;
    reserved.newTokens -= reservation.newTokens;
    settled.gross += reservation.gross;
    settled.newTokens += reservation.newTokens;
    if (status === 'cancelled') cancelledRequests += 1;
    record({
      ...accountingBase,
      status,
      httpStatus: 0,
      chunksSent,
      usage: { input: 0, cached: 0, output: 0, gross: reservation.gross, newTokens: reservation.newTokens, simulated: true },
      cacheSimulated: true,
      reservation,
      settlement: 'conservative_reservation_charge',
      interruptionReason: reason,
      budgetAfter: { settledGross: settled.gross, settledNewTokens: settled.newTokens }
    });
  };
  const abort = (reason) => {
    if (finished) return;
    finished = true;
    abortedReason = reason;
    try { res.destroy(); } catch (_) { /* ignore */ }
    active -= 1;
    inFlight.delete(handle);
    settleInterrupted(reason, reason === 'deadline' || reason === 'token_revoked' || reason === 'broker_close' || reason === 'controller_cancel' || reason === 'operator_cancel' ? 'cancelled' : 'failed');
  };
  const handle = { abort };
  inFlight.add(handle);

  const id = 'chatcmpl-poda-' + accountingBase.requestId;
  const base = { id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: CONFIG.expectedModel, provider: 'poda-fake-upstream' };
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const write = (payload) => {
    if (finished || res.destroyed) return false;
    res.write('data: ' + JSON.stringify(payload) + '\n\n');
    chunksSent += 1;
    return true;
  };
  if (!write({ ...base, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })) return;
  if (step.type === 'tool_calls' && Array.isArray(step.toolCalls) && step.toolCalls.length > 0) {
    for (let t = 0; t < step.toolCalls.length; t += 1) {
      const call = step.toolCalls[t];
      const args = JSON.stringify(call.arguments || {});
      const third = Math.max(1, Math.ceil(args.length / 3));
      const pieces = [args.slice(0, third), args.slice(third, third * 2), args.slice(third * 2)];
      if (!write({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: t, id: call.id, type: 'function', function: { name: call.name, arguments: '' } }] }, finish_reason: null }] })) return;
      for (const piece of pieces) {
        await sleep(6);
        if (finished) return;
        if (!write({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: t, function: { arguments: piece } }] }, finish_reason: null }] })) return;
      }
    }
    if (!write({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })) return;
  } else {
    const text = typeof step.text === 'string' ? step.text : 'PODA fake upstream message.';
    const pieces = text.match(/.{1,40}/gs) || [text];
    for (const piece of pieces) {
      await sleep(6);
      if (finished) return;
      if (!write({ ...base, choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })) return;
    }
    if (!write({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })) return;
  }
  const gross = usage.input + usage.output;
  const fresh = Math.max(0, usage.input - usage.cached) + usage.output;
  if (!write({ ...base, choices: [], usage: { prompt_tokens: usage.input, completion_tokens: usage.output, total_tokens: gross, prompt_tokens_details: { cached_tokens: usage.cached } } })) return;
  if (!writeRaw(res, 'data: [DONE]\n\n')) return;
  if (finished) return;
  finished = true;
  try { res.end(); } catch (_) { /* ignore */ }
  active -= 1;
  inFlight.delete(handle);
  settleCompleted();
}

function writeRaw(res, text) {
  if (res.destroyed) return false;
  res.write(text);
  return true;
}

function proxyRealProvider() {
  // Prepared only. Never reached in P07.5: CONFIG.upstream.mode is forced to
  // fake_script, and real mode refuses to start without the operator flag and
  // a broker-only credential.
  return new Promise((resolve, reject) => {
    if (CONFIG.upstream.allowedHost !== 'api.commandcode.ai') {
      reject(new Error('real provider host is not the authorized provider'));
      return;
    }
    const credential = process.env.PODA_PROVIDER_CREDENTIAL;
    if (!credential) {
      reject(new Error('broker-only provider credential missing'));
      return;
    }
    realProviderCalls += 1;
    const req = https.request({
      host: CONFIG.upstream.allowedHost,
      port: 443,
      path: CONFIG.upstream.providerPath || '/v1/chat/completions',
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + credential }
    }, resolve);
    req.on('error', reject);
    req.end();
  });
}

async function handle(req, res) {
  const requestId = 'brk-' + crypto.randomBytes(4).toString('hex') + '-' + (++requestCounter);
  const startedAt = nowIso();
  const base = {
    requestId,
    missionId: CONFIG.missionId,
    sessionId: CONFIG.sessionId,
    executionId: CONFIG.executionId,
    method: req.method,
    route: req.url,
    requestedIdentity: {
      model: null,
      sessionHeader: typeof req.headers['x-poda-session-id'] === 'string' ? req.headers['x-poda-session-id'] : null,
      executionHeader: typeof req.headers['x-poda-execution-id'] === 'string' ? req.headers['x-poda-execution-id'] : null
    },
    observedIdentity: { provider: 'poda-fake-upstream', model: CONFIG.expectedModel, sessionId: CONFIG.sessionId, executionId: CONFIG.executionId },
    providerCredentialUsedByBrokerOnly: true,
    realProviderCalls: 0,
    upstreamMode: CONFIG.upstream.mode,
    startedAt
  };
  const reject = (code, reason, httpStatus, extra) => {
    rejectedRequests += 1;
    record({ ...base, ...(extra || {}), status: 'rejected', reason: code, detail: reason, httpStatus, chunksSent: 0 });
    sendJson(res, httpStatus, { error: reason });
  };

  if (req.method !== 'POST' || req.url !== ROUTE) {
    reject('route_or_method_mismatch', 'exact POST /provider/v1/chat/completions is required', 404);
    return;
  }
  const token = authTokenFrom(req);
  if (revoked) { reject('capability_token_revoked', 'capability token revoked', 401); return; }
  if (Date.now() > CONFIG.tokenExpiresAtEpochMs) { reject('capability_token_expired', 'capability token expired', 401); return; }
  if (!tokenMatches(token)) { reject('invalid_capability_token', 'capability token rejected', 401); return; }
  if (cancelled) { reject('mission_cancelled', cancelReason || 'mission cancelled', 409); return; }
  if (Date.now() > CONFIG.deadlineEpochMs) { reject('deadline_exceeded', 'mission deadline exceeded', 408); return; }
  if (totalRequests >= CONFIG.requestLimits.maxRequests) { reject('request_limit_exceeded', 'mission request limit reached', 429); return; }
  if (active >= CONFIG.requestLimits.maxConcurrent) { reject('concurrency_limit', 'broker concurrency limit reached', 429); return; }

  const body = await takeBody(req, CONFIG.requestLimits.maxBytes);
  if (body.tooLarge) { reject('request_too_large', 'request body exceeds limit', 413, { bodyBytes: body.bytes }); return; }
  let parsed;
  try { parsed = JSON.parse(body.raw || '{}'); } catch (_) { reject('invalid_json', 'invalid JSON body', 400); return; }
  const requestedModel = typeof parsed.model === 'string' ? parsed.model : null;
  base.requestedIdentity.model = requestedModel;
  if (requestedModel !== CONFIG.expectedModel) {
    reject('model_identity_mismatch', 'requested model differs from controller-assigned model', 403);
    return;
  }

  const inputEstimate = estimateInputTokens(body.raw);
  const outputReservation = tokenCapFromBody(parsed);
  const reservation = { gross: inputEstimate + outputReservation, newTokens: inputEstimate + outputReservation };
  if (settled.gross + reserved.gross + reservation.gross > CONFIG.budget.maxGrossTokens) {
    reject('budget_exceeded', 'gross token budget would be exceeded', 402, { reservation, bodyBytes: body.bytes });
    return;
  }
  if (settled.newTokens + reserved.newTokens + reservation.newTokens > CONFIG.budget.maxNewTokens) {
    reject('budget_exceeded', 'new-token budget would be exceeded', 402, { reservation, bodyBytes: body.bytes });
    return;
  }
  totalRequests += 1;
  active += 1;
  reserved.gross += reservation.gross;
  reserved.newTokens += reservation.newTokens;
  writeStatus();

  if (CONFIG.upstream.mode !== 'fake_script') {
    try {
      await proxyRealProvider();
    } catch (err) {
      active -= 1;
      reserved.gross -= reservation.gross;
      reserved.newTokens -= reservation.newTokens;
      rejectedRequests += 1;
      record({ ...base, status: 'failed', reason: 'upstream_unavailable', detail: String(err && err.message || err), httpStatus: 502 });
      sendJson(res, 502, { error: 'upstream_unavailable' });
      return;
    }
  }

  const step = selectStep(parsed);
  await streamStep(res, step, reservation, { ...base, bodyBytes: body.bytes, scriptStep: step.scriptIndex }, inputEstimate);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    try { sendJson(res, 500, { error: 'broker_internal_error' }); } catch (_) { /* ignore */ }
    try { record({ schemaVersion: 1, at: nowIso(), status: 'failed', reason: 'broker_internal_error', detail: String(err && err.message || err) }); } catch (_) { /* ignore */ }
  });
});

if (CONFIG.upstream.mode === 'real_provider') {
  const allowed = process.env.PODA_ALLOW_REAL_PROVIDER === '1' && Boolean(process.env.PODA_PROVIDER_CREDENTIAL);
  if (!allowed || CONFIG.upstream.allowedHost !== 'api.commandcode.ai') {
    console.error('PODA_BROKER_REFUSED real provider mode is not authorized');
    process.exit(2);
  }
} else if (CONFIG.upstream.mode !== 'fake_script') {
  console.error('PODA_BROKER_REFUSED unsupported upstream mode');
  process.exit(2);
}

setTimeout(() => {
  if (Date.now() >= CONFIG.deadlineEpochMs && !cancelled) {
    cancelled = true;
    cancelReason = 'deadline';
    stopInFlight('deadline');
    writeStatus();
  }
}, Math.max(0, CONFIG.deadlineEpochMs - Date.now())).unref();

server.listen(PORT, '0.0.0.0', () => {
  writeStatus();
  console.log('PODA_BROKER_READY');
});
`;

export type PodaBrokerScriptStep = {
	readonly type: "message" | "tool_calls";
	readonly text?: string;
	readonly toolCalls?: ReadonlyArray<{
		readonly id: string;
		readonly name: string;
		readonly arguments: Readonly<Record<string, unknown>>;
	}>;
	readonly usage?: {
		readonly input: number;
		readonly cached?: number;
		readonly output: number;
	};
	readonly finishReason?: "stop" | "tool_calls";
};

export interface PodaBrokerAccountingRecord {
	readonly schemaVersion?: number;
	readonly requestId?: string;
	readonly status?: string;
	readonly reason?: string;
	readonly httpStatus?: number;
	readonly chunksSent?: number;
	readonly usage?: {
		readonly input?: number;
		readonly cached?: number;
		readonly output?: number;
		readonly gross?: number;
		readonly newTokens?: number;
		readonly simulated?: boolean;
	};
	readonly settlement?: string;
	readonly interruptionReason?: string;
	readonly reservation?: { readonly gross: number; readonly newTokens: number };
	readonly requestedIdentity?: { readonly model: string | null; readonly sessionHeader: string | null };
	readonly observedIdentity?: { readonly provider: string; readonly model: string; readonly sessionId: string; readonly executionId: string };
	readonly providerCredentialUsedByBrokerOnly?: boolean;
	readonly realProviderCalls?: number;
	readonly upstreamMode?: string;
	readonly cacheSimulated?: boolean;
	readonly bodyBytes?: number;
	readonly [key: string]: unknown;
}

export interface PodaBrokerStatus {
	readonly schemaVersion?: number;
	readonly missionId?: string;
	readonly sessionId?: string;
	readonly executionId?: string;
	readonly upstreamMode?: string;
	readonly realProviderCalls?: number;
	readonly revoked?: boolean;
	readonly cancelled?: boolean;
	readonly cancelReason?: string | null;
	readonly active?: number;
	readonly requests?: { total?: number; completed?: number; cancelled?: number; rejected?: number };
	readonly budget?: {
		maxGrossTokens?: number;
		maxNewTokens?: number;
		settledGross?: number;
		settledNewTokens?: number;
		reservedGross?: number;
		reservedNewTokens?: number;
		remainingGross?: number;
		remainingNewTokens?: number;
	};
	readonly updatedAt?: string;
}

export interface PodaOperationalBrokerOptions {
	readonly missionId: string;
	readonly sessionId: string;
	readonly executionId: string;
	readonly expectedModel: string;
	readonly workerToken: string;
	readonly tokenExpiresAtEpochMs: number;
	readonly deadlineEpochMs: number;
	readonly budget: { readonly maxGrossTokens: number; readonly maxNewTokens: number };
	readonly requestLimits: { readonly maxBytes: number; readonly maxConcurrent: number; readonly maxRequests: number };
	readonly script: readonly PodaBrokerScriptStep[];
	readonly upstreamMode?: "fake_script" | "real_provider";
	readonly missionDir: string;
	readonly imageTag?: string;
	readonly docker?: Docker;
	readonly nowFn?: () => string;
}

export interface PodaBrokerCleanupEvidence {
	readonly containerRemoved: boolean;
	readonly networkRemoved: boolean;
	readonly leftoversFound: boolean;
	readonly leftoverIds: readonly string[];
	readonly accountingRecords: number;
}

export interface PodaOperationalBroker {
	readonly brokerId: string;
	readonly containerName: string;
	readonly networkName: string;
	readonly runId: string;
	readonly brokerDir: string;
	readonly stateDir: string;
	readonly controlDir: string;
	readonly configPath: string;
	readonly workerToken: string;
	start(): Promise<void>;
	revoke(reason: string): void;
	cancel(reason: string): void;
	requestClose(): void;
	readAccounting(): PodaBrokerAccountingRecord[];
	readStatus(): PodaBrokerStatus | null;
	inspect(): Promise<Record<string, unknown> | null>;
	stop(): Promise<PodaBrokerCleanupEvidence>;
}

function sha256Hex(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function appendCommand(controlDir: string, command: Record<string, unknown>): void {
	appendFileSync(join(controlDir, "commands.jsonl"), `${JSON.stringify(command)}\n`, "utf8");
}

function readJsonLines<T>(filePath: string): T[] {
	if (!existsSync(filePath)) return [];
	const text = readFileSync(filePath, "utf8");
	const rows: T[] = [];
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			rows.push(JSON.parse(trimmed) as T);
		} catch {
			// Ignore torn lines; the ledger is append-only evidence.
		}
	}
	return rows;
}

export async function startPodaOperationalBroker(
	options: PodaOperationalBrokerOptions,
): Promise<PodaOperationalBroker> {
	const docker = options.docker ?? runDocker;
	const runId = `p07-5-broker-${randomUUID().slice(0, 8)}`;
	const brokerDir = join(options.missionDir, "broker");
	const stateDir = join(options.missionDir, "broker-state");
	const controlDir = join(options.missionDir, "broker-control");
	mkdirSync(brokerDir, { recursive: true });
	mkdirSync(stateDir, { recursive: true });
	mkdirSync(controlDir, { recursive: true });
	writeFileSync(join(brokerDir, "broker.cjs"), P07_5_BROKER_SCRIPT, "utf8");
	writeFileSync(join(controlDir, "commands.jsonl"), "", "utf8");
	const configPath = join(brokerDir, "config.json");
	const config = {
		schemaVersion: 1,
		missionId: options.missionId,
		sessionId: options.sessionId,
		executionId: options.executionId,
		expectedModel: options.expectedModel,
		modelMaxTokens: 512,
		port: BROKER_PORT,
		tokenSha256: sha256Hex(options.workerToken),
		tokenExpiresAtEpochMs: options.tokenExpiresAtEpochMs,
		deadlineEpochMs: options.deadlineEpochMs,
		requestLimits: options.requestLimits,
		budget: options.budget,
		upstream: {
			mode: options.upstreamMode ?? "fake_script",
			allowedHost: "api.commandcode.ai",
			providerPath: "/v1/chat/completions",
			egress: "disabled_in_p07_5",
		},
		script: options.script,
		simulatedCache: true,
	};
	writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
	const image = await resolveP07ImmutableLocalImage(options.imageTag ?? "node:24", docker);
	const networkName = `poda-p07-5-net-${runId}`;
	const containerName = `poda-p07-5-broker-${runId}`;
	const broker: PodaOperationalBroker = {
		brokerId: `poda-operational-broker:${runId}`,
		containerName,
		networkName,
		runId,
		brokerDir,
		stateDir,
		controlDir,
		configPath,
		workerToken: options.workerToken,
		async start() {
			const net = await docker([
				"network",
				"create",
				"--internal",
				"--opt",
				"com.docker.network.bridge.gateway_mode_ipv4=isolated",
				"--label",
				`${LAB_LABEL}=${runId}`,
				networkName,
			]);
			if (net.code !== 0) {
				throw new Error(`broker network create failed: ${net.out.slice(-400)}`);
			}
			const created = await docker(
				buildP07HardenedDockerCreateArgs({
					name: containerName,
					runId,
					imageRef: image.immutableRef,
					networkMode: networkName,
					networkAliases: ["broker"],
					mounts: [
						{ source: brokerDir, target: "/broker", readOnly: true },
						{ source: stateDir, target: "/state", readOnly: false },
						{ source: controlDir, target: "/control", readOnly: false },
					],
					extraEnv: {
						PODA_BROKER_CONFIG: "/broker/config.json",
						PODA_BROKER_STATE: "/state",
						PODA_BROKER_CONTROL: "/control",
					},
					command: ["node", "/broker/broker.cjs"],
					tmpfsSizeMb: 16,
					pidsLimit: 64,
					memoryMb: 256,
					cpus: 1,
				}),
			);
			if (created.code !== 0) {
				throw new Error(`broker container create failed: ${created.out.slice(-500)}`);
			}
			const started = await docker(["start", containerName]);
			if (started.code !== 0) {
				throw new Error(`broker container start failed: ${started.out.slice(-500)}`);
			}
			for (let i = 0; i < 50; i += 1) {
				const logs = await docker(["logs", containerName]);
				if (logs.out.includes("PODA_BROKER_READY")) return;
				const state = await docker(["inspect", "--format", "{{.State.Running}}", containerName]);
				if (state.code === 0 && state.out.trim() === "false") {
					throw new Error(`broker exited before ready: ${logs.out.slice(-800)}`);
				}
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
			throw new Error("broker did not become ready in time");
		},
		revoke(reason: string) {
			appendCommand(controlDir, { cmd: "revoke", reason, at: new Date().toISOString() });
		},
		cancel(reason: string) {
			appendCommand(controlDir, { cmd: "cancel", reason, at: new Date().toISOString() });
		},
		requestClose() {
			appendCommand(controlDir, { cmd: "close", at: new Date().toISOString() });
		},
		readAccounting() {
			return readJsonLines<PodaBrokerAccountingRecord>(join(stateDir, "accounting.jsonl"));
		},
		readStatus() {
			const path = join(stateDir, "status.json");
			if (!existsSync(path)) return null;
			try {
				return JSON.parse(readFileSync(path, "utf8")) as PodaBrokerStatus;
			} catch {
				return null;
			}
		},
		async inspect() {
			const res = await docker(["inspect", containerName]);
			if (res.code !== 0) return null;
			try {
				const parsed = JSON.parse(res.out) as Array<Record<string, unknown>>;
				return parsed[0] ?? null;
			} catch {
				return null;
			}
		},
		async stop() {
			appendCommand(controlDir, { cmd: "close", at: new Date().toISOString() });
			await new Promise((resolve) => setTimeout(resolve, 150));
			await removeLab(runId, docker).catch(() => {});
			const left = await docker(["ps", "-aq", "--filter", `label=${LAB_LABEL}=${runId}`]);
			const leftIds = left.code === 0 ? left.out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
			const netLeft = await docker(["network", "ls", "-q", "--filter", `label=${LAB_LABEL}=${runId}`]);
			const netIds = netLeft.code === 0 ? netLeft.out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
			const leftovers = [...new Set([...leftIds, ...netIds])];
			const inspect = await docker(["inspect", containerName]);
			return {
				containerRemoved: inspect.code !== 0,
				networkRemoved: netIds.length === 0,
				leftoversFound: leftovers.length > 0,
				leftoverIds: leftovers,
				accountingRecords: broker.readAccounting().length,
			};
		},
	};
	return broker;
}

export const P07_5_BROKER_CONTRACT = Object.freeze({
	providerRoute: PROVIDER_ROUTE,
	providerPort: BROKER_PORT,
	upstreamModeDuringP07_5: "fake_script",
	realProviderModeRequires: [
		"PODA_ALLOW_REAL_PROVIDER=1",
		"PODA_PROVIDER_CREDENTIAL in broker-only env",
		"allowedHost exactly api.commandcode.ai",
	],
	workerReceives: ["short-lived capability token", "internal broker address"],
	workerNeverReceives: ["provider credential", "general Internet", "broker control channel", "broker ledger"],
});
