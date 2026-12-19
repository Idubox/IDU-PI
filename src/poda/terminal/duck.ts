/**
 * PODA terminal — the duck that swims in, and the word PODA that appears behind it.
 *
 * The art is the one of the reference page, drawn with half blocks: each cell holds two pixels, one above the other, so a pixel is
 * about square. The duck enters from the left, bobs on the water and leaves a wake; the letters fade in from the dark as it passes,
 * with their shadow, and a few sparkles light up at the end. Pure: the width and the time since the session began give the cells.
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
const SHADOW_NEAR = hex("#7751bc");
const WATER = hex("#72eed5");
const WATER_DIM = hex("#3d8f86");
const SPARKLE = hex("#75e2ca");
const BACKGROUND: Rgb = [9, 11, 28];

export const DUCK_WIDTH = Math.max(...DUCK.map((row) => row.length));
const DUCK_HEIGHT = DUCK.length;
/** Rows of pixels of the picture: the duck, and one more for it to bob. */
const PIXEL_ROWS = DUCK_HEIGHT + 2;
/** Rows of cells: two pixels each, and one of water. */
export const DUCK_ROWS = PIXEL_ROWS / 2;
/** How long the duck takes to cross. */
export const SPLASH_MS = 3600;
/** How long it keeps bobbing after it arrived, before the picture stays still. */
export const SPLASH_BOB_MS = 6000;

const GAP = 3;

/** Columns the word takes when each of its pixels is `scale` columns wide and `scale` pixels tall. */
export const lettersWidth = (scale: number): number => LETTERS.length * 7 * scale + (LETTERS.length - 1) * scale + 1;

/** The largest picture that fits, or null when not even the duck does. 0: the duck alone. */
export function splashScale(width: number): 3 | 2 | 1 | 0 | null {
	for (const scale of [3, 2, 1] as const) if (width >= lettersWidth(scale) + GAP + DUCK_WIDTH && 7 * scale + 1 <= PIXEL_ROWS) return scale;
	if (width >= DUCK_WIDTH) return 0;
	return null;
}

/** Columns that the picture takes at this width: the rest is margin. */
export function splashWidth(width: number): number {
	const scale = splashScale(width);
	if (scale === null) return 0;
	return scale === 0 ? DUCK_WIDTH : lettersWidth(scale) + GAP + DUCK_WIDTH;
}

const easeOut = (t: number): number => 1 - (1 - t) ** 3;
const mix = (from: Rgb, to: Rgb, amount: number): Rgb => {
	const t = Math.max(0, Math.min(1, amount));
	return [Math.round(from[0] + (to[0] - from[0]) * t), Math.round(from[1] + (to[1] - from[1]) * t), Math.round(from[2] + (to[2] - from[2]) * t)];
};
const same = (a: Rgb, b: Rgb): boolean => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

