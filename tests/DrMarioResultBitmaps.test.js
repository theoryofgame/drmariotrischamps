import { describe, it, expect } from '@jest/globals';
import {
	RESULT_BOX_ART,
	RESULT_BOX_PALETTE,
} from '../public/producer/drmario/resultBitmaps.js';
import { RESULT_BOX_TEMPLATES } from '../public/producer/drmario/resultTemplates.js';
import { FIELD } from '../public/producer/drmario/constants.js';

describe.each(['stage_clear', 'game_over'])('%s box art', result => {
	const { offset, rows } = RESULT_BOX_ART[result];
	const template = RESULT_BOX_TEMPLATES.find(t => t.result === result);

	it('is a full rectangle of known palette entries (or transparent)', () => {
		for (const row of rows) {
			expect(row).toHaveLength(rows[0].length);
			for (const ch of row) {
				expect(ch === ' ' || ch in RESULT_BOX_PALETTE).toBe(true);
			}
		}
	});

	it("matches the OCR's lit/unlit template pixel for pixel", () => {
		// Both came from the same capture: every non-black pixel of the art is lit in the
		// template, every black or transparent one unlit.
		expect(rows).toHaveLength(template.rows.length);
		rows.forEach((row, y) => {
			const lit = [...row].map(ch => (ch === ' ' || ch === '.' ? '.' : 'X'));
			expect(lit.join('')).toBe(template.rows[y]);
		});
	});

	it('fits inside the bottle playfield at its offset', () => {
		expect(offset.x + rows[0].length).toBeLessThanOrEqual(FIELD.w);
		expect(offset.y + rows.length).toBeLessThanOrEqual(FIELD.h);
	});
});
