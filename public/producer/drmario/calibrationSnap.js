// Calibration auto-snap: given one full-resolution video frame of live gameplay and a rough
// starting calibration for one layout's regions (the "quick seed" from one click -- see
// calibrationMath.js's deriveAllRegionsFromScreen()), searches each region's rect independently
// for the position and size where that region actually reads best, and reports which regions
// ended up reading cleanly. Works on either layout's regions (constants.js's CALIBRATION_REGIONS
// or CALIBRATION_REGIONS_VERSUS): every region is scored by its `kind`, not its name.
//
// Why: hand-tuning seven regions' X/Y/W/H is where operators give up (it happened during a real
// onboarding), and the robustness harness (tests/helpers/drMarioDegrade.js) showed most readers
// failing outright at half a reference pixel of offset or ~0.5% of scale error -- tighter than
// anyone can reliably click. Each region is searched on its own, so the non-uniform cropping
// that motivated independent per-region calibration (some captures include overscan rows others
// don't) is absorbed automatically too.
//
// How each region is scored is just "how well do the real readers read it": the bottle via its
// wall stripes (ScreenOCR.wallAlignmentScore(), which pins x/y/width/height), digit fields via
// summed template distance (PanelOCR.readNumberDebug()), the speed word and next pill via their
// own template distances, versus's crown grid by its always-visible frame
// (CrownOCR.crownGridAlignment()). The search is coarse-to-fine, and at each stage picks the *middle* of
// the best-scoring plateau rather than whichever near-best candidate happens to come first --
// template matching tolerates a pixel or so of slop, so good scores come in plateaus, and the
// plateau's center leaves the most margin for frame-to-frame jitter in the live capture. See
// bestOnGrid().
//
// DOM-free, like calibrationMath.js, so it's unit-tested directly (tests/DrMarioCalibrationSnap
// .test.js): the caller hands in a plain { width, height, data } RGBA frame (in the browser, one
// getImageData() of the whole video frame -- see producer.js) and resampleNearest() reproduces
// DrMarioOCR.js's smoothing-disabled drawImage() crop in JS.

import {
	ALL_CALIBRATION_REGIONS,
	COLS,
	ROWS,
	LAYOUT,
	calibrationRegionsFor,
} from './constants.js';
import { identifyCell, identifyNextPill } from './BoardOCR.js';
import { readNumberDebug, readSpeedDebug, digitsToValue } from './PanelOCR.js';
import { hasBottle, wallAlignmentScore } from './ScreenOCR.js';
import { crownGridAlignment, crownCellDistances } from './CrownOCR.js';

// Crops `rect` (video pixels, fractional allowed) out of `video` and scales it to outW x outH by
// nearest neighbor: each output pixel takes the one source pixel under its center -- the same
// sampling DrMarioOCR.js's drawImage() does with imageSmoothingEnabled = false. Index tables are
// built once per call so the per-pixel loop is plain array reads.
export function resampleNearest(video, rect, outW, outH) {
	const cols = new Int32Array(outW);
	const rows = new Int32Array(outH);

	for (let i = 0; i < outW; i++) {
		const sx = Math.floor(rect.x + ((i + 0.5) * rect.w) / outW);
		cols[i] = Math.min(video.width - 1, Math.max(0, sx));
	}
	for (let j = 0; j < outH; j++) {
		const sy = Math.floor(rect.y + ((j + 0.5) * rect.h) / outH);
		rows[j] = Math.min(video.height - 1, Math.max(0, sy));
	}

	const data = new Uint8ClampedArray(outW * outH * 4);

	for (let j = 0; j < outH; j++) {
		const rowBase = rows[j] * video.width;
		for (let i = 0; i < outW; i++) {
			const si = (rowBase + cols[i]) << 2;
			const di = (j * outW + i) << 2;
			data[di] = video.data[si];
			data[di + 1] = video.data[si + 1];
			data[di + 2] = video.data[si + 2];
			data[di + 3] = 255;
		}
	}

	return { width: outW, height: outH, data };
}

export function captureRegion(video, name, rect) {
	const { size } = ALL_CALIBRATION_REGIONS[name];
	return resampleNearest(video, rect, size.w, size.h);
}

