// Runs every Dr. Mario OCR reader against one 256x224 image and flattens the result into a
// simple { [key]: string } map, so a clean read and a degraded read of the same fixture can be
// compared key by key (see compareReads()). The clean read of each fixture is the ground truth:
// the regular per-reader test suites already pin those clean reads to hand-verified values.

import {
	identifyCell,
	identifyNextPill,
} from '../../public/producer/drmario/BoardOCR.js';
import {
	readNumber,
	readSpeed,
} from '../../public/producer/drmario/PanelOCR.js';
import { readCrowns } from '../../public/producer/drmario/CrownOCR.js';
import { readResult } from '../../public/producer/drmario/ResultOCR.js';
import {
	hasBottle,
	isTitleScreen,
} from '../../public/producer/drmario/ScreenOCR.js';
import {
	COLS,
	ROWS,
	FIELD,
	VERSUS,
	REFERENCE_LOCATIONS,
	REFERENCE_LOCATIONS_VERSUS,
} from '../../public/producer/drmario/constants.js';

function cellKey(cell) {
	if (cell.type === 'empty' || cell.type === 'unknown') return cell.type;
	return [cell.type, cell.color, cell.shape].filter(Boolean).join(':');
}

function readBottle(out, prefix, image, field, nextPillPosition) {
	out[`${prefix}hasBottle`] = String(hasBottle(image, field));
	out[`${prefix}result`] = String(readResult(image, field));

	const next = identifyNextPill(image, { position: nextPillPosition });
	out[`${prefix}nextPill`] = `${cellKey(next.left)}|${cellKey(next.right)}`;

	for (let row = 0; row < ROWS; row++) {
		for (let col = 0; col < COLS; col++) {
			out[`${prefix}cell:${col},${row}`] = cellKey(
				identifyCell(image, col, row, { field })
			);
		}
	}
}

export function readAll(image, layout) {
	const out = { isTitleScreen: String(isTitleScreen(image)) };

	if (layout === 'single_player') {
		readBottle(out, '', image, FIELD, undefined);
		for (const key of ['top', 'score', 'level', 'virus']) {
			out[key] = String(readNumber(image, REFERENCE_LOCATIONS[key]));
		}
		out.speed = String(readSpeed(image, REFERENCE_LOCATIONS.speed));
	} else if (layout === 'versus') {
		readBottle(out, '1p.', image, VERSUS.BOTTLE_1P, VERSUS.NEXT_PILL_1P);
		readBottle(out, '2p.', image, VERSUS.BOTTLE_2P, VERSUS.NEXT_PILL_2P);
		for (const p of ['1p', '2p']) {
			out[`${p}.level`] = String(
				readNumber(image, REFERENCE_LOCATIONS_VERSUS[`level_${p}`])
			);
			out[`${p}.virus`] = String(
				readNumber(image, REFERENCE_LOCATIONS_VERSUS[`virus_${p}`])
			);
			out[`${p}.speed`] = String(
				readSpeed(image, REFERENCE_LOCATIONS_VERSUS[`speed_${p}`])
			);
		}
		const crowns = readCrowns(image);
		out['1p.crowns'] = String(crowns.player1.wins);
		out['2p.crowns'] = String(crowns.player2.wins);
	} else {
		// Non-gameplay screens: only the "is there a bottle / is this the title" gates matter.
		out.hasBottle = String(hasBottle(image, FIELD));
		out['1p.hasBottle'] = String(hasBottle(image, VERSUS.BOTTLE_1P));
	}

	return out;
}

// Which reader a flattened key belongs to, for per-reader accuracy reporting.
export function readerOf(key) {
	const bare = key.replace(/^[12]p\./, '');
	if (bare.startsWith('cell:')) return 'board';
	if (['top', 'score', 'level', 'virus', 'speed'].includes(bare))
		return 'panel';
	return bare; // hasBottle, result, nextPill, crowns, isTitleScreen
}

// Compares a degraded read against the clean one. Board cells are split into "unknown"
// (the reader declined to guess -- recoverable, RoundTracker tolerates it) vs "wrong"
// (confidently misread -- much worse, it corrupts piece/virus/garbage detection).
//
// Keys the clean read itself couldn't identify ('unknown' -- e.g. a cell hidden under a TOPOUT
// box) have no ground truth, so they're skipped rather than scored either way.
export function compareReads(clean, degraded) {
	const byReader = {};

	for (const key of Object.keys(clean)) {
		if (clean[key] === 'unknown') continue;

		const reader = readerOf(key);
		const stats = (byReader[reader] ??= {
			total: 0,
			ok: 0,
			unknown: 0,
			wrong: 0,
			failures: [],
		});
		stats.total++;

		const expected = clean[key];
		const actual = degraded[key];

		if (actual === expected) {
			stats.ok++;
		} else if (actual === 'unknown' || actual === 'null') {
			stats.unknown++;
			stats.failures.push(`${key}: ${expected} -> ${actual}`);
		} else {
			stats.wrong++;
			stats.failures.push(`${key}: ${expected} -> ${actual}`);
		}
	}

	return byReader;
}

export const ROBUSTNESS_FIXTURES = {
	single_player: [
		'level00_frameA.png',
		'level00_pill_shapes.png',
		'level05_hi_speed.png',
		'level13_low_speed.png',
		'level19_low_speed.png',
		'piece_clear.png',
		'single_player_stage_clear.png',
		'single_player_game_over.png',
	],
	versus: [
		'versus_reference.png',
		'versus_p1_med_speed.png',
		'versus_left_player_clear.png',
		'versus_left_player_topout.png',
		'versus_game_over_left_wins.png',
	],
	screen: ['pause.png', 'title_screen.png', 'menu_1p.png', 'menu_2p.png'],
};
