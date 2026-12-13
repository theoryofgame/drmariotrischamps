// Calibration from the level-select menu (the 1P/2P game-setup screen), for setting up before a
// game has started -- every other calibration aid here needs a bottle on screen. Pure/DOM-free like
// calibrationMath.js/calibrationSnap.js, so it's tested directly (tests/DrMarioMenuCalibration.test.js)
// against tests/helpers/drMarioDegrade.js's renderVideo().
//
// findMenuScreen(image) looks for the menu's big black panel in one full-resolution video frame
// and returns the whole-screen calibration rect (video pixels) it implies. No clicks needed. The
// panel is a good landmark: it covers most of the screen, so its edges measure both the scale and
// the offset on each axis, and it's bounded by solid border lines rather than the checkerboard's
// fine tile edges, which compression smears.
//
// Measured on menu_1p.png/menu_2p.png (identical apart from text): reading inward from the
// checkerboard, each side of the panel's frame is black / orange / black / white / two magenta
// px, then the black interior, which spans x 30..225 and y 38..201 (inclusive). One wrinkle: the
// "1 PLAYER GAME" title sits on a black strip that breaks through the top of the frame and joins
// the interior, so the dark region's top edge only marks the interior's top near the panel's
// left and right ends, where the frame is unbroken. The left, right and bottom edges are clean.
//
// A found rect only counts once the checkerboard around the panel checks out at that calibration:
// 8x8 tiles alternating magenta (184,30,124) and orange (235,159,35), magenta where the tile
// column + row is even. Every gameplay level's checkerboard pairs a color with black and the title
// screen's is two greens, so this also rejects any other screen whose largest dark area (a
// bottle, say) could otherwise be mistaken for the panel.

import { REFERENCE_SIZE } from './constants.js';

const SCREEN_WIDTH = REFERENCE_SIZE.w;
const SCREEN_HEIGHT = REFERENCE_SIZE.h;

export const MENU_PANEL_INTERIOR = { x: 30, y: 38, w: 196, h: 164 };

// The panel's top edge is only trusted within this fraction of its width from either end (the
// title strip spans roughly the middle 55%).
const TOP_EDGE_SAMPLE_FRACTION = 0.12;

// Lit/dark cutoff above the frame's own black level. The interior's neighbor on every side is the
// frame's magenta line (luma ~87 on a clean capture), so this lands near halfway between them.
const DARK_MARGIN = 40;

// The panel interior must be at least this share of the frame to be considered at all.
const MIN_PANEL_AREA_FRACTION = 0.15;

// Share of the sampled checkerboard tiles that must read as the right color.
export const MIN_CHECKERBOARD_MATCH = 0.8;

