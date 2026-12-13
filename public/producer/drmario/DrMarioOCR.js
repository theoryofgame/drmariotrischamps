// Drives BoardOCR.js/PanelOCR.js/CrownOCR.js against live video, the DOM-facing counterpart to
// those DOM-free modules. Mirrors the shape of ../TetrisOCR.js/../cpuTetrisOCR.js
// (EventTarget, processVideoFrame(frame) with frame = { video, videoFrame }, dispatches a
// 'frame' CustomEvent), but is much simpler: since cell identification here works by matching
// exact NES tile shapes rather than sampling a flat color (see templates.js), there's no need
// for TetrisOCR's per-task packing canvas -- one canvas, normalized to REFERENCE_SIZE, is
// sampled directly by the same pure functions the offline tests use.
//
// Calibration: both layouts capture each of their own calibration regions independently
// (single-player: CALIBRATION_REGIONS; versus: CALIBRATION_REGIONS_VERSUS) -- see constants.js's
// own comment for why (ported from the existing Tetris OCR's own per-task-canvas model after a real remote/
// Twitch-relayed capture showed a single shared transform can't represent a non-uniformly cropped
// source). The whole-screen rect is still captured too, even in single-player: isTitleScreen()
// needs a genuine whole-screen anchor (no bottle exists on the title screen to be field-relative
// to), and it's also the "quick seed" derivation's source (see producer.js) and what
// getReferenceCanvas() still shows for a coarse, whole-picture sanity check.

import {
	REFERENCE_SIZE,
	LAYOUT,
	CONFIGS,
	CALIBRATION_REGIONS,
	CALIBRATION_REGIONS_VERSUS,
	ALL_CALIBRATION_REGIONS,
	calibrationRegionsFor,
} from './constants.js';
import { scanBoard, identifyNextPill } from './BoardOCR.js';
import { readNumberDebug, readSpeedDebug, digitsToValue } from './PanelOCR.js';
import { readCrowns, crownGridAlignment } from './CrownOCR.js';
import { readResult } from './ResultOCR.js';
import { hasBottle, isTitleScreen, isMenuScreen } from './ScreenOCR.js';

const REGION_NAMES = Object.keys(ALL_CALIBRATION_REGIONS);

// A bottle's frame shape when there's no bottle to read (see #scanBottle()).
const NO_BOTTLE = {
	hasBottle: false,
	result: null,
	board: null,
	nextPill: null,
	level: null,
	virus: null,
	speed: null,
};

// Every crown cell empty -- versus's crowns shape while that region isn't calibrated yet, so a
// view reading data.crowns.playerX.wins never meets a null.
const NO_CROWNS = {
	player1: { cells: [false, false, false], wins: 0 },
	player2: { cells: [false, false, false], wins: 0 },
};

export class DrMarioOCR extends EventTarget {
	constructor(config) {
		super();

		this.reference_canvas = document.createElement('canvas');
		this.reference_canvas.width = REFERENCE_SIZE.w;
		this.reference_canvas.height = REFERENCE_SIZE.h;

		this.reference_ctx = this.reference_canvas.getContext('2d', {
			alpha: false,
			willReadFrequently: true,
		});
		this.reference_ctx.imageSmoothingEnabled = false; // preserve crisp NES pixel edges when scaling

		// One small canvas per independently-calibrated region, both layouts' (see constants.js's
		// CALIBRATION_REGIONS/CALIBRATION_REGIONS_VERSUS) -- created once, redrawn every frame, exposed via getRegionCanvas()
		// the same way getReferenceCanvas() already exposes the whole-screen one.
		this.region_canvases = {};
		this.region_ctxs = {};
		REGION_NAMES.forEach(name => {
			const { size } = ALL_CALIBRATION_REGIONS[name];
			const canvas = document.createElement('canvas');
			canvas.width = size.w;
			canvas.height = size.h;
			const ctx = canvas.getContext('2d', {
				alpha: false,
				willReadFrequently: true,
			});
			ctx.imageSmoothingEnabled = false;
			this.region_canvases[name] = canvas;
			this.region_ctxs[name] = ctx;
		});

		// The last frame's panel-field diagnostics (readNumberDebug()/readSpeedDebug() results, one
		// per digits/speed region of the current layout -- plus, in versus, `crowns`: the crown
		// grid frame's CrownOCR.crownGridAlignment() score), exposed via
		// getLastPanelDebug() for the calibration UI. Not part of the broadcast frame itself
		// (result only carries the plain values) since this is only ever useful locally, while
		// setting up -- see getLastPanelDebug()'s own comment.
		this.last_panel_debug = null;

		this.setConfig(config);
	}

	setConfig(config) {
		const layout = config.layout ?? LAYOUT.SINGLE_PLAYER;

		if (!CONFIGS[layout]) {
			throw new Error(`DrMarioOCR: unknown layout "${layout}"`);
		}

		this.layout = layout;
		this.setCalibration(config.calibration);
	}

