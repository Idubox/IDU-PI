#!/usr/bin/env node
import {
	existsSync,
	statSync,
	openSync,
	readSync,
	closeSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { runMcpServer } from "./mcp-server.js";
import { CrossCliProcessManager, isSafeLogPath } from "./process-manager.js";
import { runPreflight } from "./quality.js";
import { IDU_HOME, loadProfilesConfig } from "./config.js";
import {
	AUDIT_DIR,
	AUDIT_FILE,
	evaluateAudit,
	runVideoAuditCore,
} from "./video-audit.js";
import { checkAudioGate, resolvePython, runAudioValidator } from "./video-audio.js";
import {
	buildVideoToolEnv,
	formatToolchainProbe,
	formatWebToolchainProbe,
	probeVideoToolchain,
	probeWebToolchain,
	resolveIduframeEntry,
	resolvePlaywrightEntry,
} from "./video-binaries.js";
import {
	evaluateWebAudit,
	resolveWebQaContract,
	runWebAuditCore,
	runWebCapture,
	WEB_AUDIT_FILE,
} from "./web-audit.js";
import {
	captureEngineKeyframes,
	launchEngineStudio,
	printEngineStatus,
	renderWithEngine,
	resolveVideoEngine,
	type VideoLanesDocument,
} from "./video-engine.js";
import { installPiMcpConfig, installProfilesConfig, resolvePiAgentDir } from "./setup.js";
import { missingDefaultProfiles, missingDefaultProfilesWarning } from "./config-defaults.js";
import { resolveEffectiveFleet } from "./fleets.js";
import { readChangelog } from "./changelog.js";
import { packageRoot, readPackageVersion } from "./version.js";
import { ackPendingAction, collectDoctorReport, defaultDoctorDeps, defaultDoctorStatePath, findOnPath, formatDoctorReport, runCommand, type ToolName } from "./doctor.js";
import { checkCliCapabilities, failedChecks, formatCapabilityReport, LOCAL_CHECK_CLIS, localCheckSupported, saveCapabilityReport } from "./cli-capabilities.js";
import { collectInventory, defaultInventoryDeps, formatInventory, readReleaseNotes } from "./inventory.js";
import { defaultPreviewDeps, formatPreview, previewUpdate, readLessons } from "./update-preview.js";
import { formatUpdateSteps, runUpdate, UPDATE_TARGETS, type UpdateTarget } from "./update.js";
import { defaultCompatDeps, formatCompatibility, runCompatibility, SUBSYSTEMS } from "./compatibility.js";
import { defaultDeliveryDeps, deliverToIdupi, formatDelivery, isDeliverableRender, readPendingDeliveries, retryPendingDeliveries } from "./delivery.js";
import type { BriefRole } from "./brief.js";
import { fileURLToPath } from "node:url";
import { basename, dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

// `node cli.js -- setup ...` (how scripts/install.mjs and the Pi extension call it)
// passes the separator through; drop it so the subcommand is args[0].
const rawArgs = process.argv.slice(2);
const strippedSepArgs = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
const noRulesFlagPresent = strippedSepArgs.includes("--no-rules");
if (noRulesFlagPresent) {
	process.env.IDU_NO_RULES = "1";
}
const args = noRulesFlagPresent
	? strippedSepArgs.filter((a) => a !== "--no-rules")
	: strippedSepArgs;
const command = args[0] || "mcp";

if (command === "--version" || command === "-V") {
	const version = readPackageVersion();
	console.log(args.includes("--json") ? JSON.stringify({ name: "idu-pi", version }) : `idu-pi ${version}`);
	process.exit(0);
}

async function waitRunCommand(
	runId: string,
	options: { timeoutMs: number; follow: boolean; verbose: boolean; intervalMs: number },
): Promise<void> {
	const manager = CrossCliProcessManager.getInstance();
	let status = manager.getStatus(runId);
	if (!status) {
		console.error(`Error: Run ID "${runId}" not found in ~/.idu/sessions`);
		process.exit(1);
	}

	const logPath = status.logPath;
	let logOffset = 0;

	const streamLog = () => {
		if (!options.follow || !isSafeLogPath(logPath) || !existsSync(logPath)) return;
		try {
			const stat = statSync(logPath);
			if (stat.size > logOffset) {
				const fd = openSync(logPath, "r");
				const bufferSize = stat.size - logOffset;
				const buffer = Buffer.alloc(bufferSize);
				readSync(fd, buffer, 0, bufferSize, logOffset);
				closeSync(fd);
				logOffset = stat.size;
				process.stdout.write(buffer);
			}
		} catch {
			// best effort
		}
	};

	streamLog();

	const start = Date.now();
	while (Date.now() - start < options.timeoutMs) {
		status = manager.getStatus(runId);
		if (!status) break;

		streamLog();

		if (status.status !== "running" && status.status !== "pending") {
			streamLog();
			const result = manager.getResult(runId, options.verbose);
			if (!options.follow) {
				console.log(JSON.stringify(result, null, 2));
			} else {
				console.log(`\n=== IDU RUN FINISHED: ${status.status.toUpperCase()} (code: ${status.exitCode}) ===`);
				if (status.notice) console.log(`[aviso] ${status.notice}`);
				if (status.resultSummary) {
					console.log(`Summary:\n${status.resultSummary}`);
				}
			}
			process.exit(status.status === "completed" ? 0 : 1);
		}

		await new Promise((r) => setTimeout(r, options.intervalMs));
	}

	// Double check status before declaring timeout in case process completed during final tick
	status = manager.getStatus(runId);
	if (status && status.status !== "running" && status.status !== "pending") {
		streamLog();
		const result = manager.getResult(runId, options.verbose);
		if (!options.follow) {
			console.log(JSON.stringify(result, null, 2));
		} else {
			console.log(`\n=== IDU RUN FINISHED: ${status.status.toUpperCase()} (code: ${status.exitCode}) ===`);
			if (status.notice) console.log(`[aviso] ${status.notice}`);
			if (status.resultSummary) {
				console.log(`Summary:\n${status.resultSummary}`);
			}
		}
		process.exit(status.status === "completed" ? 0 : 1);
	}

	console.error(`\nWait timed out after ${options.timeoutMs}ms. Worker is still running in background.`);
	process.exit(124);
}

async function main(): Promise<void> {
	switch (command) {
		case "mcp": {
			runMcpServer();
			break;
		}

		case "status": {
			const targetRunId = args[1] && !args[1].startsWith("-") ? args[1] : undefined;
			if (targetRunId) {
				const status = CrossCliProcessManager.getInstance().getStatus(targetRunId);
				if (!status) {
					console.error(`Run ID "${targetRunId}" not found.`);
					process.exit(1);
				}
				console.log(JSON.stringify(status, null, 2));
				break;
			}
			const fleetIdx = args.indexOf("--fleet");
			const fleet = fleetIdx !== -1 && args[fleetIdx + 1] && !args[fleetIdx + 1].startsWith("-") ? args[fleetIdx + 1] : undefined;
			const cwdIdx = args.indexOf("--cwd");
			const projectPath = cwdIdx !== -1 && args[cwdIdx + 1] && !args[cwdIdx + 1].startsWith("-") ? args[cwdIdx + 1] : undefined;
			const caps = await CrossCliProcessManager.getInstance().getCapabilities({ fleet, projectPath });
			console.log("\n=== IDU Cross-CLI Status ===");
			console.log(`IDU Home: ${IDU_HOME}`);
			console.log(`Active Fleet: ${caps.activeFleet ?? "default"} (${caps.fleetSource ?? "default"}) | Available: ${(caps.availableFleets ?? ["default"]).join(", ")}`);
			console.log("One Orchestrator Rule: ACTIVE (always on, not configurable — see SECURITY.md)");
			console.log("\nDetected CLIs:");
			for (const cli of caps.installedClis) {
				console.log(`  - ${cli.name.padEnd(10)} [${cli.available ? "OK" : "NOT FOUND"}]: ${cli.command}`);
			}
			console.log("\nProfiles:");
			for (const [name, prof] of Object.entries(caps.profiles)) {
				const provider = prof.provider ? ` Provider: ${prof.provider}` : "";
				console.log(`  - ${name.padEnd(15)} -> Harness: ${prof.harness.padEnd(10)}${provider} Model: ${prof.model || "default"}`);
			}
			const effective = resolveEffectiveFleet({ fleet, workingDir: projectPath });
			const missingWarning = missingDefaultProfilesWarning(missingDefaultProfiles(effective.config), effective.filePath);
			if (missingWarning) console.log(`\n${missingWarning}`);
			console.log("============================\n");
			break;
		}

		case "deliver": {
			if (args.includes("--pending")) {
				const pending = readPendingDeliveries(defaultDeliveryDeps().pendingPath);
				if (args.includes("--json")) console.log(JSON.stringify(pending.map(({ path: _path, key: _key, ...rest }) => rest), null, 2));
				else console.log(pending.length ? pending.map((p) => `${p.queuedAt}  ${p.name}  ${p.reason}`).join("\n") : "No pending deliveries.");
				break;
			}
			if (args.includes("--retry")) {
				const results = await retryPendingDeliveries();
				console.log(args.includes("--json") ? JSON.stringify(results, null, 2) : results.length ? results.map(formatDelivery).join("\n") : "No pending deliveries.");
				if (results.some((r) => r.status === "failed")) process.exit(1);
				break;
			}
			const target = args[1];
			const toIdx = args.indexOf("--to");
			const destination = toIdx === -1 ? "idupi" : args[toIdx + 1];
			if (!target || target.startsWith("--") || destination !== "idupi") {
				console.error("Usage: idu-pi deliver <path> [--to idupi] [--name <name>] [--json] | idu-pi deliver --pending | idu-pi deliver --retry");
				process.exit(1);
			}
			const nameIdx = args.indexOf("--name");
			const result = await deliverToIdupi(target, defaultDeliveryDeps(), {
				name: nameIdx === -1 ? undefined : args[nameIdx + 1],
				projectRoot: process.cwd(),
				force: true,
			});
			console.log(args.includes("--json") ? JSON.stringify(result, null, 2) : formatDelivery(result));
			if (result.status === "failed") process.exit(1);
			break;
		}

		case "doctor": {
			const ackIdx = args.indexOf("--ack");
			if (ackIdx !== -1) {
				const tool = args[ackIdx + 1];
				if (!tool || !["idu-pi", "gentle-ai", "engram", "gentle-pi"].includes(tool)) {
					console.error("Usage: idu-pi doctor --ack <idu-pi|gentle-ai|engram|gentle-pi>");
					process.exit(1);
				}
				const cleared = ackPendingAction(defaultDoctorStatePath(), tool as ToolName);
				console.log(cleared ? `Pending action for ${tool} cleared.` : `Nothing pending for ${tool}.`);
				break;
			}
			const report = await collectDoctorReport(defaultDoctorDeps(), { offline: args.includes("--offline") });
			const compatibility = args.includes("--no-compat") ? null : await runCompatibility(defaultCompatDeps());
			if (args.includes("--json")) {
				console.log(JSON.stringify({ tools: report, compatibility }, null, 2));
			} else {
				console.log(formatDoctorReport(report));
				if (compatibility) console.log(`\ncompatibility (idu-pi setup compatibility --check):\n${formatCompatibility(compatibility)}`);
			}
			break;
		}

		case "updates": {
			const checkIdx = args.indexOf("--check");
			if (checkIdx !== -1) {
				const asked = args.slice(checkIdx + 1).filter((arg) => !arg.startsWith("--"));
				const unknown = asked.filter((name) => !localCheckSupported(name));
				if (unknown.length) {
					console.error(`No local check for ${unknown.join(", ")}. Usage: idu-pi updates --check [${LOCAL_CHECK_CLIS.join("|")} ...] [--json]`);
					process.exit(1);
				}
				const reports = [];
				for (const name of asked.length ? asked : LOCAL_CHECK_CLIS.filter((cli) => findOnPath(cli) !== null)) {
					const report = await checkCliCapabilities(name);
					saveCapabilityReport(report);
					reports.push(report);
					if (!args.includes("--json")) console.log(formatCapabilityReport(report));
				}
				if (args.includes("--json")) console.log(JSON.stringify({ reports }, null, 2));
				if (reports.some((report) => failedChecks(report).length > 0)) process.exitCode = 1;
				break;
			}
			const inventoryDeps = defaultInventoryDeps();
			const items = await collectInventory(inventoryDeps, { offline: args.includes("--offline") });
			if (args.includes("--lessons")) {
				const lessons = readLessons();
				if (args.includes("--json")) console.log(JSON.stringify({ lessons }, null, 2));
				else console.log(lessons.length ? lessons.map(formatPreview).join("\n\n") :"No update previews recorded yet (idu-pi updates --preview <id>).");
				break;
			}
			const previewIdx = args.indexOf("--preview");
			if (previewIdx !== -1) {
				const wanted = args[previewIdx + 1];
				const target = items.find((i) => i.id === wanted) ?? items.find((i) => i.name === wanted) ?? items.find((i) => i.id.endsWith(`:${wanted}`));
				if (!wanted || !target) {
					console.error(`Usage: idu-pi updates --preview <id|name> [--json]; ${wanted ? `no tracked item '${wanted}'` : "missing id"} (see idu-pi updates --all --json)`);
					process.exit(1);
				}
				const preview = await previewUpdate(
					target,
					defaultPreviewDeps(inventoryDeps, (command, cmdArgs, cwd) => runCommand(findOnPath(command) ?? command, cmdArgs, { cwd })),
				);
				console.log(args.includes("--json") ? JSON.stringify({ preview }, null, 2) : formatPreview(preview));
				break;
			}
			const notesIdx = args.indexOf("--notes");
			if (notesIdx !== -1) {
				const wanted = args[notesIdx + 1];
				const target = items.find((i) => i.id === wanted) ?? items.find((i) => i.name === wanted) ?? items.find((i) => i.id.endsWith(`:${wanted}`));
				if (!wanted || !target) {
					console.error(`Usage: idu-pi updates --notes <id|name> [--json]; ${wanted ? `no tracked item '${wanted}'` : "missing id"} (see idu-pi updates --all --json)`);
					process.exit(1);
				}
				const notes = await readReleaseNotes(target, inventoryDeps);
				if (args.includes("--json")) console.log(JSON.stringify({ item: target, notes }, null, 2));
				else console.log(notes.text || `No release notes could be read for ${target.name}${notes.url ? `; see ${notes.url}` : ""}.`);
				break;
			}
			const all = args.includes("--all");
			if (args.includes("--json")) {
				const shown = all ? items : items.filter((i) => i.updateAvailable === true || i.status === "broken" || i.capability?.state === "not-operational");
				console.log(JSON.stringify({ items: shown, tracked: items.length }, null, 2));
			} else {
				console.log(formatInventory(items, { all }));
			}
			break;
		}

		case "update": {
			const byFlag: Record<string, UpdateTarget> = { "--idupi": "idu-pi", "--gentle-ai": "gentle-ai", "--engram": "engram" };
			const targets = args.includes("--all") ? UPDATE_TARGETS : UPDATE_TARGETS.filter((t) => Object.entries(byFlag).some(([flag, v]) => v === t && args.includes(flag)));
			if (targets.length === 0) {
				console.error("Usage: idu-pi update <--all | --idupi | --gentle-ai | --engram ...> [--dry-run] [--json]");
				process.exit(1);
			}
			const steps = await runUpdate(targets, defaultDoctorDeps(), { dryRun: args.includes("--dry-run") });
			const compatibility = args.includes("--dry-run") ? null : await runCompatibility(defaultCompatDeps());
			if (args.includes("--json")) {
				console.log(JSON.stringify({ steps, compatibility }, null, 2));
			} else {
				console.log(formatUpdateSteps(steps));
				if (compatibility) console.log(`\ncompatibility (read-only check):\n${formatCompatibility(compatibility)}`);
			}
			if (steps.some((s) => s.status === "failed")) process.exit(1);
			break;
		}

		case "changelog": {
			const root = packageRoot();
			const sinceIdx = args.indexOf("--since");
			const since = sinceIdx !== -1 ? args[sinceIdx + 1] : undefined;
			const limitIdx = args.indexOf("--limit");
			const limit = limitIdx !== -1 ? Number(args[limitIdx + 1]) : undefined;
			if ((sinceIdx !== -1 && (!since || since.startsWith("-"))) || (limit !== undefined && !(Number.isInteger(limit) && limit > 0))) {
				console.error("Usage: idu-pi changelog [--since <ref>] [--limit <n>] [--json]");
				process.exit(1);
			}
			if (!root) {
				console.error("changelog: no encontré el package.json de idu-pi.");
				process.exit(1);
			}
			try {
				const log = readChangelog({ repoDir: root, since, limit });
				if (args.includes("--json")) {
					console.log(JSON.stringify(log, null, 2));
				} else {
					console.log(`Cambios ${log.since ? `desde ${log.since}` : "recientes (no hay tags v*)"}: ${log.entries.length}`);
					for (const e of log.entries) console.log(`  ${e.hash}  ${e.date}  ${e.subject}`);
				}
			} catch (err) {
				console.error(err instanceof Error ? err.message : String(err));
				process.exit(1);
			}
			break;
		}

		case "result": {
			const targetRunId = args[1];
			if (!targetRunId || targetRunId.startsWith("-")) {
				console.error("Error: runId is required. Usage: idu-pi result <runId> [--verbose]");
				process.exit(1);
			}
			const verbose = args.includes("--verbose");
			const result = CrossCliProcessManager.getInstance().getResult(targetRunId, verbose);
			if (!result) {
				console.error(`Run ID "${targetRunId}" not found.`);
				process.exit(1);
			}
			console.log(JSON.stringify(result, null, 2));
			break;
		}

		case "wait": {
			const runId = args[1];
			if (!runId || runId.startsWith("-")) {
				console.error("Error: runId is required. Usage: idu-pi wait <runId> [--timeout <ms>] [--follow] [--verbose]");
				process.exit(1);
			}

			let timeoutIndex = args.indexOf("--timeout");
			if (timeoutIndex === -1) timeoutIndex = args.indexOf("--timeout-ms");
			const parsedTimeout = timeoutIndex !== -1 ? parseInt(args[timeoutIndex + 1], 10) : NaN;
			const timeoutMs = (!isNaN(parsedTimeout) && parsedTimeout > 0) ? parsedTimeout : 540_000;
			const follow = args.includes("--follow") || args.includes("-f");
			const verbose = args.includes("--verbose");

			let intervalIndex = args.indexOf("--interval");
			const parsedInterval = intervalIndex !== -1 ? parseInt(args[intervalIndex + 1], 10) : NaN;
			const intervalMs = (!isNaN(parsedInterval) && parsedInterval > 0) ? parsedInterval : 1000;

			await waitRunCommand(runId, { timeoutMs, follow, verbose, intervalMs });
			break;
		}

		case "failures": {
			const { mineFailureWarrants, formatFailureWarrantsMarkdown } = await import("./failure-miner.js");
			const daysIdx = args.indexOf("--days");
			const days = daysIdx !== -1 ? Number.parseInt(args[daysIdx + 1] ?? "", 10) : undefined;
			const minIdx = args.indexOf("--min-count");
			const minCount = minIdx !== -1 ? Number.parseInt(args[minIdx + 1] ?? "", 10) : undefined;
			const report = mineFailureWarrants({
				days: Number.isFinite(days) && days! > 0 ? days : undefined,
				minCount: Number.isFinite(minCount) && minCount! > 0 ? minCount : undefined,
			});
			if (args.includes("--json")) {
				console.log(JSON.stringify(report, null, 2));
			} else {
				console.log(formatFailureWarrantsMarkdown(report));
			}
			break;
		}

		case "corpus": {
			const sub = args[1];
			if (sub === "capture") {
				const runId = args[2];
				if (!runId || runId.startsWith("-")) {
					console.error("Usage: idu-pi corpus capture <runId> [--name <case>] [--out <dir>]");
					process.exit(1);
				}
				const nameIdx = args.indexOf("--name");
				const caseName = nameIdx !== -1 ? args[nameIdx + 1] : undefined;
				const outIdx = args.indexOf("--out");
				const fixturesDir = outIdx !== -1 ? args[outIdx + 1] : undefined;
				const { captureRunToConformanceFixture } = await import("./corpus.js");
				const res = captureRunToConformanceFixture({ runId, caseName, fixturesDir });
				console.log(JSON.stringify(res, null, 2));
			} else {
				console.error("Usage: idu-pi corpus capture <runId> [--name <case>] [--out <dir>]");
				process.exit(1);
			}
			break;
		}

		case "remediations": {
			const sub = args[1] || "status";
			if (sub === "status") {
				const { loadRemediations, computeActiveRuleSetHash, isNoRulesActive } = await import("./remediations.js");
				const { doc, corruptRecovered } = loadRemediations();
				console.log(
					JSON.stringify(
						{
							noRulesActive: isNoRulesActive(),
							activeRuleSetHash: isNoRulesActive() ? null : computeActiveRuleSetHash(doc),
							corruptRecovered,
							...doc,
						},
						null,
						2,
					),
				);
			} else if (sub === "check-rollback") {
				const { evaluatePromotionRegressions } = await import("./optimizer/rollback.js");
				const evaluations = evaluatePromotionRegressions();
				console.log(JSON.stringify(evaluations, null, 2));
			} else if (sub === "rollback") {
				const cooldownKey = args[2];
				if (!cooldownKey || cooldownKey.startsWith("-")) {
					console.error("Usage: idu-pi remediations rollback <fleet::profile>");
					process.exit(1);
				}
				const { executeVerifiedRollback } = await import("./optimizer/rollback.js");
				const res = executeVerifiedRollback({ cooldownKey });
				console.log(JSON.stringify(res, null, 2));
				if (!res.ok) process.exit(1);
			} else {
				console.error("Usage: idu-pi remediations [status | check-rollback | rollback <fleet::profile>]");
				process.exit(1);
			}
			break;
		}

		case "project-immunity": {
			const { collectProjectTelemetry, formatProjectTelemetryMarkdown } = await import("./project-telemetry.js");
			const cwdIdx = args.indexOf("--cwd");
			const projectPath = cwdIdx !== -1 && args[cwdIdx + 1] ? args[cwdIdx + 1] : process.cwd();
			const daysIdx = args.indexOf("--days");
			const days = daysIdx !== -1 ? Number.parseInt(args[daysIdx + 1] ?? "", 10) : undefined;
			const writeSnapshot = args.includes("--write");
			const report = collectProjectTelemetry({
				projectPath,
				days: Number.isFinite(days) && days! > 0 ? days : undefined,
				writeSnapshot,
			});
			if (args.includes("--json")) {
				console.log(JSON.stringify(report, null, 2));
			} else {
				console.log(formatProjectTelemetryMarkdown(report));
			}
			break;
		}

		case "capabilities": {
			const fleetIdx = args.indexOf("--fleet");
			const fleet = fleetIdx !== -1 && args[fleetIdx + 1] && !args[fleetIdx + 1].startsWith("-") ? args[fleetIdx + 1] : undefined;
			const cwdIdx = args.indexOf("--cwd");
			const projectPath = cwdIdx !== -1 && args[cwdIdx + 1] && !args[cwdIdx + 1].startsWith("-") ? args[cwdIdx + 1] : undefined;
			const caps = await CrossCliProcessManager.getInstance().getCapabilities({ fleet, projectPath });
			console.log(JSON.stringify(caps, null, 2));
			break;
		}

		case "quota": {
			// Cached by default: two of the sources run a model, and a cold read
			// takes about eleven seconds. `--fresh` is the explicit "spend it now".
			const { readQuotaSnapshots, formatQuota } = await import("./quota.js");
			const snapshots = await readQuotaSnapshots({ fresh: args.includes("--fresh") });
			console.log(formatQuota(snapshots));
			break;
		}

		case "tui":
		case "agents": {
			const { runAgentsTui } = await import("./tui.js");
			const fleetIdx = args.indexOf("--fleet");
			const fleet = fleetIdx !== -1 && args[fleetIdx + 1] && !args[fleetIdx + 1].startsWith("-") ? args[fleetIdx + 1] : undefined;
			const cwdIdx = args.indexOf("--cwd");
			const workingDir = cwdIdx !== -1 && args[cwdIdx + 1] && !args[cwdIdx + 1].startsWith("-") ? args[cwdIdx + 1] : undefined;
			await runAgentsTui({
				plain: args.includes("--plain"),
				json: args.includes("--json"),
				fleet,
				workingDir,
			});
			break;
		}

		case "fleet": {
			const { runFleetCli } = await import("./fleet-cli.js");
			await runFleetCli(args.slice(1));
			break;
		}

		case "optimize": {
			const { runOptimizeCli } = await import("./optimizer/index.js");
			await runOptimizeCli(args.slice(1));
			break;
		}

		case "machine": {
			const { runMachineCli } = await import("./ecosystem/cli.js");
			await runMachineCli(args.slice(1));
			break;
		}

		case "security-scan": {
			const { runSecurityScan, formatSecurityScanPrompt } = await import("./security-scan.js");
			const cwdIdx = args.indexOf("--cwd");
			const workingDirIdx = args.indexOf("--working-dir");
			const dirIdx = cwdIdx !== -1 ? cwdIdx : workingDirIdx;
			const cwd =
				dirIdx !== -1 && args[dirIdx + 1] && !args[dirIdx + 1].startsWith("-")
					? args[dirIdx + 1]
					: process.cwd();
			const targetIdx = args.indexOf("--target");
			const target =
				targetIdx !== -1 && args[targetIdx + 1] && !args[targetIdx + 1].startsWith("-")
					? args[targetIdx + 1]
					: undefined;
			const baseIdx = args.indexOf("--base");
			const baseRef =
				baseIdx !== -1 && args[baseIdx + 1] && !args[baseIdx + 1].startsWith("-")
					? args[baseIdx + 1]
					: undefined;
			const formatIdx = args.indexOf("--format");
			const formatRaw = formatIdx !== -1 ? args[formatIdx + 1] : undefined;
			const format = args.includes("--json")
				? "json"
				: formatRaw === "json" || formatRaw === "prompt"
					? formatRaw
					: "prompt";
			const mode = args.includes("--full") ? "full" : "diff";
			const externalTools = !args.includes("--no-external");
			const includeTests = args.includes("--include-tests");
			const failOnHigh = args.includes("--fail-on-high");

			const report = runSecurityScan({
				cwd,
				mode,
				baseRef,
				target,
				externalTools,
				includeTests,
			});

			if (format === "json") {
				console.log(JSON.stringify(report, null, 2));
			} else {
				console.log(formatSecurityScanPrompt(report));
			}

			if (failOnHigh && report.summary.high > 0) {
				process.exit(2);
			}
			break;
		}

		case "preflight": {
			let workingDirIndex = args.indexOf("--working-dir");
			if (workingDirIndex === -1) workingDirIndex = args.indexOf("--cwd");
			const workingDir =
				workingDirIndex !== -1 && args[workingDirIndex + 1] ? args[workingDirIndex + 1] : undefined;

			const expectedIndex = args.indexOf("--expected-files");
			const expectedFiles =
				expectedIndex !== -1 && args[expectedIndex + 1]
					? args[expectedIndex + 1]
							.split(",")
							.map((s) => s.trim())
							.filter(Boolean)
					: [];

			// Flags must be stripped from the request text. Previously --cwd was
			// swallowed into the request string and the audit silently ran against
			// process.cwd() while reporting the foreign path as if it were honored.
			const flagsToFilter = new Set([
				workingDirIndex,
				workingDirIndex !== -1 ? workingDirIndex + 1 : -1,
				expectedIndex,
				expectedIndex !== -1 ? expectedIndex + 1 : -1,
			]);

			const request =
				args
					.slice(1)
					.filter((_, i) => !flagsToFilter.has(i + 1))
					.join(" ") || "General check";

			const result = runPreflight({ request, expectedFiles, cwd: workingDir });
			console.log(JSON.stringify(result, null, 2));
			break;
		}

		case "sessions": {
			const sessions = CrossCliProcessManager.getInstance().listSessions();
			console.log("\n=== IDU Sessions Tree ===");
			if (sessions.length === 0) {
				console.log("No active or resumed sessions tracked.");
			} else {
				for (const s of sessions) {
					const parentStr = s.parentSessionId ? ` (parent: ${s.parentSessionId})` : " (root)";
					console.log(`- Session: ${s.sessionId}${parentStr}`);
					console.log(`  Profile: ${s.profile} [${s.harness}] | Turns: ${s.turnCount} | Last Active: ${s.lastActiveAt}`);
					console.log(`  Dir: ${s.workingDir}`);
				}
			}
			console.log("=========================\n");
			break;
		}

		case "delegate": {
			if (args.includes("--help") || args.includes("-h")) {
				console.log(
					[
						"Uso: idu-pi delegate <task> [opciones]",
						"",
						"Opciones:",
						"  --profile <p>         Rol (explore, audit, work...) o slot exacto (audit-2). Default: explore-1",
						"  --fleet <name>        Flota nombrada (omitir para auto-tier)",
						"  --working-dir <dir>   Carpeta de trabajo del worker (alias: --cwd)",
						"  --timeout <ms>        Timeout en milisegundos (alias: --timeout-ms)",
						"  --session <id>        Reanudar sesion existente (--fork para ramificar, --force entre CLIs)",
						"  --parent <id>         ID de sesion padre",
						"  --stock               Lanzar worker en capsula stock (0 MCPs/skills globales; fail-closed)",
						"  --mcp <a,b>           Activar capsula stock e inyectar solo los MCPs nombrados (nunca idu-pi)",
						"  --engram-write        Permitir escritura en Engram (default: solo lectura)",
						"  --repo <url|.>        Ejecutar en laboratorio Docker aislado (--tools a,b para paquetes Debian)",
						"  --verbose             Incluir salida cruda",
					].join("\n"),
				);
				break;
			}
			const profileIndex = args.indexOf("--profile");
			const profileExplicit = profileIndex !== -1;
			const profile = profileExplicit ? args[profileIndex + 1] : "explore-1";
			if (!profile || profile.startsWith("--")) {
				console.error("Error: Falta el nombre después de --profile. Ejemplo: --profile audit");
				process.exit(1);
			}
			const fleetIndex = args.indexOf("--fleet");
			const fleet = fleetIndex !== -1 && args[fleetIndex + 1] ? args[fleetIndex + 1] : undefined;
			const sessionIndex = args.indexOf("--session");
			const sessionId = sessionIndex !== -1 ? args[sessionIndex + 1] : undefined;
			const parentIndex = args.indexOf("--parent");
			const parentSessionId = parentIndex !== -1 ? args[parentIndex + 1] : undefined;
			const fork = args.includes("--fork");
			const verbose = args.includes("--verbose");
			// --force allows resuming a session under a different harness.
			// Off by default: a cross-harness resume drops the native session.
			const force = args.includes("--force");
			const allowEngramWrite = args.includes("--engram-write");
			const stockFlag = args.includes("--stock");
			const mcpIndex = args.indexOf("--mcp");
			if (mcpIndex !== -1 && (!args[mcpIndex + 1] || args[mcpIndex + 1].startsWith("--"))) {
				console.error("Error: Falta la lista de MCPs después de --mcp. Ejemplo: --mcp codegraph");
				process.exit(1);
			}
			const allowedMcps =
				mcpIndex !== -1
					? args[mcpIndex + 1]
							.split(",")
							.map((s) => s.trim())
							.filter(Boolean)
					: undefined;
			const stock = stockFlag || Boolean(allowedMcps && allowedMcps.length > 0);

			let workingDirIndex = args.indexOf("--working-dir");
			if (workingDirIndex === -1) workingDirIndex = args.indexOf("--cwd");
			const workingDir = workingDirIndex !== -1 ? args[workingDirIndex + 1] : undefined;

			let timeoutIndex = args.indexOf("--timeout");
			if (timeoutIndex === -1) timeoutIndex = args.indexOf("--timeout-ms");
			const timeoutMs = timeoutIndex !== -1 ? parseInt(args[timeoutIndex + 1], 10) : undefined;

			const repoIndex = args.indexOf("--repo");
			const repo = repoIndex !== -1 ? (args[repoIndex + 1] ?? "") : undefined;
			const toolsIndex = args.indexOf("--tools");
			const tools = toolsIndex !== -1 ? (args[toolsIndex + 1] ?? "") : undefined;

			const flagsToFilter = new Set([
				repoIndex, repoIndex !== -1 ? repoIndex + 1 : -1,
				toolsIndex, toolsIndex !== -1 ? toolsIndex + 1 : -1,
				profileIndex, profileIndex !== -1 ? profileIndex + 1 : -1,
				fleetIndex, fleetIndex !== -1 ? fleetIndex + 1 : -1,
				sessionIndex, sessionIndex !== -1 ? sessionIndex + 1 : -1,
				parentIndex, parentIndex !== -1 ? parentIndex + 1 : -1,
				workingDirIndex, workingDirIndex !== -1 ? workingDirIndex + 1 : -1,
				timeoutIndex, timeoutIndex !== -1 ? timeoutIndex + 1 : -1,
				mcpIndex, mcpIndex !== -1 ? mcpIndex + 1 : -1,
				args.indexOf("--fork"),
				args.indexOf("--verbose"),
				args.indexOf("--force"),
				args.indexOf("--engram-write"),
				args.indexOf("--stock"),
			]);

			const taskArgs = args.slice(1).filter((_, i) => !flagsToFilter.has(i + 1));
			const task = taskArgs.join(" ") || "Status probe";

			console.log(`Delegating task to profile: ${profile}${fleet ? ` [fleet: ${fleet}]` : ""}${stock ? ` [stock${allowedMcps?.length ? ` +mcp:${allowedMcps.join(",")}` : ""}]` : ""}${sessionId ? ` (session: ${sessionId})` : ""}${workingDir ? ` in ${workingDir}` : ""}...`);
			const result = await CrossCliProcessManager.getInstance().delegate({
				task,
				profile,
				fleet,
				profileExplicit,
				force,
				parentOrchestrator: "cli",
				sessionId,
				parentSessionId,
				fork,
				workingDir,
				timeoutMs,
				verbose,
				allowEngramWrite,
				...(stock ? { stock } : {}),
				...(allowedMcps ? { allowedMcps } : {}),
				...(repo !== undefined ? { repo } : {}),
				...(tools !== undefined ? { tools } : {}),
			});
			console.log(JSON.stringify(result, null, 2));
			break;
		}

		case "advise": {
			if (args.includes("--help") || args.includes("-h")) {
				console.log(
					[
						"Uso: idu-pi advise [--input <file.json> | --scenario <id>] [opciones]",
						"",
						"Evaluador determinista opt-in de 4 rutas (R0/R1/R2/R3). Cero llamadas a LLM, sin cambios de flota.",
						"",
						"Opciones:",
						"  --input <file.json>   Payload JSON { task, candidates, accounts, policy? }",
						"  --scenario <id>       Evaluar un escenario integrado (ej. EXP-T02-contracts-4mod, SYN-01-lookup-r0-direct-tool)",
						"  --budget-usd <n>      Tope duro de gasto monetario metrado (USD)",
						"  --reserve-5h <n>      Reserva minima de cuota 5h en pp (default: 20)",
						"  --reserve-week <n>    Reserva minima de cuota semanal en pp (default: 25)",
						"  --min-quality <0..1>  Umbral minimo de calidad verificada (default: 0.6)",
						"  --fail-closed-quota   Bloquear cuentas de suscripcion con cuota desconocida",
						"  --json                Salida estructurada JSON",
					].join("\n"),
				);
				break;
			}
			const { evaluateRouting } = await import("./routing-advisor.js");
			const {
				buildExperimentalReplayScenarios,
				buildSyntheticFixtureScenarios,
				loadAdviseInputFile,
			} = await import("./offline-replay.js");

			const getFlag = (name: string): string | undefined => {
				const idx = args.indexOf(name);
				return idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith("--") ? args[idx + 1] : undefined;
			};
			const parseNum = (name: string): number | undefined => {
				const raw = getFlag(name);
				if (raw === undefined) return undefined;
				const n = Number(raw);
				if (!Number.isFinite(n)) {
					console.error(`Error: ${name} requiere un numero valido (recibido: ${raw}).`);
					process.exit(1);
				}
				return n;
			};

			const inputPath = getFlag("--input");
			const scenarioId = getFlag("--scenario");
			const budgetUsd = parseNum("--budget-usd");
			const reserve5h = parseNum("--reserve-5h");
			const reserveWeek = parseNum("--reserve-week");
			const minQuality = parseNum("--min-quality");
			const failClosedQuota = args.includes("--fail-closed-quota");
			const asJson = args.includes("--json");

			const policyOverrides: Record<string, unknown> = {};
			if (budgetUsd !== undefined) policyOverrides.maxMeteredSpendUsd = budgetUsd;
			if (reserve5h !== undefined) policyOverrides.defaultReserve5hPct = reserve5h;
			if (reserveWeek !== undefined) policyOverrides.defaultReserveWeeklyPct = reserveWeek;
			if (minQuality !== undefined) policyOverrides.minQualityBar = minQuality;
			if (failClosedQuota) policyOverrides.failClosedOnUnknownQuota = true;

			let rec;
			if (inputPath) {
				const loaded = loadAdviseInputFile(inputPath);
				rec = evaluateRouting({
					task: loaded.task,
					candidates: loaded.candidates,
					accounts: loaded.accounts,
					policy: { ...(loaded.policy ?? {}), ...policyOverrides },
				});
			} else {
				const allScenarios = [
					...buildExperimentalReplayScenarios(),
					...buildSyntheticFixtureScenarios(),
				];
				const targetId = scenarioId ?? allScenarios[0].scenarioId;
				const sc = allScenarios.find((s) => s.scenarioId === targetId);
				if (!sc) {
					console.error(
						`Error: Escenario "${targetId}" no encontrado. Disponibles: ${allScenarios.map((s) => s.scenarioId).join(", ")}`,
					);
					process.exit(1);
				}
				rec = evaluateRouting({
					task: sc.task,
					candidates: sc.candidates,
					accounts: sc.accounts,
					policy: policyOverrides,
				});
			}

			if (asJson) {
				console.log(JSON.stringify(rec, null, 2));
			} else {
				console.log(`Task: ${rec.taskId} (${rec.policyVersion})`);
				console.log(`Route: ${rec.recommendedRoute} [${rec.recommendedMechanism}]`);
				console.log(`Selected: ${rec.selectedCandidateId ?? "none (abstain)"}`);
				console.log(`Rationale: ${rec.rationale}`);
				if (rec.warnings.length > 0) {
					console.log(`Warnings:\n${rec.warnings.map((w) => `  - ${w}`).join("\n")}`);
				}
				console.log(
					`Decisions: delegateVsDirect=${rec.decisions.delegateVsDirect.choice} target=${rec.decisions.target.candidateId ?? "none"} audit=${rec.decisions.audit.recommended ? "worth considering" : "not indicated"} (advice only) abstain=${rec.decisions.abstain.mustAbstain}`,
				);
				console.log("Alternatives:");
				for (const alt of rec.alternatives) {
					const status = alt.eligible
						? `eligible score=${alt.score ?? "N/D"}`
						: `DENIED (${alt.violations.map((v) => v.code).join(", ")})`;
					console.log(
						`  - ${alt.candidateId} [${alt.routeClass}/${alt.mechanism}]: ${status} | metered=${alt.effectiveMeteredCostUsd ?? "N/D"} apiEq=${alt.effectiveApiEquivalentUsd ?? "N/D"} n=${alt.qualityStats.sampleSize} (${alt.qualityStats.confidenceGrade})`,
					);
				}
			}
			break;
		}

		case "replay": {
			if (args.includes("--help") || args.includes("-h")) {
				console.log(
					[
						"Uso: idu-pi replay [opciones]",
						"",
						"Replay offline reproducible (T01/T02/T02b separados de fixtures sinteticos; local no forma parte de all). Cero llamadas a LLM.",
						"",
						"Opciones:",
						"  --dataset <all|experimental|synthetic|local>  Subconjunto a evaluar (default: all; local lee en solo lectura el log PODA)",
						"  --experience <file.jsonl>               Registros externos de experiencia para analisis sustractivo",
						"  --budget-usd <n>                        Tope duro de gasto monetario metrado (USD)",
						"  --reserve-5h <n>                        Reserva minima de cuota 5h en pp (default: 20)",
						"  --reserve-week <n>                      Reserva minima de cuota semanal en pp (default: 25)",
						"  --min-quality <0..1>                    Umbral minimo de calidad verificada (default: 0.6)",
						"  --fail-closed-quota                     Bloquear cuentas de suscripcion con cuota desconocida",
						"  --json                                  Salida estructurada JSON",
					].join("\n"),
				);
				break;
			}
			const { formatReplayReportMarkdown, runOfflineReplay } = await import("./offline-replay.js");

			const getFlag = (name: string): string | undefined => {
				const idx = args.indexOf(name);
				return idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith("--") ? args[idx + 1] : undefined;
			};
			const parseNum = (name: string): number | undefined => {
				const raw = getFlag(name);
				if (raw === undefined) return undefined;
				const n = Number(raw);
				if (!Number.isFinite(n)) {
					console.error(`Error: ${name} requiere un numero valido (recibido: ${raw}).`);
					process.exit(1);
				}
				return n;
			};

			const rawDataset = getFlag("--dataset") ?? "all";
			if (rawDataset !== "all" && rawDataset !== "experimental" && rawDataset !== "synthetic" && rawDataset !== "local") {
				console.error(`Error: --dataset debe ser all | experimental | synthetic | local (recibido: ${rawDataset}).`);
				process.exit(1);
			}
			const experiencePath = getFlag("--experience");
			const budgetUsd = parseNum("--budget-usd");
			const reserve5h = parseNum("--reserve-5h");
			const reserveWeek = parseNum("--reserve-week");
			const minQuality = parseNum("--min-quality");
			const failClosedQuota = args.includes("--fail-closed-quota");
			const asJson = args.includes("--json");

			const policyOverrides: Record<string, unknown> = {};
			if (budgetUsd !== undefined) policyOverrides.maxMeteredSpendUsd = budgetUsd;
			if (reserve5h !== undefined) policyOverrides.defaultReserve5hPct = reserve5h;
			if (reserveWeek !== undefined) policyOverrides.defaultReserveWeeklyPct = reserveWeek;
			if (minQuality !== undefined) policyOverrides.minQualityBar = minQuality;
			if (failClosedQuota) policyOverrides.failClosedOnUnknownQuota = true;

			const report = runOfflineReplay({
				dataset: rawDataset,
				policy: policyOverrides,
				externalExperiencePath: experiencePath,
			});
			console.log(asJson ? JSON.stringify(report, null, 2) : formatReplayReportMarkdown(report));
			break;
		}

		case "do": {
			if (args.includes("--help") || args.includes("-h")) {
				console.log(
					[
						"Usage: idu-pi do <discover|resolve_direct|retrieve|invoke|prepare_specialist> [options]",
						"",
						"Opt-in capability manager ($0 offline by default; control plane owns authority).",
						"Options:",
						"  --catalog <file.json>     Passive capability catalog snapshot",
						"  --query <text>            Query for discover/resolve_direct/retrieve",
						"  --capability <id>         Canonical '<provider>::<name>' for invoke/retrieve",
						"  --deterministic-only      Force L0 deterministic discovery",
						"  --json                    Print JSON result",
					].join("\n"),
				);
				break;
			}
			const { buildPassiveCatalogSnapshot, loadCatalogSnapshot } = await import("./capability-catalog.js");
			const { createDefaultControlPlaneAuthority, executeIduDo } = await import("./idu-do.js");
			const { loadTrustLedger, McpSecurityCore } = await import("./mcp-security-core.js");
			const action = (args[1] ?? "discover") as
				| "resolve_direct"
				| "invoke"
				| "retrieve"
				| "discover"
				| "prepare_specialist";
			const getOpt = (flag: string): string | undefined => {
				const idx = args.indexOf(flag);
				return idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith("-") ? args[idx + 1] : undefined;
			};
			const catalogPath = getOpt("--catalog");
			const catalog = catalogPath
				? loadCatalogSnapshot(catalogPath)
				: buildPassiveCatalogSnapshot({ providers: [], capabilities: [] });
			const securityCore = new McpSecurityCore({
				ledger: loadTrustLedger(),
				approvalAuthority: null,
			});
			const authority = createDefaultControlPlaneAuthority({
				isWorker: process.env.IDU_WORKER === "true",
			});
			const res = await executeIduDo(
				{
					action,
					taskId: getOpt("--task-id") ?? "cli-idu-do",
					query: getOpt("--query"),
					capabilityId: getOpt("--capability"),
					deterministicOnly: args.includes("--deterministic-only"),
				},
				{ authority, catalog, securityCore },
			);
			console.log(JSON.stringify(res, null, 2));
			if (!res.ok) process.exitCode = 1;
			break;
		}

		case "security": {
			const {
				getSecurityLedgerPath,
				loadTrustLedger,
				McpSecurityCore,
				saveTrustLedger,
			} = await import("./mcp-security-core.js");
			const sub = args[1] ?? "status";
			if (sub === "--help" || sub === "-h") {
				console.log(
					[
						"Usage: idu-pi security <status|quarantine|approve> [args]",
						"",
						"  status                              Inspect capability trust ledger",
						"  quarantine <capabilityId> [--reason] Revoke/quarantine a capability",
						"  approve <capabilityId>              Disabled in live mode until independent out-of-band authority exists",
					].join("\n"),
				);
				break;
			}
			const ledgerPath = getSecurityLedgerPath();
			const ledger = loadTrustLedger(ledgerPath);
			const core = new McpSecurityCore({ ledger, approvalAuthority: null });
			if (sub === "status") {
				console.log(JSON.stringify({ ledgerPath, liveApprovalEnabled: false, ledger }, null, 2));
				break;
			}
			if (sub === "quarantine") {
				const capId = args[2];
				if (!capId) {
					console.error("Usage: idu-pi security quarantine <capabilityId> [--reason <text>]");
					process.exitCode = 1;
					break;
				}
				const rIdx = args.indexOf("--reason");
				const reason = rIdx >= 0 && args[rIdx + 1] ? args[rIdx + 1] : "Manual CLI quarantine";
				const entry = core.quarantineCapability({
					capabilityId: capId,
					actor: process.env.IDU_WORKER === "true" ? "worker:cli" : "operator:cli",
					reason,
				});
				saveTrustLedger(core.getLedger(), ledgerPath);
				console.log(JSON.stringify({ ok: true, entry }, null, 2));
				break;
			}
			if (sub === "approve") {
				// Condition 3: live approval stays disabled until an agent-independent
				// authorization authority and out-of-band protected policy store exist.
				console.log(
					JSON.stringify(
						{
							ok: false,
							code: "APPROVAL_DISABLED_NO_INDEPENDENT_AUTH",
							reason:
								"Live security approval is disabled: neither IDU_WORKER nor interactive CLI alone provides agent-independent authorization or tamper-resistant policy storage.",
						},
						null,
						2,
					),
				);
				process.exitCode = 1;
				break;
			}
			console.error(`Unknown security subcommand "${sub}". Expected: status | quarantine | approve.`);
			process.exitCode = 1;
			break;
		}

		case "poda": {
			const { runPodaCli } = await import("./poda/cli-cockpit.js");
			const code = await runPodaCli(args.slice(1));
			if (code !== 0) process.exitCode = code;
			break;
		}

		case "bench3b": {
			if (args.includes("--help") || args.includes("-h")) {
				console.log(
					[
						"Usage: idu-pi bench3b [--regime <cold_cache|warm_cache>] [--reps <n>] [--json]",
						"",
						"Phase 3B.0 dry-run experimental laboratory ($0.00, 0 real model calls).",
						"Live Phase 3B.1 runs remain explicitly blocked until separate approval.",
					].join("\n"),
				);
				break;
			}
			const {
				buildDefaultPhase3BTaskCorpus,
				freezeExperimentalBlock,
				runLivePhase3B1,
				runPhase3B0DryRun,
			} = await import("./bench-phase3b.js");
			if (args.includes("--live")) {
				try {
					runLivePhase3B1();
				} catch (err) {
					console.error(err instanceof Error ? err.message : String(err));
					process.exitCode = 1;
				}
				break;
			}
			const getOpt = (flag: string): string | undefined => {
				const idx = args.indexOf(flag);
				return idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith("-") ? args[idx + 1] : undefined;
			};
			const regime = getOpt("--regime") === "warm_cache" ? "warm_cache" : "cold_cache";
			const reps = Number(getOpt("--reps") ?? "2") || 2;
			const tasks = buildDefaultPhase3BTaskCorpus();
			const block = freezeExperimentalBlock({
				blockId: `p3b0-${regime}`,
				harness: "codex",
				cliVersion: "frozen-dryrun",
				model: "frozen-model",
				effort: "medium",
				accountKey: "acct-pilot",
				baseCommitSha: "84cbe29",
				cacheRegime: regime,
				tasks,
			});
			const report = runPhase3B0DryRun({
				block,
				tasks,
				repetitionsPerTask: reps,
				budgetCaps: {
					maxMeteredUsd: 5.0,
					circuitBreakerFraction: 0.8,
					accountQuotaLimits: {
						"acct-pilot": {
							accountKey: "acct-pilot",
							max5hDeltaPp: 20,
							maxWeeklyDeltaPp: 15,
							reserve5hPct: 20,
							reserveWeeklyPct: 25,
						},
					},
				},
				accounts: {
					"acct-pilot": {
						accountKey: "acct-pilot",
						remaining5hPct: 90,
						remainingWeeklyPct: 85,
						capturedAt: new Date().toISOString(),
						stale: false,
					},
				},
			});
			console.log(JSON.stringify(report, null, 2));
			break;
		}

		case "lab": {
			const lab = await import("./lab.js");
			const action = args[1] ?? "status";
			if (action !== "status" && action !== "clean") {
				console.error("Uso: idu-pi lab [status | clean [--image]]");
				process.exitCode = 1;
				break;
			}
			const docker = await lab.runDocker(["version", "--format", "{{.Server.Version}}"]);
			if (docker.code !== 0) {
				console.error("Docker no está corriendo, así que no hay laboratorio. Abre Docker Desktop.");
				process.exitCode = 1;
				break;
			}
			if (action === "clean") {
				const removed = await lab.sweepDeadLabs();
				console.log(removed.length > 0 ? `Borré los restos de: ${removed.join(", ")}` : "No había restos que borrar.");
				if (args.includes("--image")) {
					await lab.removeLabImage();
					console.log("Borré la imagen del laboratorio; se prepara de nuevo en el próximo uso.");
				}
			} else {
				const ready = (await lab.runDocker(["image", "inspect", lab.LAB_IMAGE])).code === 0;
				console.log(`Imagen: ${ready ? "lista" : "se prepara en el primer uso"} (${lab.LAB_IMAGE})`);
				const labs = await lab.listLabs();
				if (labs.length === 0) console.log("Laboratorios: ninguno");
				for (const l of labs) console.log(`  ${l.runId}  ${l.active ? "en uso" : "resto de una ejecución terminada (idu-pi lab clean)"}`);
			}
			break;
		}

		case "arbitrate": {
			const { looksLikeHighRiskMitigation, normalizeThreshold } = await import("./arbitration.js");
			const stateIndex = args.indexOf("--state");
			let state = "Current workspace state and backlog triage";
			if (stateIndex !== -1 && args[stateIndex + 1]) {
				state = args[stateIndex + 1];
			}

			const thresholdIndex = args.indexOf("--threshold");
			const threshold = thresholdIndex !== -1 ? normalizeThreshold(args[thresholdIndex + 1]) : 0.85;

			const cwdIndex = args.indexOf("--cwd");
			const targetCwd = cwdIndex !== -1 && args[cwdIndex + 1] ? args[cwdIndex + 1] : process.cwd();

			const apiKeyIndex = args.indexOf("--api-key");
			if (apiKeyIndex !== -1) {
				console.error(
					"WARNING: --api-key is deprecated: the value is visible in the OS process table and shell history." +
					" Prefer TYPESAFE_API_KEY in the environment, a .env file, or ~/.idu/config.json.",
				);
			}
			const explicitApiKey = apiKeyIndex !== -1 && args[apiKeyIndex + 1] ? args[apiKeyIndex + 1] : undefined;

			const endpointIndex = args.indexOf("--endpoint");
			const explicitEndpoint = endpointIndex !== -1 && args[endpointIndex + 1] ? args[endpointIndex + 1] : undefined;

			const offline = args.includes("--offline");

			const optionsList: Array<{ id: string; description: string; isHighRiskMitigation?: boolean }> = [];

			for (let i = 1; i < args.length; i++) {
				if (args[i] === "--option" && args[i + 1]) {
					const val = args[i + 1];
					const sep = val.indexOf(":");
					if (sep !== -1) {
						optionsList.push({
							id: val.slice(0, sep).trim(),
							description: val.slice(sep + 1).trim(),
							isHighRiskMitigation: looksLikeHighRiskMitigation(val),
						});
					} else {
						optionsList.push({ id: val, description: val });
					}
					i++;
				}
			}

			if (optionsList.length === 0) {
				// Walk once, marking known flags and their values as consumed. An
				// unknown flag is skipped along with its value so a typo can never
				// inject a positional candidate into the decision (F). Any flag token
				// (single or double dash) consumes the token right after it, so a
				// repeated known flag or `-x` cannot leak its value as a candidate.
				const consumed = new Set<number>();
				for (const flagIdx of [stateIndex, thresholdIndex, cwdIndex, apiKeyIndex, endpointIndex]) {
					if (flagIdx !== -1) {
						consumed.add(flagIdx);
						consumed.add(flagIdx + 1);
					}
				}
				for (let i = 1; i < args.length; i++) {
					if (args[i].startsWith("-")) {
						consumed.add(i);
						if (args[i + 1] && !args[i + 1].startsWith("-")) {
							consumed.add(i + 1);
						}
					}
				}
				const positional = args.slice(1).filter((_, idx) => !consumed.has(idx + 1));
				for (let idx = 0; idx < positional.length; idx++) {
					const item = positional[idx];
					optionsList.push({
						id: `opt_${idx + 1}`,
						description: item,
						isHighRiskMitigation: looksLikeHighRiskMitigation(item),
					});
				}
			}

			if (optionsList.length === 0) {
				console.error('Usage: idu-pi arbitrate --option "id1:description 1" --option "id2:description 2" [--state "summary"] [--cwd <dir>] [--threshold <0..1>] [--offline]');
				process.exit(1);
			}

			const { arbitrateAndRecord } = await import("./arbitration-run.js");
			const decision = await arbitrateAndRecord({
				label: "idu-pi arbitrate",
				decidedByPrefix: "cli-arbitrate",
				stateSummary: state,
				options: optionsList,
				confidenceThreshold: threshold,
				cwd: targetCwd,
				apiKey: explicitApiKey,
				endpoint: explicitEndpoint,
				offline,
			});

			console.log(JSON.stringify(decision, null, 2));
			break;
		}

		case "video": {
			/* iduframe: el Studio siempre arriba, y render SOLO si lo piden.
			   El flujo normal es editar y ver el cambio en vivo; un MP4 es una
			   accion explicita, no el estado por defecto. `render` produce el
			   video de entrega con render_frames.mjs y corre el gate de motion;
			   `studio`/`status`/`measure` siguen usando iduframe. */
			const sub = args[1] || "studio";
			const flag = (name: string) => {
				const i = args.indexOf(`--${name}`);
				return i >= 0 ? args[i + 1] : undefined;
			};
			if (
				sub !== "studio" &&
				sub !== "render" &&
				sub !== "status" &&
				sub !== "measure" &&
				sub !== "validate" &&
				sub !== "validate-audio" &&
				sub !== "audit" &&
				sub !== "probe" &&
				sub !== "keyframes"
			) {
				console.error(
					"Uso: idu-pi video studio [--project <dir>] [--port <n>]\n" +
						"     idu-pi video probe [--project <dir>] [--json]\n" +
						"     idu-pi video keyframes [--project <dir>] [--scene <eNN>]\n" +
						"     idu-pi video status|measure [--project <dir>] [--url <url>]\n" +
						"     idu-pi video audit [--project <dir>] [--profile <perfil>] [--timeout <ms>]\n" +
						"     idu-pi video validate [--project <dir>] [--video <file>] [--debug [dir]]\n" +
						"     idu-pi video validate-audio [--project <dir>] [--guion <file>] [--transcribir] [--no-stt] [--stt-python <exe>] [--json]\n" +
						"     idu-pi video render [--project <dir>] [--out <mp4>] [--audio <file>] [--end <s>] [--no-validate]\n" +
						"                        [--width <px>] [--height <px>] [--gpu] [--angle <backend>] [--skip-style-gate] [--skip-audio-gate] [--no-deliver]",
				);
				process.exit(1);
			}
			const projectRoot = resolve(flag("project") ?? process.cwd());

			/* Probe de toolchain multi-motor (ffmpeg, ffprobe, Blender 5.3 + MCP,
			   Remotion, Manim/rough, iduframe, Playwright). */
			if (sub === "probe") {
				const report = probeVideoToolchain(projectRoot);
				if (args.includes("--json")) {
					console.log(JSON.stringify(report, null, 2));
				} else {
					console.log(formatToolchainProbe(report));
				}
				process.exit(0);
			}

			/* Captura determinista de keyframes para motores no-HyperFrames. */
			if (sub === "keyframes") {
				const resolved = resolveVideoEngine(projectRoot, resolveVideoLanes());
				if (!resolved.engine) {
					console.error(`video keyframes: ${resolved.error ?? "engine inválido"}`);
					process.exit(1);
				}
				process.exit(captureEngineKeyframes(resolved.engine, projectRoot, flag("scene")));
			}

			/* Auditoría artística independiente: un worker de otro harness mira
			   los keyframes y deja su veredicto en audit/visual-qa.json. Gasta
			   una llamada de modelo, por eso es un comando y no un efecto de
			   `render`. */
			if (sub === "audit") {
				process.exit(await runVideoAudit(projectRoot, flag("profile"), flag("timeout")));
			}

			/* Gate de voz y audio: verifica duraciones, solapes, clicks, colas de
			   alucinación, transcripción Whisper contra guion.md y música. */
			if (sub === "validate-audio") {
				process.exit(
					runAudioValidator(projectRoot, {
						guion: flag("guion"),
						transcribir: args.includes("--transcribir"),
						requireStt: args.includes("--require-stt"),
						noStt: args.includes("--no-stt"),
						sttPython: flag("stt-python"),
						noQa: args.includes("--no-qa"),
						json: args.includes("--json"),
					}),
				);
			}

			/* Gate de motion: valida un MP4 ya renderizado. No renderiza nada;
			   devuelve el veredicto para que el pipeline no publique un video que
			   parpadea o termina fuera del keyframe aprobado. */
			if (sub === "validate") {
				const debugIndex = args.indexOf("--debug");
				const debugValue = debugIndex >= 0 ? args[debugIndex + 1] : undefined;
				const debug =
					debugIndex >= 0
						? debugValue && !debugValue.startsWith("--")
							? debugValue
							: ""
						: undefined;
				process.exit(runMotionValidator(projectRoot, flag("video"), debug));
			}

			/* Render de entrega: enruta al motor declarado (hyperframes, blender,
			   remotion, manim) despues de validar los gates de estilo, auditoria y audio. */
			if (sub === "render") {
				const lanes = resolveVideoLanes();
				const resolved = resolveVideoEngine(projectRoot, lanes);
				if (!resolved.engine) {
					console.error(`style gate: ${resolved.error ?? "engine inválido"}`);
					process.exit(1);
				}
				const engine = resolved.engine;
				const renderer = engine === "hyperframes" ? resolveFrameRenderer() : null;
				if (engine === "hyperframes" && !renderer) {
					console.error(
						"No encontré skills-bundle/video-production/render_frames.mjs en el paquete.",
					);
					process.exit(1);
				}
				const duration = readCompositionDuration(projectRoot);
				const endFlag = flag("end");
				const end = endFlag !== undefined ? Number(endFlag) : duration;
				if (end === null || !Number.isFinite(end) || end <= 0) {
					console.error("No pude determinar la duración. Pasá --end <segundos>.");
					process.exit(1);
				}
				/* Un render completo es una entrega: exige intent y lane válidos,
				   contrato de dirección artística, e00 aprobado y el veredicto
				   de un auditor que no sea el autor. Un render parcial es
				   revisión y puede correr antes de la aprobación. */
				if (endFlag === undefined) {
					const skipGates = args.includes("--skip-style-gate");
					const gate = checkStyleGate(projectRoot, skipGates);
					if (gate !== 0) process.exit(gate);
					if (!skipGates) {
						const audit = checkAuditGate(projectRoot);
						if (audit !== 0) process.exit(audit);
					}
					const audioGate = checkAudioGate(projectRoot, args.includes("--skip-audio-gate"));
					if (audioGate !== 0) process.exit(audioGate);
				}
				const outFlag = flag("out");
				const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
				const out = outFlag
					? resolve(projectRoot, outFlag)
					: join(projectRoot, "renders", `${basename(projectRoot)}_${stamp}.mp4`);
				mkdirSync(dirname(out), { recursive: true });
				const audioFlag = flag("audio");
				const audio = audioFlag ? resolve(projectRoot, audioFlag) : findApprovedAudio(projectRoot, out);
				const playwright = engine === "hyperframes" ? resolvePlaywrightEntry(projectRoot) : null;
				console.log(`render [${engine}/${resolved.source}]: ${projectRoot} -> ${out} (${end}s)`);
				if (audio) console.log(`audio: ${audio}`);
				else console.log("sin audio aprobado: el render sale mudo (pasá --audio)");
				const renderStatus = renderWithEngine(engine, {
					projectRoot,
					out,
					end,
					audio,
					width: flag("width"),
					height: flag("height"),
					gpu: args.includes("--gpu"),
					angle: flag("angle"),
					playwright,
					frameRenderer: renderer,
				});
				if (renderStatus !== 0) process.exit(renderStatus);
				console.log(`render listo: ${out}`);
				const partial = endFlag !== undefined && duration !== null && end < duration - 0.01;
				if (partial || args.includes("--no-validate")) {
					console.log(partial ? "render parcial: gate omitido" : "gate omitido");
					process.exit(0);
				}
				const gate = runMotionValidator(projectRoot, out);
				if (gate !== 0) {
					console.error("El render terminó, pero el gate de motion falló: no publicar.");
				}
				// #676: only a full render whose style, audit, audio and motion gates all ran and passed is a deliverable.
				if (isDeliverableRender(args, gate)) {
					const delivery = await deliverToIdupi(out, defaultDeliveryDeps(), { projectRoot });
					if (delivery.status !== "skipped") console.log(formatDelivery(delivery));
				}
				process.exit(gate);
			}

			const resolved = resolveVideoEngine(projectRoot, resolveVideoLanes());
			if (!resolved.engine) {
				console.error(`video ${sub}: ${resolved.error ?? "engine inválido"}`);
				process.exit(1);
			}
			if (resolved.engine !== "hyperframes") {
				if (sub === "status") process.exit(printEngineStatus(resolved.engine, projectRoot));
				if (sub === "studio") process.exit(launchEngineStudio(resolved.engine, projectRoot, { port: flag("port") }));
				console.error(`idu-pi video measure aplica solo al motor hyperframes (motor actual: ${resolved.engine}).`);
				process.exit(1);
			}

			const iduframeArgs = [sub === "studio" ? "preview" : sub, "--project", projectRoot];
			if (flag("port")) iduframeArgs.push("--port", flag("port") as string);
			if (flag("url")) iduframeArgs.push("--url", flag("url") as string);
			/* En Windows spawnear `iduframe.cmd` sin shell falla: CreateProcess no
			   ejecuta un .cmd. Se resuelve el entry .mjs real y se corre con node,
			   que ademas evita cualquier quoting de shell sobre rutas de proyecto. */
			const env = buildVideoToolEnv(process.env, projectRoot);
			const entry = resolveIduframeEntry(env.IDUFRAME_CLI);
			if (!entry) {
				console.error(
					"No encontré `iduframe`. Instalalo con `npm i -g @wladimirfn/iduframe` " +
						"o apuntá IDUFRAME_CLI a su cli.mjs.",
				);
				process.exit(1);
			}
			const run = spawnSync(process.execPath, [entry, ...iduframeArgs], {
				stdio: "inherit",
				env,
				cwd: projectRoot,
			});
			process.exit(run.status ?? 1);
			break;
		}

		case "web": {
			const sub = args[1] || "probe";
			const flag = (name: string) => {
				const i = args.indexOf(`--${name}`);
				const val = i >= 0 ? args[i + 1] : undefined;
				return val && !val.startsWith("--") ? val : undefined;
			};
			if (sub !== "probe" && sub !== "capture" && sub !== "audit" && sub !== "check") {
				console.error(
					"Uso: idu-pi web probe [--project <dir>] [--json]\n" +
						"     idu-pi web capture [--project <dir>] [--url <url>]\n" +
						"     idu-pi web audit [--project <dir>] [--profile <perfil>] [--url <url>] [--no-capture] [--timeout <ms>]\n" +
						"     idu-pi web check [--project <dir>]",
				);
				process.exit(1);
			}
			const projectRoot = resolve(flag("project") ?? process.cwd());

			if (sub === "probe") {
				const report = probeWebToolchain(projectRoot);
				if (args.includes("--json")) {
					console.log(JSON.stringify(report, null, 2));
				} else {
					console.log(formatWebToolchainProbe(report));
				}
				process.exit(0);
			}

			if (sub === "capture") {
				process.exit(runWebCapture(projectRoot, flag("url")));
			}

			if (sub === "check") {
				const { errors, warnings } = evaluateWebAudit(projectRoot);
				for (const w of warnings) console.warn(`web gate (aviso): ${w}`);
				if (errors.length > 0) {
					for (const e of errors) console.error(`web gate: ${e}`);
					process.exit(1);
				}
				console.log(`web gate: ok (${AUDIT_DIR}/${WEB_AUDIT_FILE}, ${warnings.length} aviso(s))`);
				process.exit(0);
			}

			const timeoutFlag = flag("timeout");
			const timeoutMs = timeoutFlag !== undefined ? Number(timeoutFlag) : undefined;
			if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
				console.error(`web audit: --timeout inválido "${timeoutFlag}".`);
				process.exit(1);
			}
			const lanes = resolveVideoLanes();
			const { profiles } = loadProfilesConfig({ workingDir: projectRoot });
			process.exit(
				await runWebAuditCore(
					projectRoot,
					{
						profile: flag("profile"),
						url: flag("url"),
						noCapture: args.includes("--no-capture"),
						timeoutMs,
					},
					{
						auditProfiles: lanes?.audit?.profiles ?? [],
						profiles,
						resolveContractPath: resolveWebQaContract,
						captureViews: runWebCapture,
						delegate: (request) => CrossCliProcessManager.getInstance().delegate(request),
						evaluateGate: evaluateWebAudit,
					},
				),
			);
			break;
		}

		case "brief": {
			const { BRIEF_ROLES, buildWorkerBrief } = await import("./brief.js");
			const flagVal = (name: string): string | undefined => {
				const idx = args.indexOf(name);
				return idx !== -1 && args[idx + 1] ? args[idx + 1] : undefined;
			};
			const rawRole = (flagVal("--role") ?? "work").trim().toLowerCase();
			if (!BRIEF_ROLES.includes(rawRole as BriefRole)) {
				console.error(`Unknown --role "${rawRole}". Expected: ${BRIEF_ROLES.join(" | ")}.`);
				process.exit(1);
			}
			const task = flagVal("--task");
			if (!task || !task.trim()) {
				console.error(
					'Usage: idu-pi brief --task "<goal>" [--role work|explore|audit|arch|eco] [--odd <path>|--auto-odd] [--files <a,b>] [--tests "<cmd>"] [--forbid "<rule>"]... [--engram-write] [--json]',
				);
				process.exit(1);
			}
			const cwd = flagVal("--cwd") ?? process.cwd();
			const filesRaw = flagVal("--files");
			const files = filesRaw ? filesRaw.split(",").map((s) => s.trim()).filter(Boolean) : [];
			const forbid: string[] = [];
			for (let i = 1; i < args.length; i++) {
				if (args[i] === "--forbid" && args[i + 1]) {
					forbid.push(args[i + 1]);
					i++;
				}
			}
			const built = buildWorkerBrief({
				task,
				role: rawRole as BriefRole,
				cwd,
				oddPath: flagVal("--odd"),
				autoOdd: args.includes("--auto-odd"),
				files,
				tests: flagVal("--tests"),
				forbid,
				allowEngramWrite: args.includes("--engram-write"),
			});
			if (args.includes("--json")) {
				console.log(JSON.stringify(built, null, 2));
			} else {
				console.log(built.prompt);
			}
			break;
		}

		case "core": {
			const {
				CORE_TARGETS,
				inspectFleetCoreBlock,
				installFleetCoreBlock,
				installFleetCoreBlockEverywhere,
				removeFleetCoreBlock,
				removeFleetCoreBlockEverywhere,
				renderFleetCoreBlock,
				resolveCoreTargetPath,
			} = await import("./core-protocol.js");
			const sub = args[1] ?? "status";
			const targetIdx = args.indexOf("--target");
			const targetArg = targetIdx !== -1 && args[targetIdx + 1] ? args[targetIdx + 1] : "claude";
			const asJson = args.includes("--json");
			const dryRun = args.includes("--dry-run");
			const backup = !args.includes("--no-backup");

			if (sub === "print") {
				const block = renderFleetCoreBlock();
				if (asJson) {
					console.log(JSON.stringify({ bytes: Buffer.byteLength(block, "utf8"), block }, null, 2));
				} else {
					console.log(block);
				}
				break;
			}

			const targetLower = targetArg.toLowerCase();
			// all: every CLI present on the machine; installed: only files that already carry the block.
			if ((targetLower === "all" || targetLower === "installed") && sub === "install") {
				const results = installFleetCoreBlockEverywhere(undefined, {
					dryRun,
					backup,
					onlyWhereInstalled: targetLower === "installed",
				});
				if (asJson) {
					console.log(JSON.stringify(results, null, 2));
				} else {
					for (const r of results) {
						console.log(
							`${dryRun ? "[dry-run] " : ""}${r.target.padEnd(12)} ${r.action.padEnd(9)} ${r.targetPath}${r.backupPath ? ` (backup: ${r.backupPath})` : ""}`,
						);
					}
				}
				break;
			}
			if (targetLower === "all" && sub === "status") {
				const paths = [...new Set(Object.keys(CORE_TARGETS).map((t) => resolveCoreTargetPath(t)))];
				const infos = paths.map((p) => inspectFleetCoreBlock(p));
				if (asJson) {
					console.log(JSON.stringify(infos, null, 2));
				} else {
					for (const info of infos) {
						console.log(`${info.targetPath} · exists=${info.exists} · installed=${info.installed} · atTop=${info.atTop} · upToDate=${info.upToDate}`);
					}
				}
				break;
			}
			if (targetLower === "all" && sub === "remove") {
				const results = removeFleetCoreBlockEverywhere(undefined, { dryRun, backup });
				if (asJson) {
					console.log(JSON.stringify(results, null, 2));
				} else {
					for (const r of results) {
						console.log(
							`${dryRun ? "[dry-run] " : ""}${r.target.padEnd(12)} ${r.action.padEnd(9)} ${r.targetPath}${r.backupPath ? ` (backup: ${r.backupPath})` : ""}`,
						);
					}
				}
				break;
			}
			if (targetLower === "all" || targetLower === "installed") {
				console.error(
					"--target all works with `core install`, `core status` and `core remove`; --target installed with `core install` only.",
				);
				process.exit(1);
			}
			const targetPath = resolveCoreTargetPath(targetArg);
			if (sub === "status") {
				const info = inspectFleetCoreBlock(targetPath);
				if (asJson) {
					console.log(JSON.stringify(info, null, 2));
				} else {
					console.log(
						`${info.targetPath} · installed=${info.installed} · upToDate=${info.upToDate} · block=${info.blockBytes}B · file=${info.fileBytes}B`,
					);
				}
				break;
			}
			if (sub === "install") {
				const res = installFleetCoreBlock(targetPath, { dryRun, backup });
				if (asJson) {
					console.log(JSON.stringify(res, null, 2));
				} else {
					console.log(
						`${res.dryRun ? "[dry-run] " : ""}${res.action} <!-- idu-pi:fleet --> (${res.blockBytes}B) in ${res.targetPath}${res.backupPath ? ` (backup: ${res.backupPath})` : ""}`,
					);
				}
				break;
			}
			if (sub === "remove") {
				const res = removeFleetCoreBlock(targetPath, { dryRun, backup });
				if (asJson) {
					console.log(JSON.stringify(res, null, 2));
				} else {
					console.log(
						`${res.dryRun ? "[dry-run] " : ""}${res.removed ? "removed" : "not present"} <!-- idu-pi:fleet --> in ${res.targetPath}${res.backupPath ? ` (backup: ${res.backupPath})` : ""}`,
					);
				}
				break;
			}
			console.error(
				"Usage: idu-pi core <print|status|install|remove> [--target claude|opencode|antigravity|gemini|pi|gentle-shell|codex|qwen|kimi|commandcode|mcode|all|installed|<path>] [--dry-run] [--no-backup] [--json]",
			);
			console.error(
				"--target all works with `core install`, `core status` and `core remove`; --target installed with `core install` only.",
			);
			process.exit(1);
		}

		case "setup": {
			const sub = args[1];
			if (sub === "profiles-init") {
				try {
					const result = installProfilesConfig({
						force: args.includes("--force"),
						merge: args.includes("--merge"),
						dryRun: args.includes("--dry-run"),
					});
					console.log(result.summary);
				} catch (err) {
					console.error(err instanceof Error ? err.message : String(err));
					process.exit(1);
				}
				break;
			}
			if (sub === "compatibility") {
				const only = SUBSYSTEMS.filter((name) => args.includes(`--${name}`));
				const full = args.includes("--full");
				if (full && args.includes("--check")) {
					console.error("setup compatibility: --check and --full are exclusive (--check never starts anything)");
					process.exit(1);
				}
				const report = await runCompatibility(defaultCompatDeps(), { full, dryRun: args.includes("--dry-run"), only });
				console.log(args.includes("--json") ? JSON.stringify(report, null, 2) : formatCompatibility(report));
				if (full && !args.includes("--dry-run") && Object.values(report).some((r) => r && r.status !== "ready")) process.exit(1);
				break;
			}
			if (sub !== "mcp-init" && sub !== "mcp-print") {
				console.error(
					"Uso: idu-pi setup mcp-init [--force] [--dry-run] | idu-pi setup mcp-print | idu-pi setup profiles-init [--force | --merge] [--dry-run]\n" +
						"     idu-pi setup compatibility [--check | --full] [--video] [--music] [--voice] [--dry-run] [--json]",
				);
				process.exit(1);
			}
			const mcpServerPath = join(dirname(fileURLToPath(import.meta.url)), "mcp-server.js");
			const result = installPiMcpConfig({
				agentDir: resolvePiAgentDir(),
				mcpServerPath,
				force: args.includes("--force"),
				dryRun: sub === "mcp-print" || args.includes("--dry-run"),
			});
			if (sub === "mcp-print") {
				console.log(JSON.stringify(result.config, null, 2));
			} else {
				console.log(result.summary);
			}
			break;
		}
		case "help":
		case "--help":
		case "-h": {
			printUsage();
			break;
		}
		default: {
			// An unknown command must fail: exiting 0 here is what let scripts/install.mjs
			// report `setup mcp-init` as done for months after the command was removed.
			console.error(`Comando desconocido: ${command}\n`);
			printUsage(console.error);
			process.exit(1);
		}
	}
}

function resolveMotionValidator(): string | null {
	const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
	const candidate = join(root, "skills-bundle", "video-production", "validar_motion.py");
	return existsSync(candidate) ? candidate : null;
}

function resolveFrameRenderer(): string | null {
	const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
	const candidate = join(root, "skills-bundle", "video-production", "render_frames.mjs");
	return existsSync(candidate) ? candidate : null;
}

function readStyleBrief(
	project: string,
): { intent: string | null; lane: string | null; approvedE00: boolean } | null {
	const file = join(project, "style-brief.md");
	if (!existsSync(file)) return null;
	const text = readFileSync(file, "utf8")
		.replace(/```[\s\S]*?```/g, "")
		.replace(/\*\*|`/g, "");
	const intentMatch = text.match(/^[ \t]*-[ \t]*Intent:[ \t]*(\S.*)$/im);
	const intent = intentMatch
		? intentMatch[1].trim().split(/[\s;:,.]+/)[0].toLowerCase() || null
		: null;
	const laneMatch = text.match(/^\s*-\s*Lane:\s*(.+)$/im);
	const lane = laneMatch ? laneMatch[1].trim().split(/\s+/)[0].toLowerCase() : null;
	const approvedE00 = /^\s*-\s*Approved e00:\s*(yes|sí|si|true|approved)\b/im.test(text);
	return { intent, lane, approvedE00 };
}

const DEFAULT_VIDEO_INTENTS = ["presentation", "story", "experience"];

function resolveVideoLanes(): VideoLanesDocument | null {
	const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
	const candidate = join(
		root,
		"skills-bundle",
		"video-production",
		"references",
		"video-lanes.json",
	);
	if (!existsSync(candidate)) return null;
	try {
		return JSON.parse(readFileSync(candidate, "utf8")) as VideoLanesDocument;
	} catch {
		return null;
	}
}

function validIntentIds(lanes: VideoLanesDocument | null): string[] {
	const declared = lanes?.intents ? Object.keys(lanes.intents) : [];
	return declared.length > 0 ? declared : DEFAULT_VIDEO_INTENTS;
}

function checkStyleGate(project: string, skip: boolean): number {
	if (skip) {
		console.warn(
			"style gate y audit gate omitidos por --skip-style-gate: NO PUBLICAR sin brief, dirección artística, e00 aprobado y auditoría independiente.",
		);
		return 0;
	}
	const brief = readStyleBrief(project);
	if (!brief) {
		console.error(
			"style gate: falta style-brief.md. Escribí el brief, aprobá e00 y volvé a renderizar.",
		);
		return 1;
	}
	const lanes = resolveVideoLanes();
	const intentIds = validIntentIds(lanes);
	if (!brief.intent) {
		console.error(
			`style gate: style-brief.md no declara \`Intent:\`. Decidí qué tipo de pieza es antes de elegir la lane: ${intentIds.join(", ")}.`,
		);
		return 1;
	}
	if (!intentIds.includes(brief.intent)) {
		console.error(
			`style gate: intent desconocido "${brief.intent}". Valores válidos: ${intentIds.join(", ")}.`,
		);
		return 1;
	}
	if (!brief.lane) {
		console.error("style gate: style-brief.md no declara `Lane:`.");
		return 1;
	}
	const laneIds = lanes?.lanes ? Object.keys(lanes.lanes) : [];
	if (laneIds.length > 0 && !laneIds.includes(brief.lane)) {
		console.error(
			`style gate: lane desconocida "${brief.lane}". Valores válidos: ${laneIds.join(", ")}.`,
		);
		return 1;
	}
	if (!brief.approvedE00) {
		console.error(
			"style gate: e00 no aprobado. Presentá keyframes/e00-styleboard.png y poné `Approved e00: yes`.",
		);
		return 1;
	}
	const resolvedEngine = resolveVideoEngine(project, lanes);
	if (!resolvedEngine.engine) {
		console.error(`style gate: ${resolvedEngine.error ?? "engine inválido"}`);
		return 1;
	}
	if (lanes?.engines?.[resolvedEngine.engine]?.status === "planned") {
		console.error(
			`style gate: el motor "${resolvedEngine.engine}" está marcado como planned y no disponible.`,
		);
		return 1;
	}
	if (!existsSync(join(project, "keyframes", "e00-styleboard.png"))) {
		console.error("style gate: falta keyframes/e00-styleboard.png.");
		return 1;
	}
	if (!existsSync(join(project, "art-direction.md"))) {
		console.error(
			"style gate: falta art-direction.md (contrato de dirección artística previo al HTML).",
		);
		return 1;
	}
	console.log(`style gate: ok (intent ${brief.intent}, lane, engine ${resolvedEngine.engine}, art direction, e00)`);
	return 0;
}

