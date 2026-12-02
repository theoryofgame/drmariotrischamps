// Reads the versus-mode round-wins "crowns" grid from raw pixel data. Same DOM-free
// { width, height, data } image shape as BoardOCR.js/PanelOCR.js; see shapeMatch.js for the
// shared sampling/matching machinery all three modules build on.

import { VERSUS } from './constants.js';
import { CROWN_TEMPLATE } from './crownTemplates.js';
import {
	sampleRegion,
	trimToContent,
	matchBestTemplate,
	getPixel,
	luma,
	correlationModel,
	bestCorrelationNear,
} from './shapeMatch.js';

// The crown template's lit/unlit match distance for one cell, or null for an empty cell. Only
// calibrationSnap.js's alignment scoring uses this now (see crownCellDistances()); reading
// crowns is correlation-based (crownCellScores()).
function crownDistance(image, cellX, cellY) {
	const { CROWN_GRID } = VERSUS;
	const grid = sampleRegion(
		image,
		cellX,
		cellY,
		CROWN_GRID.cellW,
		CROWN_GRID.cellH
	);
	const trimmed = trimToContent(grid);

	if (!trimmed) return null; // empty cell: no crown

	const litGrid = trimmed.map(row => row.map(p => p.lit));
	return matchBestTemplate(litGrid, [CROWN_TEMPLATE]).distance;
}

// Reading a crown: a normalized cross-correlation of the cell's luma against the crown's shape
// (shapeMatch.js's correlationModel()), not the lit/unlit cutoff + mismatch count it started
// with. The crown is a small detailed icon with 1px gaps, and measured with
// tests/helpers/drMarioDegrade.js the cutoff version lost it at 0.35 NES px of blur, a black
// level of 32 or noise of 25.
//
// The crown sits 1px in from its cell's top-left (versus_reference.png); the model is padded by
// that 1px of black cell interior on every side, and tried 1px off in every direction.
const CROWN_OFFSET = 1;
const CROWN_MODEL = correlationModel(CROWN_TEMPLATE.rows, CROWN_OFFSET);

// Correlation needed to count a cell as holding a crown. Measured across every versus fixture
// under every axis and profile of drMarioDegrade.js: a real crown scores 0.74 or more, an empty
// cell (within a real grid) 0.02 at most. On its own the crown shape is too small to rule out
// look-alikes elsewhere -- other screens' content where the grid would be scored up to 0.69 --
// which is what the grid gate below is for.
export const CROWN_MIN_CORRELATION = 0.4;

// readCrowns() only reads crowns when the grid's own frame is actually there
// (crownGridAlignment() at least this): 0.82 or more on every versus fixture under every
// degradation above, at most 0.35 on any non-versus screen. Without it, a menu or single-player
// screen could read as crowns -- and the views treat 0-0 crowns on a menu as "the match is over,
// reset" (see drmario_versus_drmc.html's checkMatchState()).
export const CROWN_GRID_MIN_ALIGNMENT = 0.6;

function cellOrigins(origin) {
	const { CROWN_GRID } = VERSUS;
	const cells = [];

	for (let col = 0; col < CROWN_GRID.cols; col++) {
		for (let row = 0; row < CROWN_GRID.rows; row++) {
			cells.push({
				col,
				row,
				x: origin.x + col * CROWN_GRID.colPitch,
				y: origin.y + row * CROWN_GRID.rowPitch,
			});
		}
	}

	return cells;
}

// Every cell's crown correlation (column-major: 1P's three cells top-to-bottom, then 2P's),
// regardless of the grid gate -- for diagnostics.
export function crownCellScores(image, origin) {
	return cellOrigins(origin).map(({ x, y }) =>
		bestCorrelationNear(image, x + CROWN_OFFSET, y + CROWN_OFFSET, CROWN_MODEL)
	);
}

// Where the grid's first cell interior sits: VERSUS.CROWN_GRID's own x/y by default (a whole
// 256x224 versus frame), or options.origin for an independently-calibrated crowns region's own
// canvas (constants.js's CALIBRATION_REGIONS_VERSUS.crowns.local).
function gridOrigin(options) {
	return options.origin ?? { x: VERSUS.CROWN_GRID.x, y: VERSUS.CROWN_GRID.y };
}

// Every cell's crown-template distance (null for empty cells), for calibrationSnap.js to score
// alignment by how well actual crowns read, alongside crownGridAlignment()'s frame score.
export function crownCellDistances(image, origin) {
	return cellOrigins(origin).map(({ x, y }) => crownDistance(image, x, y));
}