// Penalty, in template-distance units, for a slot with nothing to match at all (a blank digit
// slot, an empty next-pill half). Higher than any real near-miss, so the search always prefers
// a position where *something* reads over one where nothing does.
const BLANK_PENALTY = 40;

function digitsDistance(digits) {
	return digits.reduce(
		(sum, d) => sum + (d.distance === null ? BLANK_PENALTY : d.distance),
		0
	);
}

function tileDistance(tile) {
	if (tile.type === 'empty') return BLANK_PENALTY;
	return tile.distance ?? 0;
}

// The bottle's wall score alone was measured preferring a crop ~0.3px too wide under blur (the
// blurred wall's contrast barely changes over that range), which pulls the blurred wall into the
// outer column of cells and turns empty ones 'unknown'. So the bottle's score also penalizes
// unreadable cells along the board's border -- the ones a misaligned wall bleeds into first.
// Weighted at about one wall row's full contrast per cell, so it decides between near-equal wall
// alignments without overriding the walls themselves.
const EDGE_UNKNOWN_CELL_PENALTY = 100;

function countEdgeUnknownCells(image, field) {
	let count = 0;

	for (let row = 0; row < ROWS; row++) {
		for (let col = 0; col < COLS; col++) {
			const onEdge =
				row === 0 || row === ROWS - 1 || col === 0 || col === COLS - 1;
			if (
				onEdge &&
				identifyCell(image, col, row, { field }).type === 'unknown'
			) {
				count++;
			}
		}
	}

	return count;
}

// Crown-grid frame correlation (-1..1) at or above which the crowns region counts as aligned.
// Measured: 0.84-0.95 at the true position on every versus fixture (clean, composite-degraded,
// and blurred 0.75 NES px, including one with all three of a player's crowns filled); at most
// 0.35 anywhere near it on every non-versus fixture.
const CROWN_ALIGNMENT_HEALTHY = 0.7;

// Scales the crown correlation up to the same rough magnitude as the other kinds' scores, so
// bestOnGrid()'s absolute tie tolerance means about the same thing for it.
const CROWN_SCORE_SCALE = 1000;

// Per unit of crown-template distance, for each cell that has a crown in it. The frame
// correlation alone was measured preferring the grid's left edge ~0.5px off when a crown was
// present (the bright crown sits where the empty-grid model expects black, skewing the
// correlation by ~7 points) -- enough for that crown to stop reading. A crown's own template
// distance pins the alignment the crowns actually need; an empty grid adds nothing. Only past the
// coarse stage, and capped per cell: far off, frame lines spill into every cell and read as
// "content" with large distances, which swamped the frame correlation and was measured landing
// the grid 5px off.
const CROWN_DISTANCE_WEIGHT = 10;
const CROWN_DISTANCE_CAP = 6;

function crownScore(image, local, coarse) {
	const frame = -CROWN_SCORE_SCALE * crownGridAlignment(image, local);
	if (coarse) return frame;

	const crownDistance = crownCellDistances(image, local).reduce(
		(sum, d) => sum + Math.min(d ?? 0, CROWN_DISTANCE_CAP),
		0
	);
	return frame + CROWN_DISTANCE_WEIGHT * crownDistance;
}

// Lower is better, per region. `coarse` is for the first, widest search stage only: there the
// bottle is scored on its walls alone, dropping the edge-unknown-cell penalty (which only refines
// between near-equal wall alignments anyway) -- ~4x cheaper, which is what affords that stage's
// fine half-pixel grid. The crown grid likewise drops its crown-distance term (see crownScore()).
function scoreRegionImage(name, image, coarse = false) {
	const { kind, local } = ALL_CALIBRATION_REGIONS[name];

	switch (kind) {
		case 'field':
			if (coarse) return -wallAlignmentScore(image, local);
			return (
				-wallAlignmentScore(image, local) +
				EDGE_UNKNOWN_CELL_PENALTY * countEdgeUnknownCells(image, local)
			);
		case 'next_pill': {
			const pill = identifyNextPill(image, { position: local });
			return tileDistance(pill.left) + tileDistance(pill.right);
		}
		case 'speed': {
			const { distance } = readSpeedDebug(image, local);
			return distance ?? BLANK_PENALTY;
		}
		case 'crowns':
			return crownScore(image, local, coarse);
		default:
			return digitsDistance(readNumberDebug(image, local));
	}
}