/* Gate de auditoría para un render completo. El gate de estilo comprueba que
   las decisiones existan; este comprueba que alguien distinto del autor miró
   el resultado, sobre los mismos keyframes que se van a entregar. */
function checkAuditGate(project: string): number {
	const { errors, warnings } = evaluateAudit(project);
	for (const warning of warnings) console.warn(`audit gate (aviso): ${warning}`);
	if (errors.length > 0) {
		for (const error of errors) console.error(`audit gate: ${error}`);
		return 1;
	}
	console.log(`audit gate: ok (${AUDIT_DIR}/${AUDIT_FILE}, ${warnings.length} aviso(s))`);
	return 0;
}

function resolveVisualQaContract(): string | null {
	const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
	const candidate = join(root, "skills-bundle", "video-production", "references", "visual-qa.md");
	return existsSync(candidate) ? candidate : null;
}

/* Despacha la auditoría a un worker de otro harness y guarda su veredicto.
   Devuelve 0 cuando la pieza queda en condiciones de pasar el gate. */
async function runVideoAudit(
	project: string,
	profileFlag: string | undefined,
	timeoutFlag: string | undefined,
): Promise<number> {
	const lanes = resolveVideoLanes();
	const { profiles } = loadProfilesConfig({ workingDir: project });
	return runVideoAuditCore(project, profileFlag, timeoutFlag, {
		validIntentIds: validIntentIds(lanes),
		auditProfiles: lanes?.audit?.profiles ?? [],
		profiles,
		resolveContractPath: resolveVisualQaContract,
		delegate: (request) => CrossCliProcessManager.getInstance().delegate(request),
		checkAuditGate: (p) => checkAuditGate(p),
	});
}

