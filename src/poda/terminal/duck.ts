/**
 * PODA terminal — the circular crest emblem and geometric PODA wordmark splash.
 *
 * Drawn with half-block pixels (▀ ▄ █) so each terminal cell holds two roughly square pixels.
 * Animation sequence (3.6 s total, then completely still forever):
 *   0 ..  650 ms : silver outer ring sweeps clockwise from 12 o'clock
 * 450 .. 1150 ms : deep navy disc (#2a2860 -> #1b1a44) fills in
 * 950 .. 1550 ms : duck silhouette (body, neck, head, eye, beak) emerges
 * 1350 .. 2350 ms : raised wing unfolds upward around its shoulder pivot
 * 1950 .. 2950 ms : PODA geometric wordmark sweeps in left-to-right, then rule + tagline
 * 2950 .. 3600 ms : one subtle diagonal specular glint passes across ring & letters
 *
 * Pure: no I/O; width and elapsed milliseconds deterministically produce every cell.
 */

export type Rgb = readonly [number, number, number];

export interface DuckCell {
	readonly char: string;
	readonly fg?: Rgb;
	readonly bg?: Rgb;
}

const hex = (value: string): Rgb => [
	parseInt(value.slice(1, 3), 16),
	parseInt(value.slice(3, 5), 16),
	parseInt(value.slice(5, 7), 16),
];

/** Terminal background (#090b1c) used only as fade origin; blank cells stay uncolored. */
const BACKGROUND: Rgb = [9, 11, 28];

/** Deep navy disc gradient (#2a2860 top to #1b1a44 bottom). */
const DISC_TOP = hex("#2a2860");
const DISC_BOTTOM = hex("#1b1a44");

/** Crisp sports-crest metallic/feather palette, sampled from the PODA duck logo. */
const EMBLEM_PALETTE: Readonly<Record<string, Rgb>> = {
	W: hex("#f8fafd"), // pure white highlight
	S: hex("#e0e5ee"), // bright silver-white
	L: hex("#b9c2d2"), // cool light grey feather shade
	M: hex("#8892a8"), // medium slate shadow
	D: hex("#525b76"), // dark slate contour edge
	K: hex("#0c1024"), // fierce eye pupil / dark ink
};

const RING_HI = hex("#ecf0f8");
const RING_LO = hex("#929aae");
const RULE_COLOR = hex("#58617c");
const TAGLINE_COLOR = hex("#8e97b2");
const TAGLINE_WIDE = "m e t a - h a r n e s s";
const TAGLINE_COMPACT = "meta-harness";

/**
 * 34x34 pixel emblem sampled from the PODA duck logo and refined for crisp 1px ring,
 * sculpted raised feathers, fierce serious eye, and long sharp beak facing right.
 * Legend: ' ' outside disc, 'R' silver ring, '.' deep navy disc, W/S/L/M/D/K duck tones.
 */
