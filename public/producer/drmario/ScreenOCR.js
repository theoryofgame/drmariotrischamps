// Answers two questions neither BoardOCR/PanelOCR/ResultOCR can: "is there actually a bottle on
// screen at all" (hasBottle), and "is this specifically the title screen" (isTitleScreen).
// Needed because Dr. Mario has several screens with no bottle whatsoever (pause -- the whole
// screen goes black except white "PAUSE" text; the title screen; the 1P/2P game-setup menu), and
// every other reader in this project assumes a bottle exists at `field`'s coordinates. Pointed at
// one of those screens instead, BoardOCR/PanelOCR/ResultOCR don't error, they just produce
// misleading output: an all-black pause screen reads as an empty board (nothing wrong reported),
// and ResultOCR's default ('playing' when neither result box matches) means a title/menu screen
// -- or pause -- could otherwise look like an ordinary in-progress round to something like
// RoundTracker.js.
//
// isTitleScreen exists for a narrower reason: a player can soft-reset the console mid-round
// (a controller command, not a menu action RoundTracker could otherwise infer from), which jumps
// straight to the title screen with no 'game_over'/'topout' on the way -- hasBottle alone can't
// tell that apart from pause or the settings menu, and RoundTracker needs to specifically know
// "back at the title screen" to end a round that's stuck mid-play with no other signal that it's
// over.
//
// Both checks matter together for safety: RoundTracker ends an in-progress round when a frame
// reads hasBottle false AND isTitleScreen true, so a gameplay frame misread both ways fakes a
// soft reset. Both were originally exact-RGB, closest-single-pixel checks, which the robustness
// harness (tests/helpers/drMarioDegrade.js) showed failing on exactly that combination: chroma
// bleed desaturates the bottle's 1px cyan wall lines out of RGB tolerance (hasBottle -> false),
// and noise eventually pushes one of 256 dark-green gameplay pixels within tolerance of the
// title's bright green (isTitleScreen -> true). Both now key on structure measured over many
// pixels instead of one pixel's exact color.

import { getPixel, luma } from './shapeMatch.js';

// --- hasBottle -----------------------------------------------------------------------------
//
// Every bottle's side wall is the same striped frame along the playfield's full height,
// measured off every gameplay fixture (single-player and versus): reading outward from the
// playfield's edge, 8 pixels of dark / cyan / dark / white / 2 background pixels / dark / cyan.
// The 2 "background" pixels are the level's own decorative checkerboard color (black on level 0,
// grey on level 5, ...), so they're don't-cares. Cyan and white are both far brighter than the
// dark gaps, and that luma pattern survives chroma bleed (which only smears color), levels,
// gamma and color casts -- unlike the cyan's exact RGB, the original signal.
//
// Patterns read left to right in screen space. 'L' = lit (wall line), 'D' = dark gap,
// '?' = don't care. LEFT starts 8px left of field.x; RIGHT starts at field.x + field.w.
const LEFT_WALL_PATTERN = 'DLDL??DL';
const RIGHT_WALL_PATTERN = 'LD??LDLD';
const WALL_PATTERN_WIDTH = 8;

// Rows checked: one per bottle cell row, at the middle of each, spanning the whole playfield
// height (the pattern holds on every one of them -- the neck taper and rounded floor sit outside
// this range).
const WALL_ROW_COUNT = 16;
const WALL_ROW_PITCH = 8;
const WALL_ROW_FIRST_OFFSET = 4;

// Horizontal search, in reference pixels, for calibration that's off by a pixel or two (the
// reason every reader here samples with some slack -- see sampleRegion()). One shift is chosen
// per side, shared by all of that side's rows: a real wall is one straight vertical structure.
const WALL_SHIFT_SEARCH = 2;

// A row matches when its dimmest expected-lit pixel is still at least this much brighter (in
// luma) than its brightest expected-dark pixel. Clean contrast is ~168 (cyan) vs 0; this leaves
// room for blur pulling wall lines down / gaps up, and for noise.
const WALL_MIN_ROW_CONTRAST = 32;

// How many of WALL_ROW_COUNT rows must match on each side. Not all of them: game pieces never
// cover the wall, but heavy noise or blur can knock out individual rows, and no non-bottle
// screen comes anywhere close (no matching rows at all on pause/title/menu fixtures).
const WALL_MIN_MATCHING_ROWS = 10;

