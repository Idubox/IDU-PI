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
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { LAB_LABEL, PROXY_SCRIPT, removeLab, runDocker, type Docker } from "../lab.js";
import { PODA_DOCKER_CLOSE_TIMEOUT_MS, podaContainerConfirmedGone, withPodaDockerDeadline } from "./p07-5-docker-close.js";
import { buildP07HardenedDockerCreateArgs, resolveP07ImmutableLocalImage } from "./p07-docker-isolation.js";
import type { PodaLiveActivationEnvelope } from "./p07-5-live-readiness.js";
import { podaSandboxAvailable, runInPodaSandbox, type PodaSandboxResult } from "./sandbox/windows-sandbox.js";
import type { PodaBrokerPreventivePauseConfig } from "./p07-5-preventive-pause.js";
import { readPodaUsageReport, validatePodaCacheProfile, type PodaUsageReading } from "./p07-5-usage-report.js";
import { podaDurableAppend, podaRecoverReservations, podaRecoveredRowLine, type PodaDurableFs, type PodaReservationRecovery } from "./p07-5-reservation-recovery.js";
import {
	estimatePodaInputTokens,
	PODA_ANCHOR_MAX_BYTES_PER_TOKEN,
	PODA_RESERVATION_MAX_BYTES_PER_TOKEN,
	PODA_TOOL_ARGUMENT_TAG_TOKENS,
	podaAddedInputTokens,
	podaAnchorTokens,
	type PodaInputReservationProfile,
} from "./p07-5-input-estimate.js";

const PROVIDER_ROUTE = "/provider/v1/chat/completions";
const BROKER_PORT = 8787;

