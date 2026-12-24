/**
 * PODA terminal — what the user writes to the orchestrator while it works.
 *
 * The screen and `idu_do` are two processes. Each turn has a folder of its own, with a name nobody can guess, that only the screen and
 * the `idu_do` of that turn know: one file for each message, signed with a key of that turn. A message is in one state at a time, which
 * is the end of the name of its file, and it only changes by a rename: of two that want the same message, one gets it.
 *
 *   .json   written by the screen, nobody took it
 *   .taken  `idu_do` took it for a result
 *   .back   the screen took it back
 *
 * That a pipe accepted a result does not say that the orchestrator read it, and between processes nothing can promise exactly one
 * delivery. So the rule is: no message is lost in silence, and none is sent twice by itself.
 *
 *   - Delivered: the screen saw the receipt of the message in what the orchestrator prints. The receipt goes in the result, next to the
 *     message, and only the screen and `idu_do` can make it.
 *   - Not delivered: nobody took it. The screen sends it as the next message, or gives it back.
 *   - Not confirmed: it was taken and no receipt was seen. The screen says so and the user decides whether to send it again.
 *
 * No agent is told of the folder or the key: `idu_do` drops both from its environment before it starts anyone.
 */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { getIduHome } from "../../config-defaults.js";

export const PODA_INBOX_ENV = "PODA_DO_INBOX";
export const PODA_INBOX_KEY_ENV = "PODA_DO_INBOX_KEY";
export const PODA_LIVE_MESSAGES_ENV = "PODA_CLAUDE_LIVE_MESSAGES";
const LIVE_MESSAGES_PREF = "claudeLiveMessages";

/** The terminal's settings file in IDU_HOME, where the preference lives. */
export function podaLiveMessagesPrefPath(): string {
	return join(getIduHome(), "poda", "terminal.json");
}

export function readClaudeLiveMessagesPreference(path = podaLiveMessagesPrefPath()): boolean {
	try {
		const saved = JSON.parse(readFileSync(path, "utf8")) as { [LIVE_MESSAGES_PREF]?: unknown };
		return saved?.[LIVE_MESSAGES_PREF] === true;
	} catch {
		return false;
	}
}

