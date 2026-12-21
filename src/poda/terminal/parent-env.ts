/**
 * PODA starts its orchestrator with a clean environment: OpenCode reads a private
 * configuration with only idu_do, Claude reads no CLAUDE.md. idu_do runs inside
 * that environment, and the agents it starts would inherit it: an OpenCode agent
 * would not know the user's providers ("Model unavailable") and a Claude agent
 * would not read the user's CLAUDE.md. So the orchestrator writes down what the
 * environment was before it cleaned it, and idu_do puts it back before it starts
 * anything: the agents get the user's own CLIs, with all their providers.
 *
 * Only the variables PODA itself changes can be put back: a note that names any
 * other (PATH, NODE_OPTIONS...) is refused whole, and nothing is changed.
 */

export const PODA_PARENT_ENV = "PODA_PARENT_ENV";

/** The variables PODA sets on a clean orchestrator. */
const RESTORABLE: ReadonlySet<string> = new Set([
	"XDG_CONFIG_HOME",
	"CLAUDE_CODE_DISABLE_CLAUDE_MDS",
	"MINIMAX_DATA_DIR",
	"CODEX_HOME",
	"KIMI_CODE_HOME",
	"QWEN_RUNTIME_DIR",
	"HOME",
	"USERPROFILE",
]);

/** The families of variables PODA drops from a clean orchestrator, by name. */
const FAMILIES = {
	opencode: /^OPENCODE_/i,
	kimi: /^KIMI_/i,
	qwen: /^QWEN_/i,
	codex: /^CODEX_/i,
	mcode: /^MINIMAX_/i,
} as const;
export type PodaEnvFamily = keyof typeof FAMILIES;

interface ParentEnvNote {
	/** Each variable the orchestrator changed or dropped, with its value before: null when it was not set. */
	readonly values: Record<string, string | null>;
	/** The family the orchestrator dropped; the ones the parent did not have are removed again. */
	readonly family: PodaEnvFamily | null;
}

const restorable = (name: string, family: PodaEnvFamily | null): boolean => RESTORABLE.has(name.toUpperCase()) || (family !== null && FAMILIES[family].test(name));

/** What the environment was for the variables the orchestrator sets (`changed`) or drops (`family`). */
export function parentEnvNote(changed: readonly string[], family: PodaEnvFamily | null, env: NodeJS.ProcessEnv = process.env): string {
	const values: Record<string, string | null> = {};
	for (const name of changed) {
		if (!restorable(name, family)) throw new Error(`PODA no sabe devolver la variable ${name} a los agentes.`);
		values[name] = env[name] ?? null;
	}
	if (family) for (const [name, value] of Object.entries(env)) if (value !== undefined && FAMILIES[family].test(name)) values[name] = value;
	const note: ParentEnvNote = { values, family };
	return JSON.stringify(note);
}

function readNote(raw: string): ParentEnvNote | null {
	let note: unknown;
	try {
		note = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!note || typeof note !== "object" || Array.isArray(note)) return null;
	const { values, family } = note as { values?: unknown; family?: unknown };
	if (family !== null && !(typeof family === "string" && Object.hasOwn(FAMILIES, family))) return null;
	if (!values || typeof values !== "object" || Array.isArray(values)) return null;
	for (const [name, value] of Object.entries(values)) {
		// A NUL cannot live in an environment: such a value is not one PODA wrote down.
		if (value !== null && (typeof value !== "string" || value.includes("\0"))) return null;
		if (!restorable(name, family as PodaEnvFamily | null)) return null;
	}
	return { values: values as Record<string, string | null>, family: family as PodaEnvFamily | null };
}

/** Puts back the environment the orchestrator had before PODA cleaned it. A missing, broken or foreign note changes nothing. */
export function restoreParentEnv(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env[PODA_PARENT_ENV];
	delete env[PODA_PARENT_ENV];
	if (!raw) return false;
	const note = readNote(raw);
	if (!note) return false;
	if (note.family) {
		const family = FAMILIES[note.family];
		for (const name of Object.keys(env)) if (family.test(name) && !Object.hasOwn(note.values, name)) delete env[name];
	}
	for (const [name, value] of Object.entries(note.values)) {
		if (value === null) delete env[name];
		else env[name] = value;
	}
	return true;
}