export const P07_5_BROKER_SCRIPT = String.raw`'use strict';
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// In Docker the broker's files are at /broker; in PODA's sandbox, in the folder PODA_BROKER_DIR names.
const brokerFile = (name) => (process.env.PODA_BROKER_DIR ? path.join(process.env.PODA_BROKER_DIR, name) : '/broker/' + name);
const CONFIG_PATH = process.env.PODA_BROKER_CONFIG || brokerFile('config.json');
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
let PROVIDER_CREDENTIAL = null;
let controlOffset = 0;
let requestCounter = 0;
let stepIndex = 0;
let active = 0;
let totalRequests = 0;
let rejectedRequests = 0;
let completedRequests = 0;
let cancelledRequests = 0;
let pausedRequests = 0;
let statusPending = false;
let statusWriteFailures = 0;
// Last sync request of the controller: it proves that a status is not an old one.
let syncId = 0;
// Preventive pause: the policies are fixed in the read-only mission config. The
// controller only selects one and releases the next epoch. A pause, or the
// absence of a release, holds every later request until that happens.
const PREVENTIVE = CONFIG.preventivePause && typeof CONFIG.preventivePause === 'object' ? CONFIG.preventivePause : null;
let preventivePolicyId = null;
let preventiveEpoch = 0;
let preventiveHeld = PREVENTIVE !== null;
// Body of the first request admitted since the last release: a session of this size can exist.
let firstAdmittedBodyBytes = null;
let preventiveControlError = null;
let realProviderCalls = 0;
let providerAttempts = 0;
let providerResponsesReceived = 0;
let usageObservedCount = 0;
const DEFAULT_TRANSPORT_TIMEOUTS = {
  proxyTcpMs: 5000,
  proxyConnectMs: 10000,
  tlsHandshakeMs: 15000,
  requestSendMs: 10000,
  responseHeadersMs: 60000,
  streamIdleMs: 60000
};
const TRANSPORT_TIMEOUTS = Object.assign({}, DEFAULT_TRANSPORT_TIMEOUTS, CONFIG.transportTimeouts || {});
const settled = { gross: 0, newTokens: 0 };
const reserved = { gross: 0, newTokens: 0 };
const inFlight = new Set();

// Write-ahead journal of reservations (R-1). An entry is durable before the request may leave the broker:
// 'reserved' before anything is sent, 'send_started' just before the first byte is handed to the transport.
const JOURNAL_FILE = path.join(STATE_DIR, 'reservations.jsonl');
function durableAppend(file, line) {
  podaDurableAppend(fs, file, line);
}
function journal(entry) {
  durableAppend(JOURNAL_FILE, JSON.stringify(Object.assign({ at: new Date().toISOString() }, entry)));
}
// A broker that starts on a state left by one that stopped without settling settles it first, then starts from the
// settled total: a reservation whose send had started is imputed in full, one that never left is released.
{
  const readText = (file) => {
    try { return fs.readFileSync(file, 'utf8'); } catch (err) { if (err && err.code === 'ENOENT') return ''; throw err; }
  };
  const recovery = podaRecoverReservations(readText(JOURNAL_FILE), readText(ACCOUNTING_FILE));
  for (const row of recovery.rows) durableAppend(ACCOUNTING_FILE, podaRecoveredRowLine(row, new Date().toISOString(), CONFIG.missionId));
  settled.gross = recovery.settledGross;
  settled.newTokens = recovery.settledNewTokens;
  if (recovery.rows.length > 0 || recovery.problems.length > 0) {
    process.stderr.write('PODA_BROKER_RECOVERED ' + JSON.stringify({ imputed: recovery.imputed, released: recovery.released, problems: recovery.problems }) + '\n');
  }
}

function nowIso() { return new Date().toISOString(); }
function sha256(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
// The session of the mission, as the provider wants it: printable ASCII up to 256 characters. Anything else is hashed.
const UPSTREAM_SESSION_ID = /^[\x21-\x7e]{1,256}$/.test(String(CONFIG.sessionId || '')) ? String(CONFIG.sessionId) : 'poda-' + sha256(String(CONFIG.sessionId || CONFIG.missionId || 'mission')).slice(0, 40);

function writeStatus() {
  const status = {
    schemaVersion: 1,
    missionId: CONFIG.missionId,
    sessionId: CONFIG.sessionId,
    executionId: CONFIG.executionId,
    provider: CONFIG.upstream.mode === 'real_provider' ? 'commandcode' : 'poda-fake-upstream',
    expectedModel: CONFIG.expectedModel,
    upstreamMode: CONFIG.upstream.mode,
    realProviderCalls,
    providerAttempts,
    providerRequestsSent: realProviderCalls,
    providerResponsesReceived,
    usageObservedCount,
    tokenExpiresAtEpochMs: CONFIG.tokenExpiresAtEpochMs,
    deadlineEpochMs: CONFIG.deadlineEpochMs,
    revoked,
    cancelled,
    cancelReason,
    closeRequested,
    active,
    requests: { total: totalRequests, completed: completedRequests, cancelled: cancelledRequests, rejected: rejectedRequests, paused: pausedRequests },
    preventivePause: PREVENTIVE
      ? { profileId: PREVENTIVE.profileId || null, activePolicyId: preventivePolicyId, epoch: preventiveEpoch, held: preventiveHeld, lastControlError: preventiveControlError }
      : null,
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
    syncId,
    statusWriteFailures,
    updatedAt: nowIso()
  };
  // On Windows the rename fails while the controller reads the file. The control
  // poll writes it again, so a busy file never drops a command or a request.
  try {
    const tmp = STATUS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(status, null, 2));
    fs.renameSync(tmp, STATUS_FILE);
    statusPending = false;
  } catch (_) { statusPending = true; statusWriteFailures += 1; }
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
    const done = (cut) => resolve({ raw, tooLarge, cut, bytes: Buffer.byteLength(raw) });
    req.on('end', () => done(false));
    // The client left before its last byte: what came is not its request, even when it reads as one.
    req.on('error', () => done(true));
    req.on('close', () => done(true));
  });
}

function stopInFlight(reason) {
  for (const item of inFlight) {
    try { item.abort(reason); } catch (_) { /* ignore */ }
  }
}

function releasePreventive(cmd) {
  if (!PREVENTIVE) { preventiveControlError = 'not_configured'; return; }
  if (typeof cmd.policyId !== 'string' || !Object.prototype.hasOwnProperty.call(PREVENTIVE.policies || {}, cmd.policyId)) {
    preventiveControlError = 'unknown_policy';
    return;
  }
  if (!Number.isInteger(cmd.epoch) || cmd.epoch <= preventiveEpoch) { preventiveControlError = 'stale_epoch'; return; }
  if (active > 0) { preventiveControlError = 'request_active'; return; }
  preventivePolicyId = cmd.policyId;
  preventiveEpoch = cmd.epoch;
  preventiveHeld = false;
  preventiveControlError = null;
  firstAdmittedBodyBytes = null;
}

// Returns the pause evidence, or null when the request may go on to the budget
// admission. It never admits anything: the budget checks still run afterwards.
function evaluatePreventivePause(input) {
  if (!PREVENTIVE) return null;
  const policy = preventivePolicyId === null ? null : PREVENTIVE.policies[preventivePolicyId];
  const watermark = policy && policy.bodyWatermarkBytes !== null ? Number(policy.bodyWatermarkBytes) : null;
  const floor = policy && policy.minimumUsefulOutputTokens !== null ? Number(policy.minimumUsefulOutputTokens) : null;
  const evidence = (triggers, budgetAdmissible) => ({
    triggers,
    policyId: preventivePolicyId,
    epoch: preventiveEpoch,
    bodyWatermarkBytes: watermark,
    minimumUsefulOutputTokens: floor,
    budgetAdmissible
  });
  const budgetAdmissible = input.allowedOutputTokens >= 1;
  if (preventiveHeld || !policy) return evidence(['control_not_released'], budgetAdmissible);
  const usefulOutput = Math.min(floor === null ? 1 : floor, input.requestedOutputTokens);
  const triggers = [];
  if (watermark !== null && input.bodyBytes > watermark) triggers.push('body_watermark');
  if (floor !== null && input.allowedOutputTokens < usefulOutput) triggers.push('output_floor');
  if (triggers.length === 0) return null;
  if (!budgetAdmissible) {
    // Over budget: it is a pause only if a smaller request would still fit, which
    // is one at the watermark or the first one of a fresh session of the unit.
    // The first size comes from an estimate made before the mission; the request that
    // opened this turn is a measured one, and it was smaller in observer step 04.
    const fresh = policy.freshSessionBodyBytes ? Number(policy.freshSessionBodyBytes) : null;
    const referenceBytes = Math.min(input.bodyBytes, ...[watermark, fresh, firstAdmittedBodyBytes].filter((bytes) => bytes !== null));
    // Nothing anchors a fresh session, so it reserves one token for every byte.
    const referenceTokens = referenceBytes + INPUT_TEMPLATE_OVERHEAD_TOKENS;
    if (input.allowedOutputTokens + Math.max(0, input.inputCeiling - referenceTokens) < usefulOutput) return null;
  }
  return evidence(triggers, budgetAdmissible);
}

function pollControl() {
  if (statusPending) writeStatus();
  try {
    if (!fs.existsSync(CONTROL_FILE)) return;
    const text = fs.readFileSync(CONTROL_FILE, 'utf8');
    // A command counts as read only once its whole line has arrived.
    const end = text.lastIndexOf('\n') + 1;
    if (end <= controlOffset) return;
    const chunk = text.slice(controlOffset, end);
    controlOffset = end;
    for (const line of chunk.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let cmd;
      try { cmd = JSON.parse(trimmed); } catch (_) { continue; }
      if (!cmd || typeof cmd !== 'object') continue;
      if (cmd.cmd === 'revoke') { revoked = true; }
      else if (cmd.cmd === 'sync') { if (Number.isInteger(cmd.id)) syncId = cmd.id; }
      else if (cmd.cmd === 'preventive_release') { releasePreventive(cmd); }
      else if (cmd.cmd === 'cancel') {
        cancelled = true;
        cancelReason = typeof cmd.reason === 'string' ? cmd.reason : 'controller_cancel';
        stopInFlight(cancelReason);
      } else if (cmd.cmd === 'close') {
        closeRequested = true;
        stopInFlight('broker_close');
        setTimeout(() => { if (statusPending) writeStatus(); process.exit(0); }, 120);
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

// No verified provider tokenizer/upper-bound is available for the effective
// CommandCode model. We must not present bytes/4 as a guaranteed upper bound.
// Admission uses an explicitly labelled precautionary ceiling (serialized body
// bytes + unverified chat-template overhead) plus a safety margin, and rejects
// requests that cannot prove sufficient remaining margin.
const INPUT_TEMPLATE_OVERHEAD_TOKENS = 64;
const ADMISSION_SAFETY_MARGIN_TOKENS = 128;
const INPUT_ADMISSION_POLICY = 'no_verified_provider_tokenizer_bound; precautionary byte ceiling plus template overhead; not a guaranteed token upper bound';
const INPUT_RESERVATION = CONFIG.inputReservation && typeof CONFIG.inputReservation === 'object' ? CONFIG.inputReservation : null;
// The last request sent, once the provider reported a credible input for it.
let inputAnchor = null;
let inputBreach = null;
__ESTIMATOR__
// How the provider counts its usage, and whether a measured cache profile may be used. Absent: one report, conservative.
const USAGE_READING = CONFIG.usageReading && typeof CONFIG.usageReading === 'object' ? CONFIG.usageReading : {};
const USAGE_COUNTING = ['single', 'cumulative', 'incremental'].includes(USAGE_READING.counting) ? USAGE_READING.counting : 'single';
const CACHE_PROFILE = USAGE_READING.cacheProfile || null;
let cacheProfileEnded = null;
// Set once a charge would leave exact integers. From then on nothing is admitted.
let accountingUnsafe = null;
function cachePolicyNow() {
  // Checked at every use: a profile also stops counting when its time ends.
  return CACHE_PROFILE && !cacheProfileEnded && validatePodaCacheProfile(CACHE_PROFILE, Date.now()).length === 0 ? 'inside_input' : 'conservative';
}
function charge(gross, fresh) {
  const nextGross = settled.gross + gross;
  const nextFresh = settled.newTokens + fresh;
  if (![gross, fresh, nextGross, nextFresh].every((value) => Number.isSafeInteger(value) && value >= 0)) {
    accountingUnsafe = accountingUnsafe || { at: nowIso(), gross, fresh };
    return;
  }
  settled.gross = nextGross;
  settled.newTokens = nextFresh;
}
function withReport(seen, raw, bodyBytes, streamEnded, truncated) {
  const cachePolicy = cachePolicyNow();
  const report = readPodaUsageReport(raw, { counting: USAGE_COUNTING, cachePolicy, bodyBytes, maxBytesPerToken: ANCHOR_MAX_BYTES_PER_TOKEN, streamEnded, truncated });
  if (report.profileContradicted && !cacheProfileEnded) cacheProfileEnded = { at: nowIso(), reason: 'contradicted_by_a_report' };
  return {
    ...seen,
    input: report.input, cached: report.cached, cacheWrite: report.cacheWrite, output: report.output, total: report.total,
    gross: report.gross, fresh: report.fresh, observed: report.usable, cachedConflict: false,
    report: { usable: report.usable, reason: report.reason, finished: report.finished, reports: report.reports, counting: USAGE_COUNTING, cachePolicy, cacheMeaning: report.cacheMeaning, profileEnded: cacheProfileEnded }
  };
}
// Returns what goes to the record: the controller plans with the same anchor, or with none.
function observeInput(raw, inputAdmission, usage, requestId) {
  if (!INPUT_RESERVATION) return {};
  if (typeof usage.input === 'number' && usage.input > inputAdmission.ceiling) {
    inputBreach = inputBreach || { requestId, observed: usage.input, reserved: inputAdmission.ceiling };
  }
  const tokens = inputBreach || usage.cachedConflict || usage.model !== CONFIG.expectedModel ? null
    : podaAnchorTokens(usage, Buffer.byteLength(raw), inputAdmission.anchor ? { reportedTokens: inputAdmission.anchor.reportedTokens, ceiling: inputAdmission.ceiling } : null, ANCHOR_MAX_BYTES_PER_TOKEN);
  if (tokens !== null) inputAnchor = { inputTokens: tokens, reportedTokens: usage.input, raw };
  return { anchorTokens: tokens };
}
function buildInputAdmission(raw) {
  const bytes = typeof raw === 'string' ? Buffer.byteLength(raw) : NaN;
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return {
      known: false,
      bytes: null,
      ceiling: null,
      templateOverheadTokens: INPUT_TEMPLATE_OVERHEAD_TOKENS,
      safetyMarginTokens: ADMISSION_SAFETY_MARGIN_TOKENS,
      verifiedUpperBound: false,
      policy: INPUT_ADMISSION_POLICY
    };
  }
  const usable = INPUT_RESERVATION && !inputBreach ? inputAnchor : null;
  const addedTokens = usable ? podaAddedInputTokens(usable.raw, raw, TOOL_ARGUMENT_TAG_TOKENS) : null;
  const anchor = addedTokens === null ? null : { inputTokens: usable.inputTokens, reportedTokens: usable.reportedTokens, addedTokens };
  const estimate = estimatePodaInputTokens(bytes, anchor, RESERVATION_MAX_BYTES_PER_TOKEN);
  return {
    known: true,
    bytes,
    ...(INPUT_RESERVATION ? { profileId: INPUT_RESERVATION.profileId, basis: estimate.basis, anchor, breach: inputBreach } : {}),
    ceiling: estimate.tokens + INPUT_TEMPLATE_OVERHEAD_TOKENS,
    templateOverheadTokens: INPUT_TEMPLATE_OVERHEAD_TOKENS,
    safetyMarginTokens: ADMISSION_SAFETY_MARGIN_TOKENS,
    verifiedUpperBound: false,
    policy: INPUT_ADMISSION_POLICY
  };
}
function tokenCapFromBody(body) {
  const requested = typeof body.max_completion_tokens === 'number'
    ? body.max_completion_tokens
    : typeof body.max_tokens === 'number'
      ? body.max_tokens
      : CONFIG.modelMaxTokens;
  return Math.min(Number.isFinite(requested) && requested > 0 ? requested : CONFIG.modelMaxTokens, CONFIG.modelMaxTokens);
}
function readOutputLimitFromBody(body) {
  if (typeof body.max_completion_tokens === 'number' && Number.isFinite(body.max_completion_tokens)) {
    return { field: 'max_completion_tokens', value: body.max_completion_tokens };
  }
  if (typeof body.max_tokens === 'number' && Number.isFinite(body.max_tokens)) {
    return { field: 'max_tokens', value: body.max_tokens };
  }
  return { field: null, value: null };
}
function sanitizeParameterValue(value) {
  let text;
  try { text = typeof value === 'string' ? value : JSON.stringify(value); } catch (_) { text = String(value); }
  if (typeof text !== 'string') text = String(value);
  return text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 64);
}
function extractReasoningParameterEvidence(body) {
  const fields = [];
  if (Object.prototype.hasOwnProperty.call(body, 'reasoning_effort')) {
    fields.push({ field: 'reasoning_effort', value: sanitizeParameterValue(body.reasoning_effort) });
  }
  if (body.reasoning && typeof body.reasoning === 'object' && !Array.isArray(body.reasoning)) {
    if (Object.prototype.hasOwnProperty.call(body.reasoning, 'effort')) {
      fields.push({ field: 'reasoning.effort', value: sanitizeParameterValue(body.reasoning.effort) });
    }
    if (typeof body.reasoning.enabled === 'boolean') {
      fields.push({ field: 'reasoning.enabled', value: String(body.reasoning.enabled) });
    }
  }
  if (typeof body.enable_thinking === 'boolean') {
    fields.push({ field: 'enable_thinking', value: String(body.enable_thinking) });
  }
  if (Object.prototype.hasOwnProperty.call(body, 'thinking')) {
    if (body.thinking && typeof body.thinking === 'object' && !Array.isArray(body.thinking)) {
      if (typeof body.thinking.type === 'string') {
        fields.push({ field: 'thinking.type', value: sanitizeParameterValue(body.thinking.type) });
      }
    } else if (body.thinking !== undefined) {
      fields.push({ field: 'thinking', value: sanitizeParameterValue(body.thinking) });
    }
  }
  return {
    present: fields.length > 0,
    field: fields.length > 0 ? fields[0].field : null,
    value: fields.length > 0 ? fields[0].value : null,
    fields
  };
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function streamStep(res, step, reservation, accountingBase, inputAdmission, onInput) {
  let finished = false;
  let abortedReason = null;
  let chunksSent = 0;
  // Fake upstream usage is scripted, not derived from the admission ceiling;
  // the conservative reservation is settled against this observed simulated
  // usage exactly as a real provider usage observation would be.
  const fallbackInput = inputAdmission && inputAdmission.known ? Math.max(1, Math.min(Number(inputAdmission.ceiling) || 1, 32)) : 1;
  const usage = step.usage && typeof step.usage === 'object'
    ? {
        input: Math.max(1, Number(step.usage.input) || fallbackInput),
        cached: Math.max(0, Number(step.usage.cached) || 0),
        output: Math.min(Math.max(0, Number(step.usage.output) || 0), Number(accountingBase.effectiveMaxTokens) || 0),
        reasoning: Number.isFinite(Number(step.usage.reasoning)) ? Math.max(0, Number(step.usage.reasoning)) : null
      }
    : { input: fallbackInput, cached: 0, output: Math.min(10, Number(accountingBase.effectiveMaxTokens) || 0), reasoning: null };
  const settleCompleted = () => {
    const gross = usage.input + usage.output;
    const fresh = Math.max(0, usage.input - usage.cached) + usage.output;
    reserved.gross -= reservation.gross;
    reserved.newTokens -= reservation.newTokens;
    charge(gross, fresh);
    completedRequests += 1;
    const anchored = onInput({ ...usage, total: gross, model: CONFIG.expectedModel });
    record({
      ...accountingBase,
      ...anchored,
      status: 'completed',
      httpStatus: 200,
      chunksSent,
      observedIdentity: {
        ...(accountingBase.observedIdentity || {}),
        responseId: id
      },
      usage: { input: usage.input, cached: usage.cached, output: usage.output, reasoning: usage.reasoning, gross, newTokens: fresh, simulated: true },
      usageFieldPresence: {
        promptTokens: true,
        completionTokens: true,
        cachedTokens: true,
        cacheWriteTokens: false,
        reasoningTokens: usage.reasoning !== null
      },
      cacheSimulated: true,
      reservation,
      settlement: 'observed_simulated_usage',
      budgetAfter: { settledGross: settled.gross, settledNewTokens: settled.newTokens }
    });
  };
  const settleInterrupted = (reason, status) => {
    reserved.gross -= reservation.gross;
    reserved.newTokens -= reservation.newTokens;
    charge(reservation.gross, reservation.newTokens);
    if (status === 'cancelled') cancelledRequests += 1;
    record({
      ...accountingBase,
      status,
      httpStatus: 0,
      chunksSent,
      usage: { input: 0, cached: 0, output: 0, gross: reservation.gross, newTokens: reservation.newTokens, simulated: true },
      usageFieldPresence: {
        promptTokens: false,
        completionTokens: false,
        cachedTokens: false,
        cacheWriteTokens: false,
        reasoningTokens: false
      },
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
    settleInterrupted(reason, reason === 'deadline' || reason === 'token_revoked' || reason === 'broker_close' || reason === 'controller_cancel' || reason === 'operator_cancel' || reason === 'client_close' ? 'cancelled' : 'failed');
  };
  const handle = { abort };
  inFlight.add(handle);
  // A client that leaves gives back its slot and its reservation.
  res.on('close', () => abort('client_close'));
  if (res.destroyed) { abort('client_close'); return; }

  const id = 'chatcmpl-poda-' + accountingBase.requestId;
  const base = { id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: CONFIG.expectedModel, provider: 'poda-fake-upstream' };
  if (step.type === 'error') {
    finished = true;
    const statusCode = Number.isFinite(Number(step.statusCode)) && Number(step.statusCode) >= 400 ? Number(step.statusCode) : 503;
    reserved.gross -= reservation.gross;
    reserved.newTokens -= reservation.newTokens;
    record({
      ...accountingBase,
      status: 'failed',
      httpStatus: statusCode,
      chunksSent: 0,
      reason: 'scripted_transient_error',
      usage: { input: 0, cached: 0, output: 0, gross: 0, newTokens: 0, simulated: true },
      reservation,
      settlement: 'failed_no_usage',
      budgetAfter: { settledGross: settled.gross, settledNewTokens: settled.newTokens }
    });
    try {
      res.writeHead(statusCode, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'scripted_transient_error' }));
    } catch (_) { /* ignore */ }
    active -= 1;
    inFlight.delete(handle);
    return;
  }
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
    const toolFinishReason = step.finishReason === 'length' ? 'length' : 'tool_calls';
    if (!write({ ...base, choices: [{ index: 0, delta: {}, finish_reason: toolFinishReason }] })) return;
  } else {
    const text = typeof step.text === 'string' ? step.text : 'PODA fake upstream message.';
    const pieces = text.match(/.{1,40}/gs) || [text];
    for (const piece of pieces) {
      await sleep(6);
      if (finished) return;
      if (!write({ ...base, choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })) return;
    }
    const messageFinishReason = step.finishReason === 'length' ? 'length' : 'stop';
    if (!write({ ...base, choices: [{ index: 0, delta: {}, finish_reason: messageFinishReason }] })) return;
  }
  const gross = usage.input + usage.output;
  const fresh = Math.max(0, usage.input - usage.cached) + usage.output;
  const usagePayload = {
    prompt_tokens: usage.input,
    completion_tokens: usage.output,
    total_tokens: gross,
    prompt_tokens_details: { cached_tokens: usage.cached },
    ...(usage.reasoning !== null ? { completion_tokens_details: { reasoning_tokens: usage.reasoning } } : {})
  };
  if (!write({ ...base, choices: [], usage: usagePayload })) return;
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

function openProxyTunnel(callback) {
  const proxy = CONFIG.upstream.proxy;
  const host = CONFIG.upstream.allowedHost;
  if (!proxy || proxy.host !== 'egress-proxy') {
    callback(new Error('allowlist egress proxy is not configured'));
    return;
  }
  const socket = net.connect(Number(proxy.port) || 8080, proxy.host);
  let settled = false;
  const fail = (err) => { if (settled) return; settled = true; try { socket.destroy(); } catch (_) {} callback(err); };
  socket.once('error', fail);
  socket.once('connect', () => {
    socket.write('CONNECT ' + host + ':443 HTTP/1.1\r\nHost: ' + host + ':443\r\n\r\n');
  });
  let header = '';
  const onData = (chunk) => {
    header += chunk.toString('latin1');
    if (!header.includes('\r\n\r\n')) return;
    socket.removeListener('data', onData);
    if (!/^HTTP\/1\.[01] 200/.test(header)) { fail(new Error('egress proxy refused CONNECT')); return; }
    const secure = tls.connect({ socket, servername: host });
    secure.once('secureConnect', () => { if (!settled) { settled = true; callback(null, secure); } });
    secure.once('error', fail);
  };
  socket.on('data', onData);
}

function extractUsageFromSse(raw) {
  let input = null, cached = null, cacheWrite = null, output = null, total = null, reasoning = null;
  let model = null, provider = null, responseId = null, cachedConflict = false;
  // Null is the same as absent. Anything else that is not a whole number from zero makes the report unusable.
  let malformed = false;
  const count = (value) => {
    if (Number.isSafeInteger(value) && value >= 0) return value;
    if (value !== undefined && value !== null) malformed = true;
    return null;
  };
  let promptTokensPresent = false, completionTokensPresent = false, cachedTokensPresent = false, cacheWriteTokensPresent = false, reasoningTokensPresent = false;
  for (const line of String(raw).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    let event;
    try { event = JSON.parse(payload); } catch (_) { continue; }
    if (typeof event.id === 'string') responseId = event.id;
    if (typeof event.model === 'string') model = event.model;
    if (typeof event.provider === 'string') provider = event.provider;
    const usage = event.usage;
    if (!usage || typeof usage !== 'object') continue;
    const details = usage.prompt_tokens_details;
    if (count(usage.prompt_tokens) !== null) { input = usage.prompt_tokens; promptTokensPresent = true; }
    if (count(usage.completion_tokens) !== null) { output = usage.completion_tokens; completionTokensPresent = true; }
    if (count(usage.total_tokens) !== null) total = usage.total_tokens;
    if (details && count(details.cached_tokens) !== null) { cached = details.cached_tokens; cachedTokensPresent = true; }
    if (count(usage.cache_read_input_tokens) !== null) {
      // Two different parts: nothing can anchor, and only the smaller one is discounted.
      cachedConflict = cachedConflict || (cached !== null && usage.cache_read_input_tokens !== cached);
      cached = cached === null ? usage.cache_read_input_tokens : Math.min(cached, usage.cache_read_input_tokens);
      cachedTokensPresent = true;
    }
    if (count(usage.cache_creation_input_tokens) !== null) { cacheWrite = usage.cache_creation_input_tokens; cacheWriteTokensPresent = true; }
    if (usage.completion_tokens_details && typeof usage.completion_tokens_details.reasoning_tokens === 'number') { reasoning = usage.completion_tokens_details.reasoning_tokens; reasoningTokensPresent = true; }
    else if (typeof usage.reasoning_tokens === 'number') { reasoning = usage.reasoning_tokens; reasoningTokensPresent = true; }
  }
  // Identity and field presence only. readPodaUsageReport decides the figures and whether they can be used.
  return {
    input, cached, cacheWrite, output, reasoning, total, model, provider, responseId, cachedConflict,
    fieldPresence: {
      promptTokens: promptTokensPresent,
      completionTokens: completionTokensPresent,
      cachedTokens: cachedTokensPresent,
      cacheWriteTokens: cacheWriteTokensPresent,
      totalTokens: total !== null,
      reasoningTokens: reasoningTokensPresent
    }
  };
}

function sanitizeTransportReason(value) {
  let text = String(value == null ? '' : value)
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b[a-fA-F0-9]{32,}\b/g, '[redacted]');
  return text.slice(0, 160);
}

// Seconds or an HTTP date. Anything else is not a wait that we can respect.
function retryAfterMs(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = /^\d+$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : null;
}

function proxyRealProviderStream(res, parsed, reservation, accountingBase, onInput) {
  return new Promise((resolve) => {
    let finished = false;
    let chunks = 0;
    let raw = '';
    let rawTruncated = false;
    let upstreamReq = null;
    let proxySocket = null;
    let tlsSocket = null;
    let agent = null;
    let requestSent = false;
    let responseHeadersReceived = false;
    let firstByteReceived = false;
    let lastChunkAt = 0;
    let longestStreamGapMs = 0;
    let proxyConnectOk = false;
    let tlsHandshakeOk = false;
    let usageObserved = false;
    let failurePhase = null;
    let currentPhase = 'provider_attempt';
    const startMs = Date.parse(accountingBase.startedAt) || Date.now();
    const phases = [];
    const timers = {};
    const markPhase = (name, extra) => {
      const entry = { phase: name, atMs: Math.max(0, Date.now() - startMs) };
      if (extra && typeof extra === 'object') Object.assign(entry, extra);
      if (phases.length < 40) phases.push(entry);
    };
    const remainingDeadlineMs = () => Math.max(0, CONFIG.deadlineEpochMs - Date.now());
    const phaseTimeoutMs = (configured) => {
      const remaining = remainingDeadlineMs();
      if (remaining <= 0) return 1;
      return Math.max(1, Math.min(Number(configured) || 1000, remaining));
    };
    const clearTimer = (name) => {
      if (timers[name]) { clearTimeout(timers[name]); delete timers[name]; }
    };
    const clearAllTimers = () => {
      for (const name of Object.keys(timers)) clearTimer(name);
    };
    const destroyTransport = () => {
      try { if (upstreamReq) upstreamReq.destroy(); } catch (_) {}
      try { if (tlsSocket) tlsSocket.destroy(); } catch (_) {}
      try { if (proxySocket) proxySocket.destroy(); } catch (_) {}
      try { if (agent) agent.destroy(); } catch (_) {}
    };
    const transportSummary = () => ({
      attempt: true,
      providerAttempted: true,
      phases: [...phases],
      proxyConnectOk,
      tlsHandshakeOk,
      requestSent,
      responseHeadersReceived,
      firstByteReceived,
      longestStreamGapMs: firstByteReceived ? longestStreamGapMs : null,
      usageObserved,
      streamingObserved: chunks > 0,
      failurePhase
    });
    let handle = null;
    // Given to the transport, with or without its confirmation. From here the provider may have the whole request.
    let handedOff = false;
    const sentOrUnknown = () => requestSent || (handedOff ? null : false);
    const settle = (status, reason, workerErrorStatus) => {
      if (finished) return;
      finished = true;
      clearAllTimers();
      if (handle) {
        try { inFlight.delete(handle); } catch (_) {}
      }
      active -= 1;
      const safeReason = reason ? sanitizeTransportReason(reason) : null;
      if (status === 'completed') {
        const usage = withReport(extractUsageFromSse(raw), raw, accountingBase.bodyBytes, true, rawTruncated);
        usageObserved = usage.observed;
        if (usage.observed) {
          const gross = usage.gross;
          const fresh = usage.fresh;
          reserved.gross -= reservation.gross;
          reserved.newTokens -= reservation.newTokens;
          charge(gross, fresh);
          completedRequests += 1;
          usageObservedCount += 1;
          const anchored = onInput(usage);
          markPhase('stream_completed');
          record({
            ...accountingBase,
            ...anchored,
            status: 'completed',
            httpStatus: 200,
            chunksSent: chunks,
            providerAttempted: true,
            providerAttempts: 1,
            requestSent,
            responseHeadersReceived,
            usageObserved: true,
            transport: transportSummary(),
            observedIdentity: {
              provider: typeof usage.provider === 'string' ? usage.provider : null,
              model: typeof usage.model === 'string' ? usage.model : null,
              sessionId: CONFIG.sessionId,
              executionId: CONFIG.executionId,
              responseId: typeof usage.responseId === 'string' ? usage.responseId : null
            },
            identityObserved: {
              provider: typeof usage.provider === 'string',
              model: typeof usage.model === 'string',
              responseId: typeof usage.responseId === 'string'
            },
            usage: {
              input: usage.input,
              cached: usage.cached,
              cacheWrite: usage.cacheWrite,
              output: usage.output,
              reasoning: usage.reasoning,
              gross,
              newTokens: fresh,
              observed: true,
              simulated: false
            },
            usageFieldPresence: usage.fieldPresence,
            usageReport: usage.report,
            cacheSimulated: false,
            reservation,
            settlement: 'observed_provider_usage',
            realProviderCalls: requestSent ? 1 : 0,
            budgetAfter: { settledGross: settled.gross, settledNewTokens: settled.newTokens }
          });
        } else {
          reserved.gross -= reservation.gross;
          reserved.newTokens -= reservation.newTokens;
          charge(reservation.gross, reservation.newTokens);
          markPhase('stream_completed_usage_unobserved');
          record({
            ...accountingBase,
            status: 'failed',
            reason: 'provider_usage_unobserved',
            httpStatus: 200,
            chunksSent: chunks,
            providerAttempted: true,
            providerAttempts: 1,
            requestSent,
            responseHeadersReceived,
            usageObserved: false,
            transport: transportSummary(),
            usage: { observed: false, simulated: false, gross: reservation.gross, newTokens: reservation.newTokens },
            reservation,
            usageReport: usage.report,
            settlement: 'conservative_usage_unobserved',
            realProviderCalls: requestSent ? 1 : 0,
            budgetAfter: { settledGross: settled.gross, settledNewTokens: settled.newTokens }
          });
        }
      } else if (status === 'cancelled') {
        markPhase('cancelled', { reason: safeReason });
        reserved.gross -= reservation.gross;
        reserved.newTokens -= reservation.newTokens;
        // Cancelled: only [DONE] after the last report shows that the answer finished.
        const cancelledUsage = withReport(extractUsageFromSse(raw), raw, accountingBase.bodyBytes, false, rawTruncated);
        if (cancelledUsage.observed) {
          usageObserved = true;
          const gross = cancelledUsage.gross;
          const fresh = cancelledUsage.fresh;
          charge(gross, fresh);
          cancelledRequests += 1;
          usageObservedCount += 1;
          const anchored = onInput(cancelledUsage);
          record({
            ...accountingBase,
            ...anchored,
            status: 'cancelled',
            httpStatus: 0,
            chunksSent: chunks,
            providerAttempted: true,
            providerAttempts: 1,
            requestSent,
            responseHeadersReceived,
            usageObserved: true,
            transport: transportSummary(),
            observedIdentity: {
              provider: typeof cancelledUsage.provider === 'string' ? cancelledUsage.provider : null,
              model: typeof cancelledUsage.model === 'string' ? cancelledUsage.model : null,
              sessionId: CONFIG.sessionId,
              executionId: CONFIG.executionId,
              responseId: typeof cancelledUsage.responseId === 'string' ? cancelledUsage.responseId : null
            },
            identityObserved: {
              provider: typeof cancelledUsage.provider === 'string',
              model: typeof cancelledUsage.model === 'string',
              responseId: typeof cancelledUsage.responseId === 'string'
            },
            usage: {
              input: cancelledUsage.input,
              cached: cancelledUsage.cached,
              cacheWrite: cancelledUsage.cacheWrite,
              output: cancelledUsage.output,
              reasoning: cancelledUsage.reasoning,
              gross,
              newTokens: fresh,
              observed: true,
              simulated: false
            },
            usageFieldPresence: cancelledUsage.fieldPresence,
            usageReport: cancelledUsage.report,
            cacheSimulated: false,
            reservation,
            settlement: 'observed_provider_usage',
            interruptionReason: safeReason || 'cancelled',
            realProviderCalls: requestSent ? 1 : 0,
            budgetAfter: { settledGross: settled.gross, settledNewTokens: settled.newTokens }
          });
        } else {
          const charged = handedOff;
          if (charged) {
            charge(reservation.gross, reservation.newTokens);
          }
          cancelledRequests += 1;
          record({
            ...accountingBase,
            status: 'cancelled',
            httpStatus: 0,
            chunksSent: chunks,
            providerAttempted: true,
            providerAttempts: 1,
            requestSent: sentOrUnknown(),
            responseHeadersReceived,
            usageObserved: false,
            transport: transportSummary(),
            observedIdentity: {
              provider: typeof cancelledUsage.provider === 'string' ? cancelledUsage.provider : null,
              model: typeof cancelledUsage.model === 'string' ? cancelledUsage.model : null,
              sessionId: CONFIG.sessionId,
              executionId: CONFIG.executionId,
              responseId: typeof cancelledUsage.responseId === 'string' ? cancelledUsage.responseId : null
            },
            identityObserved: {
              provider: typeof cancelledUsage.provider === 'string',
              model: typeof cancelledUsage.model === 'string',
              responseId: typeof cancelledUsage.responseId === 'string'
            },
            usage: {
              observed: false,
              simulated: false,
              gross: charged ? reservation.gross : 0,
              newTokens: charged ? reservation.newTokens : 0
            },
            reservation,
            usageReport: cancelledUsage.report,
            settlement: charged ? 'conservative_reservation_charge' : 'reservation_released_before_send',
            interruptionReason: safeReason || 'cancelled',
            realProviderCalls: requestSent ? 1 : 0,
            budgetAfter: { settledGross: settled.gross, settledNewTokens: settled.newTokens }
          });
        }
      } else {
        const httpStatus = workerErrorStatus || 502;
        markPhase('transport_failed', { reason: safeReason });
        reserved.gross -= reservation.gross;
        reserved.newTokens -= reservation.newTokens;
        // The answer may have finished before the connection broke: the same proof as for a cancelled request.
        const failedUsage = withReport(extractUsageFromSse(raw), raw, accountingBase.bodyBytes, false, rawTruncated);
        usageObserved = failedUsage.observed;
        const gross = usageObserved ? failedUsage.gross : handedOff ? reservation.gross : 0;
        const newTokens = usageObserved ? failedUsage.fresh : handedOff ? reservation.newTokens : 0;
        if (usageObserved) usageObservedCount += 1;
        if (usageObserved || handedOff) charge(gross, newTokens);
        record({
          ...accountingBase,
          ...(usageObserved ? onInput(failedUsage) : {}),
          status: 'failed',
          reason: safeReason || 'upstream_unavailable',
          httpStatus,
          chunksSent: chunks,
          providerAttempted: true,
          providerAttempts: 1,
          requestSent: sentOrUnknown(),
          responseHeadersReceived,
          usageObserved,
          transport: transportSummary(),
          usage: usageObserved
            ? {
                input: failedUsage.input,
                cached: failedUsage.cached,
                cacheWrite: failedUsage.cacheWrite,
                output: failedUsage.output,
                reasoning: failedUsage.reasoning,
                gross,
                newTokens,
                observed: true,
                simulated: false
              }
            : { observed: false, simulated: false, gross, newTokens },
          reservation,
          ...(chunks > 0 ? { usageReport: failedUsage.report } : {}),
          settlement: usageObserved ? 'observed_provider_usage' : handedOff ? 'conservative_reservation_charge' : 'reservation_released_before_send',
          realProviderCalls: requestSent ? 1 : 0,
          budgetAfter: { settledGross: settled.gross, settledNewTokens: settled.newTokens }
        });
        if (!res.headersSent && !res.destroyed && !res.writableEnded) {
          sendJson(res, httpStatus, {
            error: 'provider_transport_failed',
            phase: failurePhase || currentPhase,
            reason: safeReason || 'upstream_unavailable'
          });
        } else if (!res.writableEnded && !res.destroyed) {
          try { res.end(); } catch (_) {}
        }
      }
      destroyTransport();
      resolve();
    };
    const fail = (phase, errOrMessage, workerStatus) => {
      if (finished) return;
      failurePhase = phase;
      const message = typeof errOrMessage === 'string'
        ? errOrMessage
        : (errOrMessage && (errOrMessage.message || errOrMessage.code)) || String(errOrMessage);
      settle('failed', phase + ': ' + message, workerStatus || 502);
    };
    const armPhaseTimeout = (timerName, phaseName, configuredMs) => {
      clearTimer(timerName);
      const ms = phaseTimeoutMs(configuredMs);
      timers[timerName] = setTimeout(() => {
        if (finished) return;
        failurePhase = phaseName;
        settle('failed', 'transport_timeout:' + phaseName + ' (' + ms + 'ms)', 504);
      }, ms);
      if (typeof timers[timerName].unref === 'function') timers[timerName].unref();
    };
    handle = {
      abort: (reason) => {
        if (finished) return;
        markPhase('cancel_requested', { reason: sanitizeTransportReason(reason) });
        try { if (upstreamReq) upstreamReq.destroy(); } catch (_) {}
        try { res.destroy(); } catch (_) {}
        settle('cancelled', reason || 'cancelled');
      }
    };
    inFlight.add(handle);
    providerAttempts += 1;
    markPhase('broker_request_received');
    // Before the transport is set up: a client that leaves meanwhile must not cost a request to the provider.
    res.on('close', () => { if (!finished) settle('cancelled', 'client_close'); });
    if (res.destroyed) { settle('cancelled', 'client_close'); return; }
    const proxy = CONFIG.upstream.proxy;
    const host = CONFIG.upstream.allowedHost;
    const credential = PROVIDER_CREDENTIAL;
    // In PODA's sandbox the egress is a pipe the sandbox relays to the allowed host's port 443, and nowhere else: the
    // tunnel is open once the pipe is, with no CONNECT to send.
    const relayed = Boolean(proxy && typeof proxy.pipe === 'string' && /^\\\\\.\\pipe\\poda-egress-[A-Za-z0-9-]+$/.test(proxy.pipe));
    if (!proxy || (!relayed && proxy.host !== 'egress-proxy')) {
      fail('proxy_config', 'allowlist egress proxy is not configured');
      return;
    }
    if (!credential) {
      fail('credential', 'broker-only provider credential missing');
      return;
    }
    currentPhase = 'proxy_tcp_connect';
    markPhase('proxy_tcp_connecting', relayed ? { proxyPipe: true } : { proxyHost: proxy.host, proxyPort: Number(proxy.port) || 8080 });
    armPhaseTimeout('proxy_tcp', 'proxy_tcp_connect', TRANSPORT_TIMEOUTS.proxyTcpMs);
    proxySocket = relayed ? net.connect({ path: proxy.pipe }) : net.connect(Number(proxy.port) || 8080, proxy.host);
    let connectHeader = '';
    const onProxyData = (chunk) => {
      if (finished) return;
      connectHeader += chunk.toString('latin1');
      if (!connectHeader.includes('\r\n\r\n')) return;
      proxySocket.removeListener('data', onProxyData);
      clearTimer('proxy_connect');
      const statusMatch = /^HTTP\/1\.[01] (\d{3})/.exec(connectHeader);
      const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
      markPhase('proxy_connect_response', { statusCode });
      if (statusCode !== 200) {
        fail('proxy_connect_response', 'egress proxy refused CONNECT with HTTP ' + statusCode);
        return;
      }
      startTls();
    };
    function startTls() {
      proxyConnectOk = true;
      currentPhase = 'tls_handshake';
      markPhase('tls_handshake_started', { servername: host });
      armPhaseTimeout('tls', 'tls_handshake', TRANSPORT_TIMEOUTS.tlsHandshakeMs);
      tlsSocket = tls.connect({ socket: proxySocket, servername: host, rejectUnauthorized: true });
      tlsSocket.once('secureConnect', () => {
        if (finished) return;
        if (!tlsSocket || tlsSocket.authorized !== true) {
          fail('tls_handshake', 'tls certificate authorization failed: ' + String(tlsSocket && tlsSocket.authorizationError || 'unauthorized'));
          return;
        }
        clearTimer('tls');
        tlsHandshakeOk = true;
        markPhase('tls_connected', { protocol: tlsSocket.getProtocol() });
        startHttpRequest();
      });
      tlsSocket.once('error', (err) => fail('tls_handshake', err));
    }
    proxySocket.once('connect', () => {
      if (finished) return;
      clearTimer('proxy_tcp');
      markPhase('proxy_tcp_connected');
      if (relayed) {
        startTls();
        return;
      }
      currentPhase = 'proxy_connect_response';
      armPhaseTimeout('proxy_connect', 'proxy_connect_response', TRANSPORT_TIMEOUTS.proxyConnectMs);
      proxySocket.write('CONNECT ' + host + ':443 HTTP/1.1\r\nHost: ' + host + ':443\r\n\r\n');
      markPhase('proxy_connect_sent');
    });
    if (!relayed) proxySocket.on('data', onProxyData);
    proxySocket.once('error', (err) => fail(currentPhase, err));
    proxySocket.once('close', () => {
      if (!finished) fail(currentPhase, 'transport connection closed unexpectedly');
    });
    function startHttpRequest() {
      if (finished) return;
      currentPhase = 'request_send';
      const requestBody = JSON.stringify(parsed);
      markPhase('http_request_started', {
        path: CONFIG.upstream.providerPath || '/provider/v1/chat/completions',
        bodyBytes: Buffer.byteLength(requestBody)
      });
      armPhaseTimeout('request_send', 'request_send', TRANSPORT_TIMEOUTS.requestSendMs);
      agent = new https.Agent({ keepAlive: false, maxSockets: 1 });
      agent.createConnection = () => tlsSocket;
      upstreamReq = https.request({
        host,
        port: 443,
        path: CONFIG.upstream.providerPath || '/provider/v1/chat/completions',
        method: 'POST',
        headers: {
          host,
          'content-type': 'application/json',
          authorization: 'Bearer ' + credential,
          // Command Code requires one stable session id per conversation from 2026-12-23 (400 session_id_required).
          'commandcode-session-id': UPSTREAM_SESSION_ID,
          accept: 'text/event-stream',
          'content-length': Buffer.byteLength(requestBody)
        },
        agent
      }, (upstream) => {
        if (finished) { try { upstream.destroy(); } catch (_) {} return; }
        clearTimer('response_headers');
        clearTimer('request_send');
        responseHeadersReceived = true;
        providerResponsesReceived += 1;
        const statusCode = upstream.statusCode || 0;
        const retryAfter = retryAfterMs(upstream.headers['retry-after']);
        markPhase('provider_headers_received', { statusCode, ...(retryAfter === null ? {} : { retryAfterMs: retryAfter }) });
        if (statusCode >= 400) {
          let errorBytes = 0;
          upstream.on('data', (chunk) => { errorBytes = Math.min(65536, errorBytes + chunk.length); });
          upstream.on('end', () => {
            markPhase('provider_error_body_ignored', { bytes: errorBytes });
            fail('provider_http_status', 'provider_status_' + statusCode);
          });
          upstream.on('error', (err) => fail('provider_http_status', err));
          return;
        }
        currentPhase = 'streaming';
        res.writeHead(statusCode || 200, {
          'content-type': upstream.headers['content-type'] || 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive'
        });
        armPhaseTimeout('stream_idle', 'stream_idle', TRANSPORT_TIMEOUTS.streamIdleMs);
        upstream.on('data', (chunk) => {
          if (finished) return;
          clearTimer('stream_idle');
          armPhaseTimeout('stream_idle', 'stream_idle', TRANSPORT_TIMEOUTS.streamIdleMs);
          if (!firstByteReceived) {
            firstByteReceived = true;
            markPhase('first_byte_received');
          } else longestStreamGapMs = Math.max(longestStreamGapMs, Date.now() - lastChunkAt);
          lastChunkAt = Date.now();
          if (raw.length < 2 * 1024 * 1024) raw += chunk.toString('utf8');
          else rawTruncated = true;
          chunks += 1;
          try { res.write(chunk); } catch (_) {}
        });
        upstream.on('end', () => {
          if (finished) return;
          clearTimer('stream_idle');
          markPhase('provider_stream_end');
          try { res.end(); } catch (_) {}
          settle('completed', null);
        });
        upstream.on('error', (err) => fail('streaming', err));
        upstream.on('aborted', () => fail('streaming', 'provider stream aborted'));
      });
      upstreamReq.on('finish', () => {
        if (finished) return;
        if (!requestSent) {
          requestSent = true;
          realProviderCalls += 1;
          clearTimer('request_send');
          markPhase('http_request_sent');
          currentPhase = 'response_headers';
          armPhaseTimeout('response_headers', 'response_headers', TRANSPORT_TIMEOUTS.responseHeadersMs);
        }
      });
      upstreamReq.on('error', (err) => fail(currentPhase, err));
      // The last moment before any byte of the request can reach the provider. Not durable: not sent.
      try {
        journal({ type: 'send_started', id: accountingBase.requestId });
      } catch (err) {
        try { upstreamReq.destroy(); } catch (_) { /* nothing was written to it */ }
        fail('send_journal', 'send_not_persisted');
        return;
      }
      handedOff = true;
      upstreamReq.end(requestBody);
    }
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
    observedIdentity: CONFIG.upstream.mode === 'real_provider'
      ? { provider: null, model: null, sessionId: CONFIG.sessionId, executionId: CONFIG.executionId }
      : { provider: 'poda-fake-upstream', model: CONFIG.expectedModel, sessionId: CONFIG.sessionId, executionId: CONFIG.executionId },
    providerCredentialUsedByBrokerOnly: true,
    realProviderCalls: 0,
    providerAttempted: false,
    providerAttempts: 0,
    requestSent: false,
    responseHeadersReceived: false,
    usageObserved: false,
    transport: null,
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
  if (closeRequested) { reject('broker_closing', 'broker close requested', 503); return; }
  if (revoked) { reject('capability_token_revoked', 'capability token revoked', 401); return; }
  if (Date.now() > CONFIG.tokenExpiresAtEpochMs) { reject('capability_token_expired', 'capability token expired', 401); return; }
  if (!tokenMatches(token)) { reject('invalid_capability_token', 'capability token rejected', 401); return; }
  if (Date.now() > CONFIG.deadlineEpochMs) { reject('deadline_exceeded', 'mission deadline exceeded', 408); return; }
  if (cancelled) { reject('mission_cancelled', cancelReason || 'mission cancelled', 409); return; }
  if (accountingUnsafe) { reject('budget_accounting_unsafe', 'a charge left exact integers; nothing more is admitted', 402); return; }
  if (totalRequests + pausedRequests >= CONFIG.requestLimits.maxRequests) { reject('request_limit_exceeded', 'mission request limit reached', 429); return; }
  if (active >= CONFIG.requestLimits.maxConcurrent) { reject('concurrency_limit', 'broker concurrency limit reached', 429); return; }

  const body = await takeBody(req, CONFIG.requestLimits.maxBytes);
  if (body.cut) { reject('client_closed', 'the client left before its request was complete', 400, { bodyBytes: body.bytes }); return; }
  // The checks above ran before an await, so revocation, cancellation, deadline, close or another admission may
  // have changed while the body was read. Re-check them here; everything from this point to the counter increments
  // is synchronous, so the re-check and the reservation form one atomic admission step.
  if (closeRequested) { reject('broker_closing', 'broker close requested', 503, { bodyBytes: body.bytes }); return; }
  if (revoked) { reject('capability_token_revoked', 'capability token revoked', 401, { bodyBytes: body.bytes }); return; }
  if (Date.now() > CONFIG.tokenExpiresAtEpochMs) { reject('capability_token_expired', 'capability token expired', 401, { bodyBytes: body.bytes }); return; }
  if (Date.now() > CONFIG.deadlineEpochMs) { reject('deadline_exceeded', 'mission deadline exceeded', 408, { bodyBytes: body.bytes }); return; }
  if (cancelled) { reject('mission_cancelled', cancelReason || 'mission cancelled', 409, { bodyBytes: body.bytes }); return; }
  if (accountingUnsafe) { reject('budget_accounting_unsafe', 'a charge left exact integers; nothing more is admitted', 402, { bodyBytes: body.bytes }); return; }
  if (totalRequests + pausedRequests >= CONFIG.requestLimits.maxRequests) { reject('request_limit_exceeded', 'mission request limit reached', 429, { bodyBytes: body.bytes }); return; }
  if (active >= CONFIG.requestLimits.maxConcurrent) { reject('concurrency_limit', 'broker concurrency limit reached', 429, { bodyBytes: body.bytes }); return; }
  if (body.tooLarge) { reject('request_too_large', 'request body exceeds limit', 413, { bodyBytes: body.bytes }); return; }
  let parsed;
  try { parsed = JSON.parse(body.raw || '{}'); } catch (_) { reject('invalid_json', 'invalid JSON body', 400); return; }
  const requestedModel = typeof parsed.model === 'string' ? parsed.model : null;
  base.requestedIdentity.model = requestedModel;
  if (requestedModel !== CONFIG.expectedModel) {
    reject('model_identity_mismatch', 'requested model differs from controller-assigned model', 403);
    return;
  }
  base.outputLimitRequest = readOutputLimitFromBody(parsed);
  base.reasoning = {
    requestedEffort: CONFIG.reasoning && typeof CONFIG.reasoning.requestedEffort === 'string' ? CONFIG.reasoning.requestedEffort : null,
    parameterSent: extractReasoningParameterEvidence(parsed),
    effectiveEffort: { status: 'unknown', value: null, source: null },
    endpointAcceptance: CONFIG.reasoning && typeof CONFIG.reasoning.endpointAcceptance === 'string' ? CONFIG.reasoning.endpointAcceptance : 'unknown',
    evidenceProvenance: CONFIG.reasoning && typeof CONFIG.reasoning.evidenceProvenance === 'string' ? CONFIG.reasoning.evidenceProvenance : 'broker_request_body_capture; endpoint_acceptance_from_mission_profile_not_endpoint_verified'
  };

  const inputAdmission = buildInputAdmission(body.raw);
  if (!inputAdmission.known) {
    reject('admission_input_bound_unknown', 'input admission ceiling is unknown; refusing request fail-closed', 402, {
      inputAdmission,
      maxTokens: { requested: null, effective: null, clamped: false, admitted: false },
      bodyBytes: body.bytes
    });
    return;
  }
  const requestedOutputTokens = tokenCapFromBody(parsed);
  const inputCeiling = Number(inputAdmission.ceiling);
  const remainingGrossForOutput = CONFIG.budget.maxGrossTokens - settled.gross - reserved.gross - inputCeiling;
  const remainingNewForOutput = CONFIG.budget.maxNewTokens - settled.newTokens - reserved.newTokens - inputCeiling;
  const admissibleOutputGross = Math.floor(remainingGrossForOutput - ADMISSION_SAFETY_MARGIN_TOKENS);
  const admissibleOutputNew = Math.floor(remainingNewForOutput - ADMISSION_SAFETY_MARGIN_TOKENS);
  const allowedOutputTokens = Math.min(admissibleOutputGross, admissibleOutputNew);
  const pause = evaluatePreventivePause({ bodyBytes: body.bytes, inputCeiling, requestedOutputTokens, allowedOutputTokens });
  if (pause) {
    preventiveHeld = true;
    pausedRequests += 1;
    record({
      ...base,
      status: 'paused',
      reason: 'preventive_pause',
      httpStatus: 422,
      chunksSent: 0,
      preventivePause: pause,
      inputAdmission,
      maxTokens: { requested: requestedOutputTokens, effective: null, clamped: false, admitted: false },
      remainingGrossForOutput,
      remainingNewForOutput,
      admissibleOutputGross,
      admissibleOutputNew,
      bodyBytes: body.bytes
    });
    // 422 is not retried by the client, and this text must not look like a
    // context overflow: Pi would start its own compaction, which costs a call.
    sendJson(res, 422, { error: 'poda_preventive_pause: control returned to the controller before sending' });
    return;
  }
  if (allowedOutputTokens < 1) {
    reject('budget_exceeded', 'insufficient admission margin after conservative input ceiling and safety reserve', 402, {
      inputAdmission,
      maxTokens: { requested: requestedOutputTokens, effective: null, clamped: false, admitted: false },
      requestedOutputTokens,
      remainingGrossForOutput,
      remainingNewForOutput,
      admissibleOutputGross,
      admissibleOutputNew,
      bodyBytes: body.bytes
    });
    return;
  }
  const outputReservation = Math.min(requestedOutputTokens, allowedOutputTokens);
  const clamped = outputReservation < requestedOutputTokens;
  // The broker, not Pi's models.json, is authoritative for the request cap.
  if (typeof parsed.max_tokens === 'number' && typeof parsed.max_completion_tokens !== 'number') {
    parsed.max_tokens = outputReservation;
  } else {
    parsed.max_completion_tokens = outputReservation;
    if (typeof parsed.max_tokens === 'number') parsed.max_tokens = outputReservation;
  }
  base.maxTokens = { requested: requestedOutputTokens, effective: outputReservation, clamped, admitted: true };
  base.inputAdmission = inputAdmission;
  const reservation = { gross: inputCeiling + outputReservation, newTokens: inputCeiling + outputReservation };
  if (settled.gross + reserved.gross + reservation.gross > CONFIG.budget.maxGrossTokens) {
    reject('budget_exceeded', 'gross token budget would be exceeded', 402, { reservation, inputAdmission, maxTokens: { requested: requestedOutputTokens, effective: null, clamped: true, admitted: false }, bodyBytes: body.bytes });
    return;
  }
  if (settled.newTokens + reserved.newTokens + reservation.newTokens > CONFIG.budget.maxNewTokens) {
    reject('budget_exceeded', 'new-token budget would be exceeded', 402, { reservation, inputAdmission, maxTokens: { requested: requestedOutputTokens, effective: null, clamped: true, admitted: false }, bodyBytes: body.bytes });
    return;
  }
  if (CONFIG.upstream.mode !== 'fake_script') {
    // No durable reservation, no request: nothing can be recovered for a request the journal does not know.
    try {
      journal({ type: 'reserved', id: base.requestId, gross: reservation.gross, newTokens: reservation.newTokens });
    } catch (err) {
      reject('reservation_not_persisted', 'the reservation could not be written before sending', 503, { reservation, bodyBytes: body.bytes });
      return;
    }
  }
  totalRequests += 1;
  // Only its own report can anchor the next request. Without one, the next reserves one token for every byte.
  inputAnchor = null;
  if (firstAdmittedBodyBytes === null) firstAdmittedBodyBytes = body.bytes;
  active += 1;
  reserved.gross += reservation.gross;
  reserved.newTokens += reservation.newTokens;
  writeStatus();

  if (CONFIG.upstream.mode !== 'fake_script') {
    await proxyRealProviderStream(res, parsed, reservation, {
      ...base,
      bodyBytes: body.bytes
    }, (usage) => observeInput(body.raw, inputAdmission, usage, base.requestId));
    return;
  }

  const step = selectStep(parsed);
  await streamStep(res, step, reservation, { ...base, bodyBytes: body.bytes, scriptStep: step.scriptIndex, effectiveMaxTokens: outputReservation }, inputAdmission, (usage) => observeInput(body.raw, inputAdmission, usage, base.requestId));
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    try { sendJson(res, 500, { error: 'broker_internal_error' }); } catch (_) { /* ignore */ }
    try { record({ schemaVersion: 1, at: nowIso(), status: 'failed', reason: 'broker_internal_error', detail: String(err && err.message || err) }); } catch (_) { /* ignore */ }
  });
});

if (CONFIG.upstream.mode === 'real_provider') {
  let activationRaw = null;
  try { activationRaw = fs.readFileSync(brokerFile('activation.json')); } catch (_) { activationRaw = null; }
  const activationHash = activationRaw ? crypto.createHash('sha256').update(activationRaw).digest('hex') : null;
  let activation = null;
  try { activation = activationRaw ? JSON.parse(activationRaw.toString('utf8')) : null; } catch (_) { activation = null; }
  const authorized =
    Boolean(activationRaw) &&
    activationHash === CONFIG.upstream.activationSha256 &&
    activation &&
    activation.schemaVersion === 1 &&
    activation.authorizationSource === 'approved_activation_artifact' &&
    activation.runId &&
    activation.operatorId &&
    activation.missionContractSha256 &&
    activation.approvedRevisionSha &&
    activation.verifierArtifactSha256 &&
    activation.budgetSha256 &&
    activation.policySha256 &&
    activation.provider && activation.provider.provider === 'commandcode' &&
    activation.provider.endpoint === 'https://api.commandcode.ai/provider/v1' &&
    activation.egress && activation.egress.allowedHost === 'api.commandcode.ai' &&
    activation.egress.generalInternet === false &&
    activation.credential && activation.credential.brokerOnly === true && activation.credential.workerAccess === false;
  if (!authorized || CONFIG.upstream.allowedHost !== 'api.commandcode.ai') {
    console.error('PODA_BROKER_REFUSED real provider mode requires a valid approved activation artifact and broker-only credential');
    process.exit(2);
  }
} else if (CONFIG.upstream.mode !== 'fake_script') {
  console.error('PODA_BROKER_REFUSED unsupported upstream mode');
  process.exit(2);
}

// A timer may fire a little before the wall clock reaches the deadline: then it waits again, or the deadline is lost.
function armDeadline() {
  setTimeout(() => {
    if (cancelled) return;
    if (Date.now() < CONFIG.deadlineEpochMs) { armDeadline(); return; }
    cancelled = true;
    cancelReason = 'deadline';
    stopInFlight('deadline');
    writeStatus();
    // Node waits at most 2^31-1 ms; a longer wait would fire at once, again and again.
  }, Math.min(2147483647, Math.max(0, CONFIG.deadlineEpochMs - Date.now()))).unref();
}
armDeadline();

function startServer() {
  // In PODA's sandbox the broker serves its own AppContainer's pipe, which only the sandbox's relays reach.
  const listenOn = typeof CONFIG.listenPipe === 'string' && /^\\\\\.\\pipe\\LOCAL\\poda-broker-[A-Za-z0-9-]+$/.test(CONFIG.listenPipe) ? [CONFIG.listenPipe] : [PORT, '0.0.0.0'];
  server.listen(...listenOn, () => {
    writeStatus();
    console.log('PODA_BROKER_READY');
  });
}

if (CONFIG.upstream.mode === 'real_provider') {
  const readline = require('readline');
  const rl = readline.createInterface({ input: process.stdin });
  rl.once('line', (line) => {
    PROVIDER_CREDENTIAL = String(line || '').trim() || null;
    if (!PROVIDER_CREDENTIAL) {
      console.error('PODA_BROKER_REFUSED broker-only provider credential missing on stdin');
      process.exit(2);
    }
    startServer();
  });
} else {
  startServer();
}
`.replace(
	"__ESTIMATOR__",
	// The controller and the broker use one definition: two copies would drift.
	() =>
		[
			`const ANCHOR_MAX_BYTES_PER_TOKEN = ${PODA_ANCHOR_MAX_BYTES_PER_TOKEN};`,
			`const RESERVATION_MAX_BYTES_PER_TOKEN = ${PODA_RESERVATION_MAX_BYTES_PER_TOKEN};`,
			`const TOOL_ARGUMENT_TAG_TOKENS = ${PODA_TOOL_ARGUMENT_TAG_TOKENS};`,
			estimatePodaInputTokens,
			podaAddedInputTokens,
			podaAnchorTokens,
			readPodaUsageReport,
			validatePodaCacheProfile,
			podaRecoverReservations,
			podaRecoveredRowLine,
			podaDurableAppend,
		].join("\n"),
);

