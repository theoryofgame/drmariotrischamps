// Draws a bottle cell (pill half/single, virus, or a mid-clear ring) as its real NES sprite art,
// via canvas, instead of BaseGame's flat-color/gradient placeholder rendering (see
// drmario_versus.html/drmario_single.html's older colorFor()/backgroundFor()). Built on the real
// per-pixel bitmaps in spriteBitmaps.js -- this module's only job is turning those into cached,
// pre-rendered offscreen canvases and blitting the right one per cell, scaled up with crisp
// pixel-art scaling.
//
// Scaling defaults to 'sharp' (sharp bilinear, see pixelScale.js): every sprite is copied to 4x
// once at load, then drawn to the cell size. At a whole multiple of the 8px tile (24/32/40px) it's
// drawn with smoothing off, identical to plain nearest-neighbor; at any other size (e.g. 28px,
// 3.5x -- no current view uses one, all are 24px or 32px) it's drawn with smoothing on, so every
// NES pixel comes out the same width instead of nearest-neighbor's alternating 3px/4px columns. 'nearest' (setSpriteScaler(),
// or a view URL's ?scaler=nearest) restores the original native-size draw. Per-frame drawing
// costs the same either way.
//
// Virus animation deliberately does NOT use the frame OCR actually read for a given cell
// (identifyCell()/scanBoard() already report one, live, per virus cell -- see BoardOCR.js) --
// discussed directly and confirmed exact sync to real gameplay isn't wanted here. Using the real
// per-cell OCR frame would also risk visible flicker under real capture jitter (see the
// hasBottle tolerance fix in ScreenOCR.js) and would let different viruses in the same bottle
// drift out of sync with each other, since each cell's frame would come from its own independent
// OCR read. currentVirusFrame() below is a single wall-clock toggle instead, shared by every
// virus cell in a redraw -- simpler, immune to OCR noise, and arguably more authentic anyway
// (the real game's viruses all animate on one shared beat, not independently).

import {
	PILL_SPRITES,
	VIRUS_SPRITES,
	PILL_TONES,
	CLEARING_PATTERN,
} from './spriteBitmaps.js';
import { RESULT_BOX_ART, RESULT_BOX_PALETTE } from './resultBitmaps.js';
import { CELL_SIZE } from './constants.js';
import { SCALERS, upscale } from './pixelScale.js';

const UNKNOWN_COLOR = '#888';

let currentScaler = 'sharp';

// spriteBitmaps.js's rows (null = transparent, else [r, g, b]) -> pixelScale.js's RGBA grid.
function toRgbaGrid(bitmap) {
	return bitmap.map(row =>
		row.map(px => (px === null ? [0, 0, 0, 0] : [px[0], px[1], px[2], 255]))
	);
}

function buildSpriteCanvas(bitmap) {
	const grid = upscale(toRgbaGrid(bitmap), currentScaler);
	const h = grid.length;
	const w = grid[0].length;

	const canvas = document.createElement('canvas');
	canvas.width = w;
	canvas.height = h;
	const ctx = canvas.getContext('2d');
	const imageData = ctx.createImageData(w, h);

	grid.forEach((row, y) => {
		row.forEach((px, x) => {
			imageData.data.set(px, (y * w + x) << 2);
		});
	});

	ctx.putImageData(imageData, 0, 0);
	return canvas;
}

function buildClearingCanvas(color) {
	const tint = PILL_TONES[color][0];
	const bitmap = CLEARING_PATTERN.map(row =>
		row.map(lit => (lit ? tint : null))
	);
	return buildSpriteCanvas(bitmap);
}

// Every sprite this file can ever draw, keyed the same way drawCell below looks them up. Built at
// module load and rebuilt whenever the scaler changes.
const spriteCanvases = new Map();

function buildAllSprites() {
	spriteCanvases.clear();
	for (const color of ['red', 'blue', 'yellow']) {
		for (const shape of ['left', 'right', 'top', 'bottom', 'single']) {
			spriteCanvases.set(
				`pill:${color}:${shape}`,
				buildSpriteCanvas(PILL_SPRITES[color][shape])
			);
		}
		for (const frame of [0, 1]) {
			spriteCanvases.set(
				`virus:${color}:${frame}`,
				buildSpriteCanvas(VIRUS_SPRITES[color][frame])
			);
		}
		spriteCanvases.set(`clearing:${color}`, buildClearingCanvas(color));
	}
	for (const [result, { rows }] of Object.entries(RESULT_BOX_ART)) {
		spriteCanvases.set(
			`result_box:${result}`,
			buildSpriteCanvas(
				rows.map(row =>
					[...row].map(ch => (ch === ' ' ? null : RESULT_BOX_PALETTE[ch]))
				)
			)
		);
	}
}

