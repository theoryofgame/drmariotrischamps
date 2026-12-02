// Synthetic capture-quality degradation for Dr. Mario OCR robustness testing.
//
// Every fixture in tests/fixtures/dr_mario is a clean, pixel-exact 256x224 emulator capture.
// Real producers instead see a console through a capture card (or a compressed stream), and
// DrMarioOCR.js gets from that video to the 256x224 reference frame by a nearest-neighbor
// drawImage() (imageSmoothingEnabled = false) -- a point sample of ONE video pixel per
// reference pixel, so nothing averages out noise or blur along the way.
//
// degrade() models that whole path rather than just perturbing the 256x224 image directly:
//   1. Upscale the fixture (nearest neighbor) to a video-like resolution at a deliberately
//      non-integer scale, so sample points land at varying phase within each NES pixel the way
//      they do in a real 1080p-ish capture.
//   2. Apply the capture chain's artifacts in that video space: lifted/compressed black and
//      white levels (limited-range RGB), gamma, a color cast, luma blur (scaler softness),
//      chroma bleed (composite video / 4:2:x subsampling), and Gaussian sensor/encoder noise.
//   3. Point-sample back down to 256x224 exactly like DrMarioOCR.js does, optionally with a
//      calibration error (sub-pixel offset and/or a slight scale mismatch).
//
// Not modeled: real block-based lossy compression (no JPEG/H.264 encoder dependency in this
// project); chroma bleed + blur + noise is a reasonable stand-in, but a real capture fixture
// will always be more trustworthy than anything synthesized here.
//
// All randomness is seeded, so a given (image, options) pair always degrades identically.

const SRC_SCALE_X = 3.75;
const SRC_SCALE_Y = 3;

// Video pixels per reference pixel in renderVideo()'s output, per axis -- so a test can work out
// where a region truly sits in that video (reference rect * scale).
export const VIDEO_SCALE = { x: SRC_SCALE_X, y: SRC_SCALE_Y };