export function scoreRegion(video, name, rect, coarse = false) {
	return scoreRegionImage(name, captureRegion(video, name, rect), coarse);
}

// Whether a region, captured at `rect`, reads the way a correctly calibrated one does. Feeds the
// producer page's per-region health indicator, so an operator can tell "calibration is wrong"
// apart from "the picture itself is too degraded to read" (snap found the best alignment there
// is, and it still doesn't read).
export function regionHealth(video, name, rect) {
	const image = captureRegion(video, name, rect);
	const { kind, local } = ALL_CALIBRATION_REGIONS[name];

	switch (kind) {
		case 'field':
			return hasBottle(image, local);
		case 'next_pill': {
			const pill = identifyNextPill(image, { position: local });
			return pill.left.type === 'pill' && pill.right.type === 'pill';
		}
		case 'speed':
			return readSpeedDebug(image, local).value !== null;
		case 'crowns':
			return crownGridAlignment(image, local) >= CROWN_ALIGNMENT_HEALTHY;
		default: {
			const value = digitsToValue(readNumberDebug(image, local));
			// Dr. Mario scores only ever move in hundreds, so a TOP/SCORE whose last two digits
			// aren't 00 is a region sitting a digit off, not a real read (seen on a real capture:
			// 0047700 read as 477001).
			if (SCORE_REGIONS.includes(name)) {
				return value !== null && value % 100 === 0;
			}
			return value !== null;
		}
	}
}

const SCORE_REGIONS = ['top', 'score'];

// How close to the single best raw score a candidate must be to count as "near-best" -- part of
// the plateau bestOnGrid() then picks the middle of. Relative part for the bottle's wall score
// (thousands of luma units); absolute floor for template distances (small integers). Raw score
// has to define the plateau: the speed word, matched untrimmed, has a genuinely sharp 1px
// optimum (0 there, 30+ a pixel away), and an earlier version that ranked purely by 3x3
// neighborhood average was measured picking a broad mediocre basin over it. Picking the
// plateau's middle (deepest point, by distance to the nearest non-near-best candidate) rather
// than the best 3x3 average was measured fixing the bottle's height landing ~0.8px short.
const TIE_ABSOLUTE = 2;
const TIE_RELATIVE = 0.002;

// Evaluates `makeRect(a, b)` over every (a, b) in as x bs, and returns the near-best candidate
// deepest inside its plateau (3x3 neighborhood average breaks ties).
function bestOnGrid(video, name, as, bs, makeRect, coarse = false) {
	const scores = as.map(a =>
		bs.map(b => scoreRegion(video, name, makeRect(a, b), coarse))
	);

	let minRaw = Infinity;
	for (const row of scores) for (const v of row) minRaw = Math.min(minRaw, v);
	const tieLimit = minRaw + TIE_ABSOLUTE + TIE_RELATIVE * Math.abs(minRaw);

	const nearBest = scores.map(row => row.map(v => v <= tieLimit));

	// Distance (in grid steps, Chebyshev) from (i, j) to the nearest grid point that isn't
	// near-best, treating just outside the grid as not near-best too -- i.e. how deep inside its
	// plateau a candidate sits.
	const margin = (i, j) => {
		let m = Math.min(i + 1, j + 1, as.length - i, bs.length - j);
		for (let k = 0; k < as.length; k++) {
			for (let l = 0; l < bs.length; l++) {
				if (nearBest[k][l]) continue;
				m = Math.min(m, Math.max(Math.abs(i - k), Math.abs(j - l)));
			}
		}
		return m;
	};

	let best = null;

	for (let i = 0; i < as.length; i++) {
		for (let j = 0; j < bs.length; j++) {
			if (!nearBest[i][j]) continue;

			const depth = margin(i, j);
			if (best && depth < best.depth) continue;

			let sum = 0;
			let count = 0;

			for (let di = -1; di <= 1; di++) {
				for (let dj = -1; dj <= 1; dj++) {
					const row = scores[i + di];
					if (!row || row[j + dj] === undefined) continue;
					sum += row[j + dj];
					count++;
				}
			}

			const smoothed = sum / count;
			if (!best || depth > best.depth || smoothed < best.smoothed) {
				best = { depth, smoothed, rect: makeRect(as[i], bs[j]) };
			}
		}
	}

	return best;
}

