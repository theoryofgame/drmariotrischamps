import { describe, it, expect, beforeAll } from '@jest/globals';
import { readFileSync } from 'fs';
import path from 'path';
import { PNG } from 'pngjs';
import { fileURLToPath } from 'url';

import {
	degrade,
	DEGRADATION_AXES,
	DEGRADATION_PROFILES,
} from './helpers/drMarioDegrade.js';
import { FIELD, VERSUS } from '../public/producer/drmario/constants.js';
import {
	hasBottle,
	isTitleScreen,
	isMenuScreen,
} from '../public/producer/drmario/ScreenOCR.js';
import { readResult } from '../public/producer/drmario/ResultOCR.js';
import { readCrowns } from '../public/producer/drmario/CrownOCR.js';
import {
	readAll,
	compareReads,
	ROBUSTNESS_FIXTURES,
} from './helpers/drMarioReadAll.js';

// Regression guard for OCR robustness against capture-quality degradation (see
// tests/helpers/drMarioDegrade.js for the model). Every condition below currently reads every
// fixture exactly as its clean capture does, for the readers it lists -- a change that breaks
// one is a real robustness regression, not noise, since degrade() is fully deterministic.
//
// This pins only what passes TODAY. The full picture, including where each reader currently
// breaks down, comes from `npm run drmario-robustness`; when a robustness improvement makes a
// harsher condition pass, move it in here so it stays fixed.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, 'fixtures', 'dr_mario');

function loadFixture(filename) {
	const png = PNG.sync.read(readFileSync(path.join(FIXTURES_DIR, filename)));
	return { width: png.width, height: png.height, data: png.data };
}

const ALL_READERS = null;

// The result-box and crown readers (luma correlation -- shapeMatch.js's correlationModel())
// hold up past where the cell/panel readers stop: they still read every fixture correctly at
// the harshest level of every axis except calibration scale error, and under every profile.
const CORRELATION_READERS = ['result', 'crowns'];

const PASSING_CONDITIONS = {
	'slight blur (0.2 NES px)': [{ blur: 0.2 }, ALL_READERS],
	'chroma bleed (1 NES px)': [{ chromaBleed: 1 }, ALL_READERS],
	'light noise (sigma 4)': [{ noise: 4 }, ALL_READERS],
	'limited-range RGB (16-235)': [
		{ blackLevel: 16, whiteLevel: 235 },
		ALL_READERS,
	],
	'lifted blacks (24)': [{ blackLevel: 24, whiteLevel: 225 }, ALL_READERS],
	'gamma 1.7': [{ gamma: 1.7 }, ALL_READERS],
	'strong color cast': [{ gain: [1.3, 1, 0.7] }, ALL_READERS],
	'0.4px calibration offset': [{ offsetX: 0.4, offsetY: 0.4 }, ALL_READERS],
	'0.2% calibration scale error': [{ scale: 1.002 }, ALL_READERS],

	'moderate blur (0.35 NES px)': [{ blur: 0.35 }, ALL_READERS],
	'heavy noise (sigma 18)': [{ noise: 18 }, ALL_READERS],
	'badly lifted blacks (40)': [
		{ blackLevel: 40, whiteLevel: 205 },
		ALL_READERS,
	],
	'gamma 0.8': [{ gamma: 0.8 }, ALL_READERS],
	'gamma 2.0': [{ gamma: 2 }, ALL_READERS],
	'composite capture card profile': [
		{
			blackLevel: 16,
			whiteLevel: 235,
			blur: 0.35,
			chromaBleed: 1.5,
			noise: 6,
			gain: [1.05, 1, 0.95],
		},
		ALL_READERS,
	],

	'heavy blur (1 NES px)': [{ blur: 1 }, CORRELATION_READERS],
	'extreme noise (sigma 25)': [{ noise: 25 }, CORRELATION_READERS],
	'half-pixel calibration offset': [
		{ offsetX: 0.5, offsetY: 0.5 },
		CORRELATION_READERS,
	],
	'1% calibration scale error': [{ scale: 1.01 }, CORRELATION_READERS],
	'scaler-soft profile': [
		DEGRADATION_PROFILES['scaler-soft'],
		CORRELATION_READERS,
	],
	'compressed-stream profile': [
		DEGRADATION_PROFILES['compressed-stream'],
		CORRELATION_READERS,
	],
};

