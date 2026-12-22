/**
 * What PODA remembers of earlier conversations in a project, handed to the orchestrator through `idu_do` when a request is
 * about them. Deciding is a sum of weighted cues, not a model: it costs nothing and answers at once, so an orchestrator does
 * not send agents for minutes to rebuild what PODA already holds.
 */
import type { PodaSessionMessage } from "./info.js";

export interface PodaRememberedSession {
	readonly cli: string;
	readonly id: string;
	readonly title: string;
	readonly modifiedAt: string;
	readonly messages: readonly PodaSessionMessage[];
}

/** Phrases about the conversations themselves, never about the code: one is enough, even to answer instead of an agent. */
const STRONG = [
	"sesion anterior", "conversacion anterior", "ultima sesion", "ultima conversacion", "la otra sesion", "sesion pasada", "donde quedamos", "en que quedamos",
	"lo que estabamos", "que estabamos", "estabamos haciendo", "lo que hicimos", "que hicimos", "lo que habiamos", "lo que dejamos", "que quedo pendiente", "quedo pendiente",
	"recuerdas", "te acuerdas", "previous session", "previous conversation", "last session", "last conversation", "last time", "where we left", "what we were doing",
	"what did we do", "what we did", "pick up where", "do you remember",
];
/** Words that also appear in tasks ("corrige lo pendiente antes de guardar"): two are needed, and they never hold back an agent. */
// A cue matches at the start of a word, so "retoma" also counts "retomar" and "retomemos": none is the start of another.
const WEAK = ["retoma", "anterior", "antes", "ayer", "seguir con", "sigamos", "continuar", "pendiente", "recordar", "acuerdate", "earlier", "continue", "pending", "remember", "yesterday", "previous", "resume"];
export const RECALL_THRESHOLD = 1;

const plain = (text: string): string =>
	text
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/\s+/g, " ");

/** A cue at the start of a word: "retoma" is also in "retomar", never in "pretoma". */
const has = (text: string, cue: string): boolean => new RegExp(`(^|[^a-z])${cue}`).test(text);

/** How strongly a request is about earlier work: 1 or more is enough to add the memory to a listing. */
export function recallScore(request: string): number {
	const text = plain(request);
	let score = 0;
	for (const cue of STRONG) if (has(text, cue)) score += 1;
	for (const cue of WEAK) if (has(text, cue)) score += 0.5;
	return score;
}

export function wantsRecall(request: string): boolean {
	return recallScore(request) >= RECALL_THRESHOLD;
}

/** Only a request that names the conversations themselves is answered from memory in place of an agent. */
export function asksAboutConversations(request: string): boolean {
	const text = plain(request);
	return STRONG.some((cue) => has(text, cue));
}

const MAX_SESSIONS = 3;
const MAX_MESSAGES = 8;
const MAX_MESSAGE_CHARS = 700;
const MAX_RECALL_CHARS = 9_000;

const one = (text: string, max: number): string => {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

/**
 * The text the orchestrator gets: the last conversations PODA had in this project, other than the one going on, newest
 * first, each with its last exchanges. Null when there are none.
 */
export function recallText(sessions: readonly PodaRememberedSession[], current?: { readonly cli?: string; readonly id?: string }): string | null {
	const earlier = sessions.filter((session) => !(session.cli === current?.cli && session.id === current?.id) && session.messages.length > 0).slice(0, MAX_SESSIONS);
	if (earlier.length === 0) return null;
	const parts = [
		"What PODA remembers of earlier conversations in this project: its own record of what the user asked and what was answered, newest conversation first. It came at once and spent nothing.",
		"Use it before sending agents to find out what was done: send one only for what is not here, or to check the project as it is now.",
	];
	let used = parts.join("\n").length;
	for (const session of earlier) {
		const lines = [`\n## ${one(session.title, 90)} · ${session.cli} · ${session.modifiedAt.slice(0, 16).replace("T", " ")}`];
		for (const message of session.messages.slice(-MAX_MESSAGES)) lines.push(`${message.role === "user" ? "User" : "Answer"}: ${one(message.text, MAX_MESSAGE_CHARS)}`);
		const block = lines.join("\n");
		if (used + block.length > MAX_RECALL_CHARS) break;
		parts.push(block);
		used += block.length;
	}
	return parts.length > 2 ? parts.join("\n") : null;
}
