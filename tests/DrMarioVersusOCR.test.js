import { describe, it, expect, beforeAll } from '@jest/globals';
import { readFileSync } from 'fs';
import path from 'path';
import { PNG } from 'pngjs';
import { fileURLToPath } from 'url';

import {
	identifyCell,
	identifyNextPill,
} from '../public/producer/drmario/BoardOCR.js';
import { readNumber, readSpeed } from '../public/producer/drmario/PanelOCR.js';
import {
	readCrowns,
	crownGridAlignment,
} from '../public/producer/drmario/CrownOCR.js';
import {
	VERSUS,
	REFERENCE_LOCATIONS_VERSUS,
} from '../public/producer/drmario/constants.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, 'fixtures', 'dr_mario');

function loadFixture(filename) {
	const png = PNG.sync.read(readFileSync(path.join(FIXTURES_DIR, filename)));
	return { width: png.width, height: png.height, data: png.data };
}

describe('Dr. Mario versus mode', () => {
	let versus;

	beforeAll(() => {
		versus = loadFixture('versus_reference.png');
	});

	describe('bottles', () => {
		// Same virus/pill templates as single-player (see templates.js), just at a different
		// field origin per player (BoardOCR.identifyCell()'s `field` option) -- both bottles
		// share the same y/h as single-player's centered one.
		it('reads both players falling pill (same colors -- versus mode shares one piece queue)', () => {
			expect(
				identifyCell(versus, 3, 2, { field: VERSUS.BOTTLE_1P })
			).toMatchObject({
				type: 'pill',
				shape: 'left',
				color: 'blue',
			});
			expect(
				identifyCell(versus, 4, 2, { field: VERSUS.BOTTLE_1P })
			).toMatchObject({
				type: 'pill',
				shape: 'right',
				color: 'yellow',
			});
			expect(
				identifyCell(versus, 3, 5, { field: VERSUS.BOTTLE_2P })
			).toMatchObject({
				type: 'pill',
				shape: 'left',
				color: 'blue',
			});
			expect(
				identifyCell(versus, 4, 5, { field: VERSUS.BOTTLE_2P })
			).toMatchObject({
				type: 'pill',
				shape: 'right',
				color: 'yellow',
			});
		});

		it("reads viruses from 1P's much busier board", () => {
			expect(
				identifyCell(versus, 0, 6, { field: VERSUS.BOTTLE_1P })
			).toMatchObject({
				type: 'virus',
				color: 'yellow',
			});
			expect(
				identifyCell(versus, 1, 6, { field: VERSUS.BOTTLE_1P })
			).toMatchObject({
				type: 'virus',
				color: 'red',
			});
			expect(
				identifyCell(versus, 2, 6, { field: VERSUS.BOTTLE_1P })
			).toMatchObject({
				type: 'virus',
				color: 'blue',
			});
		});

		it("reads viruses from 2P's much sparser board", () => {
			expect(
				identifyCell(versus, 0, 8, { field: VERSUS.BOTTLE_2P })
			).toMatchObject({
				type: 'virus',
				color: 'yellow',
			});
			expect(
				identifyCell(versus, 7, 7, { field: VERSUS.BOTTLE_2P })
			).toMatchObject({
				type: 'virus',
				color: 'red',
			});
			expect(
				identifyCell(versus, 4, 10, { field: VERSUS.BOTTLE_2P })
			).toMatchObject({
				type: 'virus',
				color: 'blue',
			});
		});
	});

	describe('next-pill previews', () => {
		// Confirms both players' previews sit correctly in their own bottle's neck, and (per
		// the shared-piece-queue finding above) agree with each other.
		it('reads matching red/yellow previews for both players', () => {
			const expected = {
				left: { type: 'pill', shape: 'left', color: 'red' },
				right: { type: 'pill', shape: 'right', color: 'yellow' },
			};
			expect(
				identifyNextPill(versus, { position: VERSUS.NEXT_PILL_1P })
			).toMatchObject(expected);
			expect(
				identifyNextPill(versus, { position: VERSUS.NEXT_PILL_2P })
			).toMatchObject(expected);
		});
	});

	describe('shared LEVEL/SPEED/VIRUS panel', () => {
		it("reads each player's value independently", () => {
			const loc = REFERENCE_LOCATIONS_VERSUS;
			expect(readNumber(versus, loc.level_1p)).toBe(10);
			expect(readNumber(versus, loc.level_2p)).toBe(0);
			expect(readSpeed(versus, loc.speed_1p)).toBe('low');
			expect(readSpeed(versus, loc.speed_2p)).toBe('med');
			expect(readNumber(versus, loc.virus_1p)).toBe(44);
			expect(readNumber(versus, loc.virus_2p)).toBe(4);
		});

		it("reads player 1's speed as 'med', not just 'low' -- regression test for a live bug report", () => {
			// speed_1p's crop was 1px too far right and 1px too narrow, clipping the leftmost
			// column of the SPEED_TEMPLATES word shape -- a solid vertical stroke in every row of
			// 'med' and 'hi', but not 'low' (whose own leftmost column is already blank), which is
			// why the bug only showed up for some speed values and not others. This fixture is
			// reconstructed from a real captured frame reported live (crop-and-scale replicated
			// from the reporter's own calibration rectangle, not an emulator-clean screenshot like
			// most other fixtures), specifically because it showed the failure and the reference
			// fixture above happens to show 'low' for player 1, which the bug never affected.
			const image = loadFixture('versus_p1_med_speed.png');
			const loc = REFERENCE_LOCATIONS_VERSUS;
			expect(readSpeed(image, loc.speed_1p)).toBe('med');
			expect(readSpeed(image, loc.speed_2p)).toBe('med');
		});
	});

	describe('crowns (round wins)', () => {
		it('reads 1 win for player 1 and 0 for player 2', () => {
			expect(readCrowns(versus)).toEqual({
				player1: { cells: [false, false, true], wins: 1 },
				player2: { cells: [false, false, false], wins: 0 },
			});
		});

		it.each(['level19_low_speed.png', 'menu_1p.png', 'title_screen.png'])(
			'reads no crowns where there is no crown grid (%s)',
			fixture => {
				// These screens have content where the grid would be that loosely resembles a crown
				// (up to 0.69 correlation measured) -- readCrowns() only reads cells once the grid's
				// own frame is there.
				const crowns = readCrowns(loadFixture(fixture));
				expect(crowns.player1.wins + crowns.player2.wins).toBe(0);
			}
		);

		it('reads the same at an explicit grid origin (an independently-captured region)', () => {
			// Shift the whole frame 7px right/5px down: the grid now sits at origin + (7, 5).
			const shifted = {
				...versus,
				data: new Uint8ClampedArray(versus.data.length),
			};
			for (let y = 5; y < versus.height; y++) {
				for (let x = 7; x < versus.width; x++) {
					const from = ((y - 5) * versus.width + (x - 7)) * 4;
					shifted.data.set(
						versus.data.subarray(from, from + 4),
						(y * versus.width + x) * 4
					);
				}
			}

			expect(
				readCrowns(shifted, {
					origin: { x: VERSUS.CROWN_GRID.x + 7, y: VERSUS.CROWN_GRID.y + 5 },
				})
			).toEqual(readCrowns(versus));
		});
	});

	describe('crown grid alignment', () => {
		const origin = { x: VERSUS.CROWN_GRID.x, y: VERSUS.CROWN_GRID.y };

		it.each([
			'versus_reference.png',
			'versus_game_over_left_wins.png', // all three of 1P's cells filled
		])('peaks at the true grid origin on %s', fixture => {
			const image = loadFixture(fixture);
			const atTruth = crownGridAlignment(image, origin);

			let bestElsewhere = -Infinity;
			for (let dy = -2; dy <= 2; dy++) {
				for (let dx = -2; dx <= 2; dx++) {
					if (!dx && !dy) continue;
					bestElsewhere = Math.max(
						bestElsewhere,
						crownGridAlignment(image, { x: origin.x + dx, y: origin.y + dy })
					);
				}
			}

			expect(atTruth).toBeGreaterThan(0.8);
			expect(bestElsewhere).toBeLessThan(atTruth);
		});

		it.each(['level05_hi_speed.png', 'title_screen.png', 'menu_2p.png'])(
			'stays low on a non-versus screen (%s)',
			fixture => {
				expect(crownGridAlignment(loadFixture(fixture), origin)).toBeLessThan(
					0.5
				);
			}
		);
	});
});