/* Duracion declarada por la composicion; timeline.total es el fallback. */
function readCompositionDuration(project: string): number | null {
	const index = join(project, "index.html");
	if (existsSync(index)) {
		const html = readFileSync(index, "utf8");
		/* La composicion y cada <audio> declaran data-duration; el total es el
		   mayor, no el primero del documento. */
		let max = 0;
		for (const match of html.matchAll(/data-duration="([0-9.]+)"/g)) {
			const value = Number(match[1]);
			if (Number.isFinite(value)) max = Math.max(max, value);
		}
		if (max > 0) return max;
	}
	const timeline = join(project, "timeline.json");
	if (!existsSync(timeline)) return null;
	try {
		const data = JSON.parse(readFileSync(timeline, "utf8")) as {
			total?: number;
			scenes?: Array<{ fin_voz?: number; end?: number; frases?: Array<{ end?: number }> }>;
		};
		if (typeof data.total === "number" && data.total > 0) return data.total;
		let max = 0;
		for (const scene of data.scenes ?? []) {
			max = Math.max(max, scene.fin_voz ?? 0, scene.end ?? 0);
			for (const frase of scene.frases ?? []) max = Math.max(max, frase.end ?? 0);
		}
		return max > 0 ? max : null;
	} catch {
		return null;
	}
}