export type PodaBrokerScriptStep = {
	readonly type: "message" | "tool_calls" | "error";
	readonly text?: string;
	readonly statusCode?: number;
	readonly toolCalls?: ReadonlyArray<{
		readonly id: string;
		readonly name: string;
		readonly arguments: Readonly<Record<string, unknown>>;
	}>;
	readonly usage?: {
		readonly input: number;
		readonly cached?: number;
		readonly output: number;
		readonly reasoning?: number | null;
	};
	readonly finishReason?: "stop" | "tool_calls" | "length";
};

export interface PodaRealTransportPhase {
	readonly phase: string;
	readonly atMs: number;
	readonly [key: string]: unknown;
}

export interface PodaRealTransportEvidence {
	readonly attempt: boolean;
	readonly providerAttempted: boolean;
	readonly phases: readonly PodaRealTransportPhase[];
	readonly proxyConnectOk: boolean;
	readonly tlsHandshakeOk: boolean;
	readonly requestSent: boolean;
	readonly responseHeadersReceived: boolean;
	readonly firstByteReceived: boolean;
	/** Longest wait between two parts of the answer. Null before the first one. */
	readonly longestStreamGapMs?: number | null;
	readonly usageObserved: boolean;
	readonly streamingObserved: boolean;
	readonly failurePhase: string | null;
}

