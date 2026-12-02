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

function rowMatchesPattern(image, x0, y, pattern) {
	let minLit = Infinity;
	let maxDark = -Infinity;

	for (let i = 0; i < pattern.length; i++) {
		if (pattern[i] === '?') continue;
		const v = luma(...getPixel(image, x0 + i, y));
		if (pattern[i] === 'L') minLit = Math.min(minLit, v);
		else maxDark = Math.max(maxDark, v);
	}

	return minLit - maxDark >= WALL_MIN_ROW_CONTRAST;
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
