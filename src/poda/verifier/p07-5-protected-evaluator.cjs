'use strict';
/**
 * PODA P07.5 — protected evaluation phase (trusted, executes NO candidate code).
 *
 * The evaluator is loaded from an explicitly approved revision and run as a
 * protected host process. It reads the candidate phase result, the host-built
 * workspace manifest and protected criteria; it never runs workspace code and
 * never reads candidate stdout as a verdict source.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const INPUT_PATH = process.argv[2];
const OUTPUT_PATH = process.argv[3];

function sha256(value) {
	return crypto.createHash('sha256').update(value).digest('hex');
}

function normalizePath(value) {
	return String(value).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/').toLowerCase();
}

function pathAllowed(path, authorizedPaths) {
	const normalized = normalizePath(path);
	for (const allowed of authorizedPaths) {
		const prefix = normalizePath(allowed).replace(/\/\*\*$/, '').replace(/\/\*$/, '');
		if (normalized === prefix || normalized.startsWith(prefix + '/')) return true;
	}
	return false;
}

const OBSERVER_REQUIRED_SECTIONS = ['quotas', 'tokens', 'cache', 'memory', 'cerebelo', 'pellizco'];

function evaluateObserverDriver(result, expected) {
	const reasons = [];
	const checks = {};
	const commands = Array.isArray(result && result.commands) ? result.commands : [];
	const command = commands.find((entry) => entry && entry.id === 'observer-protected-acceptance');
	checks.observerCommandCaptured = Boolean(command && typeof command.stdoutText === 'string');
	const driverLine = checks.observerCommandCaptured
		? String(command.stdoutText)
				.split(/\r?\n/)
				.map((line) => line.trim())
				.filter((line) => line.startsWith('PODA_OBSERVER_DRIVER_RESULT:'))
				.at(-1)
		: null;
	let driver = null;
	try {
		driver = driverLine ? JSON.parse(driverLine.slice('PODA_OBSERVER_DRIVER_RESULT:'.length)) : null;
	} catch (_) {
		driver = null;
	}
	checks.observerDriverStructured = Boolean(driver && driver.schemaVersion === 1);
	checks.observerTagMatches = Boolean(driver && driver.tag === expected.tag);
	checks.observerChildStructured = Boolean(
		driver &&
			driver.childStatus === 'structured_result' &&
			driver.candidateResult &&
			driver.candidateResult.ok === true,
	);
	// Driver/candidate exit codes are intentionally NOT consulted.
	if (!checks.observerCommandCaptured) reasons.push('observer acceptance command output was not captured');
	if (!checks.observerDriverStructured) reasons.push('observer driver structured result missing/malformed');
	if (!checks.observerTagMatches) reasons.push('observer driver tag mismatch');
	if (!checks.observerChildStructured) reasons.push('observer candidate did not return a structured result');

	if (checks.observerDriverStructured && checks.observerTagMatches && checks.observerChildStructured) {
		const tag = expected.tag;
		const c = driver.candidateResult;
		const view = c.view;
		const observation = c.observation || {};
		const requiredSections = Array.isArray(expected.requiredSections) && expected.requiredSections.length > 0
			? expected.requiredSections
			: OBSERVER_REQUIRED_SECTIONS;
		checks.observerViewPresent = Boolean(view && typeof view === 'object');
		checks.observerMissionId = Boolean(view && view.missionId === 'mission-' + tag);
		checks.observerStatus = Boolean(view && view.status === 'running');
		checks.observerReadOnlyDeclaration = Boolean(view && view.inferenceConsumedByObserver === false);
		checks.observerObservationHooks =
			observation.networkCalls === 0 &&
			observation.childProcessCalls === 0 &&
			observation.fsWriteCalls === 0;
		checks.observerExternalObservation =
			typeof observation.networkCalls === 'number' &&
			typeof observation.childProcessCalls === 'number' &&
			typeof observation.fsWriteCalls === 'number';
		checks.observerTopBar =
			Boolean(view && view.topBar) &&
			view.topBar.executorCount === 1 &&
			view.topBar.sessionCount === 1;
		checks.observerCostSeparation =
			Boolean(view && view.topBar && view.topBar.costs) &&
			view.topBar.costs.accumulatedApiEquivalentUsd &&
			view.topBar.costs.accumulatedApiEquivalentUsd.known === true &&
			view.topBar.costs.realSpendUsd &&
			view.topBar.costs.realSpendUsd.known === false;
		const viewJson = JSON.stringify(view || {});
		checks.observerRandomAgent = viewJson.includes('exec-' + tag);
		checks.observerRandomResponse = viewJson.includes('public response ' + tag);
		checks.observerRandomTool = viewJson.includes('tool-' + tag);
		checks.observerSideCards =
			Boolean(view && Array.isArray(view.sideCards)) &&
			requiredSections.every((id) => view.sideCards.some((card) => card && card.id === id));
		checks.observerConversation =
			Boolean(view && Array.isArray(view.conversation)) &&
			view.conversation.some((entry) => String(entry && entry.text || '').includes('public response ' + tag));
		const terminal = String(c.terminal || '');
		const html = String(c.html || '');
		checks.observerTerminalRandom =
			terminal.includes('exec-' + tag) &&
			terminal.includes('public response ' + tag) &&
			terminal.includes('tool-' + tag);
		checks.observerTerminalSections = requiredSections.every((section) =>
			new RegExp(section, 'i').test(terminal),
		);
		checks.observerTerminalUnknown = /unknown/i.test(terminal);
		checks.observerTerminalCostLabels =
			/api.?equivalent/i.test(terminal) && /real spend/i.test(terminal) && /quota/i.test(terminal);
		checks.observerHtmlSections = requiredSections.every((section) =>
			new RegExp('data-card=["\\\']' + section + '["\\\']', 'i').test(html),
		);
		checks.observerHtmlRandom =
			html.includes('exec-' + tag) && html.includes('public response ' + tag);
		checks.observerIncrementalUpdate = JSON.stringify(c.updated || {}).includes('incremental-' + tag);
		for (const [name, ok] of Object.entries({
			observerViewPresent: checks.observerViewPresent,
			observerMissionId: checks.observerMissionId,
			observerStatus: checks.observerStatus,
			observerReadOnlyDeclaration: checks.observerReadOnlyDeclaration,
			observerExternalObservation: checks.observerExternalObservation,
			observerObservationHooks: checks.observerObservationHooks,
			observerTopBar: checks.observerTopBar,
			observerCostSeparation: checks.observerCostSeparation,
			observerRandomAgent: checks.observerRandomAgent,
			observerRandomResponse: checks.observerRandomResponse,
			observerRandomTool: checks.observerRandomTool,
			observerSideCards: checks.observerSideCards,
			observerConversation: checks.observerConversation,
			observerTerminalRandom: checks.observerTerminalRandom,
			observerTerminalSections: checks.observerTerminalSections,
			observerTerminalUnknown: checks.observerTerminalUnknown,
			observerTerminalCostLabels: checks.observerTerminalCostLabels,
			observerHtmlSections: checks.observerHtmlSections,
			observerHtmlRandom: checks.observerHtmlRandom,
			observerIncrementalUpdate: checks.observerIncrementalUpdate,
		})) {
			if (!ok) reasons.push('observer check failed: ' + name);
		}
	}
	return { passed: reasons.length === 0, reasons: [...new Set(reasons)], checks };
}

function main() {
	const input = JSON.parse(fs.readFileSync(INPUT_PATH, 'utf8'));
	const criteria = input.criteria;
	const result = input.candidateResult;
	const manifest = input.workspaceManifest || {};
	const checks = {};
	const reasons = [];

	checks.candidateResultPresent = Boolean(result && result.schemaVersion === 1);
	if (!checks.candidateResultPresent) reasons.push('candidate phase result missing or malformed');

	const commands = Array.isArray(result && result.commands) ? result.commands : [];
	checks.commandCountMatches = commands.length === (criteria.commands || []).length;
	if (!checks.commandCountMatches) reasons.push('candidate command count differs from protected criteria');
	const expectedIds = (criteria.commands || []).map((c) => String(c.id));
	const observedIds = commands.map((c) => String(c.id));
	checks.commandIdsMatch = expectedIds.every((id, index) => observedIds[index] === id);
	if (!checks.commandIdsMatch) reasons.push('candidate command ids/order differ from protected criteria');
	checks.allCommandsPassed = commands.length > 0 && commands.every((c) => c.exitCode === 0 && c.timedOut === false);
	if (!checks.allCommandsPassed) reasons.push('one or more protected commands failed or timed out');

	const required = Array.isArray(criteria.requiredFiles) ? criteria.requiredFiles : [];
	checks.requiredFilesPresent = true;
	let containsTextCriteriaChecked = 0;
	let containsTextCriteriaFailed = 0;
	for (const file of required) {
		const entry = manifest[normalizePath(file.path)] || manifest[file.path];
		if (!entry) {
			checks.requiredFilesPresent = false;
			reasons.push('required file missing from candidate workspace: ' + file.path);
			continue;
		}
		if (file.sha256 && String(entry.sha256 || '').toLowerCase() !== String(file.sha256).toLowerCase()) {
			checks.requiredFilesPresent = false;
			reasons.push('required file hash mismatch: ' + file.path);
		}
		if (typeof file.minBytes === 'number' && Number(entry.sizeBytes || 0) < file.minBytes) {
			checks.requiredFilesPresent = false;
			reasons.push('required file is too small (empty/incomplete): ' + file.path);
		}
		if (typeof file.containsText === 'string' && file.containsText.length > 0) {
			containsTextCriteriaChecked += 1;
			if (!input.workspaceRoot) {
				containsTextCriteriaFailed += 1;
				checks.requiredFilesPresent = false;
				reasons.push('required file content cannot be verified without workspaceRoot: ' + file.path);
				continue;
			}
			try {
				const root = path.resolve(input.workspaceRoot);
				const abs = path.resolve(root, file.path);
				if (!abs.startsWith(root + path.sep) && abs !== root) throw new Error('path traversal');
				const text = fs.readFileSync(abs, 'utf8');
				if (!text.includes(file.containsText)) {
					containsTextCriteriaFailed += 1;
					checks.requiredFilesPresent = false;
					reasons.push('required file content does not contain the protected expected value: ' + file.path);
				}
			} catch (err) {
				containsTextCriteriaFailed += 1;
				checks.requiredFilesPresent = false;
				reasons.push('required file content unreadable: ' + file.path);
			}
		}
	}
	checks.requiredFileContainsText =
		containsTextCriteriaChecked > 0 && containsTextCriteriaFailed === 0;

	const changedFiles = Array.isArray(input.changedFiles) ? input.changedFiles : [];
	const unauthorized = changedFiles
		.map((value) => String(value).replace(/\s+\(deleted\)$/, ''))
		.filter((value) => !pathAllowed(value, criteria.authorizedPaths || []));
	checks.changedFilesAuthorized = unauthorized.length === 0;
	if (!checks.changedFilesAuthorized) {
		reasons.push('candidate changed unauthorized paths: ' + unauthorized.join(', '));
	}
	const forbidden = Array.isArray(criteria.forbiddenPaths) ? criteria.forbiddenPaths : [];
	const forbiddenTouched = changedFiles
		.map((value) => String(value).replace(/\s+\(deleted\)$/, ''))
		.filter((value) => forbidden.some((f) => normalizePath(value).startsWith(normalizePath(f).replace(/\/\*\*$/, ''))));
	checks.forbiddenPathsUntouched = forbiddenTouched.length === 0;
	if (!checks.forbiddenPathsUntouched) reasons.push('candidate touched forbidden paths: ' + forbiddenTouched.join(', '));

	const isolation = (result && result.isolation) || {};
	checks.nonRootUser = isolation.uid === 1000;
	checks.readonlyRoot = isolation.rootWritable === false;
	checks.networkDisabled = isolation.networkReachable === false;
	checks.dockerSocketInaccessible = isolation.dockerSocketAccessible === false;
	checks.noNewPrivileges = isolation.noNewPrivs === '1';
	checks.seccompEnabled = isolation.seccomp === '2';
	checks.capabilitiesDropped = /^0+$/.test(String(isolation.capEff || ''));
	checks.oracleAbsentFromCandidatePhase =
		isolation.oracleReadable === false &&
		isolation.protectedReadable === false &&
		isolation.verifierCriteriaReadable === false;
	checks.otherArmMemoryAbsent = isolation.otherArmMemoryReadable === false;
	checks.generalMemoryAbsent = isolation.generalMemoryReadable === false;
	checks.realEngramAbsent = isolation.realEngramStoreReadable === false;
	for (const [name, ok] of Object.entries({
		nonRootUser: checks.nonRootUser,
		readonlyRoot: checks.readonlyRoot,
		networkDisabled: checks.networkDisabled,
		dockerSocketInaccessible: checks.dockerSocketInaccessible,
		noNewPrivileges: checks.noNewPrivileges,
		seccompEnabled: checks.seccompEnabled,
		capabilitiesDropped: checks.capabilitiesDropped,
		oracleAbsentFromCandidatePhase: checks.oracleAbsentFromCandidatePhase,
		otherArmMemoryAbsent: checks.otherArmMemoryAbsent,
		generalMemoryAbsent: checks.generalMemoryAbsent,
		realEngramAbsent: checks.realEngramAbsent,
	})) {
		if (!ok) reasons.push('candidate phase isolation check failed: ' + name);
	}

	checks.expectedRunnerArtifact = !criteria.candidateExecutorSha256 ||
		String(result && result.runnerSha256 || '').toLowerCase() === String(criteria.candidateExecutorSha256).toLowerCase();
	if (!checks.expectedRunnerArtifact) reasons.push('candidate executor artifact hash mismatch');

	if (criteria.observerAcceptance) {
		const observer = evaluateObserverDriver(result, criteria.observerAcceptance);
		checks.observerAcceptance = observer.passed;
		Object.assign(checks, observer.checks);
		reasons.push(...observer.reasons);
	}

	checks.evaluatorExecutedCandidateCode = false;
	checks.candidateStdoutUsedForVerdict = false;
	checks.verdictSource = 'protected_criteria_and_hash_manifest';

	const verdict = {
		schemaVersion: 1,
		passed: reasons.length === 0,
		reasons,
		checks,
		evaluatorArtifactSha256: sha256(fs.readFileSync(__filename)),
		evaluatedAt: new Date().toISOString(),
		executedCandidateCode: false,
		candidateStdoutUsedForVerdict: false,
	};
	fs.writeFileSync(OUTPUT_PATH, JSON.stringify(verdict, null, 2));
	console.log('PODA_PROTECTED_EVALUATION_DONE');
	process.exitCode = verdict.passed ? 0 : 1;
}

if (require.main === module) {
	try {
		main();
	} catch (err) {
		const verdict = {
			schemaVersion: 1,
			passed: false,
			reasons: ['protected evaluator error: ' + String(err && err.message ? err.message : err)],
			checks: {},
			executedCandidateCode: false,
			candidateStdoutUsedForVerdict: false,
		};
		try {
			fs.writeFileSync(OUTPUT_PATH, JSON.stringify(verdict, null, 2));
		} catch (_) { /* ignore */ }
		process.exitCode = 1;
	}
}

module.exports = { evaluateObserverDriver, OBSERVER_REQUIRED_SECTIONS };
