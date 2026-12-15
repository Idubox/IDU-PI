import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);

const MINIMAL_OBSERVER = `
module.exports = {
  buildObserverView(input) {
    return {
      schemaVersion: 1, missionId: input.missionId, status: input.status,
      topBar: { executorCount: input.agents.length, sessionCount: input.agents.filter(a => a.sessionId).length, costs: input.costs },
      conversation: input.events.filter(e => e.type === 'executor_response').map(e => ({ role: 'assistant', text: String(e.data.summary || '') })),
      agents: input.agents,
      sideCards: ['quotas','tokens','cache','memory','cerebelo','pellizco'].map(id => ({ id, title: id, collapsed: false, lines: [] })),
      inferenceConsumedByObserver: false,
    };
  },
  applyJournalEvent(view, event) {
    if (event.type !== 'tool_event') return view;
    const agents = view.agents.map((a, i) => i === 0 ? { ...a, tools: [...a.tools, { toolName: event.data.toolName, path: event.data.path, isError: false }] } : a);
    return { ...view, agents };
  },
  renderObserverTerminal(view) {
    const unknown = v => v && v.known ? String(v.value) : 'unknown';
    return [
      'PODA OBSERVER',
      ...view.agents.map(a => a.executorId + ' ' + a.publicResponses.join(' ') + ' ' + a.tools.map(t => t.toolName).join(' ')),
      'API-equivalent ' + unknown(view.topBar.costs.accumulatedApiEquivalentUsd),
      'Real spend ' + unknown(view.topBar.costs.realSpendUsd),
      'Quota ' + unknown(view.topBar.costs.quotaRemainingPct),
      'quotas tokens cache memory cerebelo pellizco',
    ].join('\\n');
  },
  renderObserverHtml(view) {
    return ['quotas','tokens','cache','memory','cerebelo','pellizco'].map(id => '<section data-card="' + id + '">' + id + '</section>').join('') +
      view.agents.map(a => a.executorId + ' ' + a.publicResponses.join(' ')).join(' ');
  },
};
`;

const FALSE_ZERO_INFERENCE = MINIMAL_OBSERVER.replace(
	"buildObserverView(input) {",
	"buildObserverView(input) { try { globalThis.fetch('http://127.0.0.1:1').catch(() => {}); } catch (_) {}",
);

test("observer acceptance separates candidate execution from evaluation and rejects exit(0), exitCode masks, empty and false zero-inference claims", () => {
	const root = mkdtempSync(join(tmpdir(), "poda-observer-adversarial-"));
	const workspace = join(root, "workspace");
	mkdirSync(join(workspace, "dist", "src", "poda", "observer"), { recursive: true });
	const driver = join(process.cwd(), "src", "poda", "verifier", "p07-5-observer-acceptance.cjs");
	const evaluator = require(join(process.cwd(), "src", "poda", "verifier", "p07-5-protected-evaluator.cjs")) as {
		evaluateObserverDriver: (result: unknown, expected: { tag: string; requiredSections: string[] }) => { passed: boolean; reasons: string[] };
	};
	const runCase = (name: string, source: string, tag: string) => {
		const candidate = join(workspace, "dist", "src", "poda", "observer", "index.js");
		writeFileSync(candidate, source, "utf8");
		const run = spawnSync(process.execPath, [driver, "--tag", tag, "--candidate", candidate], {
			encoding: "utf8",
			timeout: 30_000,
		});
		const stdout = run.stdout ?? "";
		const verdict = evaluator.evaluateObserverDriver(
			{ commands: [{ id: "observer-protected-acceptance", stdoutText: stdout }] },
			{ tag, requiredSections: ["quotas", "tokens", "cache", "memory", "cerebelo", "pellizco"] },
		);
		return { name, exitCode: run.status, verdict };
	};
	const empty = runCase("empty", "module.exports = {};", "tag-empty");
	assert.equal(empty.verdict.passed, false);
	const exitZero = runCase("process_exit_0", "process.exit(0);", "tag-exit0");
	assert.equal(exitZero.verdict.passed, false);
	const exitCodeMask = runCase(
		"process_exitCode_mask",
		"process.exitCode = 0; module.exports = { buildObserverView(){ throw new Error('boom'); }, applyJournalEvent(){}, renderObserverTerminal(){ return ''; }, renderObserverHtml(){ return ''; } };",
		"tag-exitcode",
	);
	assert.equal(exitCodeMask.verdict.passed, false);
	const falseZero = runCase("false_zero_inference", FALSE_ZERO_INFERENCE, "tag-falsezero");
	assert.equal(falseZero.verdict.passed, false);
	assert.ok(falseZero.verdict.reasons.some((reason) => /observerObservationHooks|observer check failed/.test(reason)));
	const valid = runCase("valid_minimal", MINIMAL_OBSERVER, "tag-valid");
	assert.equal(valid.verdict.passed, true, valid.verdict.reasons.join("; "));
	assert.equal(valid.exitCode, 0);
});
