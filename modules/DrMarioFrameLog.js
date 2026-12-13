import zlib from 'zlib';

// A rolling record of one Dr Mario producer's recent frames, for debugging what the views did
// with them after the fact (e.g. a Speed run that never started): an admin page downloads it,
// and scripts/drmario_replay.js feeds it back through the same trackers the views run.
//
// One line of NDJSON per frame, {"t": <server receive time, ms>, "f": <the frame as sent>}, the
// frame kept exactly as the producer sent it -- nothing re-encoded, so a replay sees what the
// views saw. A frame identical to the one before it is skipped (a still screen sends the same
// frame many times a second). Lines are gzipped in chunks as they fill, so memory stays small (a
// frame is a few KB of JSON but compresses roughly 20x); chunks older than RETENTION_MS are
// dropped. Gzip members concatenate into one valid gzip stream, so the download is just the
// chunks back to back.

const RETENTION_MS = 10 * 60 * 1000;
const CHUNK_MAX_LINES = 300;
const CHUNK_MAX_AGE_MS = 5000;

export default class DrMarioFrameLog {
	#chunks = []; // { end, data: Buffer }
	#pending = [];
	#pendingStart = 0;
	#lastFrameJson = null;

	constructor({ now = () => Date.now() } = {}) {
		this.now = now;
	}

	record(frame) {
		const json = JSON.stringify(frame);
		if (json === this.#lastFrameJson) return;
		this.#lastFrameJson = json;

		const t = this.now();
		if (this.#pending.length === 0) this.#pendingStart = t;
		this.#pending.push(`{"t":${t},"f":${json}}`);

		if (
			this.#pending.length >= CHUNK_MAX_LINES ||
			t - this.#pendingStart >= CHUNK_MAX_AGE_MS
		) {
			this.#flush(t);
		}
	}

	#flush(t) {
		if (this.#pending.length > 0) {
			this.#chunks.push({
				end: t,
				data: zlib.gzipSync(this.#pending.join('\n') + '\n'),
			});
			this.#pending = [];
		}

		const cutoff = t - RETENTION_MS;
		while (this.#chunks.length > 0 && this.#chunks[0].end < cutoff) {
			this.#chunks.shift();
		}
	}

	// The whole retained log as one gzip buffer (NDJSON inside).
	export() {
		this.#flush(this.now());
		return Buffer.concat(this.#chunks.map(chunk => chunk.data));
	}

	clear() {
		this.#chunks = [];
		this.#pending = [];
		this.#lastFrameJson = null;
	}
}

// Parses an exported log back into [{t, f}] (used by scripts/drmario_replay.js and tests).
export function parseFrameLog(gzipped) {
	return zlib
		.gunzipSync(gzipped)
		.toString('utf8')
		.split('\n')
		.filter(line => line.trim())
		.map(line => JSON.parse(line));
}