function steps(range, step) {
	const out = [];
	for (let v = -range; v <= range + 1e-9; v += step) out.push(v);
	return out;
}

// Position search, in reference pixels relative to `rect`.
function searchPosition(video, name, rect, range, step) {
	const { size } = ALL_CALIBRATION_REGIONS[name];
	const ux = rect.w / size.w;
	const uy = rect.h / size.h;
	const offsets = steps(range, step);

	return bestOnGrid(video, name, offsets, offsets, (dx, dy) => ({
		...rect,
		x: rect.x + dx * ux,
		y: rect.y + dy * uy,
	})).rect;
}

// Edge search along one axis: moves the region's two edges on that axis (left/right for 'x',
// top/bottom for 'y') independently, as a 2-D grid of offsets in reference pixels, so position
// and size are found together. Each edge is pinned by its own landmark (the left wall pins the
// left edge, the right wall the right edge, the neck and floor the top and bottom), so searching
// the edges directly lets the neighborhood tie-break center each one within its own good range;
// searching position and a scale factor as separate 1-D passes was measured parking the bottle's
// height at the edge of its plateau (~0.8px short) instead.
//
// Size matters for every region's width -- measured: a 1.2% seed scale error alone drifts TOP's
// 7th digit by 0.66px, enough to fail it -- but height only for the bottle; the panel regions are
// 7px tall, where a percent is a fraction of a pixel. With lockSize the edges move together
// (pure position), on a 1-D grid.
function searchEdges(
	video,
	name,
	rect,
	axis,
	range,
	step,
	lockSize = false,
	coarse = false
) {
	const { size } = ALL_CALIBRATION_REGIONS[name];
	const [pos, len, refLen] =
		axis === 'x' ? ['x', 'w', size.w] : ['y', 'h', size.h];
	const unit = rect[len] / refLen;
	const offsets = steps(range, step);

	return bestOnGrid(
		video,
		name,
		offsets,
		lockSize ? [0] : offsets,
		(a, b) => {
			const end = lockSize ? a : b;
			return {
				...rect,
				[pos]: rect[pos] + a * unit,
				[len]: rect[len] + (end - a) * unit,
			};
		},
		coarse
	).rect;
}

// How far (in reference pixels) the coarse search reaches from the seed. Covers a hand-clicked
// seed being a few pixels off plus the ~8-row overscan difference seen between real capture
// setups, while staying well short of the 24px spacing between digit rows on the panels (TOP vs
// SCORE, LEVEL vs SPEED vs VIRUS) -- far enough and a region could lock onto its neighbor.
export const SNAP_SEARCH_RANGE = 10;

// Height is only searched for the tall regions (bottles, the crown grid): the panels and next
// pill are 7px tall, where a percent of scale error is a fraction of a pixel.
const SIZED_KINDS = ['field', 'crowns'];