/* Audio aprobado: el MP4 -hq con audio, o el primer MP4 que no sea video-only.
   El render de frames no reproduce las etiquetas <audio>; la pista se muxea. */
function findApprovedAudio(project: string, out: string): string | null {
	let entries: string[];
	try {
		entries = readdirSync(project);
	} catch {
		return null;
	}
	const videos = entries
		.filter((name) => name.toLowerCase().endsWith(".mp4"))
		.map((name) => join(project, name))
		.filter((path) => resolve(path) !== resolve(out));
	const hq = videos.filter((path) => /-hq\.mp4$/i.test(path));
	if (hq.length > 0) return hq.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
	const candidates = videos.filter((path) => !/(^|[-_])video\.mp4$/i.test(path));
	return candidates.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] ?? null;
}

function runMotionValidator(project: string, video?: string, debug?: string): number {
	const script = resolveMotionValidator();
	if (!script) {
		console.error("No encontré skills-bundle/video-production/validar_motion.py en el paquete.");
		return 1;
	}
	const python = resolvePython();
	if (!python) {
		console.error("No encontré Python. Instalalo y agregá numpy + Pillow: pip install numpy pillow");
		return 1;
	}
	const args = [script, "--proyecto", project];
	if (video) args.push("--video", video);
	if (debug !== undefined) {
		args.push("--debug");
		if (debug) args.push(debug);
	}
	const run = spawnSync(python, args, {
		stdio: "inherit",
		cwd: project,
		env: buildVideoToolEnv(process.env, project),
	});
	return run.status ?? 1;
}

