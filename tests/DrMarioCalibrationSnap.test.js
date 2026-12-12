import { describe, it, expect } from '@jest/globals';
import { readFileSync } from 'fs';
import path from 'path';
import { PNG } from 'pngjs';
import { fileURLToPath } from 'url';

import { renderVideo, VIDEO_SCALE } from './helpers/drMarioDegrade.js';
import {
	resampleNearest,
	captureRegion,
	snapAllRegions,
	describeSnapHealth,
	liveRegionHealth,
} from '../public/producer/drmario/calibrationSnap.js';
import {
	deriveAllRegionsFromScreen,
	calibrationFromBottleRect,
} from '../public/producer/drmario/calibrationMath.js';
import { wallAlignmentScore } from '../public/producer/drmario/ScreenOCR.js';
import {
	scanBoard,
	identifyNextPill,
} from '../public/producer/drmario/BoardOCR.js';
import { readNumber, readSpeed } from '../public/producer/drmario/PanelOCR.js';
import { readCrowns } from '../public/producer/drmario/CrownOCR.js';
import {
	CALIBRATION_REGIONS,
	CALIBRATION_REGIONS_VERSUS,
	REFERENCE_LOCATIONS_VERSUS,
	VERSUS,
	LAYOUT,
	FIELD,
	REFERENCE_SIZE,
} from '../public/producer/drmario/constants.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, 'fixtures', 'dr_mario');

function loadFixture(filename) {
	const png = PNG.sync.read(readFileSync(path.join(FIXTURES_DIR, filename)));
	return { width: png.width, height: png.height, data: png.data };
}

// renderVideo() output is VIDEO_SCALE times the reference frame, so the whole NES screen sits
// exactly at this rect, and every region's true rect follows from it.
const TRUE_SCREEN = {
	x: 0,
	y: 0,
	w: REFERENCE_SIZE.w * VIDEO_SCALE.x,
	h: REFERENCE_SIZE.h * VIDEO_SCALE.y,
};

// A plausibly bad one-click seed: whole screen shifted ~3 reference px each way and scaled ~1%
// off on each axis, as a hand click on a soft video edge easily is.
const SLOPPY_SCREEN = {
	x: 3.3 * VIDEO_SCALE.x,
	y: -2.6 * VIDEO_SCALE.y,
	w: TRUE_SCREEN.w * 1.012,
	h: TRUE_SCREEN.h * 0.99,
};

const PANEL_REGIONS = ['top', 'score', 'level', 'virus', 'speed'];

// A cell's identity, without the template-match distance -- a degraded capture legitimately
// matches with a nonzero distance even when perfectly calibrated.
function cellIdentity({ type, color, shape, frame }) {
	return { type, color, shape, frame };
}

// What the live pipeline (DrMarioOCR.js's per-region capture) would read at these regions.
function readRegions(video, regions) {
	const img = name => captureRegion(video, name, regions[name]);
	const local = name => CALIBRATION_REGIONS[name].local;

	const nextPill = identifyNextPill(img('next_pill'), {
		position: local('next_pill'),
	});

	return {
		board: scanBoard(img('field'), { field: local('field') }).map(row =>
			row.map(cellIdentity)
		),
		nextPill: [cellIdentity(nextPill.left), cellIdentity(nextPill.right)],
		top: readNumber(img('top'), local('top')),
		score: readNumber(img('score'), local('score')),
		level: readNumber(img('level'), local('level')),
		virus: readNumber(img('virus'), local('virus')),
		speed: readSpeed(img('speed'), local('speed')),
	};
}

// Snaps from `seed` and reads the video three ways: at the seed, at the snapped calibration,
// and at the true one. Ground truth is the true calibration's read of this same video (not the
// clean fixture's), so a degraded capture is held to what's actually readable from it.
function snapAndRead(fixture, videoOptions, seed) {
	const video = renderVideo(loadFixture(fixture), videoOptions);
	const { regions, health } = snapAllRegions(video, seed);

	return {
		health,
		atSeed: readRegions(video, seed),
		atSnap: readRegions(video, regions),
		atTruth: readRegions(video, deriveAllRegionsFromScreen(TRUE_SCREEN)),
	};
}

