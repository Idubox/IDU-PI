/**
 * The armario: what PODA hands a worker of `idu_do` besides its own tools: MCP servers and skills.
 *
 * A worker starts with nothing. Before the run, a small probabilistic decider (counts, never a model) predicts which
 * servers the need will use and which skills to suggest. The orchestrator can ask for more servers by name, and the
 * worker can ask the armario for any server, skill or the project's instructions while it works. After the run, the log
 * tells which delivered servers the worker really called, and that record moves the next prediction: what is delivered
 * and not used loses probability, what is used or asked for gains it.
 */
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { getIduHome } from "../../config-defaults.js";
import { canonicalHarnessName } from "../../session-policy.js";
import { podaLearningDir } from "./delegations.js";
import { roleOf } from "./learning.js";

export interface ArmarioRecord {
	readonly at: string;
	readonly slot: string;
	readonly harness: string;
	/** Words of the need: what the next prediction is matched against. The need itself is not kept. */
	readonly words: readonly string[];
	readonly offered: readonly string[];
	readonly predicted: readonly string[];
	/** Asked for by the orchestrator and not predicted: a miss of the decider. */
	readonly asked: readonly string[];
	readonly delivered: readonly string[];
	/** Delivered and called by the worker. */
	readonly used: readonly string[];
	/** Delivered, and the log cannot say whether they were called. They teach nothing. */
	readonly unknown: readonly string[];
	/** Tool names seen per used server, so a harness that does not prefix them (Pi) can be read next time. */
	readonly tools: Readonly<Record<string, readonly string[]>>;
	readonly ok: boolean;
	/** The worker carried the armario tool: it could ask for anything while it worked. */
	readonly brokered?: boolean;
	/** Servers the worker asked the armario for while it worked: a miss of the decider, like `asked`. */
	readonly requested?: readonly string[];
	/** Skills suggested to the worker. */
	readonly suggestedSkills?: readonly string[];
	/** Skills the worker read. */
	readonly readSkills?: readonly string[];
	/** What the shadow predictor would have handed over, kept only to compare it with the active one. */
	readonly shadow?: ArmarioShadow;
}

export interface ArmarioShadow {
	/** Servers the shadow predictor would deliver on its own, without what the orchestrator asked for. */
	readonly delivered: readonly string[];
	/** Skills it would suggest, explicit ones included. */
	readonly skills: readonly string[];
}

export interface ArmarioPrediction {
	readonly server: string;
	/** Probability that the worker calls it. */
	readonly p: number;
	/** Records of evidence behind `p`; 0 means only the prior. */
	readonly evidence: number;
	/** `role`: no word of the need decided it, but agents of the same role use it. */
	readonly reason: "named" | "learned" | "role" | "prior";
}

/** A server is handed over when the decider gives it at least this. */
export const DELIVER_AT = 0.5;
/** A prudent start: one call in four (Beta 1, 3). Nothing is handed over by the prior alone. */
const PRIOR_USED = 1;
const PRIOR_UNUSED = 3;
/** Distinct runs with a known outcome needed before word evidence can decide. */
const MIN_LEARNED_EVIDENCE = 3;
/** Runs of a role, with evidence about an item, before what that role uses decides alone. */
const MIN_ROLE_EVIDENCE = 3;
/** At most this many predicted servers: each one costs context in every request of the worker. */
const MAX_PREDICTED = 3;
const MAX_WORDS = 40;
/** The history read back: the last lines of the file. */
const MAX_HISTORY = 500;
const MAX_HISTORY_BYTES = 2_000_000;

const STOP = new Set(
	"the and for with that this from into have what when your you are was were will not but all any can its our out use using una uno los las del por para con que como sus esta este esto pero sin sobre entre cuando donde todo toda".split(" "),
);

/**
 * A word that announces a secret, also inside another (DB_PASSWORD, x-auth-token): the two words after it are dropped, whatever
 * they look like, so "clave: hunter22", "\"password\": \"x\"" and "Bearer token x" keep only the label. A word ending in "key"
 * counts only with = or : after it, so that "key points" stays.
 */
const SECRET_LABEL = /(^|[_.-])(password|passwd|passphrase|pwd|pass|contrasena|clave|token|secret|secreto|bearer|authorization|credentials?|credencial(es)?|pin)($|[_.-])/;
const KEY_VALUE = /([a-z0-9_.-]*key)\s*["']?\s*[:=]\s*["']?[^\s,;"']*/g;
const AFTER_LABEL = 2;

