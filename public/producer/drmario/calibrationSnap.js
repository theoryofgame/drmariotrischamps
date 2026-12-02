// Calibration auto-snap (single-player): given one full-resolution video frame of live gameplay
// and a rough starting calibration (the "quick seed" from one click -- see calibrationMath.js's
// deriveAllRegionsFromScreen()), searches each CALIBRATION_REGIONS rect independently for the
// position (and, for the bottle, size) where that region actually reads best, and reports which
// regions ended up reading cleanly.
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
// own template distances. The search is coarse-to-fine, and at each stage picks the *middle* of
// the best-scoring plateau rather than whichever near-best candidate happens to come first --
// template matching tolerates a pixel or so of slop, so good scores come in plateaus, and the
// plateau's center leaves the most margin for frame-to-frame jitter in the live capture. See
// bestOnGrid().
//
// DOM-free, like calibrationMath.js, so it's unit-tested directly (tests/DrMarioCalibrationSnap
// .test.js): the caller hands in a plain { width, height, data } RGBA frame (in the browser, one
// getImageData() of the whole video frame -- see producer.js) and resampleNearest() reproduces
// DrMarioOCR.js's smoothing-disabled drawImage() crop in JS.

import { CALIBRATION_REGIONS, COLS, ROWS } from './constants.js';
import { identifyCell, identifyNextPill } from './BoardOCR.js';
import { readNumberDebug, readSpeedDebug, digitsToValue } from './PanelOCR.js';
import { hasBottle, wallAlignmentScore } from './ScreenOCR.js';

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
	const { size } = CALIBRATION_REGIONS[name];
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

// Lower is better, per region.
function scoreRegionImage(name, image) {
	const { local } = CALIBRATION_REGIONS[name];

	switch (name) {
		case 'field':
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
		default:
			return digitsDistance(readNumberDebug(image, local));
	}
}

export function scoreRegion(video, name, rect) {
	return scoreRegionImage(name, captureRegion(video, name, rect));
}

// Whether a region, captured at `rect`, reads the way a correctly calibrated one does. Feeds the
// producer page's per-region health indicator, so an operator can tell "calibration is wrong"
// apart from "the picture itself is too degraded to read" (snap found the best alignment there
// is, and it still doesn't read).
export function regionHealth(video, name, rect) {
	const image = captureRegion(video, name, rect);
	const { local } = CALIBRATION_REGIONS[name];

	switch (name) {
		case 'field':
			return hasBottle(image, local);
		case 'next_pill': {
			const pill = identifyNextPill(image, { position: local });
			return pill.left.type === 'pill' && pill.right.type === 'pill';
		}
		case 'speed':
			return readSpeedDebug(image, local).value !== null;
		default:
			return digitsToValue(readNumberDebug(image, local)) !== null;
	}
}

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
function bestOnGrid(video, name, as, bs, makeRect) {
	const scores = as.map(a =>
		bs.map(b => scoreRegion(video, name, makeRect(a, b)))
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
	const { size } = CALIBRATION_REGIONS[name];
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
function searchEdges(video, name, rect, axis, range, step, lockSize = false) {
	const { size } = CALIBRATION_REGIONS[name];
	const [pos, len, refLen] =
		axis === 'x' ? ['x', 'w', size.w] : ['y', 'h', size.h];
	const unit = rect[len] / refLen;
	const offsets = steps(range, step);

	return bestOnGrid(video, name, offsets, lockSize ? [0] : offsets, (a, b) => {
		const end = lockSize ? a : b;
		return {
			...rect,
			[pos]: rect[pos] + a * unit,
			[len]: rect[len] + (end - a) * unit,
		};
	}).rect;
}

// How far (in reference pixels) the coarse search reaches from the seed. Covers a hand-clicked
// seed being a few pixels off plus the ~8-row overscan difference seen between real capture
// setups, while staying well short of the 24px spacing between digit rows on the panels (TOP vs
// SCORE, LEVEL vs SPEED vs VIRUS) -- far enough and a region could lock onto its neighbor.
export const SNAP_SEARCH_RANGE = 10;

export function snapRegion(video, name, seedRect) {
	const lockHeight = name !== 'field';

	let rect = searchPosition(video, name, seedRect, SNAP_SEARCH_RANGE, 1);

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

function edgePass(video, name, rect, range, step, lockHeight) {
	rect = searchEdges(video, name, rect, 'x', range, step);
	return searchEdges(video, name, rect, 'y', range, step, lockHeight);
}

function sameRect(a, b) {
	return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

// Snaps every region in `seedRegions` (a deriveAllRegionsFromScreen()-shaped object) and reports
// per-region health at the result. A region whose snapped position still doesn't read cleanly
// keeps its seed instead: with nothing readable to align to -- e.g. the next-pill preview caught
// blank mid-throw, measured drifting several pixels toward Dr. Mario's hat -- the search
// optimizes noise, and the seed is the better guess. `snapped` says which regions moved.
export function snapAllRegions(video, seedRegions) {
	const regions = {};
	const health = {};
	const snapped = {};

	for (const [name, seed] of Object.entries(seedRegions)) {
		const candidate = snapRegion(video, name, seed);

		if (regionHealth(video, name, candidate)) {
			regions[name] = candidate;
			health[name] = true;
			snapped[name] = true;
		} else {
			regions[name] = seed;
			health[name] = regionHealth(video, name, seed);
			snapped[name] = false;
		}
	}

	return { regions, health, snapped };
}

// --- Shared UI helpers (producer.js, harness.js) -------------------------------------------

const SNAP_FAILURE_HINTS = {
	field: 'bottle not found -- re-seed with a fresh click above',
	next_pill:
		'next pill unreadable -- it may have been caught blank mid-throw; try again',
	top: 'TOP unreadable',
	score: 'SCORE unreadable',
	level: 'LEVEL unreadable',
	virus: 'VIRUS unreadable',
	speed: 'SPEED unreadable',
};

// One-line status for a snapAllRegions() result's `health`, naming what didn't snap and why.
export function describeSnapHealth(health) {
	const names = Object.keys(health);
	const failed = names.filter(name => !health[name]);

	if (failed.length === names.length) {
		return 'Nothing readable -- start a level so gameplay is on screen, then press Auto-snap.';
	}
	if (failed.length) {
		return `Snapped ${names.length - failed.length}/${names.length}. ${failed
			.map(name => SNAP_FAILURE_HINTS[name])
			.join('; ')}.`;
	}
	return 'All regions snapped and reading.';
}

// Live per-region health from one single-player DrMarioOCR frame and its panel debug read
// (DrMarioOCR.getLastPanelDebug()): true reading, false not, null can't tell. The ongoing "is it
// working" signal after a snap, and the way to tell a calibration problem (one region failing)
// from a capture problem (everything failing with gameplay clearly on screen). The bottle and
// next pill are null rather than false while there's no bottle on screen at all (paused, menus),
// since nothing there could read anyway; the panels are read regardless.
export function liveRegionHealth(result, panelDebug) {
	const names = Object.keys(CALIBRATION_REGIONS);
	if (!result || !panelDebug) {
		return Object.fromEntries(names.map(name => [name, null]));
	}

	const health = {
		field: result.hasBottle,
		next_pill: result.hasBottle
			? result.nextPill?.left.type === 'pill' &&
				result.nextPill?.right.type === 'pill'
			: null,
	};

	for (const name of names) {
		if (name in health) continue;
		const debug = panelDebug[name];
		health[name] = Array.isArray(debug)
			? debug.every(digit => digit.value !== null)
			: debug?.value != null;
	}

	return health;
}