function lumaPlane({ width, height, data }) {
	const luma = new Float32Array(width * height);
	for (let i = 0, p = 0; i < luma.length; i++, p += 4) {
		luma[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
	}
	return luma;
}

// A low percentile of the frame's luma -- the panel interior is a large share of any menu frame,
// so this is its black level, whatever the capture's own levels are.
function blackLevel(luma) {
	const histogram = new Uint32Array(256);
	for (let i = 0; i < luma.length; i++) histogram[luma[i] | 0]++;
	const target = luma.length * 0.05;
	let seen = 0;
	for (let v = 0; v < 256; v++) {
		seen += histogram[v];
		if (seen >= target) return v;
	}
	return 0;
}

// The largest 4-connected dark region that doesn't touch the frame's edge (letterbox bars and
// anything cropped off do). Returns its bounding box plus each column's topmost dark pixel.
function largestEnclosedDarkRegion(width, height, dark) {
	const label = new Int32Array(width * height);
	const stack = new Int32Array(width * height);
	let best = null;
	let nextLabel = 1;

	for (let start = 0; start < dark.length; start++) {
		if (!dark[start] || label[start]) continue;

		const id = nextLabel++;
		let sp = 0;
		stack[sp++] = start;
		label[start] = id;
		let area = 0;
		let touchesEdge = false;
		let minX = width;
		let maxX = -1;
		let minY = height;
		let maxY = -1;

		while (sp > 0) {
			const i = stack[--sp];
			const x = i % width;
			const y = (i - x) / width;
			area++;
			if (x < minX) minX = x;
			if (x > maxX) maxX = x;
			if (y < minY) minY = y;
			if (y > maxY) maxY = y;
			if (x === 0 || y === 0 || x === width - 1 || y === height - 1) {
				touchesEdge = true;
			}
			if (x > 0 && dark[i - 1] && !label[i - 1]) {
				label[i - 1] = id;
				stack[sp++] = i - 1;
			}
			if (x < width - 1 && dark[i + 1] && !label[i + 1]) {
				label[i + 1] = id;
				stack[sp++] = i + 1;
			}
			if (y > 0 && dark[i - width] && !label[i - width]) {
				label[i - width] = id;
				stack[sp++] = i - width;
			}
			if (y < height - 1 && dark[i + width] && !label[i + width]) {
				label[i + width] = id;
				stack[sp++] = i + width;
			}
		}

		if (!touchesEdge && (!best || area > best.area)) {
			best = { id, area, minX, maxX, minY, maxY };
		}
	}

	if (!best) return null;

	// Topmost pixel of the region in each column of its bounding box.
	const columnTop = new Int32Array(best.maxX - best.minX + 1).fill(-1);
	for (let y = best.minY; y <= best.maxY; y++) {
		const row = y * width;
		for (let x = best.minX; x <= best.maxX; x++) {
			const c = x - best.minX;
			if (columnTop[c] === -1 && label[row + x] === best.id) columnTop[c] = y;
		}
	}

	return { ...best, columnTop };
}

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

// Share of the checkerboard tiles in the panel's left and right margins (tile columns 0-1 and
// 30-31, rows 5-24) that read as the expected color at this screen calibration. Each tile is
// judged by its inner 4x4 pixels' average: orange has far more green than blue, magenta the
// reverse. Tiles falling outside the frame (cropped overscan) are skipped.
export function checkerboardMatch(image, screen) {
	const { width, height, data } = image;
	const sx = screen.w / SCREEN_WIDTH;
	const sy = screen.h / SCREEN_HEIGHT;
	let sampled = 0;
	let matched = 0;

	for (const tx of [0, 1, 30, 31]) {
		for (let ty = 5; ty <= 24; ty++) {
			let g = 0;
			let b = 0;
			let n = 0;
			for (let py = 2; py < 6; py++) {
				for (let px = 2; px < 6; px++) {
					const vx = Math.floor(screen.x + (tx * 8 + px + 0.5) * sx);
					const vy = Math.floor(screen.y + (ty * 8 + py + 0.5) * sy);
					if (vx < 0 || vy < 0 || vx >= width || vy >= height) continue;
					const p = (vy * width + vx) * 4;
					g += data[p + 1];
					b += data[p + 2];
					n++;
				}
			}
			if (n < 16) continue;
			sampled++;
			const isOrange = g > b;
			const expectOrange = (tx + ty) % 2 === 1;
			if (isOrange === expectOrange) matched++;
		}
	}

	return sampled >= 20 ? matched / sampled : 0;
}

// { screen, checkerboard } if the frame shows the level-select menu, else null.
export function findMenuScreen(image) {
	const { width, height } = image;
	const luma = lumaPlane(image);
	const cutoff = blackLevel(luma) + DARK_MARGIN;
	const dark = new Uint8Array(luma.length);
	for (let i = 0; i < luma.length; i++) dark[i] = luma[i] < cutoff ? 1 : 0;

	const region = largestEnclosedDarkRegion(width, height, dark);
	if (!region || region.area < width * height * MIN_PANEL_AREA_FRACTION) {
		return null;
	}

	const left = region.minX;
	const right = region.maxX + 1;
	const bottom = region.maxY + 1;

	const spanX = right - left;
	const edgeColumns = Math.max(1, Math.round(spanX * TOP_EDGE_SAMPLE_FRACTION));
	const tops = [];
	for (let c = 0; c < edgeColumns; c++) {
		tops.push(region.columnTop[c], region.columnTop[spanX - 1 - c]);
	}
	const top = median(tops.filter(t => t >= 0));

	const sx = spanX / MENU_PANEL_INTERIOR.w;
	const sy = (bottom - top) / MENU_PANEL_INTERIOR.h;
	const screen = {
		x: left - MENU_PANEL_INTERIOR.x * sx,
		y: top - MENU_PANEL_INTERIOR.y * sy,
		w: SCREEN_WIDTH * sx,
		h: SCREEN_HEIGHT * sy,
	};

	const checkerboard = checkerboardMatch(image, screen);
	if (checkerboard < MIN_CHECKERBOARD_MATCH) return null;

	return { screen, checkerboard };
}