const EMBLEM: readonly string[] = [
	"             RRRRRRRR             ",
	"          RRR........RRR          ",
	"        RR..............RR        ",
	"       R....M..SWSWWLSD...R       ",
	"      R....SSLWWWWWS.......R      ",
	"     R..MDWW.WWWWWM.........R     ",
	"    R..SLSWLWWWWWL...........R    ",
	"   R..LWLWWWWWSSWM............R   ",
	"  R..DWWLWSWLLLWM..............R  ",
	"  R.SLWWLWSMDLWL...............R  ",
	" R.DWSSWSLDSWWW.................R ",
	" R.DWWLWLDSWSSD....DLLM.........R ",
	" RMLLWWMMSWDS....DLSLMSWM.......R ",
	"R.LWLLWMLWLLM...LSMDLMDDL........R",
	"R..WWWLMWWLS...MS.LWWSWKMSD......R",
	"R.SMSWWLSWLS...S.SWWWWWSDMM......R",
	"R.WWWSLLSSLWD.MMMWSWWWWWWWLD.....R",
	"R..SWWSLSWLWS.SDLL.DDLWWSSWSD....R",
	"R.SLLLLLMSWSWLM.DS....DDDSWWWW...R",
	"R.LWWWWLMLSWWWL..LSDD.....DMSWWS.R",
	"R..MLLSLMMDMLSWWMDLSL........DDD.R",
	" R.SWWSSSLSSSSSWWLMLSL..........R ",
	" R..MSWWSWWMMMMLWWL.............R ",
	" R..SWWLWSLDLSWWWWWWL...........R ",
	"  R.DMDSSLSSWWWWWWWWWSSWS......R  ",
	"  R..MLMMWLSWWWWWWWWWWWWW......R  ",
	"   RMMDLSMLWWWWWWWWWWWWWWD....R   ",
	"    R.WL.DLSWWWWWWWWWWWWSD...R    ",
	"     RSD.DSWSSSSWWWWWWWWL...R     ",
	"      R..MLDLWWWSSWWWSWS...R      ",
	"       R...SWSSSWWWWWWSD..R       ",
	"        RR....LWWWWWLL..RR        ",
	"          RRR.MMMMM..RRR          ",
	"             RRRRRRRR             ",
];

export const DUCK_WIDTH = EMBLEM[0]!.length;
const PIXEL_ROWS = EMBLEM.length;
/** Cell rows: two pixel rows per half-block row, no water line. */
export const DUCK_ROWS = PIXEL_ROWS / 2;

const CX = (DUCK_WIDTH - 1) / 2;
const CY = (PIXEL_ROWS - 1) / 2;

/** Shoulder pivot around which the raised wing sweeps upward during its reveal. */
const WING_PIVOT_X = 14;
const WING_PIVOT_Y = 21;

/** Primary emblem & wordmark reveal duration (ms). */
export const SPLASH_MS = 3200;
/** Final subtle specular glint tail (ms), after which the picture is strictly still. */
export const SPLASH_BOB_MS = 400;
const TOTAL_MS = SPLASH_MS + SPLASH_BOB_MS;

const GAP = 4;

interface WordmarkSpec {
	readonly letterWidth: number;
	readonly tracking: number;
	readonly letterHeight: number;
	/** Top pixel row for the letter bitmap inside the 34-pixel emblem canvas. */
	readonly topPixel: number;
	/** Cell row (0-indexed) for the thin horizontal rule. */
	readonly ruleRow: number;
	/** Cell row (0-indexed) for the dim silver tagline. */
	readonly taglineRow: number;
	readonly tagline: string;
	readonly glyphs: readonly (readonly string[])[];
}

