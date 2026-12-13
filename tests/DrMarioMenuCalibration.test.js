import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, it, expect } from '@jest/globals';
import { PNG } from 'pngjs';
import { renderVideo, DEGRADATION_PROFILES } from './helpers/drMarioDegrade.js';
import { findMenuScreen } from '../public/producer/drmario/menuCalibration.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadFixture(name) {
	const png = PNG.sync.read(
		fs.readFileSync(path.join(__dirname, 'fixtures', 'dr_mario', name))
	);
	return { width: png.width, height: png.height, data: png.data };
}

// Puts a rendered video frame inside a bigger one (letterbox bars, a capture not filling the
// frame), so the true screen rect isn't simply the whole frame.
function pad(video, { left, top, right, bottom }) {
	const width = video.width + left + right;
	const height = video.height + top + bottom;
	const data = new Uint8ClampedArray(width * height * 4);
	for (let i = 3; i < data.length; i += 4) data[i] = 255;
	for (let y = 0; y < video.height; y++) {
		data.set(
			video.data.subarray(y * video.width * 4, (y + 1) * video.width * 4),
			((y + top) * width + left) * 4
		);
	}
	return { width, height, data };
}

const PADDING = { left: 37, top: 21, right: 50, bottom: 9 };

function expectScreenNear(screen, truth, tolerance) {
	expect(Math.abs(screen.x - truth.x)).toBeLessThanOrEqual(tolerance);
	expect(Math.abs(screen.y - truth.y)).toBeLessThanOrEqual(tolerance);
	expect(Math.abs(screen.w - truth.w)).toBeLessThanOrEqual(tolerance);
	expect(Math.abs(screen.h - truth.h)).toBeLessThanOrEqual(tolerance);
}

describe('findMenuScreen', () => {
	it.each(['menu_1p.png', 'menu_2p.png'])(
		'finds the screen on %s within a video pixel',
		fixture => {
			const video = pad(renderVideo(loadFixture(fixture), {}), PADDING);
			const truth = {
				x: PADDING.left,
				y: PADDING.top,
				w: video.width - PADDING.left - PADDING.right,
				h: video.height - PADDING.top - PADDING.bottom,
			};

			const found = findMenuScreen(video);
			expect(found).not.toBeNull();
			expectScreenNear(found.screen, truth, 1);
			expect(found.checkerboard).toBeGreaterThan(0.95);
		}
	);

	it.each(Object.keys(DEGRADATION_PROFILES))(
		'holds up under the %s capture profile',
		profile => {
			const video = pad(
				renderVideo(loadFixture('menu_1p.png'), DEGRADATION_PROFILES[profile]),
				PADDING
			);
			const truth = {
				x: PADDING.left,
				y: PADDING.top,
				w: video.width - PADDING.left - PADDING.right,
				h: video.height - PADDING.top - PADDING.bottom,
			};

			// 2 video px is about half an NES pixel here; auto-snap refines from there.
			const found = findMenuScreen(video);
			expect(found).not.toBeNull();
			expectScreenNear(found.screen, truth, 2);
		}
	);

	it.each([
		'level05_hi_speed.png',
		'level19_low_speed.png',
		'single_player_stage_clear.png',
		'versus_reference.png',
		'title_screen.png',
		'pause.png',
	])('rejects %s (not the menu)', fixture => {
		expect(findMenuScreen(renderVideo(loadFixture(fixture), {}))).toBeNull();
	});
});