/** The words of a need that can tell one task from another. */
export function needWords(text: string): string[] {
	const seen = new Set<string>();
	const plain = text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(KEY_VALUE, " $1 ");
	let drop = 0;
	for (const raw of plain.split(/[^a-z0-9_.-]+/)) {
		if (!raw) continue;
		// Inside the words a label announced nothing is kept, not even one that looks like a label ("secret-hunter22"), and
		// such a word announces again.
		const dropping = drop > 0;
		if (dropping) drop -= 1;
		if (SECRET_LABEL.test(raw)) drop = AFTER_LABEL;
		if (dropping) continue;
		const word = raw.replace(/^[._-]+|[._-]+$/g, "");
		if (word.length < 3 || word.length > 40 || STOP.has(word) || /^\d+$/.test(word) || secretLike(word)) continue;
		seen.add(word);
		if (seen.size >= MAX_WORDS) break;
	}
	return [...seen];
}

/**
 * A word that may be a key, a token or an id rather than a word: it is not kept, because the record stays on disk.
 * Long runs of hex, a known key prefix, or a long mix of letters and digits.
 */
function secretLike(word: string): boolean {
	if (/^(sk|pk|rk|ghp|gho|ghs|github_pat|xox[abpr]|glpat|akia|eyj)[_-]?[a-z0-9]/.test(word) && word.length >= 12) return true;
	if (/^[0-9a-f]{12,}$/.test(word.replace(/[-_.]/g, ""))) return true;
	return word.length >= 16 && /\d/.test(word) && /[a-z]/.test(word);
}

function lower(names: readonly string[]): Set<string> {
	return new Set(names.map((name) => name.toLowerCase()));
}

/**
 * Predicts per offered server. A need that names the server gets it. Otherwise each word of the need that was seen
 * before with that server gives a Beta estimate of its use, and the strongest word decides.
 */
export function predictArmario(params: { readonly words: readonly string[]; readonly offer: readonly string[]; readonly harness: string; readonly history: readonly ArmarioRecord[]; readonly slot?: string }): ArmarioPrediction[] {
	return predictArmarioWith(params, "active");
}

/** The variant kept in shadow: pooled evidence over distinct runs, once at least three runs exist. */
export function predictArmarioShadow(params: { readonly words: readonly string[]; readonly offer: readonly string[]; readonly harness: string; readonly history: readonly ArmarioRecord[]; readonly slot?: string }): ArmarioPrediction[] {
	return predictArmarioWith(params, "shadow");
}

function predictArmarioWith(params: { readonly words: readonly string[]; readonly offer: readonly string[]; readonly harness: string; readonly history: readonly ArmarioRecord[]; readonly slot?: string }, mode: "active" | "shadow"): ArmarioPrediction[] {
	return params.offer.map((server) => {
		const name = server.toLowerCase();
		return predictOne(server, params, mode, (record) => {
			// A record says something about this server only where the server could have been called.
			if (!lower(record.offered).has(name)) return null;
			const yes = lower(record.used).has(name) || lower(record.asked).has(name) || lower(record.requested ?? []).has(name);
			const no = lower(record.delivered).has(name) && !yes && !lower(record.unknown).has(name);
			return { yes, no };
		});
	});
}

/**
 * Predicts per skill which ones to suggest. A skill read counts for it; one suggested and not read, against it. Only
 * runs that carried the armario count, because only there could the worker read a skill.
 */
export function predictSkills(params: { readonly words: readonly string[]; readonly skills: readonly string[]; readonly harness: string; readonly history: readonly ArmarioRecord[]; readonly slot?: string }): ArmarioPrediction[] {
	return predictSkillsWith(params, "active");
}

/** The skills variant kept in shadow: pooled evidence over distinct runs, once at least three runs exist. */
export function predictSkillsShadow(params: { readonly words: readonly string[]; readonly skills: readonly string[]; readonly harness: string; readonly history: readonly ArmarioRecord[]; readonly slot?: string }): ArmarioPrediction[] {
	return predictSkillsWith(params, "shadow");
}

function predictSkillsWith(params: { readonly words: readonly string[]; readonly skills: readonly string[]; readonly harness: string; readonly history: readonly ArmarioRecord[]; readonly slot?: string }, mode: "active" | "shadow"): ArmarioPrediction[] {
	return params.skills.map((skill) => {
		const name = skill.toLowerCase();
		return predictOne(skill, params, mode, (record) => {
			if (!record.brokered) return null;
			const yes = lower(record.readSkills ?? []).has(name);
			// A failed run may have stopped before it needed the skill.
			const no = !yes && record.ok && lower(record.suggestedSkills ?? []).has(name);
			return { yes, no };
		});
	});
}

