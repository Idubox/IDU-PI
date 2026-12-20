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

/** True when the request asks for something in the project to change. Some questions also match: it only adds a note. */
export function asksForChanges(request: string): boolean {
	const text = plain(request);
	return CHANGE.some((cue) => new RegExp(`(^|[^a-z])${cue}`).test(text));
}
