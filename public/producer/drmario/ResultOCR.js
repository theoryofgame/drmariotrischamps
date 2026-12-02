// Reads a bottle's round/match result state -- STAGE CLEAR, GAME OVER, or (versus only) an
// immediate topout mark -- from raw pixel data. Same DOM-free { width, height, data } image
// shape as BoardOCR.js/PanelOCR.js/CrownOCR.js.
//
// Both result-overlay boxes replace the bottle's contents entirely and are anchored to the
// bottle's own position (see resultTemplates.js), so readResult() takes a `field` the same way
// BoardOCR.identifyCell() does -- constants.FIELD for single-player, VERSUS.BOTTLE_1P/BOTTLE_2P
// for versus.
//
// Matching is a normalized cross-correlation of the image's luma against each box's shape
// (resultTemplates.js's lit/unlit rows), not the lit/unlit cutoff + mismatch count every other
// reader uses. These boxes are big multi-tone graphics -- red border, yellow fill, black text and
// gaps, some lines a single pixel wide -- and no single brightness cutoff splits them cleanly
// once a capture softens them: measured with tests/helpers/drMarioDegrade.js, the old fixed
// cutoff lost the boxes at 0.35 NES px of blur, a black level of 32 or noise of 25 (every
// thin dark line between bright areas fills in, and the mismatch count runs into the
// hundreds), and the adaptive one (shapeMatch.js) drops the red border entirely since its
// cutoff lands above red's luma. Correlation ignores gain and offset (capture levels, gamma
// mostly) and degrades gracefully under blur instead of falling off a cliff (see shapeMatch.js's
// correlationModel(), including the slight template smoothing that keeps scores up under blur).

import { RESULT_BOX_TEMPLATES, TOPOUT_TEMPLATE } from './resultTemplates.js';
import { correlationModel, bestCorrelationNear } from './shapeMatch.js';

// Where each graphic's top-left sits, relative to the bottle's playfield origin -- measured on
// every result fixture (both boxes share x and a vertical center, so GAME OVER's shorter box
// sits 8px lower than STAGE CLEAR's). The topout mark sits lower and is much smaller, since
// (unlike the two boxes) it doesn't replace the bottle's contents -- the overflowed pieces stay
// frozen and visible above it.
const PLACEMENTS = [
	{ template: RESULT_BOX_TEMPLATES[0], result: 'stage_clear', x: 2, y: 10 },
	{ template: RESULT_BOX_TEMPLATES[1], result: 'game_over', x: 2, y: 18 },
	{ template: TOPOUT_TEMPLATE, result: 'topout', x: 13, y: 73 },
];

// Each placement is also tried 1px off in every direction, absorbing small calibration error.
const SEARCH_RADIUS = 1;

// Correlation needed to accept a match. Measured across every fixture under every axis and
// profile of tests/helpers/drMarioDegrade.js: a real box scores 0.63 or more (0.65 clean, up to
// ~0.79 under moderate blur), any other placement -- gameplay, menus, title, pause, the other
// box's placement on a real result screen -- 0.28 at most.
export const RESULT_MIN_CORRELATION = 0.5;

const MODELS = PLACEMENTS.map(p => ({
	...p,
	model: correlationModel(p.template.rows),
}));

// Each result's best correlation (-1..1) at this bottle: { stage_clear, game_over, topout }.
// Exposed for diagnostics; readResult() is the decision.
export function resultScores(image, field) {
	const scores = {};

	for (const { result, x, y, model } of MODELS) {
		scores[result] = bestCorrelationNear(
			image,
			field.x + x,
			field.y + y,
			model,
			SEARCH_RADIUS
		);
	}

	return scores;
}

// 'stage_clear' | 'game_over' | 'topout' | 'playing'. Assumes a bottle is on screen (see
// ScreenOCR.hasBottle()).
export function readResult(image, field, options = {}) {
	const minCorrelation = options.minCorrelation ?? RESULT_MIN_CORRELATION;
	let result = 'playing';
	let best = minCorrelation;

	for (const [name, score] of Object.entries(resultScores(image, field))) {
		if (score >= best) {
			best = score;
			result = name;
		}
	}

	return result;
}