export interface PodaRealTransportTimeouts {
	readonly proxyTcpMs?: number;
	readonly proxyConnectMs?: number;
	readonly tlsHandshakeMs?: number;
	readonly requestSendMs?: number;
	readonly responseHeadersMs?: number;
	readonly streamIdleMs?: number;
}

export interface PodaBrokerAccountingRecord {
	readonly schemaVersion?: number;
	readonly requestId?: string;
	readonly status?: string;
	readonly reason?: string;
	readonly httpStatus?: number;
	readonly chunksSent?: number;
	/** With an input reservation: what this request lets the next one reserve from. Null: nothing. */
	readonly anchorTokens?: number | null;
	readonly maxTokens?: {
		readonly requested?: number | null;
		readonly effective?: number | null;
		readonly clamped?: boolean | null;
		readonly admitted?: boolean | null;
	};
	readonly reasoning?: {
		readonly requestedEffort?: string | null;
		readonly parameterSent?: {
			readonly present?: boolean | null;
			readonly field?: string | null;
			readonly value?: string | null;
			readonly fields?: readonly { readonly field: string; readonly value: string }[];
		};
		readonly effectiveEffort?: {
			readonly status?: string;
			readonly value?: string | null;
			readonly source?: string | null;
		};
		readonly endpointAcceptance?: string | null;
		readonly evidenceProvenance?: string | null;
	};
	readonly outputLimitRequest?: {
		readonly field?: string | null;
		readonly value?: number | null;
	};
	readonly usage?: {
		readonly input?: number | null;
		readonly cached?: number | null;
		readonly cacheWrite?: number | null;
		readonly output?: number | null;
		readonly reasoning?: number | null;
		readonly gross?: number;
		readonly newTokens?: number;
		readonly observed?: boolean;
		readonly simulated?: boolean;
	};
	readonly settlement?: string;
	readonly interruptionReason?: string;
	readonly reservation?: { readonly gross: number; readonly newTokens: number };
	readonly requestedIdentity?: { readonly model: string | null; readonly sessionHeader: string | null };
	readonly observedIdentity?: {
		readonly provider: string | null;
		readonly model: string | null;
		readonly sessionId: string;
		readonly executionId: string;
		readonly responseId?: string | null;
	};
	readonly providerCredentialUsedByBrokerOnly?: boolean;
	readonly realProviderCalls?: number;
	readonly providerAttempted?: boolean;
	readonly providerAttempts?: number;
	readonly requestSent?: boolean;
	readonly responseHeadersReceived?: boolean;
	readonly usageObserved?: boolean;
	readonly usageFieldPresence?: {
		readonly promptTokens?: boolean;
		readonly completionTokens?: boolean;
		readonly cachedTokens?: boolean;
		readonly cacheWriteTokens?: boolean;
		readonly reasoningTokens?: boolean;
	} | null;
	readonly transport?: PodaRealTransportEvidence | null;
	readonly upstreamMode?: string;
	readonly cacheSimulated?: boolean;
	/** Present only on `status: "paused"` records: the request was never sent. */
	readonly preventivePause?: {
		readonly triggers: readonly ("body_watermark" | "output_floor" | "control_not_released")[];
		readonly policyId: string | null;
		readonly epoch: number;
		readonly bodyWatermarkBytes: number | null;
		readonly minimumUsefulOutputTokens: number | null;
		/** False when the budget admission would have rejected this same request. */
		readonly budgetAdmissible: boolean;
	};
	readonly bodyBytes?: number;
	readonly [key: string]: unknown;
}

