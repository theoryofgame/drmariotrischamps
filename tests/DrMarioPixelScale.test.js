import { describe, it, expect } from '@jest/globals';

import {
	pixelCopy,
	upscale,
	SCALERS,
} from '../public/producer/drmario/pixelScale.js';
import { PILL_SPRITES } from '../public/producer/drmario/spriteBitmaps.js';

const X = [255, 0, 0, 255];
const O = [0, 0, 255, 255];

const toRgba = bitmap =>
	bitmap.map(row =>
		row.map(px => (px === null ? [0, 0, 0, 0] : [px[0], px[1], px[2], 255]))
	);

describe('pixelCopy', () => {
	it('turns every pixel into an n x n block', () => {
		expect(pixelCopy([[X, O]], 2)).toEqual([
			[X, X, O, O],
			[X, X, O, O],
		]);
	});

	it('keeps every pixel of a real sprite, in place', () => {
		const grid = toRgba(PILL_SPRITES.red.left);
		const out = pixelCopy(grid, 4);
		expect(out).toHaveLength(32);
		out.forEach((row, y) =>
			row.forEach((px, x) => expect(px).toEqual(grid[y >> 2][x >> 2]))
		);
	});
});

describe('upscale', () => {
	it('offers nearest and sharp', () => {
		expect(Object.keys(SCALERS)).toEqual(['nearest', 'sharp']);
	});

	it('returns the sprite untouched for nearest, and 4x for sharp', () => {
		const grid = toRgba(PILL_SPRITES.red.left);
		expect(upscale(grid, 'nearest')).toBe(grid);
		expect(upscale(grid, 'sharp')).toHaveLength(32);
	});

	it('rejects an unknown scaler', () => {
		expect(() => upscale([[X]], 'xbr4x')).toThrow('Unknown sprite scaler');
	});
});
