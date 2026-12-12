import { describe, it, expect } from '@jest/globals';
import {
	STAGE_CLEAR_BOX_OFFSET,
	STAGE_CLEAR_BOX_PALETTE,
	STAGE_CLEAR_BOX_ROWS,
} from '../public/producer/drmario/resultBitmaps.js';
import { RESULT_BOX_TEMPLATES } from '../public/producer/drmario/resultTemplates.js';
import { FIELD } from '../public/producer/drmario/constants.js';

const STAGE_CLEAR_TEMPLATE = RESULT_BOX_TEMPLATES.find(
	t => t.id === 'stage_clear'
);

describe('STAGE CLEAR box art', () => {
	it('is a full rectangle of known palette entries (or transparent)', () => {
		const width = STAGE_CLEAR_BOX_ROWS[0].length;
		for (const row of STAGE_CLEAR_BOX_ROWS) {
			expect(row).toHaveLength(width);
			for (const ch of row) {
				expect(ch === ' ' || ch in STAGE_CLEAR_BOX_PALETTE).toBe(true);
			}
		}
	});

	it("matches the OCR's lit/unlit STAGE CLEAR template pixel for pixel", () => {
		// Both came from the same capture: every non-black pixel of the art is lit in the
		// template, every black or transparent one unlit.
		expect(STAGE_CLEAR_BOX_ROWS).toHaveLength(STAGE_CLEAR_TEMPLATE.rows.length);
		STAGE_CLEAR_BOX_ROWS.forEach((row, y) => {
			const lit = [...row].map(ch => (ch === ' ' || ch === '.' ? '.' : 'X'));
			expect(lit.join('')).toBe(STAGE_CLEAR_TEMPLATE.rows[y]);
		});
	});

	it('fits inside the bottle playfield at its offset', () => {
		expect(
			STAGE_CLEAR_BOX_OFFSET.x + STAGE_CLEAR_BOX_ROWS[0].length
		).toBeLessThanOrEqual(FIELD.w);
		expect(
			STAGE_CLEAR_BOX_OFFSET.y + STAGE_CLEAR_BOX_ROWS.length
		).toBeLessThanOrEqual(FIELD.h);
	});
});