export interface PodaBrokerStatus {
	readonly schemaVersion?: number;
	readonly missionId?: string;
	readonly sessionId?: string;
	readonly executionId?: string;
	readonly provider?: string;
	readonly upstreamMode?: string;
	readonly realProviderCalls?: number;
	readonly providerAttempts?: number;
	readonly providerRequestsSent?: number;
	readonly providerResponsesReceived?: number;
	readonly usageObservedCount?: number;
	readonly revoked?: boolean;
	readonly cancelled?: boolean;
	readonly cancelReason?: string | null;
	readonly active?: number;
	readonly requests?: { total?: number; completed?: number; cancelled?: number; rejected?: number; paused?: number };
	readonly preventivePause?: {
		readonly profileId: string | null;
		readonly activePolicyId: string | null;
		readonly epoch: number;
		readonly held: boolean;
		readonly lastControlError: string | null;
	} | null;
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
	readonly closeRequested?: boolean;
	readonly syncId?: number;
	readonly statusWriteFailures?: number;
	readonly updatedAt?: string;
}

export interface PodaOperationalBrokerOptions {
	readonly missionId: string;
	readonly sessionId: string;
	readonly executionId: string;
	readonly expectedModel: string;
	/** Per-request output token ceiling enforced by the broker; defaults to legacy minimal 512 when omitted. */
	readonly modelMaxTokens?: number;
	/** Sanitized reasoning metadata mirrored into broker accounting (never capabilities or private reasoning). */
	readonly reasoning?: {
		readonly requestedEffort: string | null;
		readonly endpointAcceptance?: "supported" | "unsupported" | "unknown";
		readonly effectiveEffortObservability?: "observable" | "unknown";
		readonly evidenceProvenance?: string | null;
	} | null;
	readonly workerToken: string;
	readonly tokenExpiresAtEpochMs: number;
	readonly deadlineEpochMs: number;
	readonly budget: { readonly maxGrossTokens: number; readonly maxNewTokens: number };
	readonly requestLimits: { readonly maxBytes: number; readonly maxConcurrent: number; readonly maxRequests: number };
	readonly script: readonly PodaBrokerScriptStep[];
	/** Policies that may pause a request before it is sent; omitted keeps the broker without pauses. */
	readonly preventivePause?: PodaBrokerPreventivePauseConfig | null;
	/** Absent: one input token is reserved for every byte of the body. */
	readonly inputReservation?: PodaInputReservationProfile | null;
	/** How the provider counts usage, and an optional measured cache profile. Absent: one report, conservative cache. */
	readonly usageReading?: PodaUsageReading | null;
	readonly upstreamMode?: "fake_script" | "real_provider";
	/** Required for real mode; bound activation artifact, never an env flag alone. */
	readonly activation?: PodaLiveActivationEnvelope | null;
	/** Broker-only CommandCode credential. Never passed to the worker. */
	readonly providerCredential?: string;
	/** Optional per-phase timeouts (bounded by the global mission deadline). */
	readonly transportTimeouts?: PodaRealTransportTimeouts;
	/** Test-only extra broker env (e.g. NODE_EXTRA_CA_CERTS for a controlled local TLS upstream). */
	readonly brokerExtraEnv?: Readonly<Record<string, string>>;
	readonly missionDir: string;
	/**
	 * Where the broker runs: a Docker container (default), or PODA's sandbox on Windows, with no network: Pi's runs reach
	 * it through their pipe relay, and it reaches the provider through a relay of its own to the allowed host's port 443.
	 */
	readonly isolation?: "docker" | "poda-sandbox";
	/**
	 * Test-only: where the sandbox's egress relay goes, in place of `tcp:api.commandcode.ai:443`. Only a port of this
	 * machine (`tcp:127.0.0.1:<port>`), where a test serves its stand-in for the provider.
	 */
	readonly egressTarget?: string;
	readonly imageTag?: string;
	readonly docker?: Docker;
	/** How long `stop()` waits for Docker in total. */
	readonly closeTimeoutMs?: number;
	readonly nowFn?: () => string;
}