/** Wide geometric capitals: '#' solid core, '+' soft 60% bevel/AA edge. */
const WORDMARKS: Readonly<Record<1 | 2 | 3, WordmarkSpec>> = {
	3: {
		letterWidth: 10,
		tracking: 4,
		letterHeight: 14,
		topPixel: 8,
		ruleRow: 11,
		taglineRow: 12,
		tagline: TAGLINE_WIDE,
		glyphs: [
			[ // P
				"########+ ",
				"######### ",
				"##     +##",
				"##      ##",
				"##      ##",
				"##     +##",
				"######### ",
				"########+ ",
				"##        ",
				"##        ",
				"##        ",
				"##        ",
				"##        ",
				"##        ",
			],
			[ // O
				" +######+ ",
				"##########",
				"##+    +##",
				"##      ##",
				"##      ##",
				"##      ##",
				"##      ##",
				"##      ##",
				"##      ##",
				"##      ##",
				"##      ##",
				"##+    +##",
				"##########",
				" +######+ ",
			],
			[ // D
				"#######+  ",
				"########+ ",
				"##    +## ",
				"##     +##",
				"##      ##",
				"##      ##",
				"##      ##",
				"##      ##",
				"##      ##",
				"##      ##",
				"##     +##",
				"##    +## ",
				"########+ ",
				"#######+  ",
			],
			[ // A
				"   +##+   ",
				"   ####   ",
				"  +##+##  ",
				"  ##  ##  ",
				" +##  ##+ ",
				" ##+  +## ",
				" ##    ## ",
				"+##    ##+",
				"##########",
				"##########",
				"##      ##",
				"##      ##",
				"##      ##",
				"##      ##",
			],
		],
	},
	2: {
		letterWidth: 8,
		tracking: 3,
		letterHeight: 12,
		topPixel: 8,
		ruleRow: 10,
		taglineRow: 11,
		tagline: TAGLINE_WIDE,
		glyphs: [
			[ // P
				"######+ ",
				"#######+",
				"##   +##",
				"##    ##",
				"##   +##",
				"#######+",
				"######+ ",
				"##      ",
				"##      ",
				"##      ",
				"##      ",
				"##      ",
			],
			[ // O
				" +####+ ",
				"########",
				"##+  +##",
				"##    ##",
				"##    ##",
				"##    ##",
				"##    ##",
				"##    ##",
				"##    ##",
				"##+  +##",
				"########",
				" +####+ ",
			],
			[ // D
				"######+ ",
				"####### ",
				"##   +##",
				"##    ##",
				"##    ##",
				"##    ##",
				"##    ##",
				"##    ##",
				"##    ##",
				"##   +##",
				"####### ",
				"######+ ",
			],
			[ // A
				"  +##+  ",
				"  ####  ",
				" +##+## ",
				" ##  ## ",
				"+##  ##+",
				"##+  +##",
				"########",
				"########",
				"##    ##",
				"##    ##",
				"##    ##",
				"##    ##",
			],
		],
	},
	1: {
		letterWidth: 5,
		tracking: 1,
		letterHeight: 9,
		topPixel: 10,
		ruleRow: 10,
		taglineRow: 11,
		tagline: TAGLINE_COMPACT,
		glyphs: [
			[ // P
				"#### ",
				"#  +#",
				"#   #",
				"#  +#",
				"#### ",
				"#    ",
				"#    ",
				"#    ",
				"#    ",
			],
			[ // O
				"+###+",
				"#   #",
				"#   #",
				"#   #",
				"#   #",
				"#   #",
				"#   #",
				"#   #",
				"+###+",
			],
			[ // D
				"#### ",
				"#  +#",
				"#   #",
				"#   #",
				"#   #",
				"#   #",
				"#   #",
				"#  +#",
				"#### ",
			],
			[ // A
				" +#+ ",
				" # # ",
				"+# #+",
				"#   #",
				"#####",
				"#   #",
				"#   #",
				"#   #",
				"#   #",
			],
		],
	},
};

/** Columns the word takes at a given scale (0 when scale is not a wordmark tier). */
export const lettersWidth = (scale: number): number => {
	const spec = WORDMARKS[scale as 1 | 2 | 3];
	if (!spec) return 0;
	return spec.glyphs.length * spec.letterWidth + (spec.glyphs.length - 1) * spec.tracking;
};

/** Largest layout that fits inside `width`, or null when not even the emblem fits. 0: emblem alone. */
export function splashScale(width: number): 3 | 2 | 1 | 0 | null {
	for (const scale of [3, 2, 1] as const) {
		if (width >= DUCK_WIDTH + GAP + lettersWidth(scale)) return scale;
	}
	if (width >= DUCK_WIDTH) return 0;
	return null;
}

/** Total columns the picture occupies at this width (the rest is margin). */
export function splashWidth(width: number): number {
	const scale = splashScale(width);
	if (scale === null) return 0;
	return scale === 0 ? DUCK_WIDTH : DUCK_WIDTH + GAP + lettersWidth(scale);
}

const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));
const easeOutCubic = (t: number): number => 1 - (1 - clamp01(t)) ** 3;
const easeInOutCubic = (t: number): number => {
	const x = clamp01(t);
	return x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2;
};
const spanProgress = (ms: number, start: number, end: number): number => clamp01((ms - start) / (end - start));

