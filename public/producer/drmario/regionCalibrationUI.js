// The per-region calibration UI shared by producer.js and harness.js: one small box per
// calibration region (its live preview, X/Y/W/H inputs, a live health badge, and for panel
// fields a debug line showing *why* a field isn't reading), plus auto-snap. Both layouts' boxes
// are built once; only the current layout's are shown (see constants.js's CALIBRATION_REGIONS/
// CALIBRATION_REGIONS_VERSUS -- names never collide, so both layouts' regions live side by side
// in one stored calibration).
//
// DOM glue only: the actual snapping and health logic is calibrationSnap.js's (unit-tested), and
// the calibration data itself stays owned by the page (getCalibration/applyCalibration).
//
// Also calibration from the level-select menu (menuButton/menuStatusEl, optional): finds the
// whole screen from the menu's panel (menuCalibration.js), seeds every region from it, and then
// runs auto-snap by itself once a game has been on screen for GAME_SETTLE_FRAMES frames -- auto-
// snap needs a bottle to line up against, which the menu doesn't have.

import { ALL_CALIBRATION_REGIONS, calibrationRegionsFor } from './constants.js';
import { deriveAllRegionsFromScreen } from './calibrationMath.js';
import {
	snapAllRegions,
	describeSnapHealth,
	liveRegionHealth,
} from './calibrationSnap.js';
import { findMenuScreen } from './menuCalibration.js';

const REGION_PREVIEW_SCALE = 3;

// Consecutive frames with the layout's bottle(s) on screen before a menu calibration's pending
// auto-snap runs (~1/3s), so it lands on a settled game screen rather than its first frame.
const GAME_SETTLE_FRAMES = 20;
const PANEL_KINDS = ['digits', 'speed'];

// A bottle region is the only kind with a margin (see constants.js -- FIELD_MARGIN exists purely
// for ScreenOCR.hasBottle()'s wall-check points). Showing that margin by default makes the one
// thing the box is for -- judging whether the *interior* is aligned -- harder to eyeball, per
// direct feedback, so the display is cropped to the region's `local` interior by default (a
// CSS-only crop; the captured canvas and everything read from it are unaffected), with a
// checkbox to reveal the full margin-inclusive capture.
function applyFieldPreviewCrop(previewHolder, canvas, region, hideMargin) {
	const { local, size } = region;

	if (hideMargin) {
		previewHolder.style.width = `${local.w * REGION_PREVIEW_SCALE}px`;
		previewHolder.style.height = `${local.h * REGION_PREVIEW_SCALE}px`;
		canvas.style.marginLeft = `${-local.x * REGION_PREVIEW_SCALE}px`;
		canvas.style.marginTop = `${-local.y * REGION_PREVIEW_SCALE}px`;
	} else {
		previewHolder.style.width = `${size.w * REGION_PREVIEW_SCALE}px`;
		previewHolder.style.height = `${size.h * REGION_PREVIEW_SCALE}px`;
		canvas.style.marginLeft = '0';
		canvas.style.marginTop = '0';
	}
}

function formatFieldDebug(kind, debug) {
	if (!debug) return '';

	const formatEntry = ({ value, distance, bestGuess }) =>
		value !== null
			? `${value} (d=${distance})`
			: `<span class="miss">? guess=${bestGuess ?? '-'} d=${distance ?? '-'}</span>`;

	return kind === 'speed'
		? formatEntry(debug)
		: debug.map(formatEntry).join('  ');
}