export interface PodaBrokerCleanupEvidence {
	/** Docker said that the container does not exist. False also when Docker did not answer. */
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
	readonly proxyNetworkName: string | null;
	readonly runId: string;
	readonly brokerDir: string;
	readonly stateDir: string;
	readonly controlDir: string;
	readonly configPath: string;
	readonly workerToken: string;
	readonly isolation: "docker" | "poda-sandbox";
	/**
	 * In PODA's sandbox, once started: the target a Pi run's pipe relay gives to reach this broker
	 * (`container:<SID>/<pipe>`). Null for a container, or before the start.
	 */
	pipeTarget(): string | null;
	start(): Promise<void>;
	revoke(reason: string): void;
	cancel(reason: string): void;
	/**
	 * Selects the policy for the next dispatch and waits until the broker confirms
	 * it. Throws when the broker does not confirm, so nothing is dispatched.
	 */
	releasePreventivePolicy(policyId: string): Promise<number>;
	requestClose(): void;
	readAccounting(): PodaBrokerAccountingRecord[];
	readStatus(): PodaBrokerStatus | null;
	/** Final figures of the requests so far, or null when the broker did not confirm them in time. */
	settle(timeoutMs?: number): Promise<PodaBrokerStatus | null>;
	inspect(): Promise<Record<string, unknown> | null>;
	stop(): Promise<PodaBrokerCleanupEvidence>;
}