const mix = (from: Rgb, to: Rgb, amount: number): Rgb => {
	const t = clamp01(amount);
	return [
		Math.round(from[0] + (to[0] - from[0]) * t),
		Math.round(from[1] + (to[1] - from[1]) * t),
		Math.round(from[2] + (to[2] - from[2]) * t),
	];
};

const lift = (color: Rgb, amount: number): Rgb => [
	Math.min(255, Math.round(color[0] + amount)),
	Math.min(255, Math.round(color[1] + amount)),
	Math.min(255, Math.round(color[2] + amount)),
];

const same = (a: Rgb, b: Rgb): boolean => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

/** Deep navy disc base color at pixel row `y`. */
const discColor = (y: number): Rgb => mix(DISC_TOP, DISC_BOTTOM, y / (PIXEL_ROWS - 1));

/** Metallic silver ring base color with subtle upper-left sheen. */
const ringColor = (x: number, y: number): Rgb => {
	const dx = (x - CX) / CX;
	const dy = (y - CY) / CY;
	return mix(RING_LO, RING_HI, 0.56 - 0.28 * dx - 0.34 * dy);
};

/** Smooth white-to-cool-silver vertical gradient across the PODA capitals. */
const letterColor = (rowIndex: number, totalRows: number): Rgb => {
	const t = totalRows <= 1 ? 0 : rowIndex / (totalRows - 1);
	if (t < 0.55) return mix(hex("#f8fafd"), hex("#dde3ee"), t / 0.55);
	return mix(hex("#dde3ee"), hex("#98a2b8"), (t - 0.55) / 0.45);
};

/** True when an interior emblem pixel belongs to the sweeping raised wing (left/upper feathers). */
const isWingPixel = (x: number, y: number): boolean => {
	if (y <= 10) return true;
	if (y <= 15 && x <= 14) return true;
	if (y <= 19 && x <= 13) return true;
	if (y <= 23 && x <= 11) return true;
	if (y <= 26 && x <= 8) return true;
	return false;
};

/** Clockwise angle from 12 o'clock in [0, 2π) for ring arc drawing. */
const clockwiseAngle = (x: number, y: number): number => {
	const raw = Math.atan2(y - CY, x - CX) + Math.PI / 2;
	return raw < 0 ? raw + Math.PI * 2 : raw;
};

/** Wing unfold progress key: 0 at lower-left tucked base, 1 at top-center feather tip. */
const wingSweepOrder = (x: number, y: number): number => {
	// Angle around shoulder pivot: lower-left is ~2.85 rad, straight left is π, wrapping clockwise up to top-right ~-1.15 rad.
	const raw = Math.atan2(y - WING_PIVOT_Y, x - WING_PIVOT_X);
	// Shift so lower-left (y=26, x=8 -> ~2.38 rad) maps near 0 and top feather tip (y=3, x=20 -> ~-1.25 rad) maps near 1.
	let delta = raw - 2.45;
	if (delta < 0) delta += Math.PI * 2;
	// Total sweep spans roughly 2.45 -> π -> -1.25 = ~2.6 rad clockwise!
	return clamp01(delta / 2.65);
};

/** Subtle diagonal specular glint strength in [0, 1] for a pixel at (x, y). */
const glintAt = (x: number, y: number, totalWidth: number, ms: number): number => {
	if (ms < 2950 || ms >= TOTAL_MS) return 0;
	const p = easeInOutCubic(spanProgress(ms, 2950, TOTAL_MS));
	// Sweep a soft diagonal band from upper-left to lower-right across the lockup.
	const bandCenter = -12 + p * (totalWidth + PIXEL_ROWS + 24);
	const coord = x + y * 0.85;
	const dist = Math.abs(coord - bandCenter);
	const width = 9;
	if (dist >= width) return 0;
	return (1 - dist / width) ** 2;
};