/** The skills to suggest: the strongest that reach `DELIVER_AT`. */
export function chooseSkills(predictions: readonly ArmarioPrediction[]): string[] {
	return predictions
		.filter((prediction) => prediction.p >= DELIVER_AT)
		.sort((a, b) => b.p - a.p || b.evidence - a.evidence || a.server.localeCompare(b.server))
		.slice(0, MAX_PREDICTED)
		.map((prediction) => prediction.server);
}

/**
 * Active predictor: a name the need says gets it. Otherwise each word of the need seen before with it gives a Beta
 * estimate, and the strongest word decides. When no word of the need was seen with it, the role of the agent does: what
 * agents of that role used, once there are enough of them. That is how an agent gets beforehand what its kind of work needs.
 * Shadow predictor: each run that shares at least one word counts once and all matching runs pool their outcomes into one
 * Beta(1,3) estimate: p = (1 + weighted yes) / (4 + weighted yes + weighted no), once at least three runs exist. Runs whose
 * use is unknown teach nothing. When no matching run was seen, the role decides as above.
 */
function predictOne(
	item: string,
	params: { readonly words: readonly string[]; readonly harness: string; readonly history: readonly ArmarioRecord[]; readonly slot?: string },
	mode: "active" | "shadow",
	signal: (record: ArmarioRecord) => { readonly yes: boolean; readonly no: boolean } | null,
): ArmarioPrediction {
	const words = new Set(params.words);
	const harness = canonicalHarnessName(params.harness);
	const name = item.toLowerCase();
	if ([...words].some((word) => word === name || word.split(/[._-]/).includes(name))) return { server: item, p: 1, evidence: 0, reason: "named" };
	let best: ArmarioPrediction = { server: item, p: PRIOR_USED / (PRIOR_USED + PRIOR_UNUSED), evidence: 0, reason: "prior" };
	const role = params.slot ? roleOf(params.slot) : null;
	const byRole = { yes: 0, no: 0, runs: 0 };
	const perWord = new Map<string, { yes: number; no: number }>();
	const matched = { yes: 0, no: 0, cases: 0 };
	for (const record of params.history) {
		const shared = record.words.filter((word) => words.has(word));
		const sameRole = role !== null && roleOf(record.slot) === role;
		if (shared.length === 0 && !sameRole) continue;
		const seen = signal(record);
		if (!seen || (!seen.yes && !seen.no)) continue;
		// Another harness says less: its weight is half.
		const weight = canonicalHarnessName(record.harness) === harness ? 1 : 0.5;
		if (sameRole) {
			byRole.runs += 1;
			if (seen.yes) byRole.yes += weight;
			else byRole.no += weight;
		}
		if (mode === "active") {
			for (const word of shared) {
				const count = perWord.get(word) ?? { yes: 0, no: 0 };
				if (seen.yes) count.yes += weight;
				else count.no += weight;
				perWord.set(word, count);
			}
		} else if (shared.length > 0) {
			matched.cases += 1;
			if (seen.yes) matched.yes += weight;
			else matched.no += weight;
		}
	}
	if (mode === "active") {
		for (const count of perWord.values()) {
			const p = (PRIOR_USED + count.yes) / (PRIOR_USED + PRIOR_UNUSED + count.yes + count.no);
			const evidence = count.yes + count.no;
			if (p > best.p || (p === best.p && evidence > best.evidence)) best = { server: item, p, evidence, reason: "learned" };
		}
		// The role speaks only where the words of the need said nothing of it: what was seen with these words, used or not, is closer to this need.
		if (perWord.size === 0 && byRole.runs >= MIN_ROLE_EVIDENCE) {
			const p = (PRIOR_USED + byRole.yes) / (PRIOR_USED + PRIOR_UNUSED + byRole.yes + byRole.no);
			if (p > best.p) best = { server: item, p, evidence: byRole.yes + byRole.no, reason: "role" };
		}
		return best;
	}
	if (matched.cases >= MIN_LEARNED_EVIDENCE) {
		const p = (PRIOR_USED + matched.yes) / (PRIOR_USED + PRIOR_UNUSED + matched.yes + matched.no);
		return { server: item, p, evidence: matched.cases, reason: "learned" };
	}
	if (matched.cases === 0 && byRole.runs >= MIN_ROLE_EVIDENCE) {
		const p = (PRIOR_USED + byRole.yes) / (PRIOR_USED + PRIOR_UNUSED + byRole.yes + byRole.no);
		if (p > best.p) best = { server: item, p, evidence: byRole.yes + byRole.no, reason: "role" };
	}
	return best;
}