// Reads both players' columns of the crown grid (col 0 for 1P, col 1 for 2P). Each is
// { cells, wins }: `cells` is the 3 row states top-to-bottom, `wins` is just how many of them
// are filled -- which row fills first as a player wins rounds hasn't been observed yet (see
// constants.js VERSUS.CROWN_GRID), so this deliberately doesn't assume a fill order. With no
// grid on screen, every cell reads empty.
export function readCrowns(image, options = {}) {
	const origin = gridOrigin(options);
	const minCorrelation = options.minCorrelation ?? CROWN_MIN_CORRELATION;
	const gridPresent =
		crownGridAlignment(image, origin) >= CROWN_GRID_MIN_ALIGNMENT;
	const scores = gridPresent ? crownCellScores(image, origin) : [];
	const { rows } = VERSUS.CROWN_GRID;

	const column = col => {
		const cells = [];
		for (let row = 0; row < rows; row++) {
			cells.push(gridPresent && scores[col * rows + row] >= minCorrelation);
		}
		return { cells, wins: cells.filter(Boolean).length };
	};

	return { player1: column(0), player2: column(1) };
}

// --- crownGridAlignment ----------------------------------------------------------------------
//
// How well the grid's fixed frame lines up at `origin` (same meaning as readCrowns()'s
// options.origin): the normalized cross-correlation, -1..1, of the image's luma against the
// frame's expected luma -- light-blue panel outside the frame, magenta frame lines, black cell
// interiors (measured off versus_p1_med_speed.png: lumas ~216 / ~87 / 0). The frame is on screen
// whether or not anyone has won a round, unlike the crowns themselves, which is what lets
// calibrationSnap.js align the crowns region at all. Correlation is unaffected by gain/offset
// (capture levels, brightness), and a crown inside a cell only lowers the peak a little rather
// than moving it.
const PANEL_LUMA = 216;
const FRAME_LUMA = 87;
const CELL_LUMA = 0;

// How far past the frame (in pixels) the comparison reaches -- the light-blue ring outside it
// is what pins the frame's outer edges. Must stay within the crowns region's CROWN_MARGIN (4).
const ALIGNMENT_RING = 2;

function expectedGridLuma(fx, fy) {
	const { CROWN_GRID } = VERSUS;
	const frameW =
		CROWN_GRID.colPitch * (CROWN_GRID.cols - 1) + CROWN_GRID.cellW + 2;
	const frameH =
		CROWN_GRID.rowPitch * (CROWN_GRID.rows - 1) + CROWN_GRID.cellH + 2;

	if (fx < 0 || fy < 0 || fx >= frameW || fy >= frameH) return PANEL_LUMA;

	// Inside the frame: a cell interior if (fx, fy) falls within one, a frame line otherwise.
	const cx = (fx - 1) % CROWN_GRID.colPitch;
	const cy = (fy - 1) % CROWN_GRID.rowPitch;
	const inCell =
		fx >= 1 && fy >= 1 && cx < CROWN_GRID.cellW && cy < CROWN_GRID.cellH;

	return inCell ? CELL_LUMA : FRAME_LUMA;
}

export function crownGridAlignment(image, origin) {
	const { CROWN_GRID } = VERSUS;
	const frameW =
		CROWN_GRID.colPitch * (CROWN_GRID.cols - 1) + CROWN_GRID.cellW + 2;
	const frameH =
		CROWN_GRID.rowPitch * (CROWN_GRID.rows - 1) + CROWN_GRID.cellH + 2;
	const x0 = origin.x - 1;
	const y0 = origin.y - 1;

	let n = 0;
	let sumA = 0;
	let sumB = 0;
	let sumAA = 0;
	let sumBB = 0;
	let sumAB = 0;

	for (let fy = -ALIGNMENT_RING; fy < frameH + ALIGNMENT_RING; fy++) {
		for (let fx = -ALIGNMENT_RING; fx < frameW + ALIGNMENT_RING; fx++) {
			const a = luma(...getPixel(image, x0 + fx, y0 + fy));
			const b = expectedGridLuma(fx, fy);
			n++;
			sumA += a;
			sumB += b;
			sumAA += a * a;
			sumBB += b * b;
			sumAB += a * b;
		}
	}

	const cov = sumAB - (sumA * sumB) / n;
	const varA = sumAA - (sumA * sumA) / n;
	const varB = sumBB - (sumB * sumB) / n;

	return varA > 0 ? cov / Math.sqrt(varA * varB) : 0;
}