const ALL_HEALTHY = Object.fromEntries(
	Object.keys(CALIBRATION_REGIONS).map(name => [name, true])
);

describe('Dr. Mario calibration auto-snap', () => {
	it('resampleNearest() at the true screen rect reproduces the fixture exactly', () => {
		const image = loadFixture('level05_hi_speed.png');
		const video = renderVideo(image, {});
		const out = resampleNearest(
			video,
			TRUE_SCREEN,
			REFERENCE_SIZE.w,
			REFERENCE_SIZE.h
		);
		expect(Buffer.from(out.data).equals(Buffer.from(image.data))).toBe(true);
	});

	it('wallAlignmentScore() peaks at the true bottle position', () => {
		const image = loadFixture('level00_frameA.png');
		const atTruth = wallAlignmentScore(image, FIELD);

		for (const [dx, dy, dw, dh] of [
			[1, 0, 0, 0],
			[-1, 0, 0, 0],
			[0, 1, 0, 0],
			[0, -1, 0, 0],
			[0, 0, 1, 0],
			[0, 0, 0, -1],
		]) {
			const field = {
				x: FIELD.x + dx,
				y: FIELD.y + dy,
				w: FIELD.w + dw,
				h: FIELD.h + dh,
			};
			expect(wallAlignmentScore(image, field)).toBeLessThan(atTruth);
		}
	});

	it('recovers every region from a sloppy one-click seed', () => {
		const { health, atSeed, atSnap, atTruth } = snapAndRead(
			'level05_hi_speed.png',
			{},
			deriveAllRegionsFromScreen(SLOPPY_SCREEN)
		);

		// The seed genuinely is wrong enough to matter, or this proves nothing.
		expect(atSeed).not.toEqual(atTruth);
		expect(health).toEqual(ALL_HEALTHY);
		expect(atSnap).toEqual(atTruth);
	});

	it('recovers the far panel regions from a bottle click ~3.5% off in scale', () => {
		// Real captures: a bottle-anchored click this far off extrapolates TOP/SCORE (the far side
		// of the screen from the bottle) ~10px out -- past the search's reach, and once a whole
		// digit over. The bottle still snaps exactly, so the rest get re-seeded from it.
		const bottle = {
			x: (FIELD.x + 0.5) * VIDEO_SCALE.x,
			y: (FIELD.y + 0.5) * VIDEO_SCALE.y,
			w: FIELD.w * 0.965 * VIDEO_SCALE.x,
			h: FIELD.h * 0.965 * VIDEO_SCALE.y,
		};
		const { health, atSeed, atSnap, atTruth } = snapAndRead(
			'level05_hi_speed.png',
			{},
			deriveAllRegionsFromScreen(calibrationFromBottleRect(bottle))
		);

		expect(atSeed.top).not.toEqual(atTruth.top);
		expect(health).toEqual(ALL_HEALTHY);
		expect(atSnap).toEqual(atTruth);
	});

	it('recovers the field exactly when its seed height is ~4px too big', () => {
		// From a real bottle-anchored click in the producer page (each corner a couple of reference
		// pixels off, extrapolated out to the field's margin): top ~2.6px high, bottom ~1.6px low.
		// More size error than one edge-search pass can absorb -- a single pass left the top edge
		// 1.6px high while still reading healthy.
		const video = renderVideo(loadFixture('level05_hi_speed.png'), {});
		const truth = deriveAllRegionsFromScreen(TRUE_SCREEN).field;
		const seed = deriveAllRegionsFromScreen(TRUE_SCREEN);
		// The exact video-pixel seed that page produced (truth here: x 315, y 180, w 330, h 456).
		seed.field = {
			x: 322.7027027027027,
			y: 172.15949554896136,
			w: 326.56964656964664,
			h: 468.85459940652817,
		};
		const { regions } = snapAllRegions(video, seed);

		for (const key of ['x', 'y', 'w', 'h']) {
			const unit = key === 'x' || key === 'w' ? VIDEO_SCALE.x : VIDEO_SCALE.y;
			expect(Math.abs(regions.field[key] - truth[key]) / unit).toBeLessThan(
				0.5
			);
		}
	});

	it('recovers a non-uniformly cropped source (panels offset from the bottle)', () => {
		// The case independent per-region calibration exists for: a capture whose overscan/crop
		// differs top vs bottom, so the panel regions sit ~6 rows off from where one whole-screen
		// rect extrapolates them -- no single transform fits both.
		const seed = deriveAllRegionsFromScreen(SLOPPY_SCREEN);
		for (const name of PANEL_REGIONS) {
			seed[name] = { ...seed[name], y: seed[name].y + 6 * VIDEO_SCALE.y };
		}

		const { health, atSeed, atSnap, atTruth } = snapAndRead(
			'level00_frameA.png',
			{},
			seed
		);

		expect(atSeed).not.toEqual(atTruth);
		expect(health).toEqual(ALL_HEALTHY);
		expect(atSnap).toEqual(atTruth);
	});

	it('recovers from a sloppy seed on a degraded composite-style capture', () => {
		const { health, atSeed, atSnap, atTruth } = snapAndRead(
			'level13_low_speed.png',
			{
				blackLevel: 16,
				whiteLevel: 235,
				blur: 0.35,
				chromaBleed: 1.5,
				noise: 6,
				gain: [1.05, 1, 0.95],
			},
			deriveAllRegionsFromScreen(SLOPPY_SCREEN)
		);

		expect(atSeed).not.toEqual(atTruth);
		expect(health).toEqual(ALL_HEALTHY);
		expect(atSnap).toEqual(atTruth);
	});

	it('keeps the seed, and reports it unhealthy, when a region has nothing to align to', () => {
		// level19_low_speed.png catches the next-pill preview blank, mid-throw.
		const video = renderVideo(loadFixture('level19_low_speed.png'), {});
		const seed = deriveAllRegionsFromScreen(SLOPPY_SCREEN);

		const { regions, health, snapped } = snapAllRegions(video, seed);

		expect(snapped.next_pill).toBe(false);
		expect(health.next_pill).toBe(false);
		// It keeps its seed -- re-extrapolated from the snapped bottle, which takes the sloppy
		// click's error out, so it lands within a reference pixel of the true position anyway.
		const truth = deriveAllRegionsFromScreen(TRUE_SCREEN).next_pill;
		expect(Math.abs(regions.next_pill.x - truth.x)).toBeLessThan(VIDEO_SCALE.x);
		expect(Math.abs(regions.next_pill.y - truth.y)).toBeLessThan(VIDEO_SCALE.y);
		expect(Math.abs(regions.next_pill.x - seed.next_pill.x)).toBeGreaterThan(
			VIDEO_SCALE.x
		);
		// ...without holding back every other region.
		expect(health.field && health.top && health.speed).toBe(true);
	});

	it('describeSnapHealth() names what failed, or says everything is fine', () => {
		expect(describeSnapHealth(ALL_HEALTHY)).toBe(
			'All regions snapped and reading.'
		);
		expect(describeSnapHealth({ ...ALL_HEALTHY, next_pill: false })).toMatch(
			/^Snapped 6\/7\. next pill unreadable/
		);
		const none = Object.fromEntries(
			Object.keys(ALL_HEALTHY).map(name => [name, false])
		);
		expect(describeSnapHealth(none)).toMatch(/^Nothing readable/);
	});

	it('liveRegionHealth() reports per-region reads, and unknown off-bottle', () => {
		const digit = value => ({ value, distance: 0, bestGuess: value });
		const panelDebug = {
			top: [digit(1), digit(0)],
			score: [digit(0), digit(null)],
			level: [digit(5)],
			virus: [digit(2), digit(4)],
			speed: { value: 'hi', distance: 0, bestGuess: 'hi' },
		};
		const pill = { type: 'pill' };

		expect(
			liveRegionHealth(
				{ hasBottle: true, nextPill: { left: pill, right: pill } },
				panelDebug
			)
		).toEqual({ ...ALL_HEALTHY, score: false });

		const offBottle = liveRegionHealth(
			{ hasBottle: false, nextPill: null },
			panelDebug
		);
		expect([offBottle.field, offBottle.next_pill]).toEqual([false, null]);

		expect(Object.values(liveRegionHealth(null, null))).toEqual(
			Object.keys(ALL_HEALTHY).map(() => null)
		);
	});
});