/**
 * What to hand over: at most `MAX_PREDICTED` predicted ones, strongest first, plus every one asked for. What is asked
 * is not capped here: `idu_do` already takes at most eight names.
 */
export function chooseArmario(predictions: readonly ArmarioPrediction[], asked: readonly string[]): { readonly predicted: string[]; readonly delivered: string[] } {
	const predicted = predictions
		.filter((prediction) => prediction.p >= DELIVER_AT)
		.sort((a, b) => b.p - a.p || b.evidence - a.evidence || a.server.localeCompare(b.server))
		.slice(0, MAX_PREDICTED)
		.map((prediction) => prediction.server);
	const delivered = [...predicted];
	for (const name of asked) if (!lower(delivered).has(name.toLowerCase())) delivered.push(name);
	return { predicted, delivered };
}

export interface ObservedTools {
	/** Every tool name the worker called, as its CLI wrote it. */
	readonly names: ReadonlySet<string>;
	/** Tools per server, where the CLI itself names the server (Codex). */
	readonly servers: ReadonlyMap<string, ReadonlySet<string>>;
}

/** Reads the tool calls of a run log: Codex, OpenCode, Pi and Claude write them differently. */
export function observeTools(log: string): ObservedTools {
	const names = new Set<string>();
	const servers = new Map<string, Set<string>>();
	for (const match of log.matchAll(/"type":"mcp_tool_call","server":"([^"]+)","tool":"([^"]+)"/g)) {
		const tools = servers.get(match[1]) ?? new Set<string>();
		tools.add(match[2]);
		servers.set(match[1], tools);
		names.add(match[2]);
	}
	for (const match of log.matchAll(/"(?:tool|toolName)":"([^"]+)"/g)) names.add(match[1]);
	for (const match of log.matchAll(/"type":"tool_use"[^{}]{0,200}?"name":"([^"]+)"/g)) names.add(match[1]);
	return { names, servers };
}

/** Tools every worker has without the armario: calling them says nothing about a server. */
const NATIVE_TOOLS = new Set(
	"bash shell exec read write edit multiedit patch apply_patch ls list glob grep find fetch webfetch websearch web_search todowrite todoread task subagent skill question ask_user_question view str_replace_editor".split(" "),
);

/** Which delivered servers the worker called, which it did not, and which the log cannot tell. */
export function attributeUse(params: { readonly delivered: readonly string[]; readonly harness: string; readonly observed: ObservedTools; readonly history: readonly ArmarioRecord[] }): { readonly used: string[]; readonly unused: string[]; readonly unknown: string[]; readonly tools: Record<string, string[]> } {
	const harness = canonicalHarnessName(params.harness);
	const names = [...params.observed.names];
	const knownTools = new Map<string, Set<string>>();
	for (const record of params.history) {
		for (const [server, tools] of Object.entries(record.tools)) {
			const set = knownTools.get(server.toLowerCase()) ?? new Set<string>();
			for (const tool of tools) set.add(tool);
			knownTools.set(server.toLowerCase(), set);
		}
	}
	const foreign = names.filter((name) => !NATIVE_TOOLS.has(name.toLowerCase()) && !/^idu[_-]?do$/i.test(name));
	const used: string[] = [];
	const unused: string[] = [];
	const unknown: string[] = [];
	const tools: Record<string, string[]> = {};
	// OpenCode and Claude put the server in front of each tool. Pi does not: there `codegraph_explore` is a tool name, not a prefix.
	const prefixesOf = (name: string): string[] => (harness === "opencode" ? [`${name}_`, `${name}.`] : harness === "claude" ? [`mcp__${name}__`] : []);
	for (const server of params.delivered) {
		const name = server.toLowerCase();
		const prefixes = prefixesOf(name);
		const prefixed = names.filter((tool) => prefixes.some((prefix) => tool.toLowerCase().startsWith(prefix)));
		const viaServer = [...params.observed.servers].filter(([seen]) => seen.toLowerCase() === name).flatMap(([, called]) => [...called]);
		if (prefixed.length > 0 || viaServer.length > 0) {
			used.push(server);
			// The name without the prefix is the one a harness without prefixes (Pi) shows.
			const bare = prefixed.map((tool) => {
				const lowerTool = tool.toLowerCase();
				const prefix = prefixes.find((candidate) => lowerTool.startsWith(candidate)) ?? "";
				return tool.slice(prefix.length);
			});
			tools[server] = [...new Set([...bare, ...viaServer])].sort();
			continue;
		}
		// Codex names the server of every call and OpenCode and Claude prefix it: no sign of it means it was not called.
		// Pi shows bare names: only a run that called nothing beyond its own tools proves it.
		const prefixing = harness === "codex" || harness === "opencode" || harness === "claude";
		// Where the CLI does not say the server, a tool name learned for it counts, if no other delivered server also has it.
		const learned = prefixing ? undefined : knownTools.get(name);
		const own = learned ? names.filter((tool) => learned.has(tool) && !params.delivered.some((other) => other.toLowerCase() !== name && knownTools.get(other.toLowerCase())?.has(tool))) : [];
		if (own.length > 0) {
			used.push(server);
			tools[server] = own.sort();
			continue;
		}
		if (prefixing ? names.length > 0 : foreign.length === 0 && names.length > 0) unused.push(server);
		else unknown.push(server);
	}
	return { used, unused, unknown, tools };
}