export const SPRITE_SCALERS = Object.keys(SCALERS);

// 'sharp' (the default) or 'nearest' -- see this file's header comment. Unknown names are ignored,
// so a typo in a view URL just leaves the default look.
export function setSpriteScaler(name) {
	if (!SPRITE_SCALERS.includes(name) || name === currentScaler) return;
	currentScaler = name;
	buildAllSprites();
}

export function getSpriteScaler() {
	return currentScaler;
}

// A view can override the default with a query parameter on its own URL (e.g.
// /view/drmario_speed/<secret>?scaler=nearest), so no view needs code of its own for it.
const urlScaler =
	typeof location !== 'undefined'
		? new URLSearchParams(location.search).get('scaler')
		: null;
if (SPRITE_SCALERS.includes(urlScaler)) currentScaler = urlScaler;

buildAllSprites();

// A flat, shared toggle -- not tied to any one cell's own OCR-reported frame. See this file's
// header comment for why. intervalMs is a plausible approximation, not a measured NES timing
// value (none exists in this codebase) -- purely cosmetic, adjust freely. Doubled twice from an
// initial 500ms guess (500 -> 250 -> 125ms) per direct feedback that it kept reading as too slow.
export function currentVirusFrame(intervalMs = 125) {
	return Math.floor(Date.now() / intervalMs) % 2;
}

// Draws one bottle cell into ctx at (x, y), scaled to size x size. virusFrame (0 or 1, see
// currentVirusFrame()) is required for virus cells; pass whatever currentVirusFrame() returned
// for this redraw so every virus in the same board call is drawn from the same frame.
export function drawCell(ctx, x, y, size, cell, virusFrame) {
	if (!cell || cell.type === 'empty') return;

	if (cell.type === 'unknown') {
		ctx.fillStyle = UNKNOWN_COLOR;
		ctx.fillRect(x, y, size, size);
		return;
	}

	let key;
	if (cell.type === 'pill') {
		key = `pill:${cell.color}:${cell.shape}`;
	} else if (cell.type === 'virus') {
		key = `virus:${cell.color}:${virusFrame}`;
	} else if (cell.type === 'clearing') {
		key = `clearing:${cell.color}`;
	} else {
		return;
	}

	const sprite = spriteCanvases.get(key);
	if (!sprite) return;

	// A whole multiple of the native tile maps every NES pixel to the same number of screen pixels
	// already, so smoothing there would only blur. Anywhere else, the 4x 'sharp' sprite is drawn
	// with smoothing, which averages away the leftover fraction at color boundaries instead of
	// dropping or doubling whole pixel columns.
	ctx.imageSmoothingEnabled =
		currentScaler !== 'nearest' && size % CELL_SIZE !== 0;
	ctx.imageSmoothingQuality = 'high';
	ctx.drawImage(sprite, x, y, size, size);
}

// Draws the game's own STAGE CLEAR or GAME OVER box (result: 'stage_clear' | 'game_over', see
// resultBitmaps.js) over a bottle canvas whose cells are cellPx square, at the box's real position
// in the bottle. For the sprite views to show on a result screen in place of the cells the box
// hides, which OCR can only read as 'unknown'. Any other result draws nothing.
export function drawResultBox(ctx, cellPx, result) {
	const art = RESULT_BOX_ART[result];
	if (!art) return;
	const sprite = spriteCanvases.get(`result_box:${result}`);
	const scale = cellPx / CELL_SIZE;
	ctx.imageSmoothingEnabled =
		currentScaler !== 'nearest' && cellPx % CELL_SIZE !== 0;
	ctx.imageSmoothingQuality = 'high';
	ctx.drawImage(
		sprite,
		art.offset.x * scale,
		art.offset.y * scale,
		art.rows[0].length * scale,
		art.rows.length * scale
	);
}