export function snapRegion(video, name, seedRect) {
	const sized = SIZED_KINDS.includes(ALL_CALIBRATION_REGIONS[name].kind);
	const lockHeight = !sized;

	// Coarse stage. The tall regions search each edge independently from the start: a bottle's
	// score is all-or-nothing per wall, so with the seed's width off by a pixel (a 1% seed scale
	// error, at the far side of the screen, versus's 2P bottle) no *position* lines both walls up
	// and a position-only search has nothing to climb -- measured landing 15px off. The small
	// regions search position only, but at half-pixel steps: a 7px-tall digit row sampled half a
	// pixel off at every grid point (whole-pixel steps from a fractional seed) was measured scoring
	// worse than a false match on the LEVEL label beside it -- and the bottles need half-pixel
	// steps too (their walls are 1px stripes; a seed half a pixel off read none of them at any
	// whole-pixel step, measured on versus's 1P bottle). Affordable with the bottle's cheaper
	// coarse score (see scoreRegionImage()): ~0.06ms per bottle evaluation, ~0.02ms per digit row.
	let rect = sized
		? edgePass(video, name, seedRect, SNAP_SEARCH_RANGE, 0.5, false, true)
		: searchPosition(video, name, seedRect, SNAP_SEARCH_RANGE, 0.5);

	// The coarse edge pass repeats until it settles: a seed whose size is off by more than its
	// range (a bottle-anchored click a couple of pixels off at each corner extrapolates to the
	// field's height ~4px too big) leaves one edge out of reach after the position search lines
	// up the other -- caught in the producer page, where a single pass parked the bottle's top
	// edge 1.6px high.
	for (let pass = 0; pass < EDGE_PASS_LIMIT; pass++) {
		const before = rect;
		rect = edgePass(video, name, rect, 3, 0.5, lockHeight);
		if (sameRect(before, rect)) break;
	}

	return edgePass(video, name, rect, 0.75, 0.25, lockHeight);
}

const EDGE_PASS_LIMIT = 4;

function edgePass(video, name, rect, range, step, lockHeight, coarse = false) {
	rect = searchEdges(video, name, rect, 'x', range, step, false, coarse);
	return searchEdges(video, name, rect, 'y', range, step, lockHeight, coarse);
}

