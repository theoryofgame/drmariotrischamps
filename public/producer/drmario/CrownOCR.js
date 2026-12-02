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
} from './shapeMatch.js';

// A clean match should score 0 (see crownTemplates.js); this only exists to leave room for
// capture noise later.
const DEFAULT_MAX_DISTANCE = 6;

// The crown template's match distance for one cell, or null for an empty cell.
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

function hasCrown(image, cellX, cellY, options) {
	const distance = crownDistance(image, cellX, cellY);
	const maxDistance = options.maxDistance ?? DEFAULT_MAX_DISTANCE;

	return distance !== null && distance <= maxDistance;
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
	const { CROWN_GRID } = VERSUS;
	const distances = [];

	for (let col = 0; col < CROWN_GRID.cols; col++) {
		for (let row = 0; row < CROWN_GRID.rows; row++) {
			distances.push(
				crownDistance(
					image,
					origin.x + col * CROWN_GRID.colPitch,
					origin.y + row * CROWN_GRID.rowPitch
				)
			);
		}
	}

	return distances;
}

// Reads one player's column of the crown grid (col 0 for 1P, col 1 for 2P). Returns
// { cells, wins }: `cells` is the 3 row states top-to-bottom, `wins` is just how many of them
// are filled -- which row fills first as a player wins rounds hasn't been observed yet (see
// constants.js VERSUS.CROWN_GRID), so this deliberately doesn't assume a fill order.
function readColumn(image, col, options) {
	const { CROWN_GRID } = VERSUS;
	const origin = gridOrigin(options);
	const cells = [];

	for (let row = 0; row < CROWN_GRID.rows; row++) {
		const cellX = origin.x + col * CROWN_GRID.colPitch;
		const cellY = origin.y + row * CROWN_GRID.rowPitch;
		cells.push(hasCrown(image, cellX, cellY, options));
	}

	return { cells, wins: cells.filter(Boolean).length };
}

export function readCrowns(image, options = {}) {
	return {
		player1: readColumn(image, 0, options),
		player2: readColumn(image, 1, options),
	};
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