// How strongly one row matches a wall pattern: the dimmest expected-lit pixel's luma minus the
// brightest expected-dark pixel's. Positive means the pattern is there; the bigger, the cleaner.
function rowPatternContrast(image, x0, y, pattern) {
	let minLit = Infinity;
	let maxDark = -Infinity;

	for (let i = 0; i < pattern.length; i++) {
		if (pattern[i] === '?') continue;
		const v = luma(...getPixel(image, x0 + i, y));
		if (pattern[i] === 'L') minLit = Math.min(minLit, v);
		else maxDark = Math.max(maxDark, v);
	}

	return minLit - maxDark;
}

function rowMatchesPattern(image, x0, y, pattern) {
	return rowPatternContrast(image, x0, y, pattern) >= WALL_MIN_ROW_CONTRAST;
}

function wallMatches(image, x0, field, pattern) {
	let bestRows = 0;

	for (let shift = -WALL_SHIFT_SEARCH; shift <= WALL_SHIFT_SEARCH; shift++) {
		let rows = 0;

		for (let r = 0; r < WALL_ROW_COUNT; r++) {
			const y = field.y + WALL_ROW_FIRST_OFFSET + r * WALL_ROW_PITCH;
			if (rowMatchesPattern(image, x0 + shift, y, pattern)) rows++;
		}

		bestRows = Math.max(bestRows, rows);
	}

	return bestRows >= WALL_MIN_MATCHING_ROWS;
}

// Sampling reaches at most WALL_PATTERN_WIDTH + WALL_SHIFT_SEARCH (10) reference pixels outside
// the playfield on either side -- within constants.js's FIELD_MARGIN (12), so this still works
// on single-player's independently-calibrated field region canvas.
export function hasBottle(image, field) {
	return (
		wallMatches(
			image,
			field.x - WALL_PATTERN_WIDTH,
			field,
			LEFT_WALL_PATTERN
		) && wallMatches(image, field.x + field.w, field, RIGHT_WALL_PATTERN)
	);
}

// The full per-row wall profile around the playfield, for wallAlignmentScore(): the body rows
// (0..field.h-1) use LEFT/RIGHT_WALL_PATTERN above; the bottle's neck (rows -7..-1) and rounded
// floor (rows field.h..field.h+6) each have their own distinct stripe shape, measured off the
// fixtures the same way (lit where level00_frameA.png shows wall, don't-care where
// level05_hi_speed.png shows its grey level background, dark otherwise). Rows are relative to the
// playfield's top for the neck, and to its bottom (row field.h) for the floor.
const NECK_PROFILE = {
	left: [
		'DDDDDDLL',
		'DDDDLLDD',
		'DDDLDDL?',
		'?DLDLL??',
		'?DLDL???',
		'DLD????D',
		'DLDL??DD',
	],
	right: [
		'LLDDDDDD',
		'DDLLDDDD',
		'?LDDLDDD',
		'??LLDLDD',
		'???LDLDD',
		'D????DLD',
		'DD??LDLD',
	],
};
const FLOOR_PROFILE = {
	left: [
		'DLD???DD',
		'DLDL???D',
		'DDLD????',
		'DDLDLL??',
		'DDDLDDL?',
		'DDDDLLDD',
		'DDDDDDLL',
	],
	right: [
		'DD???DLD',
		'D???LDLD',
		'????DLD?',
		'??LLDLD?',
		'?LDDLD??',
		'DDLLD???',
		'LLDD????',
	],
};

// How precisely `field` lines up with a bottle in `image` -- higher is better. Unlike hasBottle()
// (a yes/no with shift slack built in), this is deliberately position-sensitive, for
// calibrationSnap.js to search over: every row from the neck to the floor is scored against its
// own expected stripe pattern, on both sides. The body rows pin x and width (each wall's exact
// column); the neck and floor rows' distinct shapes pin y and height. Mismatches count against
// the score (contrast goes negative when an expected-dark pixel outshines an expected-lit one),
// which matters for height: an earlier version that only scored the plain body pattern, plus a
// penalty for it appearing outside the playfield, was measured landing the bottom edge ~0.8px
// short under blur -- the blurred neck/floor boundary gave it too little to grip. Contrast is
// clipped so one unusually clean row can't outweigh many others.
const WALL_SCORE_CONTRAST_CAP = 96;

function profileRows(field, side) {
	const body = side === 'left' ? LEFT_WALL_PATTERN : RIGHT_WALL_PATTERN;
	const rows = [];

	NECK_PROFILE[side].forEach((pattern, i) =>
		rows.push([i - NECK_PROFILE[side].length, pattern])
	);
	for (let r = 0; r < field.h; r++) rows.push([r, body]);
	FLOOR_PROFILE[side].forEach((pattern, i) =>
		rows.push([field.h + i, pattern])
	);

	return rows;
}

