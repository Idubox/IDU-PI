/**
 * `idu-pi updates --preview <id>`: proof before an update, and a lesson after.
 *
 * For a harness CLI installed with npm, the new version is installed into a
 * throw-away folder (with its own package.json, so npm never climbs to a parent
 * project), and its help is compared with the installed one for every
 * subcommand and flag idu-pi passes (src/harness-contract.ts). The release
 * notes between both versions are scanned for breaking changes that name one of
 * them. The verdict is `compatible` or `review`, and it is appended to
 * ~/.idu/update-lessons.jsonl so each update leaves what it taught.
 */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { capabilityReportFor, checkCliCapabilities, failedChecks, installedCapabilityFor, localCheckSupported, saveCapabilityReport, type CapabilityCheck, type CapabilityReport, type InstalledCapability } from "./cli-capabilities.js";
import { captureCliFingerprint } from "./cli-fingerprint.js";
import { unwrapCmdExecutable } from "./cmdline.js";
import { getIduHome } from "./config-defaults.js";
import type { RunResult } from "./doctor.js";
import { contractForPackage, helpMentions, type HarnessCliContract } from "./harness-contract.js";
import { readReleaseNotes, type InventoryDeps, type InventoryItem } from "./inventory.js";

export type PreviewVerdict = "compatible" | "review" | "unchecked";

export interface UpdatePreview {
	id: string;
	from: string | null;
	to: string | null;
	verdict: PreviewVerdict;
	/** Flags and subcommands idu-pi uses that the new help no longer documents. */
	missing: string[];
	/** Used by idu-pi but absent from the installed help too, so they could not be compared. */
	notInHelp: string[];
	checked: number;
	/** Release-note lines that announce a breaking change. `relevant` ones name something idu-pi uses. */
	breaking: Array<{ line: string; relevant: boolean }>;
	reason: string;
	at: string;
	/** What the installed version does and the new one was seen not to do, tried against a provider on this PC. */
	regressions?: CapabilityCheck[];
	/** How many capabilities of the new version were tried; absent when it has no local check or could not start uninstalled. */
	tried?: number;
	/** Whether the installed version itself works, read from its saved capability report only. */
	installedCapability?: InstalledCapability;
}

export interface PreviewDeps extends Pick<InventoryDeps, "run" | "fetchJson" | "which"> {
	/** Runs a command in a folder (npm install of the candidate). */
	runIn(command: string, args: string[], cwd: string): RunResult;
	makeTempDir(): string;
	removeDir(path: string): void;
	writeText(path: string, text: string): void;
	platform: NodeJS.Platform;
	lessonsPath: string;
	now(): Date;
	/** Tries a CLI whole without a model (`cli-capabilities.ts`); null when it has no local check. */
	tryCli?(harness: string, command: string, which: "installed" | "candidate"): Promise<CapabilityReport | null>;
	/** Reads the installed CLI's saved capability report; never starts a process. */
	installedCapability?(harness: string, version: string | null): InstalledCapability;
}

export function defaultLessonsPath(): string {
	return join(getIduHome(), "update-lessons.jsonl");
}

const BREAKING = /\bbreaking\b|\bremoved?\b|\brenamed?\b|no longer|deprecat|\bdropped\b/i;