// --- Versus ----------------------------------------------------------------------------------

const PLAYERS = ['1p', '2p'];

// What DrMarioOCR.js's versus path reads at these regions (per-region captures).
function readVersusRegions(video, regions) {
	const img = name => captureRegion(video, name, regions[name]);
	const local = name => CALIBRATION_REGIONS_VERSUS[name].local;
	const out = {};

	for (const p of PLAYERS) {
		out[`board_${p}`] = scanBoard(img(`field_${p}`), {
			field: local(`field_${p}`),
		}).map(row => row.map(cellIdentity));
		const pill = identifyNextPill(img(`next_pill_${p}`), {
			position: local(`next_pill_${p}`),
		});
		out[`next_${p}`] = [cellIdentity(pill.left), cellIdentity(pill.right)];
		out[`level_${p}`] = readNumber(img(`level_${p}`), local(`level_${p}`));
		out[`speed_${p}`] = readSpeed(img(`speed_${p}`), local(`speed_${p}`));
		out[`virus_${p}`] = readNumber(img(`virus_${p}`), local(`virus_${p}`));
	}
	out.crowns = readCrowns(img('crowns'), { origin: local('crowns') });

	return out;
}

// The same reads, the way versus worked before it had regions: everything from one 256x224 frame.
function readVersusWholeScreen(image) {
	const out = {};

	for (const p of PLAYERS) {
		const P = p.toUpperCase();
		out[`board_${p}`] = scanBoard(image, { field: VERSUS[`BOTTLE_${P}`] }).map(
			row => row.map(cellIdentity)
		);
		const pill = identifyNextPill(image, {
			position: VERSUS[`NEXT_PILL_${P}`],
		});
		out[`next_${p}`] = [cellIdentity(pill.left), cellIdentity(pill.right)];
		out[`level_${p}`] = readNumber(
			image,
			REFERENCE_LOCATIONS_VERSUS[`level_${p}`]
		);
		out[`speed_${p}`] = readSpeed(
			image,
			REFERENCE_LOCATIONS_VERSUS[`speed_${p}`]
		);
		out[`virus_${p}`] = readNumber(
			image,
			REFERENCE_LOCATIONS_VERSUS[`virus_${p}`]
		);
	}
	out.crowns = readCrowns(image);

	return out;
}

