/**
 * What a request asks of the project, told by its words, not by a model: whether it needs changes made. Used to say before
 * exploring that writing is off, so that a task is not explored twice only to be refused at the end.
 */

/** Verbs of change, Spanish and English. A cue matches at the start of a word: "implementa" also counts "implementar". */
const CHANGE = [
	"implementa", "arregla", "arreglemos", "corrige", "corrijamos", "cambia", "cambiemos", "agrega", "agreguemos", "anade", "edita", "modifica", "elimina", "borra",
	"crea ", "creemos", "escribe", "refactoriza", "instala", "actualiza", "renombra", "mueve", "compila", "genera", "resuelve", "resolvamos", "aplica", "pon ", "quita",
	"fix", "implement", "add ", "change", "edit", "modify", "remove", "delete", "create", "write", "refactor", "install", "update", "rename", "build", "generate", "resolve", "apply",
];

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

/** True when the request asks for something in the project to change. Some questions also match: it only adds a note. */
export function asksForChanges(request: string): boolean {
	const text = plain(request);
	return CHANGE.some((cue) => new RegExp(`(^|[^a-z])${cue}`).test(text));
}