/** Lines of the release notes that announce a breaking change; a "Breaking" heading marks its whole section. */
export function breakingLines(notes: string, used: string[]): Array<{ line: string; relevant: boolean }> {
	const out: Array<{ line: string; relevant: boolean }> = [];
	let inBreakingSection = false;
	for (const raw of notes.split(/\r?\n/)) {
		const line = raw.trim();
		if (/^#{1,6}\s/.test(line)) {
			inBreakingSection = /breaking/i.test(line);
			continue;
		}
		if (!line || line.startsWith("<!--")) continue;
		if (!inBreakingSection && !BREAKING.test(line)) continue;
		const relevant = used.some((u) => helpMentions(` ${line.replace(/[`*_]/g, " ")} `, u));
		out.push({ line: line.slice(0, 400), relevant });
	}
	return out;
}

function helpText(deps: PreviewDeps, command: string, contract: HarnessCliContract): string {
	return contract.help.map((args) => {
		const res = deps.run(command, args);
		return `${res.stdout}\n${res.stderr}`;
	}).join("\n");
}

export function defaultPreviewDeps(base: InventoryDeps, runIn: PreviewDeps["runIn"]): PreviewDeps {
	return {
		run: base.run,
		fetchJson: base.fetchJson,
		which: base.which,
		runIn,
		makeTempDir: () => mkdtempSync(join(tmpdir(), "idu-preview-")),
		removeDir: (path) => rmSync(path, { recursive: true, force: true }),
		writeText: (path, text) => writeFileSync(path, text, "utf8"),
		platform: process.platform,
		lessonsPath: defaultLessonsPath(),
		now: () => new Date(),
		tryCli: async (harness, command, which) => {
			if (!localCheckSupported(harness)) return null;
			if (which === "candidate") return checkCliCapabilities(harness, { command });
			const program = unwrapCmdExecutable(command, []);
			const saved = capabilityReportFor(harness, captureCliFingerprint(program.command, program.args));
			if (saved) return saved;
			const report = await checkCliCapabilities(harness, { command });
			saveCapabilityReport(report);
			return report;
		},
		installedCapability: (harness, version) => installedCapabilityFor(harness, version),
	};
}

export async function previewUpdate(it: InventoryItem, deps: PreviewDeps): Promise<UpdatePreview> {
	const preview: UpdatePreview = { id: it.id, from: it.installed, to: it.latest, verdict: "unchecked", missing: [], notInHelp: [], checked: 0, breaking: [], reason: "", at: deps.now().toISOString() };
	const contract = it.source === "npm" ? contractForPackage(it.name) : undefined;
	const used = contract ? [...contract.subcommands, ...contract.flags] : [];
	const harness = contract?.cases[0];
	if (harness) preview.installedCapability = deps.installedCapability?.(harness, it.installed) ?? { state: "not-checked", reason: "not checked" };

	const notes = await readReleaseNotes(it, deps);
	preview.breaking = breakingLines(notes.text, used);

	if (!contract) {
		preview.reason = "idu-pi does not drive this tool's command line; only its release notes were scanned";
		preview.verdict = preview.breaking.length > 0 ? "review" : "unchecked";
		return record(preview, deps);
	}
	if (!it.latest || it.updateAvailable !== true) {
		preview.reason = "no newer version to compare";
		return record(preview, deps);
	}
	const installedBin = deps.which(contract.bin);
	if (!installedBin) {
		preview.reason = `\`${contract.bin}\` is not on PATH, so the installed version cannot be compared`;
		return record(preview, deps);
	}

	const dir = deps.makeTempDir();
	let installedStarts: boolean | null = preview.installedCapability?.state === "works" ? true : preview.installedCapability?.state === "not-operational" ? false : null;
	let candidateWorks: boolean | null = null;
	try {
		// Its own package.json keeps npm from climbing to a parent folder that has one.
		deps.writeText(join(dir, "package.json"), JSON.stringify({ name: "idu-update-preview", private: true }));
		const install = deps.runIn("npm", ["install", "--no-save", "--ignore-scripts", "--no-audit", "--no-fund", `${it.name}@${it.latest}`], dir);
		if (install.status !== 0) {
			preview.verdict = "review";
			preview.reason = `could not install ${it.name}@${it.latest} for the comparison: ${(install.stderr || install.stdout).trim().slice(-300)}`;
			return record(preview, deps);
		}
		const candidateBin = join(dir, "node_modules", ".bin", deps.platform === "win32" ? `${contract.bin}.cmd` : contract.bin);
		const before = helpText(deps, installedBin, contract);
		const after = helpText(deps, candidateBin, contract);
		for (const flag of used) {
			if (!helpMentions(before, flag)) {
				preview.notInHelp.push(flag);
				continue;
			}
			preview.checked++;
			if (!helpMentions(after, flag)) preview.missing.push(flag);
		}
		const candidate = (await deps.tryCli?.(harness!, candidateBin, "candidate")) ?? null;
		// One that does not start may only lack its install scripts, which are not run here: its help already said what it could.
		if (candidate?.checks.some((check) => check.id === "start" && check.state === "ok")) {
			preview.tried = candidate.checks.length;
			const failed = failedChecks(candidate);
			const installed = failed.length ? ((await deps.tryCli?.(harness!, installedBin, "installed")) ?? null) : null;
			// What the installed version does not do either is not news of this update.
			const already = new Set(installed ? failedChecks(installed).map((check) => check.id) : []);
			preview.regressions = failed.filter((check) => !already.has(check.id));
			if (already.has("start")) installedStarts = false;
			else if (installedStarts === null && installed) installedStarts = true;
			candidateWorks = failed.length === 0;
		}
	} finally {
		deps.removeDir(dir);
	}

	const relevant = preview.breaking.filter((b) => b.relevant);
	const regressions = preview.regressions ?? [];
	const installedBroken = preview.installedCapability?.state === "not-operational";
	// No regressions against a broken installed version is not proof that the new one works.
	const compatible = preview.missing.length === 0 && relevant.length === 0 && regressions.length === 0 && !(installedBroken && candidateWorks !== true);
	preview.verdict = compatible ? "compatible" : "review";
	const brokenPart = installedBroken
		? `the installed version is not operational (${preview.installedCapability!.reason})${candidateWorks === true ? "" : candidateWorks === false ? "; this one still fails" : "; this one did not start here either"}`
		: "";
	preview.reason =
		preview.verdict === "compatible"
			? `all ${preview.checked} flags and subcommands idu-pi uses are still documented, and no breaking change names them${preview.tried ? `; it did a whole task here without a model (${preview.tried} checks)` : ""}${installedBroken ? `; the installed version is not operational (${preview.installedCapability!.reason})` : ""}`
			: [
					brokenPart,
					regressions.length ? `tried here, ${installedStarts === false ? "it starts and the installed one does not, but it still fails" : "it no longer does what the installed one does"}: ${regressions.map((check) => `${check.id} (${check.detail})`).join(", ")}` : "",
					preview.missing.length ? `no longer documented: ${preview.missing.join(", ")}` : "",
					relevant.length ? `${relevant.length} breaking-change line(s) name something idu-pi uses` : "",
				]
					.filter(Boolean)
					.join("; ");
	return record(preview, deps);
}