	// { screen, regions }. screen: { x, y, w, h } in source video pixel coordinates, the whole NES
	// 256x224 screen -- used by both layouts for isTitleScreen() (no bottle exists on the title
	// screen to be field-relative to), as the "quick seed" source (see producer.js) and what
	// getReferenceCanvas() shows. regions: one { x, y, w, h } per calibration region of either
	// layout (CALIBRATION_REGIONS and CALIBRATION_REGIONS_VERSUS keys, which never collide, so
	// both layouts' tuning is kept side by side), in source video pixel coordinates, each
	// independently capturing just that region instead of being read as a fixed offset within the
	// whole-screen capture -- see constants.js's own comment for why. null (the whole object, or
	// an individual region) means "not calibrated yet" -- processVideoFrame() is then a no-op for
	// whatever it's missing, same as a producer with no capture region configured.
	setCalibration(calibration) {
		this.calibration = calibration ?? null;
	}

	// Exposes the normalized whole-screen frame, so a calibration UI can display it directly for
	// feedback (see harness.js/producer.js) instead of recomputing the same crop separately.
	getReferenceCanvas() {
		return this.reference_canvas;
	}

	// Exposes one independently-calibrated region's own captured canvas, for
	// the same reason getReferenceCanvas() exposes the whole-screen one: so the calibration UI can
	// show exactly what a region is capturing without recomputing the crop itself.
	getRegionCanvas(name) {
		return this.region_canvases[name];
	}

	// Keyed by the current layout's digits/speed region names (single-player: top/score/level/
	// virus/speed; versus: level_1p/.../virus_2p), each a readNumberDebug()/readSpeedDebug() result
	// (digits: an array, one entry per digit; speed: a single { value, distance, bestGuess }) from
	// the most recent frame -- plus, in versus, `crowns` (see the constructor), for a calibration UI to
	// show *why* a field isn't reading (which digit, how close the nearest template actually
	// was) instead of just that it isn't -- see producer.js. null until the first frame with every
	// region calibrated has been processed.
	getLastPanelDebug() {
		return this.last_panel_debug;
	}

	#drawAndSample(source, rect, ctx, targetSize) {
		ctx.drawImage(
			source,
			rect.x,
			rect.y,
			rect.w,
			rect.h,
			0,
			0,
			targetSize.w,
			targetSize.h
		);

		const imageData = ctx.getImageData(0, 0, targetSize.w, targetSize.h);