export function wallAlignmentScore(image, field) {
	const sides = [
		['left', field.x - WALL_PATTERN_WIDTH],
		['right', field.x + field.w],
	];
	let score = 0;

	for (const [side, x0] of sides) {
		for (const [r, pattern] of profileRows(field, side)) {
			const contrast = rowPatternContrast(image, x0, field.y + r, pattern);
			score += Math.max(
				-WALL_SCORE_CONTRAST_CAP,
				Math.min(WALL_SCORE_CONTRAST_CAP, contrast)
			);
		}
	}

	return score;
}

// --- isTitleScreen -------------------------------------------------------------------------
//
// The title screen's background is a checkerboard of two greens -- (0,82,0) and (13,148,0) --
// in flat 8x8 tiles, and its top-left corner is pure checkerboard, clear of the logo and menu
// box. Every gameplay level's checkerboard instead pairs some color with BLACK (measured on every
// fixture: purple, grey, and a dark green identical to the title's darker shade), and the
// setup menus' corner is pink/orange. So "all four tiles of a 2x2 block are green" is unique to
// the title screen, and it's a hue test, not an exact-color one -- it survives levels, gamma,
// color casts and chroma bleed.
//
// Each tile is judged by the average of its inner 4x4 pixels (averaging cancels noise; skipping
// a 2px border keeps calibration offsets and chroma bleed from mixing in the neighboring tile).
const TITLE_TILES = [
	{ x: 8, y: 8 },
	{ x: 16, y: 8 },
	{ x: 8, y: 16 },
	{ x: 16, y: 16 },
];
const TITLE_TILE_INSET = 2;
const TITLE_TILE_SAMPLE = 4;

// How far green must exceed both red and blue (0-255 units) for a tile to count as green. The
// darker title green clears this by ~80 on a clean capture, and still by ~25 under heavy gamma;
// a black gameplay tile averages ~0 even under strong noise.
const TITLE_GREEN_MARGIN = 16;

function tileAverage(image, tile) {
	const sum = [0, 0, 0];

	for (let y = 0; y < TITLE_TILE_SAMPLE; y++) {
		for (let x = 0; x < TITLE_TILE_SAMPLE; x++) {
			const rgb = getPixel(
				image,
				tile.x + TITLE_TILE_INSET + x,
				tile.y + TITLE_TILE_INSET + y
			);
			sum[0] += rgb[0];
			sum[1] += rgb[1];
			sum[2] += rgb[2];
		}
	}

	const n = TITLE_TILE_SAMPLE * TITLE_TILE_SAMPLE;
	return sum.map(v => v / n);
}

export function isTitleScreen(image) {
	return TITLE_TILES.every(tile => {
		const [r, g, b] = tileAverage(image, tile);
		return g - Math.max(r, b) >= TITLE_GREEN_MARGIN;
	});
}

// --- isMenuScreen --------------------------------------------------------------------------
//
// The 1P/2P setup menu (level/speed/music select). Every new game starts here -- after a game
// over, and after a soft reset (title, then this) -- so RoundTracker ends any round still open
// when it shows up. Its background is a checkerboard of magenta (184,30,124) and orange
// (235,159,35) 8x8 tiles, magenta where tile column + row is even, around a big black panel. The
// tiles checked are the margins either side of the panel (tile columns 0-1 and 30-31, rows 5-24),
// well clear of the overscan rows some captures crop. Each is judged by its inner 4x4 average,
// like isTitleScreen's. Measured: 100% of tiles match on both menu fixtures, 0% on every other
// fixture (gameplay pairs a color with black, the title is green); MENU_MIN_MATCH leaves room for
// a capture's damage.
const MENU_TILE_COLUMNS = [0, 1, 30, 31];
const MENU_TILE_FIRST_ROW = 5;
const MENU_TILE_LAST_ROW = 24;
const MENU_MIN_MATCH = 0.8;

export function isMenuScreen(image) {
	let matched = 0;
	let sampled = 0;

	for (const tx of MENU_TILE_COLUMNS) {
		for (let ty = MENU_TILE_FIRST_ROW; ty <= MENU_TILE_LAST_ROW; ty++) {
			const [r, g, b] = tileAverage(image, { x: tx * 8, y: ty * 8 });
			const orange = (tx + ty) % 2 === 1;
			if (orange ? r > 150 && g - b > 60 : r > 110 && b - g > 40) matched++;
			sampled++;
		}
	}

	return matched / sampled >= MENU_MIN_MATCH;
}