/** Appends the preview to the lessons log; a write failure never hides the verdict. */
function record(preview: UpdatePreview, deps: PreviewDeps): UpdatePreview {
	try {
		mkdirSync(dirname(deps.lessonsPath), { recursive: true });
		appendFileSync(deps.lessonsPath, `${JSON.stringify(preview)}\n`, "utf8");
	} catch {
		// the verdict is still returned
	}
	return preview;
}

export function readLessons(path: string = defaultLessonsPath()): UpdatePreview[] {
	try {
		return readFileSync(path, "utf8")
			.split(/\r?\n/)
			.filter(Boolean)
			.flatMap((line) => {
				try {
					return [JSON.parse(line) as UpdatePreview];
				} catch {
					return [];
				}
			});
	} catch {
		return [];
	}
}

export function formatPreview(p: UpdatePreview): string {
	const lines = [`${p.id}: ${p.from ?? "?"} -> ${p.to ?? "?"}  ${p.verdict.toUpperCase()}`, `  ${p.reason}`];
	if (p.installedCapability) {
		const cap = p.installedCapability;
		lines.push(`  installed: ${cap.state === "not-operational" ? `not operational (${cap.reason})` : cap.state === "works" ? "works" : "not checked"}`);
	}
	if (p.notInHelp.length) lines.push(`  not in the installed help (not compared): ${p.notInHelp.join(", ")}`);
	for (const b of p.breaking.filter((x) => x.relevant)) lines.push(`  ! ${b.line}`);
	const other = p.breaking.filter((x) => !x.relevant).length;
	if (other) lines.push(`  ${other} other breaking-change line(s) do not name anything idu-pi uses (see --notes)`);
	return lines.join("\n");
}