		return {
			width: imageData.width,
			height: imageData.height,
			data: imageData.data,
		};
	}

	processVideoFrame(frame) {
		if (!this.calibration?.screen) return null;

		const { video, videoFrame } = frame;
		const source = videoFrame || video;

		const image = this.#drawAndSample(
			source,
			this.calibration.screen,
			this.reference_ctx,
			REFERENCE_SIZE
		);

		// Whole-screen facts, not per-bottle ones, but attached to each per-bottle shape below (the
		// same way hasBottle is) so RoundTracker -- which only ever sees one bottle's frames --
		// can act on them: every new game starts from the setup menu, and a soft reset jumps
		// straight to the title screen mid-round, neither with a 'game_over'/'topout' result on
		// the way.
		const screenFlags = {
			isTitleScreen: isTitleScreen(image),
			isMenuScreen: isMenuScreen(image),
		};

		const result =
			this.layout === LAYOUT.VERSUS
				? this.#scanVersus(source, screenFlags)
				: this.#scanSinglePlayer(source, screenFlags);

		this.dispatchEvent(new CustomEvent('frame', { detail: result }));

		return result;
	}

	// Screens with no bottle at all (pause, title, the 1P/2P setup menu -- see ScreenOCR.js)
	// would otherwise still get read by every function below, which don't know any better and
	// just produce misleading output pointed at the wrong thing (an all-black pause screen
	// reads as an empty board; ResultOCR's default reads as an ordinary in-progress round).
	// Checking first avoids both the wasted work and the bad data.
	#scanBottle(image, field) {
		if (!hasBottle(image, field)) return { ...NO_BOTTLE };

		return { hasBottle: true, result: readResult(image, field) };
	}

	// Captures each of the current layout's calibration regions independently from the raw source
	// (see constants.js's own comment on why -- a single shared whole-screen capture can't represent
	// a non-uniformly cropped source). Returns null for any region not yet calibrated.
	#captureRegions(source) {
		const images = {};

		Object.entries(calibrationRegionsFor(this.layout)).forEach(
			([name, { size }]) => {
				const rect = this.calibration.regions?.[name];
				images[name] = rect
					? this.#drawAndSample(source, rect, this.region_ctxs[name], size)
					: null;
			}
		);

		return images;
	}

	#scanSinglePlayer(source, screenFlags) {
		const regions = this.#captureRegions(source);

		// Not fully calibrated yet -- same "no-op" shape a producer with no capture region
		// configured already gets, just per-field instead of all-or-nothing.
		if (Object.values(regions).some(image => !image)) {
			this.last_panel_debug = null;

			return {
				layout: LAYOUT.SINGLE_PLAYER,
				...screenFlags,
				hasBottle: false,
				result: null,
				board: null,
				nextPill: null,
				level: null,
				virus: null,
				speed: null,
				top: null,
				score: null,
			};
		}

		// Computed (and diagnostics stashed) regardless of hasBottle below -- these regions are
		// captured independently of the field/bottle one, so a calibration UI can debug them even
		// while there's no bottle on screen at all (paused on a menu, say) to look at otherwise.
		const topDebug = readNumberDebug(
			regions.top,
			CALIBRATION_REGIONS.top.local
		);
		const scoreDebug = readNumberDebug(
			regions.score,
			CALIBRATION_REGIONS.score.local
		);
		const levelDebug = readNumberDebug(
			regions.level,
			CALIBRATION_REGIONS.level.local
		);
		const virusDebug = readNumberDebug(
			regions.virus,
			CALIBRATION_REGIONS.virus.local
		);
		const speedDebug = readSpeedDebug(
			regions.speed,
			CALIBRATION_REGIONS.speed.local
		);

		this.last_panel_debug = {
			top: topDebug,
			score: scoreDebug,
			level: levelDebug,
			virus: virusDebug,
			speed: speedDebug,
		};

		const fieldImage = regions.field;
		const fieldLocal = CALIBRATION_REGIONS.field.local;
		const bottle = this.#scanBottle(fieldImage, fieldLocal);

		if (!bottle.hasBottle) {
			return {
				layout: LAYOUT.SINGLE_PLAYER,
				top: null,
				score: null,
				...screenFlags,
				...bottle,
			};
		}

		return {
			layout: LAYOUT.SINGLE_PLAYER,
			...screenFlags,
			...bottle,
			board: scanBoard(fieldImage, { field: fieldLocal }),
			nextPill: identifyNextPill(regions.next_pill, {
				position: CALIBRATION_REGIONS.next_pill.local,
			}),
			top: digitsToValue(topDebug),
			score: digitsToValue(scoreDebug),
			level: digitsToValue(levelDebug),
			virus: digitsToValue(virusDebug),
			speed: speedDebug.value,
		};
	}

	#scanVersusBottle(regions, panelDebug, player, screenFlags) {
		const fieldImage = regions[`field_${player}`];
		const fieldLocal = CALIBRATION_REGIONS_VERSUS[`field_${player}`].local;
		const bottle = this.#scanBottle(fieldImage, fieldLocal);

		if (!bottle.hasBottle) return { ...bottle, ...screenFlags };

		return {
			...bottle,
			...screenFlags,
			board: scanBoard(fieldImage, { field: fieldLocal }),
			nextPill: identifyNextPill(regions[`next_pill_${player}`], {
				position: CALIBRATION_REGIONS_VERSUS[`next_pill_${player}`].local,
			}),
			level: digitsToValue(panelDebug[`level_${player}`]),
			speed: panelDebug[`speed_${player}`].value,
			virus: digitsToValue(panelDebug[`virus_${player}`]),
		};
	}

	// Same per-region model as #scanSinglePlayer(), and the same frame shape versus always had:
	// one per-bottle object per player plus the shared crowns.
	#scanVersus(source, screenFlags) {
		const regions = this.#captureRegions(source);

		if (Object.values(regions).some(image => !image)) {
			this.last_panel_debug = null;
			const noBottle = { ...NO_BOTTLE, ...screenFlags };

			return {
				layout: LAYOUT.VERSUS,
				player1: noBottle,
				player2: { ...noBottle },
				crowns: NO_CROWNS,
			};
		}

		// As in single-player: panel diagnostics regardless of hasBottle, for the calibration UI.
		const panelDebug = {};
		Object.entries(CALIBRATION_REGIONS_VERSUS).forEach(
			([name, { kind, local }]) => {
				if (kind === 'digits') {
					panelDebug[name] = readNumberDebug(regions[name], local);
				} else if (kind === 'speed') {
					panelDebug[name] = readSpeedDebug(regions[name], local);
				}
			}
		);
		const crownsLocal = CALIBRATION_REGIONS_VERSUS.crowns.local;
		panelDebug.crowns = crownGridAlignment(regions.crowns, crownsLocal);
		this.last_panel_debug = panelDebug;

		return {
			layout: LAYOUT.VERSUS,
			player1: this.#scanVersusBottle(regions, panelDebug, '1p', screenFlags),
			player2: this.#scanVersusBottle(regions, panelDebug, '2p', screenFlags),
			crowns: readCrowns(regions.crowns, { origin: crownsLocal }),
		};
	}
}
