/**
 * PODA terminal — the duck that swims, and the word PODA that appears behind it.
 *
 * The art is the one of the reference page, drawn with half blocks: each cell holds two pixels, one above the other. Pure: the width
 * and the time since the session began give the cells of the frame.
 */

export type Rgb = readonly [number, number, number];

export interface DuckCell {
	readonly char: string;
	readonly fg?: Rgb;
	readonly bg?: Rgb;
}

const hex = (value: string): Rgb => [parseInt(value.slice(1, 3), 16), parseInt(value.slice(3, 5), 16), parseInt(value.slice(5, 7), 16)];

const PALETTE: Readonly<Record<string, Rgb>> = {
	x: hex("#9863e8"), l: hex("#c8a0ff"), w: hex("#f2dbff"), n: hex("#1d1736"), d: hex("#6546ac"),
	b: hex("#514386"), c: hex("#72eed5"), y: hex("#ffcb72"), o: hex("#f69258"), p: hex("#fda5ee"),
};

const DUCK = [
	"         bbbbbbbbb",
	"       bblllllllllbb",
	"      blldddddddddllb",
	"     blddwwwwwwwwwddlb",
	"    bldwwwwwwwwwwwwdlb",
	"    blxwwwllllllllllxb",
	"    blwwllllllllllllll",
	"    blwllllllllwwlllll",
	"   nnnnnlllllllnnnllll",
	"  nbbbbbnnlllllnwnllll",
	"  nbcccbnllllllnnnlllyyyyyy",
	"  nbcccbnlllllllllllyyyyyyyy",
	"  nbcccbnllllppplllloooooo",
	"  nbbbbbnnllllllllllllyyy",
	"   nnnnnbxllllllllllxx",
	"ww     xbxxxxxxxxxxxx",
	"lww   xlbbllllllllxx",
	"xlwwwwlllbbbbnnnnnlx",
	"dxlllllllllllnccnlllx",
	" dxllwwwwlllllnnllllx",
	" dxlwwlllllxllllllllx",
	"  dxllllllllxxxxlllxd",
	"   dxxxxxxxxxxxxxxxd",
	"     ddddddddddddd",
];

const LETTERS: readonly (readonly string[])[] = [
	["1111110", "1100011", "1100011", "1111110", "1100000", "1100000", "1100000"],
	["0111110", "1100011", "1100011", "1100011", "1100011", "1100011", "0111110"],
	["1111100", "1100110", "1100011", "1100011", "1100011", "1100110", "1111100"],
	["0011100", "0110110", "1100011", "1100011", "1111111", "1100011", "1100011"],
];
const LETTER_ROWS = ["#eadbff", "#e0caff", "#d2b3ff", "#c69fff", "#bd91ff", "#b382ff", "#aa79fc"].map(hex);
const SHADOW = hex("#4a3279");
const WATER = hex("#72eed5");

export const DUCK_WIDTH = Math.max(...DUCK.map((row) => row.length));
export const DUCK_ROWS = DUCK.length / 2;
/** How long the duck takes to cross. After that the frame stays as it ended. */
export const SPLASH_MS = 3200;

const GAP = 2;

/** Columns the word takes at a scale of 1 or 2 columns for each pixel. */
export const lettersWidth = (scale: number): number => LETTERS.length * 7 * scale + (LETTERS.length - 1) * 3 + 1;

/** The widest frame that fits, or null when not even the duck does. */
export function splashScale(width: number): 2 | 1 | 0 | null {
	if (width >= lettersWidth(2) + GAP + DUCK_WIDTH) return 2;
	if (width >= lettersWidth(1) + GAP + DUCK_WIDTH) return 1;
	if (width >= DUCK_WIDTH) return 0;
	return null;
}

const ease = (t: number): number => 1 - (1 - t) ** 3;

/** The cells of one frame, `width` columns wide. Rows of the duck: DUCK_ROWS, and one more of water. */
export function buildSplash(width: number, elapsedMs: number): readonly (readonly DuckCell[])[] {
	const scale = splashScale(width);
	if (scale === null) return [];
	const rows = DUCK_ROWS + 1;
	const pixelRows = DUCK_ROWS * 2;
	const progress = ease(Math.min(1, Math.max(0, elapsedMs / SPLASH_MS)));
	const word = scale === 0 ? 0 : lettersWidth(scale);
	const travel = scale === 0 ? Math.max(0, width - DUCK_WIDTH) : word + GAP;
	const duckAt = Math.round(progress * travel);
	// The pixels of the picture: letters first, the duck over them.
	const pixels: (Rgb | undefined)[][] = Array.from({ length: pixelRows }, () => new Array<Rgb | undefined>(width).fill(undefined));
	if (scale > 0) {
		const top = Math.floor((pixelRows - 7) / 2);
		const reveal = duckAt + Math.floor(DUCK_WIDTH / 2);
		LETTERS.forEach((letter, index) => {
			const left = index * (7 * scale + 3);
			letter.forEach((row, y) => {
				for (let x = 0; x < 7; x++) {
					if (row[x] !== "1") continue;
					for (let sub = 0; sub < scale; sub++) {
						const column = left + x * scale + sub;
						if (column >= reveal) continue;
						if (pixels[top + y + 1]?.[column + 1] === undefined && column + 1 < reveal) pixels[top + y + 1]![column + 1] = SHADOW;
						pixels[top + y]![column] = LETTER_ROWS[y]!;
					}
				}
			});
		});
	}
	DUCK.forEach((row, y) => {
		for (let x = 0; x < row.length; x++) {
			const color = PALETTE[row[x]!];
			if (color && duckAt + x < width) pixels[y]![duckAt + x] = color;
		}
	});
	const cells: DuckCell[][] = [];
	for (let row = 0; row < DUCK_ROWS; row++) {
		const line: DuckCell[] = [];
		for (let column = 0; column < width; column++) {
			const upper = pixels[row * 2]![column];
			const lower = pixels[row * 2 + 1]![column];
			if (!upper && !lower) line.push({ char: " " });
			else if (upper && lower) line.push(upper === lower || (upper[0] === lower[0] && upper[1] === lower[1] && upper[2] === lower[2]) ? { char: "█", fg: upper } : { char: "▀", fg: upper, bg: lower });
			else if (upper) line.push({ char: "▀", fg: upper });
			else line.push({ char: "▄", fg: lower });
		}
		cells.push(line);
	}
	// The water: a wave under the duck that moves while it swims.
	const wave: DuckCell[] = [];
	const phase = Math.floor(elapsedMs / 160);
	for (let column = 0; column < width; column++) {
		const near = column >= duckAt - 2 && column < duckAt + DUCK_WIDTH + 2;
		wave.push(near && (column + phase) % 4 < 2 ? { char: "~", fg: WATER } : { char: " " });
	}
	cells.push(wave);
	return cells.slice(0, rows);
}