/** Pre-rendered text cell overlay row for the horizontal rule and tagline. */
interface TextOverlay {
	readonly row: number;
	readonly startCol: number;
	readonly text: string;
	readonly color: Rgb;
	readonly reveal: number; // 0..1 fraction of text revealed left-to-right or opacity
	readonly mode: "wipe" | "fade";
}

/** One frame of the PODA splash, exactly `width` columns wide and `DUCK_ROWS` rows tall. */
export function buildSplash(columns: number, elapsedMs: number): readonly (readonly DuckCell[])[] {
	// Whole columns only: a terminal has no half column.
	const width = Number.isFinite(columns) ? Math.max(0, Math.floor(columns)) : 0;
	const scale = splashScale(width);
	if (scale === null) return [];

	const t = Math.max(0, elapsedMs);
	const wordWidth = scale === 0 ? 0 : lettersWidth(scale);
	const contentWidth = scale === 0 ? DUCK_WIDTH : DUCK_WIDTH + GAP + wordWidth;
	const originX = Math.max(0, Math.floor((width - contentWidth) / 2));
	const emblemLeft = originX;
	const wordLeft = originX + DUCK_WIDTH + GAP;

	const pixels: (Rgb | undefined)[][] = Array.from({ length: PIXEL_ROWS }, () =>
		new Array<Rgb | undefined>(width).fill(undefined),
	);
	const set = (x: number, y: number, color: Rgb): void => {
		if (x >= 0 && x < width && y >= 0 && y < PIXEL_ROWS) pixels[y]![x] = color;
	};

	const ringP = easeInOutCubic(spanProgress(t, 0, 650));
	const ringArc = ringP * Math.PI * 2;
	const discP = easeOutCubic(spanProgress(t, 450, 1150));
	const bodyP = easeOutCubic(spanProgress(t, 950, 1550));
	const wingP = easeOutCubic(spanProgress(t, 1350, 2350));
	const wordP = easeOutCubic(spanProgress(t, 1950, 2950));
	const ruleP = easeOutCubic(spanProgress(t, 2400, 2950));
	const tagP = easeOutCubic(spanProgress(t, 2600, 3150));
	const settled = t >= TOTAL_MS;

	// 1. Emblem: silver ring, deep navy disc, duck body/head/beak, unfolding raised wing.
	if (t > 0) {
		for (let y = 0; y < PIXEL_ROWS; y++) {
			const row = EMBLEM[y]!;
			const navy = discColor(y);
			for (let x = 0; x < DUCK_WIDTH; x++) {
				const ch = row[x]!;
				if (ch === " ") continue;
				const px = emblemLeft + x;
				const glint = settled ? 0 : glintAt(px - originX, y, contentWidth, t);

				if (ch === "R") {
					if (ringP <= 0) continue;
					const angle = clockwiseAngle(x, y);
					if (angle > ringArc) continue;
					let color = ringColor(x, y);
					// Soft leading sheen on the drawing tip while tracing the arc.
					if (ringP < 1 && ringArc - angle < 0.38) {
						color = lift(color, 26 * (1 - (ringArc - angle) / 0.38));
					}
					if (glint > 0) color = lift(color, 34 * glint);
					set(px, y, color);
					continue;
				}

				if (discP <= 0) continue;
				// Radial fill slightly ahead from center outward as discP advances.
				const normDist = Math.hypot(x - CX, y - CY) / 16.5;
				const localDisc = clamp01((discP * 1.35 - normDist * 0.45) / 0.9);
				if (localDisc <= 0) continue;
				const bgFill = mix(BACKGROUND, navy, localDisc);

				if (ch === ".") {
					set(px, y, bgFill);
					continue;
				}

				const target = EMBLEM_PALETTE[ch]!;
				let show = 0;
				if (isWingPixel(x, y)) {
					if (wingP > 0) {
						const order = wingSweepOrder(x, y);
						// Sharp crest sweep front (~0.18 ramp) so feathers unfold upward cleanly.
						show = clamp01((wingP * 1.2 - order) / 0.2);
					}
				} else if (bodyP > 0) {
					// Subtle vertical emerge from the center crest upward to head & beak.
					const bias = (x / DUCK_WIDTH) * 0.22 + (1 - y / PIXEL_ROWS) * 0.14;
					show = clamp01((bodyP * 1.35 - bias) / 0.9);
				}

				if (show <= 0) {
					set(px, y, bgFill);
				} else {
					let color = mix(bgFill, target, show);
					if (glint > 0 && ch !== "K") color = lift(color, 26 * glint * (ch === "W" ? 0.5 : 1));
					set(px, y, color);
				}
			}
		}
	}

	// 2. Geometric PODA wordmark to the right of the emblem.
	const overlays: TextOverlay[] = [];
	if (scale !== 0) {
		const spec = WORDMARKS[scale];
		if (wordP > 0) {
			const sweepFront = wordP * (wordWidth + 10);
			const fadeSpan = 10;
			spec.glyphs.forEach((glyph, index) => {
				const glyphLeft = index * (spec.letterWidth + spec.tracking);
				for (let gy = 0; gy < spec.letterHeight; gy++) {
					const rowStr = glyph[gy]!;
					const base = letterColor(gy, spec.letterHeight);
					for (let gx = 0; gx < spec.letterWidth; gx++) {
						const mark = rowStr[gx]!;
						if (mark === " ") continue;
						const relCol = glyphLeft + gx;
						if (relCol >= sweepFront) continue;
						const light = Math.min(1, (sweepFront - relCol) / fadeSpan);
						const alpha = mark === "+" ? 0.62 : 1;
						const px = wordLeft + relCol;
						const py = spec.topPixel + gy;
						let color = mix(BACKGROUND, base, light * alpha);
						const glint = settled ? 0 : glintAt(px - originX, py, contentWidth, t);
						if (glint > 0) color = lift(color, 28 * glint);
						set(px, py, color);
					}
				}
			});
		}
		if (ruleP > 0) {
			overlays.push({
				row: spec.ruleRow,
				startCol: wordLeft,
				text: "─".repeat(wordWidth),
				color: RULE_COLOR,
				reveal: ruleP,
				mode: "wipe",
			});
		}
		if (tagP > 0) {
			const tagOffset = Math.floor((wordWidth - spec.tagline.length) / 2);
			overlays.push({
				row: spec.taglineRow,
				startCol: wordLeft + tagOffset,
				text: spec.tagline,
				color: TAGLINE_COLOR,
				reveal: tagP,
				mode: "fade",
			});
		}
	}

	// 3. Convert 34 pixel rows into 17 half-block cell rows (each cell = 2 vertical pixels).
	const cells: DuckCell[][] = [];
	for (let row = 0; row < DUCK_ROWS; row++) {
		const line: DuckCell[] = [];
		for (let column = 0; column < width; column++) {
			const upper = pixels[row * 2]![column];
			const lower = pixels[row * 2 + 1]![column];
			if (!upper && !lower) line.push({ char: " " });
			else if (upper && lower) {
				line.push(same(upper, lower) ? { char: "█", fg: upper } : { char: "▀", fg: upper, bg: lower });
			} else if (upper) line.push({ char: "▀", fg: upper });
			else line.push({ char: "▄", fg: lower! });
		}
		cells.push(line);
	}

	// 4. Stamp crisp thin rule and muted tagline onto their dedicated rows.
	for (const overlay of overlays) {
		const line = cells[overlay.row];
		if (!line) continue;
		const limit = overlay.mode === "wipe" ? Math.ceil(overlay.text.length * overlay.reveal) : overlay.text.length;
		const fg = overlay.mode === "fade" ? mix(BACKGROUND, overlay.color, overlay.reveal) : overlay.color;
		for (let i = 0; i < limit; i++) {
			const col = overlay.startCol + i;
			if (col < 0 || col >= width) continue;
			const ch = overlay.text[i]!;
			if (ch === " ") continue;
			line[col] = { char: ch, fg };
		}
	}

	return cells;
}