/** Saves the preference, keeping the other settings of the file. It throws when the file is there and cannot be read: it is not written over. */
export function saveClaudeLiveMessagesPreference(enabled: boolean, path = podaLiveMessagesPrefPath()): void {
	let saved: object = {};
	if (existsSync(path)) {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`Ajustes dañados: ${path}`);
		saved = parsed;
	}
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify({ ...saved, [LIVE_MESSAGES_PREF]: enabled }, null, 2)}\n`, "utf8");
}

/** `PODA_CLAUDE_LIVE_MESSAGES=1` or `0` wins; without it, the saved preference, off by default. */
export function claudeLiveMessagesEnabled(env: NodeJS.ProcessEnv = process.env, path = podaLiveMessagesPrefPath()): boolean {
	const flag = env[PODA_LIVE_MESSAGES_ENV]?.trim();
	if (flag === "1") return true;
	if (flag === "0") return false;
	return readClaudeLiveMessagesPreference(path);
}

/** What may wait at once. Together they still fit in the command line that sends them as one message when the turn ends. */
export const INBOX_MAX_MESSAGES = 20;
export const INBOX_MAX_CHARS = 20_000;
/** A file longer than this is not one of the screen: the longest message, with every character escaped, is shorter. */
const MAX_FILE_BYTES = 8 * INBOX_MAX_CHARS;
/** How often a call that waits looks for a message. */
const LOOK_EVERY_MS = 200;
const RENAME_TRIES = 40;
const RENAME_PAUSE_MS = 5;
const DIR_NAME = /^inbox-(\d+)-[0-9a-f]{32}$/;

export interface PodaInboxAddress {
	readonly dir: string;
	readonly key: string;
}

export interface PodaHeldMessage {
	readonly id: string;
	readonly text: string;
}

interface OutboxItem extends PodaHeldMessage {
	readonly seq: number | null;
	readonly uuid: string;
	/** It was written to the CLI's stdin: without a receipt it is not sent again by itself. */
	sent: boolean;
}

/** The uuid of a top-level replay of a user message, or null. Nothing inside a tool result or text is read as one. */
function replayUuidOf(line: string): string | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return null;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
	const event = parsed as Record<string, unknown>;
	if (event.type !== "user" || event.isReplay !== true || typeof event.uuid !== "string" || !event.uuid) return null;
	if (event.parent_tool_use_id !== undefined && event.parent_tool_use_id !== null) return null;
	const message = event.message;
	if (typeof message !== "object" || message === null || Array.isArray(message)) return null;
	const { role, content } = message as Record<string, unknown>;
	if (role !== "user" || !Array.isArray(content)) return null;
	const blocks = content.filter((block): block is Record<string, unknown> => typeof block === "object" && block !== null && !Array.isArray(block));
	if (blocks.some((block) => block.type === "tool_result" || block.type === "toolResult")) return null;
	return blocks.some((block) => block.type === "text" && typeof block.text === "string") ? event.uuid : null;
}

const fileOf = (seq: number, state: "json" | "taken" | "back"): string => `${String(seq).padStart(6, "0")}.${state}`;

const signatureOf = (address: PodaInboxAddress, seq: number, text: string, critico: boolean): string =>
	createHmac("sha256", address.key).update(JSON.stringify([basename(address.dir), seq, text, critico])).digest("hex");

/** What the result that carries a message says of it: seen in the output of the orchestrator, it proves that the result arrived. */
const receiptOf = (address: PodaInboxAddress, seq: number): string => createHmac("sha256", address.key).update(JSON.stringify(["receipt", basename(address.dir), seq])).digest("hex").slice(0, 32);

/** True when this rename happened. False when the file was not there any more, or could not be moved. */
function moved(from: string, to: string): boolean {
	try {
		renameSync(from, to);
		return true;
	} catch {
		return false;
	}
}

/** Folders that a screen left because it was ended by force: those whose process is not there. */
function sweep(root: string): void {
	try {
		for (const name of readdirSync(root)) {
			const pid = Number(DIR_NAME.exec(name)?.[1] ?? 0);
			if (!pid || pid === process.pid) continue;
			try {
				process.kill(pid, 0);
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code === "ESRCH") rmSync(join(root, name), { recursive: true, force: true });
			}
		}
	} catch {
		// They are looked at again with the next message.
	}
}

/** The side of the screen, for one turn. Nothing touches the disk until there is a message. Never throws. */
export class PodaTurnOutbox {
	public readonly address: PodaInboxAddress;
	private readonly root: string;
	/** Native delivery: a replay line with the top-level uuid is the only receipt; old HMAC receipts do not count. */
	private native = false;
	/** Not known to be delivered. Without a `seq`, it was never written. */
	private items: OutboxItem[] = [];
	/** Taken or written to stdin before the turn was over, without a receipt so far. */
	private doubtful: OutboxItem[] = [];
	/** Delivered and not told yet by `collect`. */
	private news: PodaHeldMessage[] = [];
	private count = 0;
	private seq = 0;
	/** False from the first message that could not be written, or once it was withdrawn: the rest wait here, so that their order holds. */
	private open = true;
	/** What was delivered, in order: it belongs to the record of this turn. */
	private readonly given: PodaHeldMessage[] = [];

	public constructor(root = join(getIduHome(), "runtime", "poda-terminal")) {
		this.root = root;
		this.address = { dir: join(root, `inbox-${process.pid}-${randomBytes(16).toString("hex")}`), key: randomBytes(32).toString("hex") };
	}

	public get waiting(): number {
		return this.items.length;
	}

	public get delivered(): readonly PodaHeldMessage[] {
		return this.given;
	}

	/** After `withdraw`: those that may have been delivered or not. They are never sent again by themselves. */
	public get unconfirmed(): readonly PodaHeldMessage[] {
		return this.doubtful;
	}

	/** The turn delivers through the CLI's stdin; fixed when the turn starts. */
	public useNative(): void {
		this.native = true;
	}

	/** Every line that the orchestrator prints goes through here, also after `withdraw`: only a replay with the message's top-level uuid is proof. */
	public heard(line: string): void {
		if (this.native) {
			const uuid = replayUuidOf(line);
			if (uuid === null) return;
			const known = [...this.doubtful, ...this.items].filter((item) => item.uuid === uuid);
			if (known.length === 0) return;
			this.settle(known);
			// No longer waiting, but `idu_do` may not have seen it yet: what it asks for (only paid models, a source) holds for the whole turn.
			for (const { seq } of known) if (seq !== null) moved(join(this.address.dir, fileOf(seq, "json")), join(this.address.dir, fileOf(seq, "taken")));
			return;
		}
		const known = [...this.doubtful, ...this.items].filter(({ seq }) => seq !== null && line.includes(receiptOf(this.address, seq)));
		if (known.length === 0) return;
		this.settle(known);
	}

	private settle(known: readonly OutboxItem[]): void {
		this.doubtful = this.doubtful.filter((item) => !known.includes(item));
		this.items = this.items.filter((item) => !known.includes(item));
		this.given.push(...known);
		this.news.push(...known);
	}

	/** Keeps a message for this turn and returns its id, or null when there is no room for it. */
	public add(text: string, critico: boolean): string | null {
		if (this.items.length >= INBOX_MAX_MESSAGES || this.items.reduce((sum, item) => sum + item.text.length, text.length) > INBOX_MAX_CHARS) return null;
		const id = `${basename(this.address.dir)}:${++this.count}`;
		this.items.push({ id, text, seq: this.open ? this.write(text, critico) : null, uuid: randomUUID(), sent: false });
		return id;
	}

	private find(id: string): OutboxItem | undefined {
		return this.items.find((item) => item.id === id) ?? this.doubtful.find((item) => item.id === id);
	}

	/** The top-level uuid of the message's JSON line. */
	public uuidOf(id: string): string | null {
		return this.find(id)?.uuid ?? null;
	}

	/** True when the message has a file that `idu_do` can see. */
	public written(id: string): boolean {
		const item = this.find(id);
		return item !== undefined && item.seq !== null;
	}

	/** It was written to the CLI's stdin. */
	public markSent(id: string): void {
		const item = this.find(id);
		if (item) item.sent = true;
	}

	/** The write failed: it certainly did not leave, so it can go with the next turn. */
	public markUnsent(uuid: string): void {
		const item = [...this.items, ...this.doubtful].find((candidate) => candidate.uuid === uuid);
		if (item) item.sent = false;
	}

	private write(text: string, critico: boolean): number | null {
		const seq = this.seq + 1;
		const { dir } = this.address;
		try {
			if (!existsSync(dir)) {
				mkdirSync(this.root, { recursive: true });
				sweep(this.root);
				mkdirSync(dir, { mode: 0o700 });
			}
			// Whole or not at all: it gets the name that `idu_do` looks for once it is written.
			const draft = join(dir, `${seq}.draft`);
			writeFileSync(draft, JSON.stringify({ seq, text, critico, mac: signatureOf(this.address, seq, text, critico) }), { encoding: "utf8", flag: "wx", mode: 0o600 });
			renameSync(draft, join(dir, fileOf(seq, "json")));
			this.seq = seq;
			return seq;
		} catch {
			this.open = false;
			return null;
		}
	}

	/** The messages known to be delivered since the last time this was asked. */
	public collect(): readonly PodaHeldMessage[] {
		return this.news.splice(0);
	}

	/**
	 * Takes back what nobody took, in order, and removes the folder. From here nothing can be taken in this turn: what is added later only
	 * waits here, for the next time this is called. What was taken without a receipt is in `unconfirmed`.
	 */
	public withdraw(): readonly PodaHeldMessage[] {
		this.open = false;
		const back: OutboxItem[] = [];
		const doubtful: OutboxItem[] = [];
		for (const item of this.items) {
			if (item.sent) doubtful.push(item);
			else if (item.seq === null || this.takeBack(item.seq)) back.push(item);
			else doubtful.push(item);
		}
		this.doubtful.push(...doubtful);
		this.items = [];
		try {
			rmSync(this.address.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
		} catch {
			// The next screen that writes a message removes it.
		}
		return back;
	}

	/** True only when it is certain that no result carries it. */
	private takeBack(seq: number): boolean {
		const at = (state: Parameters<typeof fileOf>[1]): string => join(this.address.dir, fileOf(seq, state));
		for (let tries = 0; tries < RENAME_TRIES; tries++) {
			if (moved(at("json"), at("back"))) return true;
			if (!existsSync(at("json"))) return false;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_PAUSE_MS);
		}
		return false;
	}
}

export interface PodaTakenMessages {
	readonly texts: readonly string[];
	/** They go in the result, so that the screen knows that it arrived. */
	readonly receipts: readonly string[];
	/** The result that carries them will not leave: they wait again for the next one. */
	release(): void;
}

/** The side of `idu_do`. Never throws. */
export class PodaUserInbox {
	private readonly known = new Map<number, { readonly text: string; readonly critico: boolean } | null>();
	private readonly spent = new Set<number>();
	/** Texts already taken and still waiting: an authorization in this turn may still use their URLs. */
	private readonly seen: string[] = [];
	private readonly watchers = new Set<() => void>();
	private timer: NodeJS.Timeout | null = null;
	/** The user wrote something that only paid models may see: it holds for what is delegated from then on. */
	public critico = false;

	public constructor(private readonly address: PodaInboxAddress) {}

	/**
	 * Reads one file of the folder: null when it is not a message that the screen of this turn wrote there, or is not there any more.
	 * `unreadable`: the system did not let it be read now, so nothing is known of it.
	 */
	private read(seq: number, state: "json" | "taken" = "json"): { readonly text: string; readonly critico: boolean } | null | "unreadable" {
		const path = join(this.address.dir, fileOf(seq, state));
		let fd: number | null = null;
		let raw: string;
		try {
			if (!lstatSync(path).isFile()) return null;
			fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
			const { size } = fstatSync(fd);
			if (size > MAX_FILE_BYTES) return null;
			const buffer = Buffer.alloc(size);
			// The screen writes it whole before it has this name: one that comes short was not read well.
			if (readSync(fd, buffer, 0, size, 0) !== size) return "unreadable";
			raw = buffer.toString("utf8");
		} catch (err) {
			return (err as NodeJS.ErrnoException).code === "ENOENT" ? null : "unreadable";
		} finally {
			if (fd !== null) closeSync(fd);
		}
		try {
			const { text, critico, mac, seq: said } = JSON.parse(raw) as { text?: unknown; critico?: unknown; mac?: unknown; seq?: unknown };
			if (said !== seq || typeof text !== "string" || typeof critico !== "boolean" || typeof mac !== "string") return null;
			const [given, own] = [Buffer.from(mac), Buffer.from(signatureOf(this.address, seq, text, critico))];
			return given.length === own.length && timingSafeEqual(given, own) ? { text, critico } : null;
		} catch {
			return null;
		}
	}

	/** The messages that nobody took, oldest first, up to the first that cannot be read now: those after it wait, so that the order holds. */
	private pending(): { readonly seq: number; readonly text: string; readonly critico: boolean }[] {
		let names: string[];
		try {
			names = readdirSync(this.address.dir);
		} catch {
			// No folder: the user has written nothing.
			return [];
		}
		const found: { seq: number; text: string; critico: boolean }[] = [];
		for (const seq of names.flatMap((name) => (/^\d{6}\.json$/.test(name) ? [Number(name.slice(0, 6))] : [])).sort((a, b) => a - b)) {
			if (this.spent.has(seq)) continue;
			const message = this.known.get(seq) ?? this.read(seq);
			if (message === "unreadable") break;
			if (message) {
				this.known.set(seq, message);
				found.push({ seq, ...message });
			}
		}
		return found;
	}

	/** Takes every message that waits, in order, for the result that is about to leave. Null when there is none. */
	public take(): PodaTakenMessages | null {
		const taken: { readonly seq: number; readonly text: string }[] = [];
		const at = (seq: number, state: Parameters<typeof fileOf>[1]): string => join(this.address.dir, fileOf(seq, state));
		for (const message of this.pending()) {
			// The one before it could not be taken: this one waits, or they would arrive in another order.
			if (!moved(at(message.seq, "json"), at(message.seq, "taken"))) break;
			this.spent.add(message.seq);
			this.seen.push(message.text);
			if (message.critico) this.critico = true;
			taken.push(message);
		}
		if (taken.length === 0) return null;
		let settled = false;
		const release = (): void => {
			if (settled) return;
			settled = true;
			for (const { seq } of taken) if (moved(at(seq, "taken"), at(seq, "json"))) this.spent.delete(seq);
		};
		return { texts: taken.map(({ text }) => text), receipts: taken.map(({ seq }) => receiptOf(this.address, seq)), release };
	}

	/** Every text of the user received in this turn so far, taken or still waiting. Does not consume anything. */
	public messages(): readonly string[] {
		const pending = this.pending();
		this.learnDelivered();
		for (const message of pending) if (message.critico) this.critico = true;
		return [...new Set([...this.seen, ...pending.map((message) => message.text)])];
	}

	/** True while there is a message that the orchestrator has not received. */
	public get waiting(): boolean {
		return this.pending().length > 0;
	}

	/** Those that reached the orchestrator by another way (its own input) without passing through here. */
	private learnDelivered(): void {
		let names: string[];
		try {
			names = readdirSync(this.address.dir);
		} catch {
			return;
		}
		for (const name of names.sort()) {
			if (!/^\d{6}\.taken$/.test(name)) continue;
			const seq = Number(name.slice(0, 6));
			if (this.spent.has(seq)) continue;
			const message = this.known.get(seq) ?? this.read(seq, "taken");
			if (!message || message === "unreadable") continue;
			this.spent.add(seq);
			this.seen.push(message.text);
			if (message.critico) this.critico = true;
		}
	}

	/** Calls once, as soon as there is a message. Every call that waits is told, whichever takes it. Returns how to stop looking. */
	public watch(arrived: () => void): () => void {
		this.watchers.add(arrived);
		const look = (): void => {
			if (this.pending().length === 0) return;
			const all = [...this.watchers];
			this.watchers.clear();
			this.rest();
			for (const tell of all) tell();
		};
		this.timer ??= setInterval(look, LOOK_EVERY_MS);
		// One that was already there does not wait for the first look.
		queueMicrotask(() => {
			if (this.watchers.has(arrived)) look();
		});
		return () => {
			this.watchers.delete(arrived);
			this.rest();
		};
	}

	private rest(): void {
		if (this.watchers.size > 0 || !this.timer) return;
		clearInterval(this.timer);
		this.timer = null;
	}
}

/**
 * The inbox of this turn, as the screen said it in the environment, and nothing left there: whoever is started from this process
 * inherits its environment, and no agent may write to the orchestrator as if it were the user.
 */
export function takeUserInbox(env: NodeJS.ProcessEnv = process.env): PodaUserInbox | undefined {
	const [dir, key] = [env[PODA_INBOX_ENV], env[PODA_INBOX_KEY_ENV]];
	delete env[PODA_INBOX_ENV];
	delete env[PODA_INBOX_KEY_ENV];
	return dir && key && isAbsolute(dir) && DIR_NAME.test(basename(dir)) && /^[0-9a-f]{64}$/.test(key) ? new PodaUserInbox({ dir, key }) : undefined;
}

export function inboxEnv(address: PodaInboxAddress | undefined): Record<string, string> {
	return address ? { [PODA_INBOX_ENV]: address.dir, [PODA_INBOX_KEY_ENV]: address.key } : {};
}
