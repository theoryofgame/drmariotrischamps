// Sprite scaling for the NES sprite art (spriteBitmaps.js) -- see CellRenderer.js's
// setSpriteScaler(). DOM-free, so it's unit-tested directly (tests/DrMarioPixelScale.test.js).
//
// Images are plain pixel grids: rows of [r, g, b, a] arrays (a is 0..255).
//
// 'sharp' is "sharp bilinear", the scaling emulators usually offer as "sharp": every pixel is
// copied into a 4x4 block, and CellRenderer then draws that down to the cell size with smoothing
// on. The NES pixels stay crisp and square, but at a cell size that isn't a whole multiple of 8
// (e.g. 28px, 3.5x) they all come out the same width, where plain nearest-neighbor makes some
// columns 3px wide and others 4px; only the boundaries between colors get slightly softened.
//
// Several pixel-art upscalers were tried first and compared side by side: Scale2x, MMPX and xBR
// (the last suggested by NTC's original author as one of the "HQX family"). The user preferred
// sharp bilinear over all of them, so they were dropped before ever being committed -- there's
// no copy in the git history; bringing one back means reimplementing it.

export function pixelCopy(grid, factor) {
	return grid.flatMap(row => {
		const wide = row.flatMap(px => Array(factor).fill(px));
		return Array.from({ length: factor }, () => wide.slice());
	});
}

// The scalers CellRenderer.js offers, each as a function of a grid. 'nearest' is the identity:
// the caller draws the native-size sprite with smoothing off, the original look.
export const SCALERS = {
	nearest: grid => grid,
	sharp: grid => pixelCopy(grid, 4),
};

export function upscale(grid, scaler) {
	const fn = SCALERS[scaler];
	if (!fn) throw new Error(`Unknown sprite scaler: ${scaler}`);
	return fn(grid);
}