export function armarioPath(iduHome: string = getIduHome()): string {
	return join(podaLearningDir(iduHome), "armario.jsonl");
}

function isRecord(value: unknown): value is ArmarioRecord {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	const list = (key: string): boolean => Array.isArray(record[key]) && (record[key] as unknown[]).every((item) => typeof item === "string");
	const optionalList = (key: string): boolean => record[key] === undefined || list(key);
	const shadow = record.shadow as Record<string, unknown> | undefined;
	const shadowOk =
		shadow === undefined ||
		(typeof shadow === "object" && shadow !== null && Array.isArray(shadow.delivered) && shadow.delivered.every((item) => typeof item === "string") && Array.isArray(shadow.skills) && shadow.skills.every((item) => typeof item === "string"));
	return (
		typeof record.slot === "string" &&
		typeof record.harness === "string" &&
		["words", "offered", "predicted", "asked", "delivered", "used", "unknown"].every(list) &&
		["requested", "suggestedSkills", "readSkills"].every(optionalList) &&
		shadowOk &&
		typeof record.tools === "object" &&
		record.tools !== null &&
		typeof record.ok === "boolean"
	);
}

/** The last records. A broken line is skipped: one bad write must not blind the decider. */
export function readArmario(path: string = armarioPath()): ArmarioRecord[] {
	if (!existsSync(path)) return [];
	const fd = openSync(path, "r");
	let text: string;
	try {
		const size = fstatSync(fd).size;
		const length = Math.min(size, MAX_HISTORY_BYTES);
		const buffer = Buffer.alloc(length);
		readSync(fd, buffer, 0, length, size - length);
		text = buffer.toString("utf8");
		if (length < size) text = text.slice(text.indexOf("\n") + 1);
	} finally {
		closeSync(fd);
	}
	const records: ArmarioRecord[] = [];
	for (const line of text.split("\n").slice(-MAX_HISTORY)) {
		if (!line.trim()) continue;
		try {
			const value: unknown = JSON.parse(line);
			if (isRecord(value)) records.push(value);
		} catch {
			// skipped
		}
	}
	return records;
}

/** One line per delegation, appended: two terminals writing at once each keep their line. */
export function recordArmario(record: ArmarioRecord, path: string = armarioPath()): void {
	mkdirSync(dirname(path), { recursive: true });
	appendFileSync(path, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
}

/** What the reply of `idu_do` says about the armario, in one line. */
export function armarioLine(params: { readonly delivered: readonly string[]; readonly used: readonly string[]; readonly unknown: readonly string[]; readonly requested?: readonly string[]; readonly readSkills?: readonly string[]; readonly instructions?: boolean }): string {
	const used = lower(params.used);
	const unknown = lower(params.unknown);
	const parts = params.delivered.map((server) => `${server} (${used.has(server.toLowerCase()) ? "used" : unknown.has(server.toLowerCase()) ? "use unknown" : "not used"})`);
	const asked = [
		...(params.requested ?? []),
		...(params.readSkills ?? []).map((skill) => `skill ${skill}`),
		...(params.instructions ? ["the project's instructions"] : []),
	];
	const head = parts.length ? `armario: ${parts.join(", ")}` : "armario: nothing handed over";
	return asked.length ? `${head}; asked while working: ${asked.join(", ")}` : head;
}
