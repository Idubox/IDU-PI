/**
 * What a message says, told by its words, not by a model: whether it corrects the last result or goes on with it.
 */

/** Why a turn belongs to the task of the one before. */
export type PodaTurnLink = "continuation" | "correction" | "retry";

const plain = (text: string): string =>
	`${text
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/\s+/g, " ")} `;

/**
 * Phrases that say the last result was wrong, Spanish and English. Only plain ones: "no" alone, "mejor" or "en cambio" only
 * redirect, and "deshacer" or "revert" also name features and commits. After "no" a phrase is praise ("no está mal"), and
 * after a "qué" or "what" that asks, a question ("¿qué está mal?"); "creo que no funciona" still corrects.
 */
const CORRECTION = [
	"no funciona", "no funciono", "tampoco funciona", "no sirve", "no sirvio", "no anda", "sigue fallando", "sigue sin funcionar", "sigue roto", "sigue igual", "sigue mal",
	"esta mal", "estan mal", "salio mal", "hiciste mal", "te equivocaste", "se equivoco", "es incorrecto", "esta incorrecto",
	"no era eso", "no es lo que pedi", "no es lo que te pedi", "no es lo que queria", "rompiste", "se rompio", "esta roto", "eso es falso", "inventaste",
	"doesn't work", "does not work", "didn't work", "did not work", "not working", "still broken", "still failing", "is wrong", "that's wrong",
	"thats wrong", "is incorrect", "you broke", "broke it", "not what i asked",
];

/** What opens the next task: "ahora", "también" or "now", and then a request ("ahora arregla…", "also check…"). */
const NEXT_TASK = /^\W*(?:(?:ahora|tambien|ademas|luego|despues|now|also|next|por favor|please)\b[\s,]*)+/;
/**
 * Requests, as whole words: a verb that is also a noun or an interjection ("build", "test", "mira", "look") or a conjugation
 * ("creaste") says what happened, not what to do next.
 */
const REQUEST = new RegExp(
	`^(?:${[
		"implementa", "arregla", "arreglemos", "corrige", "corrijamos", "cambia", "cambiemos", "agrega", "agreguemos", "anade", "edita", "modifica", "elimina", "borra", "crea",
		"creemos", "escribe", "refactoriza", "instala", "actualiza", "renombra", "mueve", "compila", "genera", "resuelve", "resolvamos", "aplica", "pon", "quita", "revisa",
		"explica", "busca", "prueba", "haz", "fix", "implement", "add", "edit", "modify", "remove", "delete", "create", "refactor", "install", "rename", "generate",
		"resolve", "apply", "check", "review", "explain", "find", "try", "make", "update", "write", "change",
	].join("|")})\\b(?!')`,
);

/** Words that approve what was done: a message with them asks for the next thing ("perfecto, ahora el login no funciona"). */
const APPROVAL = ["perfecto", "perfect", "excelente", "excellent", "genial", "gracias", "thanks", "thank you", "bien hecho", "well done", "great", "buenisimo", "joya"];

/**
 * True when the message says that what was just done was wrong. Read by words, like the rest: it can miss and it can err, so
 * a message that also approves is not one.
 */
export function isCorrection(message: string): boolean {
	// "Qué" with its accent asks, wherever it is ("dime qué está mal"): it is marked as a question before the accents go.
	// "¿Por qué no funciona?" still says that it does not.
	const text = plain(message.replace(/(?<!\bpor)(^|[^a-záéíóúñ])qu[éÉ]/gi, "$1¿que")).replace(/[\u2019`]/g, "'");
	if (APPROVAL.some((word) => new RegExp(`(^|[^a-z])${word}($|[^a-z])`).test(text))) return false;
	// A message that opens with "ahora" or "también" and a request is the next task, whatever it says is broken:
	// "ahora arregla el login, no funciona". "Ahora el login no funciona" still corrects.
	const opening = NEXT_TASK.exec(text);
	if (opening && opening[0].length > 0) {
		const rest = text.slice(opening[0].length);
		if (REQUEST.test(rest)) return false;
	}
	return CORRECTION.some((cue) => new RegExp(`(^|[^a-z'])(?<!\\b(?:no|nothing|nada)(?: l[oa]s?)? |(?:^|¿)que |\\bwhat )${cue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z])`).test(text));
}

/** Said around the rest without changing what it asks. */
const BEFORE = /^(?:(?:ok|okay|si|yes|dale|vale|bueno|bien|perfecto|genial|gracias|thanks|please|por favor|porfa|porfavor) )+/;
const AFTER = /(?: (?:please|por favor|porfa|porfavor|gracias|thanks))+$/;
/** A yes to what was just proposed. */
const YES = /^(?:ok|okay|si|yes|dale|vale|adelante|procede|hazlo|hagamoslo|go ahead|do it|proceed)$/;
const AGAIN = /^(?:reintenta(?:lo)?|intentalo (?:de nuevo|otra vez|nuevamente)|vuelve a intentar(?:lo)?|prueba (?:de nuevo|otra vez)|hazlo (?:de nuevo|otra vez)|de nuevo|otra vez|retry|try again|again)$/;
const GO_ON =
	/^(?:continua|continue|continuemos|sigue|sigamos|prosigue|go on|keep going|carry on)(?: (?:(?:desde |por |en )?donde (?:quedaste|quedamos|lo dejaste|estabas|ibas)|con (?:eso|esto|lo mismo|lo pendiente|lo que estabas|lo que falta|la tarea|el trabajo)|where you left off|with (?:it|that)))?$/;

/**
 * How a message is tied to the last answer, or null. The whole message must say it: "continúa" does, and "continúa con el
 * login" may well be another task. A doubt keeps the turns apart. `repeated`: the message is, word for word, the last one.
 */
export function turnLink(message: string, repeated = false): PodaTurnLink | null {
	if (isCorrection(message)) return "correction";
	const words = plain(message).replace(/[^a-z0-9ñ' ]+/g, " ").replace(/ +/g, " ").trim();
	const core = words.replace(AFTER, "").replace(BEFORE, "");
	if (YES.test(core) || GO_ON.test(core)) return "continuation";
	return repeated || AGAIN.test(core) ? "retry" : null;
}