export function createRegionCalibrationUI({
	container,
	snapButton,
	snapStatusEl,
	ocr,
	video,
	getLayout,
	getCalibration,
	applyCalibration,
	noSeedMessage,
	menuButton = null,
	menuStatusEl = null,
}) {
	const boxes = {};
	const inputs = {};
	const debugEls = {};
	const healthEls = {};

	Object.entries(ALL_CALIBRATION_REGIONS).forEach(([name, region]) => {
		const { size, kind } = region;
		const box = document.createElement('div');
		box.className = 'region-box';

		const title = document.createElement('h4');
		title.textContent = name;
		const healthEl = document.createElement('span');
		healthEl.className = 'region-health health-unknown';
		healthEl.textContent = '–';
		title.appendChild(healthEl);
		healthEls[name] = healthEl;
		box.appendChild(title);

		// The region's own persistent canvas from DrMarioOCR -- appended directly, so it just
		// keeps redrawing itself every frame with no render code here.
		const previewHolder = document.createElement('div');
		previewHolder.className = 'region-preview-holder';
		const canvas = ocr.getRegionCanvas(name);
		canvas.style.width = `${size.w * REGION_PREVIEW_SCALE}px`;
		canvas.style.height = `${size.h * REGION_PREVIEW_SCALE}px`;
		previewHolder.appendChild(canvas);
		box.appendChild(previewHolder);

		if (kind === 'field') {
			const toggleLabel = document.createElement('label');
			const toggleInput = document.createElement('input');
			toggleInput.type = 'checkbox';
			toggleInput.checked = true;
			toggleLabel.appendChild(toggleInput);
			toggleLabel.appendChild(document.createTextNode(' Hide margin'));
			box.insertBefore(toggleLabel, previewHolder);

			applyFieldPreviewCrop(previewHolder, canvas, region, true);
			toggleInput.addEventListener('change', () => {
				applyFieldPreviewCrop(
					previewHolder,
					canvas,
					region,
					toggleInput.checked
				);
			});
		}

		const regionInputs = {};
		['x', 'y', 'w', 'h'].forEach(key => {
			const label = document.createElement('label');
			label.textContent = key.toUpperCase();
			const input = document.createElement('input');
			input.type = 'number';
			box.appendChild(label);
			box.appendChild(input);
			regionInputs[key] = input;
		});
		inputs[name] = regionInputs;

		// Panel (digit/word) fields only -- shows *why* a field isn't reading (which digit, how
		// close the nearest template was), from DrMarioOCR's getLastPanelDebug() -- requested
		// directly after a live session where speed/virus wouldn't read and there was no way to
		// see more than "it failed."
		if (PANEL_KINDS.includes(kind)) {
			const debugEl = document.createElement('div');
			debugEl.className = 'region-debug';
			box.appendChild(debugEl);
			debugEls[name] = debugEl;
		}

		container.appendChild(box);
		boxes[name] = box;

		Object.values(regionInputs).forEach(input => {
			input.addEventListener('input', () => {
				const calibration = getCalibration();
				applyCalibration({
					...calibration,
					regions: {
						...(calibration?.regions ?? {}),
						[name]: {
							x: Number(regionInputs.x.value) || 0,
							y: Number(regionInputs.y.value) || 0,
							w: Number(regionInputs.w.value) || 1,
							h: Number(regionInputs.h.value) || 1,
						},
					},
				});
			});
		});
	});

	function layoutNames() {
		return Object.keys(calibrationRegionsFor(getLayout()));
	}

	// Call after every calibration change.
	function updateInputs() {
		const calibration = getCalibration();

		Object.entries(inputs).forEach(([name, regionInputs]) => {
			const rect = calibration?.regions?.[name];
			['x', 'y', 'w', 'h'].forEach(key => {
				regionInputs[key].value = rect ? Math.round(rect[key]) : '';
			});
		});
	}

	// Call after every layout change: shows only that layout's boxes.
	function updateLayout() {
		const visible = new Set(layoutNames());
		Object.entries(boxes).forEach(([name, box]) => {
			box.style.display = visible.has(name) ? '' : 'none';
		});
		snapStatusEl.textContent = '';
	}

	function setHealth(name, state) {
		const [cls, text] =
			state === true
				? ['health-ok', '✓']
				: state === false
					? ['health-bad', '✗']
					: ['health-unknown', '–'];
		healthEls[name].className = `region-health ${cls}`;
		healthEls[name].textContent = text;
	}

	// Call once per processed frame, with processVideoFrame()'s result.
	function updateLive(result) {
		const layout = getLayout();
		checkPendingSnap(result);
		const panelDebug = ocr.getLastPanelDebug();

		Object.entries(liveRegionHealth(result, panelDebug, layout)).forEach(
			([name, state]) => setHealth(name, state)
		);

		Object.entries(calibrationRegionsFor(layout)).forEach(
			([name, { kind }]) => {
				if (debugEls[name]) {
					debugEls[name].innerHTML = formatFieldDebug(kind, panelDebug?.[name]);
				}
			}
		);
	}

	// Auto-snap: searches each of the current layout's regions independently around its current
	// value for where it actually reads best, against one full-resolution video frame. The frame
	// comes from its own offscreen canvas, not the page's preview canvas, which has guide boxes
	// drawn into it.
	const snapCanvas = document.createElement('canvas');
	const snapCtx = snapCanvas.getContext('2d', { willReadFrequently: true });

	function grabVideoFrame() {
		snapCanvas.width = video.videoWidth;
		snapCanvas.height = video.videoHeight;
		snapCtx.drawImage(video, 0, 0);
		const { width, height, data } = snapCtx.getImageData(
			0,
			0,
			snapCanvas.width,
			snapCanvas.height
		);
		return { width, height, data };
	}

	function runAutoSnap() {
		snapWhenGameStarts = false;
		const calibration = getCalibration();

		if (!calibration?.screen) {
			snapStatusEl.textContent = noSeedMessage;
			return;
		}
		if (video.readyState < 2) {
			snapStatusEl.textContent = 'No video yet -- pick a source first.';
			return;
		}

		snapStatusEl.textContent = 'Snapping...';

		// Let the status paint before the (a second or two, synchronous) search blocks the page.
		setTimeout(() => {
			const layout = getLayout();
			const current = getCalibration();
			// Any of this layout's regions not stored yet start from the whole-screen quick seed.
			const seeds = {
				...deriveAllRegionsFromScreen(current.screen, layout),
			};
			layoutNames().forEach(name => {
				if (current.regions?.[name]) seeds[name] = current.regions[name];
			});

			const { regions, health } = snapAllRegions(grabVideoFrame(), seeds);
			applyCalibration({
				...current,
				regions: { ...(current.regions ?? {}), ...regions },
			});
			snapStatusEl.textContent = describeSnapHealth(health);
		}, 20);
	}

	snapButton.addEventListener('click', runAutoSnap);

	// --- Calibration from the level-select menu ---------------------------------------------

	let snapWhenGameStarts = false;
	let gameFrames = 0;

	function bottlesOnScreen(result) {
		if (!result) return false;
		if (result.player1 || result.player2) {
			return Boolean(result.player1?.hasBottle && result.player2?.hasBottle);
		}
		return Boolean(result.hasBottle);
	}

	function checkPendingSnap(result) {
		if (!snapWhenGameStarts) return;
		gameFrames = bottlesOnScreen(result) ? gameFrames + 1 : 0;
		if (gameFrames < GAME_SETTLE_FRAMES) return;
		if (menuStatusEl) {
			menuStatusEl.textContent = 'Game on screen -- auto-snapped (see step 2).';
		}
		runAutoSnap();
	}

	function calibrateFromMenu() {
		if (video.readyState < 2) {
			menuStatusEl.textContent = 'No video yet -- pick a source first.';
			return;
		}

		const found = findMenuScreen(grabVideoFrame());
		if (!found) {
			menuStatusEl.textContent =
				"Couldn't find the level-select menu. Put the 1P or 2P setup screen (virus level, speed, music) on screen and try again.";
			return;
		}

		const layout = getLayout();
		const current = getCalibration();
		// Like a click-to-calibrate, a full quick seed: every one of this layout's regions is
		// re-derived; the other layout's tuning is kept.
		applyCalibration({
			screen: found.screen,
			regions: {
				...(current?.regions ?? {}),
				...deriveAllRegionsFromScreen(found.screen, layout),
			},
		});
		snapWhenGameStarts = true;
		gameFrames = 0;
		snapStatusEl.textContent = '';
		menuStatusEl.textContent =
			'Calibrated from the menu. Start a game: the regions will auto-snap once it is on screen.';
	}

	if (menuButton) menuButton.addEventListener('click', calibrateFromMenu);

	updateInputs();
	updateLayout();

	return { updateInputs, updateLayout, updateLive, runAutoSnap };
}