function sameRect(a, b) {
	return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

// Snaps every region in `seedRegions` (a deriveAllRegionsFromScreen()-shaped object) and reports
// per-region health at the result. A region whose snapped position still doesn't read cleanly
// keeps its seed instead: with nothing readable to align to -- e.g. the next-pill preview caught
// blank mid-throw, measured drifting several pixels toward Dr. Mario's hat -- the search
// optimizes noise, and the seed is the better guess. `snapped` says which regions moved.
//
// A candidate whose size strayed far from the seed's is rejected the same way, however well it
// reads: a real seed's scale is off by a few percent at most (a sloppy bottle-anchored click is
// ~3%), but the repeated edge passes in snapRegion() can keep growing a region with nothing real
// to align to. Measured: the blank next-pill preview (level19_low_speed.png) grew ~45% wider and
// drifted onto the yellow DR. MARIO logo, whose letters read as two pills.
const MAX_SNAP_SIZE_CHANGE = 0.15;

function plausibleSnap(seed, candidate) {
	return (
		Math.abs(candidate.w / seed.w - 1) <= MAX_SNAP_SIZE_CHANGE &&
		Math.abs(candidate.h / seed.h - 1) <= MAX_SNAP_SIZE_CHANGE
	);
}

// The bottle is snapped first, and every other region re-seeded from where it landed. A seed is
// one click extrapolated across the whole screen (calibrationMath.js), so its scale error grows
// with distance from the bottle: measured on real captures, a bottle click ~3.5% off in scale
// put TOP/SCORE ~10px out, past what the search can reach, and on one capture SCORE snapped a
// whole digit over and read "477001" for 0047700. The bottle itself snaps exactly from that
// same click (its walls pin all four edges), so re-extrapolating from the snapped bottle is the
// same seed with the click's error taken out.
function reseedFrom(anchorSeed, anchorSnapped, seed) {
	const sx = anchorSnapped.w / anchorSeed.w;
	const sy = anchorSnapped.h / anchorSeed.h;

	return {
		x: anchorSnapped.x + (seed.x - anchorSeed.x) * sx,
		y: anchorSnapped.y + (seed.y - anchorSeed.y) * sy,
		w: seed.w * sx,
		h: seed.h * sy,
	};
}

export function snapAllRegions(video, seedRegions) {
	const regions = {};
	const health = {};
	const snapped = {};
	const seeds = { ...seedRegions };

	const anchor = Object.keys(seeds).find(
		name => ALL_CALIBRATION_REGIONS[name].kind === 'field'
	);
	const order = anchor
		? [anchor, ...Object.keys(seeds).filter(name => name !== anchor)]
		: Object.keys(seeds);

	for (const name of order) {
		const seed = seeds[name];
		const candidate = snapRegion(video, name, seed);

		if (
			plausibleSnap(seed, candidate) &&
			regionHealth(video, name, candidate)
		) {
			regions[name] = candidate;
			health[name] = true;
			snapped[name] = true;
		} else {
			regions[name] = seed;
			health[name] = regionHealth(video, name, seed);
			snapped[name] = false;
		}

		if (name === anchor && snapped[name]) {
			for (const other of order) {
				if (other !== anchor) {
					seeds[other] = reseedFrom(seed, regions[name], seeds[other]);
				}
			}
		}
	}

	// Callers iterate the result in the seed's own order.
	const inSeedOrder = obj =>
		Object.fromEntries(Object.keys(seedRegions).map(name => [name, obj[name]]));

	return {
		regions: inSeedOrder(regions),
		health: inSeedOrder(health),
		snapped: inSeedOrder(snapped),
	};
}

// --- Shared UI helpers (producer.js, harness.js) -------------------------------------------

// Human-readable region names for status text: single-player's are its plain names, versus's get
// their player ('level_2p' -> '2P LEVEL').
function regionLabel(name) {
	const match = name.match(/^(.*)_(1p|2p)$/);
	const [base, player] = match ? [match[1], match[2]] : [name, null];
	const label =
		{ field: 'bottle', next_pill: 'next pill', crowns: 'crown grid' }[base] ??
		base.toUpperCase();
	return player ? `${player.toUpperCase()} ${label}` : label;
}

function failureHint(name) {
	const { kind } = ALL_CALIBRATION_REGIONS[name];
	const label = regionLabel(name);

	switch (kind) {
		case 'field':
			return `${label} not found -- re-seed with a fresh click above`;
		case 'next_pill':
			return `${label} unreadable -- it may have been caught blank mid-throw; try again`;
		case 'crowns':
			return `${label} not found`;
		default:
			return `${label} unreadable`;
	}
}

// One-line status for a snapAllRegions() result's `health`, naming what didn't snap and why.
export function describeSnapHealth(health) {
	const names = Object.keys(health);
	const failed = names.filter(name => !health[name]);

	if (failed.length === names.length) {
		return 'Nothing readable -- start a level so gameplay is on screen, then press Auto-snap.';
	}
	if (failed.length) {
		return `Snapped ${names.length - failed.length}/${names.length}. ${failed
			.map(failureHint)
			.join('; ')}.`;
	}
	return 'All regions snapped and reading.';
}

// Live per-region health from one DrMarioOCR frame of `layout` and its panel debug read
// (DrMarioOCR.getLastPanelDebug()): true reading, false not, null can't tell. The ongoing "is it
// working" signal after a snap, and the way to tell a calibration problem (one region failing)
// from a capture problem (everything failing with gameplay clearly on screen). A bottle and its
// next pill are null rather than false while there's no bottle on screen at all (paused, menus),
// since nothing there could read anyway; the panels and crown grid are read regardless.
export function liveRegionHealth(
	result,
	panelDebug,
	layout = LAYOUT.SINGLE_PLAYER
) {
	const regions = calibrationRegionsFor(layout);
	const names = Object.keys(regions);
	if (!result || !panelDebug) {
		return Object.fromEntries(names.map(name => [name, null]));
	}

	const bottleFor = name => {
		const player = name.match(/_(1p|2p)$/)?.[1];
		return player ? result[player === '1p' ? 'player1' : 'player2'] : result;
	};

	const health = {};

	for (const name of names) {
		const debug = panelDebug[name];
		const bottle = bottleFor(name);

		switch (regions[name].kind) {
			case 'field':
				health[name] = bottle.hasBottle;
				break;
			case 'next_pill':
				health[name] = bottle.hasBottle
					? bottle.nextPill?.left.type === 'pill' &&
						bottle.nextPill?.right.type === 'pill'
					: null;
				break;
			case 'crowns':
				health[name] = debug >= CROWN_ALIGNMENT_HEALTHY;
				break;
			case 'speed':
				health[name] = debug?.value != null;
				break;
			default:
				health[name] = debug.every(digit => digit.value !== null);
		}
	}

	return health;
}