function mulberry32(seed) {
	let a = seed >>> 0;
	return function () {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function gaussianRng(seed) {
	const rand = mulberry32(seed);
	let spare = null;
	return function () {
		if (spare !== null) {
			const s = spare;
			spare = null;
			return s;
		}
		let u = 0;
		while (u === 0) u = rand();
		const v = rand();
		const mag = Math.sqrt(-2 * Math.log(u));
		spare = mag * Math.sin(2 * Math.PI * v);
		return mag * Math.cos(2 * Math.PI * v);
	};
}

function gaussianKernel(sigma) {
	const radius = Math.max(1, Math.ceil(sigma * 3));
	const kernel = new Float32Array(radius * 2 + 1);
	let sum = 0;
	for (let i = -radius; i <= radius; i++) {
		const w = Math.exp(-(i * i) / (2 * sigma * sigma));
		kernel[i + radius] = w;
		sum += w;
	}
	for (let i = 0; i < kernel.length; i++) kernel[i] /= sum;
	return { kernel, radius };
}

// Blurs `lineCount` 1-D lines of `length` samples each, in place. Line j's sample i lives at
// plane[j * lineStride + i * step]. Each line is first copied into an edge-replicated padded
// buffer so the convolution's inner loop needs no bounds checks -- a Math.min/Math.max clamp
// per kernel tap ran ~100x slower under Jest's VM-modules runtime than in plain Node.
function blurLines(plane, length, step, lineCount, lineStride, sigma) {
	const { kernel, radius } = gaussianKernel(sigma);
	const taps = kernel.length;
	const padded = new Float32Array(length + radius * 2);

	for (let j = 0; j < lineCount; j++) {
		const base = j * lineStride;
		for (let i = 0; i < length; i++)
			padded[i + radius] = plane[base + i * step];
		const first = padded[radius];
		const last = padded[radius + length - 1];
		for (let i = 0; i < radius; i++) {
			padded[i] = first;
			padded[radius + length + i] = last;
		}

		for (let i = 0; i < length; i++) {
			let acc = 0;
			for (let k = 0; k < taps; k++) acc += padded[i + k] * kernel[k];
			plane[base + i * step] = acc;
		}
	}
}

// Separable Gaussian blur of a single float plane, in place. sigmaX/sigmaY in plane pixels.
function blurPlane(plane, width, height, sigmaX, sigmaY) {
	if (sigmaX > 0) blurLines(plane, width, 1, height, width, sigmaX);
	if (sigmaY > 0) blurLines(plane, height, width, width, 1, sigmaY);
}

const clamp255 = v => (v < 0 ? 0 : v > 255 ? 255 : v);

/**
 * @param {{width:number,height:number,data:Uint8Array}} image clean 256x224 RGBA fixture
 * @param {object} options all optional; omitted = no effect
 * @param {number} options.blur          luma+chroma blur sigma, in NES pixels (scaler softness)
 * @param {number} options.chromaBleed   extra horizontal chroma-only blur sigma, in NES pixels
 * @param {number} options.noise         Gaussian noise stddev, in 0-255 units, per channel
 * @param {number} options.blackLevel    value pure black maps to (limited range RGB is 16)
 * @param {number} options.whiteLevel    value pure white maps to (limited range RGB is 235)
 * @param {number} options.gamma         output = input^gamma (normalized); >1 darkens mids
 * @param {number[]} options.gain        per-channel [r,g,b] multipliers (a color cast)
 * @param {number} options.offsetX       calibration error, in NES pixels (sub-pixel allowed)
 * @param {number} options.offsetY       calibration error, in NES pixels
 * @param {number} options.scale         calibration scale error, 1 = exact (1.01 = 1% too big)
 * @param {number} options.seed          noise seed (default 1)
 */
export function degrade(image, options = {}) {
	const { gain = [1, 1, 1], offsetX = 0, offsetY = 0, scale = 1 } = options;
	const { W, H, Y, Cb, Cr, colIndex, needsVideoPlanes } = buildPlanes(
		image,
		options,
		false
	);
	const finish = makeFinisher(options);
	const out = new Uint8ClampedArray(image.width * image.height * 4);

	// 2b + 3. Point-sample back to the reference frame, like DrMarioOCR.js's smoothing-disabled
	// drawImage(): each output pixel takes the one video pixel under its center. Only those
	// sampled video pixels are ever read, so the per-pixel color work (back to RGB, then
	// levels/gamma/gain/noise) is done just for them rather than across the whole video plane
	// -- identical output, a fraction of the work.
	for (let y = 0; y < image.height; y++) {
		const vy = Math.min(
			H - 1,
			Math.max(
				0,
				Math.floor((y + 0.5) * scale * SRC_SCALE_Y + offsetY * SRC_SCALE_Y)
			)
		);
		for (let x = 0; x < image.width; x++) {
			const vx = Math.min(
				W - 1,
				Math.max(
					0,
					Math.floor((x + 0.5) * scale * SRC_SCALE_X + offsetX * SRC_SCALE_X)
				)
			);
			const i = needsVideoPlanes
				? vy * W + vx
				: Math.min(image.height - 1, Math.floor(vy / SRC_SCALE_Y)) *
						image.width +
					colIndex[vx];
			writeRgb(out, (y * image.width + x) << 2, Y, Cb, Cr, i, finish, gain);
		}
	}

	return { width: image.width, height: image.height, data: out };
}

/**
 * Like degrade(), but returns the whole simulated video frame (VIDEO_SCALE times the fixture's
 * size, with every capture artifact applied) instead of sampling it back down -- the input a
 * real producer page actually has, for testing calibration itself (see calibrationSnap.js).
 * Calibration-error options (offsetX/offsetY/scale) don't apply: there's no calibration here.
 */
export function renderVideo(image, options = {}) {
	const { gain = [1, 1, 1] } = options;
	const { W, H, Y, Cb, Cr } = buildPlanes(image, options, true);
	const finish = makeFinisher(options);
	const out = new Uint8ClampedArray(W * H * 4);

	for (let i = 0; i < W * H; i++) {
		writeRgb(out, i << 2, Y, Cb, Cr, i, finish, gain);
	}

	return { width: W, height: H, data: out };
}

function writeRgb(out, oi, Y, Cb, Cr, i, finish, gain) {
	out[oi] = finish(Y[i] + 1.402 * Cr[i], gain[0]);
	out[oi + 1] = finish(Y[i] - 0.344136 * Cb[i] - 0.714136 * Cr[i], gain[1]);
	out[oi + 2] = finish(Y[i] + 1.772 * Cb[i], gain[2]);
	out[oi + 3] = 255;
}

// Levels, gamma, per-channel gain and noise for one channel value (gain passed per call).
function makeFinisher(options) {
	const {
		noise = 0,
		blackLevel = 0,
		whiteLevel = 255,
		gamma = 1,
		seed = 1,
	} = options;
	const gauss = gaussianRng(seed);
	const levelRange = whiteLevel - blackLevel;

	return (v, channelGain) => {
		let u = clamp255(v) / 255;
		if (gamma !== 1) u = Math.pow(u, gamma);
		u = (blackLevel + u * levelRange) * channelGain;
		if (noise > 0) u += gauss() * noise;
		return clamp255(u);
	};
}

// Steps 1-2a: the upscaled, blurred YCbCr planes. With forcePlanes false and no blur, returns
// the source planes themselves (needsVideoPlanes false) -- see degrade()'s fast path.
function buildPlanes(image, options, forcePlanes) {
	const { blur = 0, chromaBleed = 0 } = options;

	const W = Math.round(image.width * SRC_SCALE_X);
	const H = Math.round(image.height * SRC_SCALE_Y);
	const n = W * H;

	// 1. Upscale (nearest) into float planes. Work in YCbCr so chroma bleed can blur color
	// without blurring brightness, the way composite video / chroma subsampling actually does.
	// Converted once per source pixel, then replicated through precomputed index tables --
	// keeps per-video-pixel work in this loop down to plain array reads (see blurLines() for
	// why that matters under Jest).
	const srcN = image.width * image.height;
	const srcY = new Float32Array(srcN);
	const srcCb = new Float32Array(srcN);
	const srcCr = new Float32Array(srcN);
	for (let p = 0; p < srcN; p++) {
		const r = image.data[p << 2];
		const g = image.data[(p << 2) + 1];
		const b = image.data[(p << 2) + 2];
		srcY[p] = 0.299 * r + 0.587 * g + 0.114 * b;
		srcCb[p] = -0.168736 * r - 0.331264 * g + 0.5 * b;
		srcCr[p] = 0.5 * r - 0.418688 * g - 0.081312 * b;
	}

	const colIndex = new Int32Array(W);
	for (let x = 0; x < W; x++) {
		colIndex[x] = Math.min(image.width - 1, Math.floor(x / SRC_SCALE_X));
	}

	// Without blur, nearest-neighbor upscaling then point-sampling just picks a source pixel, so
	// the video-size planes are skipped entirely and sampling reads the source planes directly.
	const needsVideoPlanes = forcePlanes || blur > 0 || chromaBleed > 0;
	const Y = needsVideoPlanes ? new Float32Array(n) : srcY;
	const Cb = needsVideoPlanes ? new Float32Array(n) : srcCb;
	const Cr = needsVideoPlanes ? new Float32Array(n) : srcCr;

	for (let y = 0; needsVideoPlanes && y < H; y++) {
		const rowBase =
			Math.min(image.height - 1, Math.floor(y / SRC_SCALE_Y)) * image.width;
		const outBase = y * W;
		for (let x = 0; x < W; x++) {
			const p = rowBase + colIndex[x];
			Y[outBase + x] = srcY[p];
			Cb[outBase + x] = srcCb[p];
			Cr[outBase + x] = srcCr[p];
		}
	}

	// 2a. Blur (all planes), then chroma-only horizontal bleed.
	if (blur > 0) {
		const bx = blur * SRC_SCALE_X;
		const by = blur * SRC_SCALE_Y;
		blurPlane(Y, W, H, bx, by);
		blurPlane(Cb, W, H, bx, by);
		blurPlane(Cr, W, H, bx, by);
	}
	if (chromaBleed > 0) {
		const cx = chromaBleed * SRC_SCALE_X;
		blurPlane(Cb, W, H, cx, 0);
		blurPlane(Cr, W, H, cx, 0);
	}

	return { W, H, Y, Cb, Cr, colIndex, needsVideoPlanes };
}

// Each axis on its own, at increasing severity -- index 0 is always "barely there", the last
// entry is well past what a reasonable capture setup should produce. Units match degrade()'s
// option docs above.
export const DEGRADATION_AXES = {
	blur: [0.2, 0.35, 0.5, 0.75, 1.0].map(blur => ({ blur })),
	chromaBleed: [0.5, 1, 1.5, 2, 3].map(chromaBleed => ({ chromaBleed })),
	noise: [4, 8, 12, 18, 25].map(noise => ({ noise })),
	limitedRange: [8, 16, 24, 32, 40].map(blackLevel => ({
		blackLevel,
		whiteLevel: 255 - blackLevel * 1.25,
	})),
	gamma: [0.8, 1.2, 1.4, 1.7, 2.0].map(gamma => ({ gamma })),
	colorCast: [0.05, 0.1, 0.15, 0.2, 0.3].map(s => ({
		gain: [1 + s, 1, 1 - s],
	})),
	offset: [0.1, 0.2, 0.3, 0.4, 0.5].map(o => ({ offsetX: o, offsetY: o })),
	scaleError: [1.002, 1.005, 1.01, 1.015, 1.02].map(scale => ({ scale })),
};

// Plausible combined setups, roughly ordered from best to worst case.
export const DEGRADATION_PROFILES = {
	'hdmi-capture-card': {
		blackLevel: 16,
		whiteLevel: 235,
		blur: 0.2,
		noise: 3,
	},
	'scaler-soft': {
		blackLevel: 16,
		whiteLevel: 235,
		blur: 0.4,
		noise: 4,
		offsetX: 0.25,
		offsetY: 0.25,
	},
	'composite-capture': {
		blackLevel: 16,
		whiteLevel: 235,
		blur: 0.35,
		chromaBleed: 1.5,
		noise: 6,
		gain: [1.05, 1, 0.95],
	},
	'compressed-stream': {
		blackLevel: 12,
		whiteLevel: 240,
		blur: 0.5,
		chromaBleed: 1,
		noise: 8,
		offsetX: 0.3,
		offsetY: 0.2,
	},
};