describe('Dr. Mario OCR robustness to capture degradation', () => {
	let fixtures;

	beforeAll(() => {
		fixtures = [];
		for (const [layout, files] of Object.entries(ROBUSTNESS_FIXTURES)) {
			for (const file of files) {
				const image = loadFixture(file);
				fixtures.push({ file, layout, image, clean: readAll(image, layout) });
			}
		}
	});

	for (const [label, [options, readers]] of Object.entries(
		PASSING_CONDITIONS
	)) {
		const scope = readers ? readers.join('/') : 'every reader';

		it(`reads every fixture identically under ${label} (${scope})`, () => {
			const failures = [];

			for (const { file, layout, image, clean } of fixtures) {
				const byReader = compareReads(
					clean,
					readAll(degrade(image, options), layout)
				);
				for (const [reader, stats] of Object.entries(byReader)) {
					if (readers && !readers.includes(reader)) continue;
					for (const f of stats.failures) failures.push(`${file} ${f}`);
				}
			}

			expect(failures).toEqual([]);
		});
	}

	// The safety property behind ScreenOCR.js's design: RoundTracker ends an in-progress round
	// when a frame reads hasBottle false AND isTitleScreen or isMenuScreen true, so a
	// gameplay frame must never read that way, however bad the capture -- missing a bottle alone
	// just pauses tracking, but this combination silently ends a live round. Checked at the
	// harshest level of every degradation axis plus every combined profile.
	it('never mistakes a gameplay frame for a soft reset, at any modeled capture quality', () => {
		const conditions = [
			...Object.values(DEGRADATION_AXES).map(levels => levels.at(-1)),
			...Object.values(DEGRADATION_PROFILES),
		];
		const fakeResets = [];

		for (const { file, layout, image } of fixtures) {
			if (layout === 'screen') continue;
			const field = layout === 'versus' ? VERSUS.BOTTLE_1P : FIELD;

			for (const options of conditions) {
				const degraded = degrade(image, options);
				if (
					!hasBottle(degraded, field) &&
					(isTitleScreen(degraded) || isMenuScreen(degraded))
				) {
					fakeResets.push(`${file} ${JSON.stringify(options)}`);
				}
			}
		}

		expect(fakeResets).toEqual([]);
	});

	// Same idea for the result and crown readers, whose failures are only safe in one direction:
	// a missed result box or crown just delays an event, but a gameplay frame reading as STAGE
	// CLEAR/GAME OVER/TOPOUT ends a live round (RoundTracker), and crowns read off a screen with
	// no crown grid feed the views' match-over logic.
	it('never reads a result box or crowns that are not there, at any modeled capture quality', () => {
		const conditions = [
			...Object.values(DEGRADATION_AXES).map(levels => levels.at(-1)),
			...Object.values(DEGRADATION_PROFILES),
		];
		const falseReads = [];

		for (const { file, layout, image, clean } of fixtures) {
			const bottles =
				layout === 'single_player'
					? [['', FIELD]]
					: layout === 'versus'
						? [
								['1p.', VERSUS.BOTTLE_1P],
								['2p.', VERSUS.BOTTLE_2P],
							]
						: [];

			for (const options of conditions) {
				const degraded = degrade(image, options);
				const label = `${file} ${JSON.stringify(options)}`;

				for (const [prefix, field] of bottles) {
					const result = readResult(degraded, field);
					if (result !== 'playing' && result !== clean[`${prefix}result`]) {
						falseReads.push(`${label} ${prefix}result: ${result}`);
					}
				}

				const crowns = readCrowns(degraded);
				for (const [prefix, player] of [
					['1p.', 'player1'],
					['2p.', 'player2'],
				]) {
					const expected = Number(clean[`${prefix}crowns`] ?? 0);
					if (crowns[player].wins > expected) {
						falseReads.push(`${label} ${prefix}crowns: ${crowns[player].wins}`);
					}
				}
			}
		}

		expect(falseReads).toEqual([]);
	});

	it('degrade() is deterministic for a given seed', () => {
		const { image } = fixtures[0];
		const a = degrade(image, { noise: 10, blur: 0.3, seed: 7 });
		const b = degrade(image, { noise: 10, blur: 0.3, seed: 7 });
		expect(Buffer.from(a.data).equals(Buffer.from(b.data))).toBe(true);
	});

	it('degrade() with no options reproduces the fixture exactly', () => {
		for (const { image } of fixtures) {
			const out = degrade(image, {});
			expect(Buffer.from(out.data).equals(Buffer.from(image.data))).toBe(true);
		}
	});
});
