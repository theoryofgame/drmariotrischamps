// Replays a Dr Mario frame log (downloaded from speed_admin.html / practice_admin.html -- see
// modules/DrMarioFrameLog.js) through the same trackers the views run, printing a timeline of
// what the OCR reported and what the trackers made of it.
//
//   node scripts/drmario_replay.js <log.ndjson.gz> [--levels 8,9,10,11] [--frames]
//
// --levels  the Speed level set, to also run a SpeedRunTracker (run start, splits, viruses left)
// --frames  print every frame's summary, not just the ones where something changed
//
// Single-player logs get one RoundTracker (next-pill detection on, as every single-player view
// uses), LiveMetrics and, with --levels, a SpeedRunTracker, all on the log's own clock. Versus
// logs get the two cross-wired RoundTrackers drmario_versus.html runs.

import fs from 'fs';
import { parseFrameLog } from '../modules/DrMarioFrameLog.js';
import RoundTracker from '../public/producer/drmario/RoundTracker.js';
import LiveMetrics from '../public/producer/drmario/LiveMetrics.js';
import SpeedRunTracker from '../public/producer/drmario/SpeedRunTracker.js';

const args = process.argv.slice(2);
const file = args.find(a => !a.startsWith('--'));
const levelsArg = args[args.indexOf('--levels') + 1];
const levelSet =
	args.includes('--levels') && levelsArg
		? levelsArg.split(',').map(Number)
		: null;
const everyFrame = args.includes('--frames');

if (!file) {
	console.error(
		'usage: node scripts/drmario_replay.js <log.ndjson.gz> [--levels 8,9,10,11] [--frames]'
	);
	process.exit(1);
}

const entries = parseFrameLog(fs.readFileSync(file));
if (entries.length === 0) {
	console.log('Empty log.');
	process.exit(0);
}

const startT = entries[0].t;
let currentT = startT;
const now = () => currentT;

function clock(t) {
	const ms = t - startT;
	const m = Math.floor(ms / 60000);
	const s = ((ms % 60000) / 1000).toFixed(3).padStart(6, '0');
	return `${String(m).padStart(2, '0')}:${s}`;
}

function print(tag, text) {
	console.log(`${clock(currentT)}  ${tag.padEnd(8)} ${text}`);
}

// What the OCR said about one bottle, compactly: the fields the trackers act on.
function summarize(frame) {
	if (!frame) return 'none';
	if (!frame.hasBottle) {
		const screen = frame.isMenuScreen
			? 'MENU'
			: frame.isTitleScreen
				? 'TITLE'
				: 'no bottle';
		return `[${screen}]`;
	}
	const parts = [
		`result=${frame.result}`,
		`lvl=${frame.level ?? '?'}`,
		`vir=${frame.virus ?? '?'}`,
	];
	if ('score' in frame) parts.push(`score=${frame.score ?? '?'}`);
	return parts.join(' ');
}

function watchRoundTracker(tracker, tag) {
	[
		'round_start',
		'round_level_confirmed',
		'round_ready',
		'round_end',
		'virus_cleared',
		'garbage_entered',
	].forEach(type =>
		tracker.addEventListener(type, e => {
			const { roundId: _roundId, cells: _cells, ...rest } = e.detail;
			print(tag, `${type} ${JSON.stringify(rest)}`);
		})
	);
	let pieces = 0;
	tracker.addEventListener('round_start', () => (pieces = 0));
	tracker.addEventListener('piece_entered', () => pieces++);
	return () => pieces;
}

const layout = entries.find(e => e.f?.layout)?.f.layout;
console.log(
	`${entries.length} frames, ${clock(entries.at(-1).t)} long, layout ${layout}` +
		(levelSet ? `, level set ${levelSet.join(',')}` : '')
);

const lastSummary = {};
function frameLine(key, frame) {
	const text = summarize(frame);
	if (everyFrame || text !== lastSummary[key]) {
		print(`ocr ${key}`, text);
		lastSummary[key] = text;
	}
}

if (layout === 'versus') {
	const trackers = { p1: new RoundTracker(), p2: new RoundTracker() };
	watchRoundTracker(trackers.p1, 'p1');
	watchRoundTracker(trackers.p2, 'p2');
	trackers.p1.addEventListener('round_end', e =>
		trackers.p2.endRound(`opponent_${e.detail.outcome}`)
	);
	trackers.p2.addEventListener('round_end', e =>
		trackers.p1.endRound(`opponent_${e.detail.outcome}`)
	);
	trackers.p1.addEventListener('round_start', e =>
		trackers.p2.syncRoundStart({ roundId: e.detail.roundId })
	);
	trackers.p2.addEventListener('round_start', e =>
		trackers.p1.syncRoundStart({ roundId: e.detail.roundId })
	);

	for (const { t, f } of entries) {
		currentT = t;
		if (f.layout !== 'versus') continue;
		frameLine('p1', f.player1);
		frameLine('p2', f.player2);
		trackers.p1.processFrame(f.player1);
		trackers.p2.processFrame(f.player2);
	}
} else {
	const tracker = new RoundTracker({ useNextPillBlankDetection: true });
	const piecesThisRound = watchRoundTracker(tracker, 'round');
	const metrics = new LiveMetrics(tracker, {
		carryAcrossRetries: Boolean(levelSet),
		carryAcrossLevels: true,
		now,
	});

	let run = null;
	if (levelSet) {
		run = new SpeedRunTracker(tracker, { now });
		run.setLevelSet(levelSet);
		let lastRunLine = null;
		run.addEventListener('run_updated', e => {
			const s = e.detail;
			const line =
				`status=${s.status} level=${s.currentLevel ?? '?'} ` +
				`virusesLeft=${s.totalVirusesRemaining ?? '?'} ` +
				`splits=${JSON.stringify(s.splits)}`;
			if (line !== lastRunLine) {
				print('run', `${line} elapsed=${(s.elapsedMs / 1000).toFixed(1)}s`);
			}
			lastRunLine = line;
		});
	}

	for (const { t, f } of entries) {
		currentT = t;
		if (f.layout && f.layout !== 'single_player') continue;
		frameLine('', f);
		tracker.processFrame(f);
	}

	const s = metrics.getSnapshot();
	console.log(
		`\nEnd: pills this round ${piecesThisRound()}, pills/min ${s.piecesPerMinute?.toFixed?.(1)}, viruses/min ${s.virusClearsPerMinute?.toFixed?.(1)}`
	);
	if (run) console.log('Run:', JSON.stringify(run.getSnapshot()));
}
