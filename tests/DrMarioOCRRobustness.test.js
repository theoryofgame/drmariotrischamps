import { describe, it, expect, beforeAll } from '@jest/globals';
import { readFileSync } from 'fs';
import path from 'path';
import { PNG } from 'pngjs';
import { fileURLToPath } from 'url';

import { degrade } from './helpers/drMarioDegrade.js';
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

// The readers that use a per-region adaptive lit/unlit cutoff (shapeMatch.js's
// adaptiveLumaThreshold()) rather than the fixed one: bottle cells, the next-pill preview, and
// the score/level/virus/speed panel. These survive conditions the fixed-cutoff readers
// (result box, crowns, hasBottle, isTitleScreen) don't yet, so they're pinned separately.
const ADAPTIVE_READERS = ['board', 'nextPill', 'panel'];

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

	'moderate blur (0.35 NES px)': [{ blur: 0.35 }, ADAPTIVE_READERS],
	'heavy noise (sigma 18)': [{ noise: 18 }, ADAPTIVE_READERS],
	'badly lifted blacks (40)': [
		{ blackLevel: 40, whiteLevel: 205 },
		ADAPTIVE_READERS,
	],
	'gamma 0.8': [{ gamma: 0.8 }, ADAPTIVE_READERS],
	'gamma 2.0': [{ gamma: 2 }, ADAPTIVE_READERS],
	'composite capture card profile': [
		{
			blackLevel: 16,
			whiteLevel: 235,
			blur: 0.35,
			chromaBleed: 1.5,
			noise: 6,
			gain: [1.05, 1, 0.95],
		},
		ADAPTIVE_READERS,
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