/** The cells of one frame, `width` columns wide: DUCK_ROWS rows of picture and one of water. */
export function buildSplash(width: number, elapsedMs: number): readonly (readonly DuckCell[])[] {
	const scale = splashScale(width);
	if (scale === null) return [];
	const t = Math.max(0, elapsedMs);
	const progress = easeOut(Math.min(1, t / SPLASH_MS));
	const word = scale === 0 ? 0 : lettersWidth(scale);
	// It comes in from outside the picture and stops to the right of the word.
	const startAt = -DUCK_WIDTH;
	const endAt = scale === 0 ? Math.max(0, Math.floor((width - DUCK_WIDTH) / 2)) : word + GAP;
	const duckAt = Math.round(startAt + progress * (endAt - startAt));
	const bobbing = t < SPLASH_MS + SPLASH_BOB_MS;
	const bob = bobbing ? Math.round((Math.sin(t / (t < SPLASH_MS ? 170 : 420)) + 1) / 2) : 0;
	const pixels: (Rgb | undefined)[][] = Array.from({ length: PIXEL_ROWS }, () => new Array<Rgb | undefined>(width).fill(undefined));
	const set = (x: number, y: number, color: Rgb): void => {
		if (x >= 0 && x < width && y >= 0 && y < PIXEL_ROWS) pixels[y]![x] = color;
	};

	if (scale > 0) {
		const height = 7 * scale;
		const top = Math.max(0, PIXEL_ROWS - 2 - height - 1);
		// A column of the word shows once the middle of the duck has passed it, and brightens over the next columns.
		const reveal = duckAt + Math.floor(DUCK_WIDTH / 2);
		const fadeColumns = 14;
		// A shadow as deep as a pixel of the letter: deeper would cover the small letters.
		const layers: readonly [number, Rgb | null][] = scale >= 2 ? [[2, SHADOW], [1, SHADOW_NEAR], [0, null]] : [[1, SHADOW], [0, null]];
		for (const [offset, layerColor] of layers) {
			LETTERS.forEach((letter, index) => {
				const left = index * 8 * scale;
				letter.forEach((row, y) => {
					for (let x = 0; x < 7; x++) {
						if (row[x] !== "1") continue;
						for (let sx = 0; sx < scale; sx++) {
							const column = left + x * scale + sx;
							if (column >= reveal) continue;
							const light = Math.min(1, (reveal - column) / fadeColumns);
							for (let sy = 0; sy < scale; sy++) set(column + offset, top + y * scale + sy + offset, mix(BACKGROUND, layerColor ?? LETTER_ROWS[y]!, light));
						}
					}
				});
			});
		}
		// When the duck has arrived, a few sparkles around the word.
		if (progress > 0.9) {
			const spots: readonly [number, number, number][] = [[1, 2, 0], [Math.floor(word * 0.45), 0, 1], [word - 3, 3, 2], [Math.floor(word * 0.25), PIXEL_ROWS - 3, 3]];
			for (const [x, y, phase] of spots) {
				// They twinkle while the duck bobs, then stay lit: the picture is still and nothing redraws.
				if (bobbing && Math.floor(t / 300 + phase) % 3 === 0) continue;
				set(x, y, SPARKLE);
				for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]] as const) set(x + dx, y + dy, mix(BACKGROUND, SPARKLE, 0.55));
			}
		}
	}

	DUCK.forEach((row, y) => {
		for (let x = 0; x < row.length; x++) {
			const color = PALETTE[row[x]!];
			if (color) set(duckAt + x, y + 1 - bob, color);
		}
	});

	const cells: DuckCell[][] = [];
	for (let row = 0; row < DUCK_ROWS; row++) {
		const line: DuckCell[] = [];
		for (let column = 0; column < width; column++) {
			const upper = pixels[row * 2]![column];
			const lower = pixels[row * 2 + 1]![column];
			if (!upper && !lower) line.push({ char: " " });
			else if (upper && lower) line.push(same(upper, lower) ? { char: "█", fg: upper } : { char: "▀", fg: upper, bg: lower });
			else if (upper) line.push({ char: "▀", fg: upper });
			else line.push({ char: "▄", fg: lower! });
		}
		cells.push(line);
	}
	// The water: a wake that trails behind the duck and fades, and small ripples ahead of it while it swims.
	const wave: DuckCell[] = [];
	const phase = Math.floor(t / 140);
	const moving = progress < 1;
	for (let column = 0; column < width; column++) {
		const behind = duckAt + 4 - column;
		const under = column >= duckAt && column < duckAt + DUCK_WIDTH - 4;
		const ahead = column - (duckAt + DUCK_WIDTH);
		if (under && (column + phase) % 4 < 2) wave.push({ char: "~", fg: WATER });
		else if (behind > 0 && behind < 24 && (column + phase) % 3 === 0) wave.push({ char: behind < 10 ? "~" : "·", fg: behind < 10 ? WATER : WATER_DIM });
		else if (moving && ahead >= 0 && ahead < 4 && (column + phase) % 2 === 0) wave.push({ char: "·", fg: WATER_DIM });
		else wave.push({ char: " " });
	}
	cells.push(wave);
	return cells;
}