function printUsage(out: (line: string) => void = console.log): void {
	out(`IDU Cross-CLI Agent Router v${readPackageVersion()}`);
	out("Usage:");
	out("  idu-pi mcp                                 Run stdio MCP server");
	out("  idu-pi status [runId]                      Display detected CLIs & profiles or status of run");
	out("  idu-pi result <runId> [--verbose]          Display final execution result of run");
	out("  idu-pi --version, -V [--json]              Print the idu-pi version");
	out("  idu-pi doctor [--json] [--offline] [--no-compat]  Installed tools (path, version, source, latest, pending restarts) and compatibility");
	out("  idu-pi updates --preview <id|name> [--json]  Installs the new version in a temp folder and checks every flag idu-pi passes; verdict compatible|review, saved as a lesson");
	out("  idu-pi updates --check [cli ...] [--json]  Tries the installed CLIs whole against a provider on this PC (flags, events, counts, tools, sessions, isolation); no model calls");
	out("  idu-pi updates --lessons [--json]  Previous previews: what each update changed for idu-pi");
	out("  idu-pi updates --notes <id|name> [--json]  Release notes between the installed and the latest version of one item");
	out("  idu-pi updates [--all] [--json] [--offline]  Newer versions of everything the CLIs and MCP servers depend on (family, npm CLIs, MCP servers, anchored apps); current items stay hidden");
	out("  idu-pi doctor --ack <tool>                 Clear a pending restart after doing it");
	out("  idu-pi deliver <path> [--to idupi] [--name <n>] [--json]  Send a finished artifact to the phone (IDUPI Entregas)");
	out("  idu-pi deliver --pending | --retry         List or re-send deliveries left pending while IDUPI was down");
	out("  idu-pi update <--all|--idupi|--gentle-ai|--engram> [--dry-run] [--json]  Update with each tool's own mechanism and verify");
	out("  idu-pi changelog [--since <ref>] [--limit <n>] [--json]  List commits since a ref (default: latest v* tag)");
	out("  idu-pi wait <runId> [--follow]             Wait for background run (with optional live streaming)");
	out("  idu-pi sessions                            Display session hierarchy tree");
	out("  idu-pi capabilities [--fleet <f>]          Print JSON capabilities");
	out("  idu-pi tui [--fleet <f>] [--plain] [--json] Interactive TUI & profile/model editor (`idupi`)");
	out("  idu-pi fleet <list|create|use|bind|set-agent|test-model|ping|scorecard|tier|migrate> Manage named fleets & test terminals");
	out("  idu-pi optimize [--fleet <f>] [--run-bench] [--apply] Discover, bench & apply updates");
	out("  idu-pi machine probe [--json] [--fresh]    Detect CPU, RAM, GPU, volumes & dynamic roles");
	out("  idu-pi machine status [--json] [--fresh]   Live process/port snapshot with 8-tier classification");
	out("  idu-pi machine housekeeping [--dry-run|--apply] [--json] Retention, stale locks, backups & JSONL compaction");
	out("  idu-pi machine claim --session <id> --kind <process|port|artifact> --purpose <text>");
	out("  idu-pi machine reap --plan [--scope <residual|unclaimed|third-party|anomaly>] [--json]");
	out("  idu-pi machine reap --apply <token> [--include <id1,id2>] [--json]");
	out("  idu-pi machine heartbeat --session <id>    Refresh a session heartbeat");
	out("  idu-pi machine release --session <id> [--claim-id <id> | --all]");
	out("  idu-pi machine disk <scan|refresh|status>  Metadata-only disk index scanner & section refresh");
	out("  idu-pi machine disk query [--top-heavy|--duplicates|--caches|--stale-repos] [--cold-days <n>] AI-first disk queries");
	out("  idu-pi machine disk report [--cold-days <n>] [--include-duplicates]  Advisory L1/L2/L3 disk report");
	out("  idu-pi machine disk organize [--cold-days <n>]  Advisory organize report with placement proposals");
	out("  idu-pi machine disk map [--focus ambiguous|all|duplicates|cold|caches] [--export-json]  RAM-only Floorplan HTML map");
	out("  idu-pi machine disk apply <planToken>      Revalidate & apply a 2-phase disk plan (reversible quarantine)");
	out("  idu-pi machine startup audit [--json]      Read-only third-party background startup audit");
	out("  idu-pi machine startup disable <id> [--dry-run|--apply] Reversible user-scope disable (dry-run by default)");
	out("  idu-pi machine startup restore <id|all>    Restore disabled startup entries from rollback.json");
	out("  idu-pi security-scan [--diff|--full] [--base <ref>] [--format prompt|json] Deterministic secret/SAST pre-scan");
	out("  idu-pi failures [--days <n>] [--min-count <n>] [--json] Mine deterministic failure warrants from ~/.idu");
	out("  idu-pi quota [--fresh]                     Each CLI's own account quota (cached 10m; --fresh spends a live call)");
	out("  idu-pi preflight <request> [--cwd <dir>]   Run preflight safety check");
	out("  idu-pi preflight <r> --expected-files <a,b>  Declare expected blast radius");
	out("  idu-pi arbitrate --option <id:desc> ...    Autonomous task decision via Kev/Jev");
	out("  idu-pi core <print|status|install|remove> [--target <harness>|all|installed|<path>] [--dry-run] Lightweight <=1 KB fleet core block, kept at the top of the file (all: install/status/remove across every CLI found; installed: install-only refresh of existing blocks)");
	out('  idu-pi brief --task "<goal>" [--role work|explore|audit|arch|eco] [--odd <file>|--auto-odd] [--files <a,b>] [--tests "<cmd>"]');
	out("  idu-pi setup mcp-init [--force] [--dry-run]  Write idu-pi into Pi's ~/.pi/agent/mcp.json");
	out("  idu-pi setup profiles-init [--force | --merge] [--dry-run] Seed ~/.idu/profiles.json with the default fleet");
	out("  idu-pi setup compatibility [--check|--full] [--video|--music|--voice] [--dry-run] [--json]  Video/music/voice readiness; --full starts the local engines");
	out("                                                     --merge adds only missing default slots, keeping yours");
	out("  idu-pi delegate <task> --profile <p>       Delegate to a role (explore, consult, arch, audit, work, design...) or an exact slot (audit-2)");
	out("  idu-pi delegate <task> --session <id>      Resume an existing session");
	out("  idu-pi delegate <task> --session <id> --fork Branch a child session");
	out("  idu-pi delegate <task> --session <id> --force Resume across harnesses (drops native continuity)");
	out("  idu-pi delegate <task> --working-dir <dir> Set target working directory");
	out("  idu-pi delegate <task> --timeout <ms>      Set timeout in milliseconds");
	out("  idu-pi delegate <task> --stock [--mcp a,b] Launch worker in a stock capsule (0 MCPs or selective allowlist)");
	out("  idu-pi advise [--input <json>|--scenario <id>] [--json] Opt-in 4-route deterministic routing advisor ($0, no LLM)");
	out("  idu-pi replay [--dataset all|experimental|synthetic] [--json] Reproducible offline replay over T01/T02/T02b & synthetic fixtures ($0)");
	out("  idu-pi poda terminal [--root <folder>]  PODA's own screen: missions, live view, approval and keys");
	out("  idu-pi poda cockpit [--conversation <id>] [--dry-run]  Launch experimental Pi interactive cockpit ($0 dry-run default)");
	out("  idu-pi poda mission run|prepare|status            PODA v0.1 operational missions (isolated Docker Pi + fictitious upstream)");
	out("  idu-pi delegate <task> --repo <url>        Download a public repo and run it in isolated Docker containers (free models, no access to your PC)");
	out("  idu-pi delegate <task> --repo .            Send a free or Command Code model to attack a disposable copy of this project in that lab (keys and databases stay out)");
	out("  idu-pi delegate <task> --repo <url> --tools <a,b>   Add Debian packages to that lab (e.g. ffmpeg,chromium)");
	out("  idu-pi lab [status | clean [--image]]      Isolated lab: labs in use; clean removes leftovers of finished runs");
	out("  idu-pi video studio [--project <dir>]      Open engine Studio (HyperFrames, Remotion, Blender)");
	out("  idu-pi video probe [--project <dir>]       Inspect multi-engine toolchain (ffmpeg, blender, remotion, manim)");
	out("  idu-pi video keyframes [--project <dir>]   Capture keyframes for Blender / Remotion / Manim");
	out("  idu-pi video status|measure                Engine status / HyperFrames coverage");
	out("  idu-pi video render [--project <dir>]      Route by engine + style/audit/audio/motion gates -> MP4");
	out("  idu-pi video validate-audio [--project]    Validate voice STT vs guion.md + tail anomalies");
	out("  idu-pi video audit [--project <dir>]       Independent artistic audit by another harness;");
	out("                                  writes audit/visual-qa.json (spends one model call)");
	out("                                  --width/--height/--gpu for the render profile");
	out("  idu-pi web probe [--project <dir>]         Inspect web toolchain (Playwright, Chrome, Three, GSAP, button-sounds)");
	out("  idu-pi web capture [--project <dir>]       Capture 6 desktop/mobile screenshots + runtime DOM metrics");
	out("  idu-pi web audit [--project <dir>]         Independent cross-harness web visual QA -> audit/web-visual-qa.json");
	out("  idu-pi web check [--project <dir>]         Verify deterministic web audit & runtime gate");
}

main().catch((err) => {
	// A refusal explains itself; the stack only helps when the program broke.
	if (err instanceof Error && err.constructor === Error && !("code" in err)) console.error(`Error: ${err.message}`);
	else console.error("Fatal error:", err);
	process.exit(1);
});