function sha256Hex(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function appendCommand(controlDir: string, command: Record<string, unknown>): void {
	appendFileSync(join(controlDir, "commands.jsonl"), `${JSON.stringify(command)}\n`, "utf8");
}

let lastSyncId = 0;

/**
 * Asks for a new status and waits for it. `status.json` alone may be old,
 * because the broker cannot always replace a file that is being read.
 */
export async function settlePodaBroker(params: {
	readonly send: (command: Record<string, unknown>) => void;
	readonly readStatus: () => PodaBrokerStatus | null;
	readonly timeoutMs: number;
}): Promise<PodaBrokerStatus | null> {
	const id = (lastSyncId += 1);
	params.send({ cmd: "sync", id });
	const deadline = Date.now() + params.timeoutMs;
	while (Date.now() < deadline) {
		const status = params.readStatus();
		if (status?.syncId === id && status.active === 0) return status;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	return null;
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

/**
 * Real operation reads one usage report per answer, with the conservative cache.
 * Cumulative and incremental counting, and the cache profile, trust the provider's own count
 * of what it generated after a report; that has no demonstrated guarantee, so they stay in the lab.
 */
/**
 * Settles, in the accounting file, every reservation a stopped broker left open (R-1), and returns the totals.
 * Writes only with `write` true, which the caller may pass only when no broker runs on `stateDir` (confirmed stopped,
 * or known dead). With `write` false it only reads: the totals still impute every open reservation whose send started.
 * Running it again adds nothing for a reservation that already has a settlement.
 */
export function recoverPodaBrokerState(stateDir: string, at: string = new Date().toISOString(), missionId = "", write = true): PodaReservationRecovery {
	const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
	const accountingPath = join(stateDir, "accounting.jsonl");
	const recovery = podaRecoverReservations(read(join(stateDir, "reservations.jsonl")), read(accountingPath));
	if (write) {
		const fsApi = { openSync, fstatSync, readSync, writeSync, fsyncSync, closeSync } as unknown as PodaDurableFs;
		for (const row of recovery.rows) podaDurableAppend(fsApi, accountingPath, podaRecoveredRowLine(row, at, missionId));
	}
	return recovery;
}

export function podaRealUsageReadingRefusal(usageReading: PodaUsageReading | null | undefined): string | null {
	if (!usageReading) return null;
	if ((usageReading.counting ?? "single") !== "single") return `real-provider mode only reads one usage report per answer, not ${String(usageReading.counting)} counting`;
	if (usageReading.cacheProfile) return "real-provider mode charges the cached part conservatively: a cache profile stays in the lab";
	return null;
}

/** What the controller does through the broker's control and state folders, the same in a container or a sandbox. */
function brokerControls(controlDir: string, stateDir: string): Pick<
	PodaOperationalBroker,
	"revoke" | "cancel" | "releasePreventivePolicy" | "requestClose" | "readAccounting" | "readStatus" | "settle"
> {
	const readStatus = (): PodaBrokerStatus | null => {
		const path = join(stateDir, "status.json");
		if (!existsSync(path)) return null;
		try {
			return JSON.parse(readFileSync(path, "utf8")) as PodaBrokerStatus;
		} catch {
			return null;
		}
	};
	return {
		revoke(reason: string) {
			appendCommand(controlDir, { cmd: "revoke", reason, at: new Date().toISOString() });
		},
		cancel(reason: string) {
			appendCommand(controlDir, { cmd: "cancel", reason, at: new Date().toISOString() });
		},
		async releasePreventivePolicy(policyId: string) {
			const epoch = (readStatus()?.preventivePause?.epoch ?? 0) + 1;
			appendCommand(controlDir, {
				cmd: "preventive_release",
				policyId,
				epoch,
				at: new Date().toISOString(),
			});
			for (let attempt = 0; attempt < 200; attempt += 1) {
				const pause = readStatus()?.preventivePause;
				if (pause?.epoch === epoch && pause.activePolicyId === policyId) return epoch;
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
			const error = readStatus()?.preventivePause?.lastControlError ?? "no confirmation";
			throw new Error(`broker did not confirm preventive policy ${policyId}: ${error}`);
		},
		requestClose() {
			appendCommand(controlDir, { cmd: "close", at: new Date().toISOString() });
		},
		readAccounting() {
			return readJsonLines<PodaBrokerAccountingRecord>(join(stateDir, "accounting.jsonl"));
		},
		readStatus,
		settle(timeoutMs = 2500) {
			return settlePodaBroker({
				send: (command) => appendCommand(controlDir, command),
				readStatus,
				timeoutMs,
			});
		},
	};
}

export async function startPodaOperationalBroker(
	options: PodaOperationalBrokerOptions,
): Promise<PodaOperationalBroker> {
	const upstreamModeRequested = options.upstreamMode ?? "fake_script";
	const usageRefusal = upstreamModeRequested === "real_provider" ? podaRealUsageReadingRefusal(options.usageReading) : null;
	// Before any folder or container exists.
	if (usageRefusal) throw new Error(usageRefusal);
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
	const upstreamMode = options.upstreamMode ?? "fake_script";
	let activationSha256: string | null = null;
	if (upstreamMode === "real_provider") {
		if (!options.activation) {
			throw new Error("real-provider activation artifact is required; environment flags are not authorization");
		}
		if (!options.providerCredential) {
			throw new Error("real-provider mode requires a broker-only CommandCode credential");
		}
		const activationJson = `${JSON.stringify(options.activation, null, 2)}\n`;
		writeFileSync(join(brokerDir, "activation.json"), activationJson, "utf8");
		activationSha256 = sha256Hex(activationJson);
	}
	const sandboxed = options.isolation === "poda-sandbox";
	if (sandboxed && !podaSandboxAvailable()) throw new Error("PODA's sandbox needs Windows and poda-sandbox.exe");
	if (options.egressTarget !== undefined && !/^tcp:127\.0\.0\.1:\d{1,5}$/.test(options.egressTarget)) {
		throw new Error("egressTarget is for tests: only tcp:127.0.0.1:<port>");
	}
	// Names nobody can guess: a pipe is first served by whoever names it first.
	const pipeName = `poda-broker-${randomBytes(16).toString("hex")}`;
	const egressName = `poda-egress-${randomBytes(16).toString("hex")}`;
	if (!sandboxed) writeFileSync(join(brokerDir, "proxy.mjs"), PROXY_SCRIPT, "utf8");
	const configPath = join(brokerDir, "config.json");
	const cacheProfileProblems = options.usageReading?.cacheProfile ? validatePodaCacheProfile(options.usageReading.cacheProfile, Date.now()) : [];
	if (cacheProfileProblems.length > 0) throw new Error(cacheProfileProblems.join("; "));
	const modelMaxTokens = options.modelMaxTokens ?? 512;
	if (!Number.isInteger(modelMaxTokens) || modelMaxTokens <= 0) {
		throw new Error("broker modelMaxTokens must be a positive integer per-request output ceiling");
	}
	const config = {
		schemaVersion: 1,
		missionId: options.missionId,
		sessionId: options.sessionId,
		executionId: options.executionId,
		expectedModel: options.expectedModel,
		modelMaxTokens,
		outputLimitSemantics: "per_request_output_token_ceiling_not_a_verified_model_capability",
		modelMaxOutputCapabilityVerified: false,
		port: BROKER_PORT,
		...(sandboxed ? { listenPipe: `\\\\.\\pipe\\LOCAL\\${pipeName}` } : {}),
		tokenSha256: sha256Hex(options.workerToken),
		tokenExpiresAtEpochMs: options.tokenExpiresAtEpochMs,
		deadlineEpochMs: options.deadlineEpochMs,
		requestLimits: options.requestLimits,
		budget: options.budget,
		upstream: {
			mode: upstreamMode,
			allowedHost: "api.commandcode.ai",
			providerPath: "/provider/v1/chat/completions",
			activationSha256,
			proxy: upstreamMode !== "real_provider" ? null : sandboxed ? { pipe: `\\\\.\\pipe\\${egressName}` } : { host: "egress-proxy", port: 8080 },
			egress: upstreamMode === "real_provider" ? "allowlist_proxy_only" : "disabled_in_p07_5",
		},
		script: options.script,
		preventivePause: options.preventivePause ?? null,
		...(options.inputReservation ? { inputReservation: options.inputReservation } : {}),
		...(options.usageReading ? { usageReading: options.usageReading } : {}),
		simulatedCache: true,
		reasoning: options.reasoning
			? {
					requestedEffort: options.reasoning.requestedEffort,
					endpointAcceptance: options.reasoning.endpointAcceptance ?? "unknown",
					effectiveEffortObservability:
						options.reasoning.effectiveEffortObservability ?? "unknown",
					evidenceProvenance:
						options.reasoning.evidenceProvenance ??
						"mission_reasoning_profile; broker_request_body_capture; endpoint_acceptance_unknown",
				}
			: null,
		...(options.transportTimeouts ? { transportTimeouts: options.transportTimeouts } : {}),
	};
	writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
	if (sandboxed) {
		return sandboxBroker({ options, runId, brokerDir, stateDir, controlDir, configPath, pipeName, egressName, real: upstreamMode === "real_provider" });
	}
	const image = await resolveP07ImmutableLocalImage(options.imageTag ?? "node:24", docker);
	const networkName = `poda-p07-5-net-${runId}`;
	const proxyNetworkName = upstreamMode === "real_provider" ? `poda-p07-5-proxynet-${runId}` : null;
	const containerName = `poda-p07-5-broker-${runId}`;
	let credentialChild: ChildProcess | null = null;
	const broker: PodaOperationalBroker = {
		brokerId: `poda-operational-broker:${runId}`,
		containerName,
		networkName,
		proxyNetworkName,
		runId,
		brokerDir,
		stateDir,
		controlDir,
		configPath,
		workerToken: options.workerToken,
		isolation: "docker",
		pipeTarget: () => null,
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
			if (proxyNetworkName) {
				const proxyNet = await docker([
					"network",
					"create",
					"--internal",
					"--opt",
					"com.docker.network.bridge.gateway_mode_ipv4=isolated",
					"--label",
					`${LAB_LABEL}=${runId}`,
					proxyNetworkName,
				]);
				if (proxyNet.code !== 0) {
					throw new Error(`proxy network create failed: ${proxyNet.out.slice(-400)}`);
				}
			}
			const proxyName = `poda-p07-5-egress-${runId}`;
			if (upstreamMode === "real_provider") {
				const proxyCreated = await docker(
					buildP07HardenedDockerCreateArgs({
						name: proxyName,
						runId,
						imageRef: image.immutableRef,
						networkMode: proxyNetworkName!,
						networkAliases: ["egress-proxy"],
						mounts: [{ source: brokerDir, target: "/proxy", readOnly: true }],
						extraEnv: { ALLOW: "api.commandcode.ai", PORT: "8080" },
						command: ["node", "/proxy/proxy.mjs"],
						tmpfsSizeMb: 8,
						pidsLimit: 32,
						memoryMb: 128,
						cpus: 1,
					}),
				);
				if (proxyCreated.code !== 0) {
					throw new Error(`egress proxy create failed: ${proxyCreated.out.slice(-500)}`);
				}
				const proxyStarted = await docker(["start", proxyName]);
				if (proxyStarted.code !== 0) {
					throw new Error(`egress proxy start failed: ${proxyStarted.out.slice(-400)}`);
				}
				const bridge = await docker(["network", "connect", "bridge", proxyName]);
				if (bridge.code !== 0) {
					throw new Error(`egress proxy could not join its egress network: ${bridge.out.slice(-400)}`);
				}
			}
			const created = await docker(
				(() => {
					const args = buildP07HardenedDockerCreateArgs({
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
							...(options.brokerExtraEnv ?? {}),
							PODA_BROKER_CONFIG: "/broker/config.json",
							PODA_BROKER_STATE: "/state",
							PODA_BROKER_CONTROL: "/control",
						},
						command: ["node", "/broker/broker.cjs"],
						tmpfsSizeMb: 16,
						pidsLimit: 64,
						memoryMb: 256,
						cpus: 1,
					});
					if (upstreamMode === "real_provider") args.splice(1, 0, "-i");
					return args;
				})(),
			);
			if (created.code !== 0) {
				throw new Error(`broker container create failed: ${created.out.slice(-500)}`);
			}
			if (proxyNetworkName) {
				const attach = await docker(["network", "connect", proxyNetworkName, containerName]);
				if (attach.code !== 0) {
					throw new Error(`broker could not join the proxy network: ${attach.out.slice(-400)}`);
				}
			}
			if (upstreamMode === "real_provider") {
				credentialChild = spawn("docker", ["start", "-i", containerName], {
					stdio: ["pipe", "ignore", "ignore"],
					windowsHide: true,
				});
				credentialChild.on("error", () => {
					credentialChild = null;
				});
				credentialChild.stdin?.write(`${options.providerCredential}\n`);
			} else {
				const started = await docker(["start", containerName]);
				if (started.code !== 0) {
					throw new Error(`broker container start failed: ${started.out.slice(-500)}`);
				}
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
		...brokerControls(controlDir, stateDir),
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
			try {
				credentialChild?.stdin?.end();
				credentialChild?.kill();
			} catch {
				// best effort
			}
			credentialChild = null;
			return withPodaDockerDeadline(docker, options.closeTimeoutMs ?? PODA_DOCKER_CLOSE_TIMEOUT_MS, async (call) => {
				await removeLab(runId, call);
				const left = await call(["ps", "-aq", "--filter", `label=${LAB_LABEL}=${runId}`]);
				const leftIds = left.code === 0 ? left.out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
				const netLeft = await call(["network", "ls", "-q", "--filter", `label=${LAB_LABEL}=${runId}`]);
				const netIds = netLeft.code === 0 ? netLeft.out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
				const leftovers = [...new Set([...leftIds, ...netIds])];
				const inspect = await call(["inspect", containerName]);
				return {
					containerRemoved: podaContainerConfirmedGone(inspect),
					networkRemoved: netLeft.code === 0 && netIds.length === 0,
					leftoversFound: leftovers.length > 0,
					leftoverIds: leftovers,
					accountingRecords: broker.readAccounting().length,
				};
			});
		},
	};
	return broker;
}

export const P07_5_BROKER_CONTRACT = Object.freeze({
	providerRoute: PROVIDER_ROUTE,
	providerPort: BROKER_PORT,
	upstreamModeDuringP07_5: "fake_script",
	realProviderModeRequires: [
		"approved activation artifact bound to the external operator authorization",
		"broker-only CommandCode credential delivered on stdin (never argv/env/history/files)",
		"allowedHost exactly api.commandcode.ai",
	],
	workerReceives: ["short-lived capability token", "internal broker address"],
	workerNeverReceives: ["provider credential", "general Internet", "broker control channel", "broker ledger", "egress proxy network"],
});

/**
 * The broker in PODA's sandbox: its own AppContainer with no network, only its folders, inside a Job Object that ends
 * everything it starts. It serves the pipe `\\.\pipe\LOCAL\<pipeName>` of its AppContainer, which only the relays of
 * Pi's runs reach, and it reaches the provider through a relay the sandbox keeps to one address: it cannot choose
 * another.
 */
function sandboxBroker(params: {
	readonly options: PodaOperationalBrokerOptions;
	readonly runId: string;
	readonly brokerDir: string;
	readonly stateDir: string;
	readonly controlDir: string;
	readonly configPath: string;
	readonly pipeName: string;
	readonly egressName: string;
	readonly real: boolean;
}): PodaOperationalBroker {
	const { options, runId, brokerDir, stateDir, controlDir, configPath, pipeName, egressName, real } = params;
	// Node looks for the nearest package.json up the folders, and the sandbox may not read the user's: one here ends it.
	writeFileSync(join(brokerDir, "package.json"), '{"type":"commonjs"}');
	const abort = new AbortController();
	let running: Promise<PodaSandboxResult> | null = null;
	let result: PodaSandboxResult | null = null;
	let failure: unknown = null;
	let forced = false;
	let sid: string | null = null;
	const controls = brokerControls(controlDir, stateDir);
	const broker: PodaOperationalBroker = {
		brokerId: `poda-operational-broker:${runId}`,
		containerName: `poda-sandbox-broker-${runId}`,
		networkName: "",
		proxyNetworkName: null,
		runId,
		brokerDir,
		stateDir,
		controlDir,
		configPath,
		workerToken: options.workerToken,
		isolation: "poda-sandbox",
		pipeTarget: () => (sid ? `container:${sid}/${pipeName}` : null),
		async start() {
			if (running) throw new Error("the broker was already started");
			// Ready means a status written by this broker: one left by an earlier one would say so too soon.
			rmSync(join(stateDir, "status.json"), { force: true });
			running = runInPodaSandbox({
				args: [join(brokerDir, "broker.cjs")],
				cwd: brokerDir,
				env: {
					...(options.brokerExtraEnv ?? {}),
					PODA_BROKER_DIR: brokerDir,
					PODA_BROKER_CONFIG: configPath,
					PODA_BROKER_STATE: stateDir,
					PODA_BROKER_CONTROL: controlDir,
				},
				readDirs: [brokerDir],
				writeDirs: [stateDir, controlDir],
				memoryMb: 256,
				maxProcesses: 8,
				pipes: real ? [{ name: egressName, target: options.egressTarget ?? "tcp:api.commandcode.ai:443" }] : [],
				// The credential reaches the broker alone, on its standard input, never in a file or its environment.
				input: real ? `${options.providerCredential ?? ""}\n` : "",
				signal: abort.signal,
				onStart: (report) => {
					sid = report.sid;
				},
				maxOutputBytes: 1_000_000,
			});
			void running.then(
				(done) => (result = done),
				(error: unknown) => (failure = error),
			);
			const deadline = Date.now() + 15_000;
			// Ready once it serves its pipe: it writes its status then, and not before.
			while (Date.now() < deadline) {
				if (result || failure) break;
				if (sid && controls.readStatus()) return;
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			const ended = result as PodaSandboxResult | null;
			forced = true;
			abort.abort();
			await running.catch(() => null);
			if (failure) throw failure instanceof Error ? failure : new Error(String(failure));
			throw new Error(
				ended
					? `broker exited before ready: ${(ended.stderr || ended.report?.error || "").slice(-800)}`
					: "broker did not become ready in time",
			);
		},
		...controls,
		async inspect() {
			return null;
		},
		async stop() {
			// The broker closes on its own after a close command; a broker that does not is ended with its job.
			appendCommand(controlDir, { cmd: "close", at: new Date().toISOString() });
			const done = running ?? Promise.resolve(null);
			const ended = await Promise.race([done.catch(() => null), new Promise((resolve) => setTimeout(() => resolve("late"), 3_000))]);
			if (ended === "late") {
				forced = true;
				abort.abort();
			}
			const final = (await done.catch(() => null)) ?? result;
			// Ended by its helper, the job counted what was left. Ended by killing the helper, Windows ends every process
			// of the job with it (kill on job close): what is left to check is that its grants were taken back.
			const ranOut = final?.report?.processesAfterTheJobEnded === 0 || (forced && final?.report?.processesAfterTheJobEnded === undefined);
			const gone = !running || Boolean(final?.cleaned && ranOut);
			return {
				containerRemoved: gone,
				networkRemoved: true,
				leftoversFound: !gone,
				leftoverIds: gone ? [] : [broker.containerName],
				accountingRecords: broker.readAccounting().length,
			};
		},
	};
	return broker;
}