function snapAndReadVersus(image, videoOptions, seed) {
	const video = renderVideo(image, videoOptions);
	const { regions, health } = snapAllRegions(video, seed);

	return {
		regions,
		health,
		atSeed: readVersusRegions(video, seed),
		atSnap: readVersusRegions(video, regions),
		atTruth: readVersusRegions(
			video,
			deriveAllRegionsFromScreen(TRUE_SCREEN, LAYOUT.VERSUS)
		),
	};
}

const ALL_HEALTHY_VERSUS = Object.fromEntries(
	Object.keys(CALIBRATION_REGIONS_VERSUS).map(name => [name, true])
);

const VERSUS_FIXTURES = [
	'versus_reference.png',
	'versus_p1_med_speed.png',
	'versus_left_player_clear.png',
	'versus_left_player_topout.png',
	'versus_game_over_left_wins.png',
];

describe('Dr. Mario versus calibration regions and auto-snap', () => {
	it.each(VERSUS_FIXTURES)(
		'reads %s per-region exactly as the whole-screen versus read did',
		fixture => {
			const image = loadFixture(fixture);
			const video = renderVideo(image, {});

			expect(
				readVersusRegions(
					video,
					deriveAllRegionsFromScreen(TRUE_SCREEN, LAYOUT.VERSUS)
				)
			).toEqual(readVersusWholeScreen(image));
		}
	);

	it('recovers every versus region from a sloppy one-click seed', () => {
		const { health, atSeed, atSnap, atTruth } = snapAndReadVersus(
			loadFixture('versus_p1_med_speed.png'),
			{},
			deriveAllRegionsFromScreen(SLOPPY_SCREEN, LAYOUT.VERSUS)
		);

		expect(atSeed).not.toEqual(atTruth);
		expect(health).toEqual(ALL_HEALTHY_VERSUS);
		expect(atSnap).toEqual(atTruth);
	});

	it('recovers a non-uniformly cropped versus source (center panels offset from the bottles)', () => {
		const seed = deriveAllRegionsFromScreen(SLOPPY_SCREEN, LAYOUT.VERSUS);
		for (const name of Object.keys(seed)) {
			if (!name.startsWith('field_') && !name.startsWith('next_pill_')) {
				seed[name] = { ...seed[name], y: seed[name].y + 6 * VIDEO_SCALE.y };
			}
		}

		const { health, atSeed, atSnap, atTruth } = snapAndReadVersus(
			loadFixture('versus_reference.png'),
			{},
			seed
		);

		expect(atSeed).not.toEqual(atTruth);
		expect(health).toEqual(ALL_HEALTHY_VERSUS);
		expect(atSnap).toEqual(atTruth);
	});

	it('recovers from a sloppy seed on a degraded composite-style versus capture', () => {
		const { health, atSeed, atSnap, atTruth } = snapAndReadVersus(
			loadFixture('versus_reference.png'),
			{
				blackLevel: 16,
				whiteLevel: 235,
				blur: 0.35,
				chromaBleed: 1.5,
				noise: 6,
				gain: [1.05, 1, 0.95],
			},
			deriveAllRegionsFromScreen(SLOPPY_SCREEN, LAYOUT.VERSUS)
		);

		expect(atSeed).not.toEqual(atTruth);
		expect(health).toEqual(ALL_HEALTHY_VERSUS);
		expect(atSnap).toEqual(atTruth);
	});

	it('aligns the crown grid by its frame before anyone has won a round', () => {
		// Erase versus_reference.png's one crown: every cell interior back to black.
		const image = loadFixture('versus_reference.png');
		const { CROWN_GRID } = VERSUS;
		for (let col = 0; col < CROWN_GRID.cols; col++) {
			for (let row = 0; row < CROWN_GRID.rows; row++) {
				for (let y = 0; y < CROWN_GRID.cellH; y++) {
					for (let x = 0; x < CROWN_GRID.cellW; x++) {
						const px = CROWN_GRID.x + col * CROWN_GRID.colPitch + x;
						const py = CROWN_GRID.y + row * CROWN_GRID.rowPitch + y;
						image.data.fill(
							0,
							(py * image.width + px) * 4,
							(py * image.width + px) * 4 + 3
						);
					}
				}
			}
		}

		const { regions, health } = snapAndReadVersus(
			image,
			{},
			deriveAllRegionsFromScreen(SLOPPY_SCREEN, LAYOUT.VERSUS)
		);
		const truth = deriveAllRegionsFromScreen(TRUE_SCREEN, LAYOUT.VERSUS).crowns;

		expect(health.crowns).toBe(true);
		for (const key of ['x', 'y', 'w', 'h']) {
			const unit = key === 'x' || key === 'w' ? VIDEO_SCALE.x : VIDEO_SCALE.y;
			expect(Math.abs(regions.crowns[key] - truth[key]) / unit).toBeLessThan(
				0.5
			);
		}
	});
});
