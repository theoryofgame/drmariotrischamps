// Prints how well each Dr. Mario OCR reader survives synthetic capture-quality degradation
// (see tests/helpers/drMarioDegrade.js for the model). Not a test: a diagnostic report, for
// deciding which robustness work is worth doing and measuring whether it helped.
//
//   npm run drmario-robustness            # summary table
//   npm run drmario-robustness -- -v      # also list every individual misread
//
// Ground truth per fixture is that fixture's own clean read (the per-reader Jest suites
// already pin those to hand-verified values). Board accuracy is split: "unk" = the reader
// declined to guess (RoundTracker tolerates these), "WRONG" = confidently misread (corrupts
// piece/virus/garbage detection, much worse).

import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { PNG } from 'pngjs';

import {
	degrade,
	DEGRADATION_AXES,
	DEGRADATION_PROFILES,
} from '../tests/helpers/drMarioDegrade.js';
import {
	readAll,
	compareReads,
	ROBUSTNESS_FIXTURES,
} from '../tests/helpers/drMarioReadAll.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(
	__dirname,
	'..',
	'tests',
	'fixtures',
	'dr_mario'
);
const VERBOSE = process.argv.includes('-v');

const READERS = [
	'board',
	'panel',
	'nextPill',
	'result',
	'hasBottle',
	'crowns',
	'isTitleScreen',
];

function loadFixture(filename) {
	const png = PNG.sync.read(readFileSync(path.join(FIXTURES_DIR, filename)));
	return { width: png.width, height: png.height, data: png.data };
}

const fixtures = [];
for (const [layout, files] of Object.entries(ROBUSTNESS_FIXTURES)) {
	for (const file of files) {
		const image = loadFixture(file);
		fixtures.push({ file, layout, image, clean: readAll(image, layout) });
	}
}

function evaluate(options) {
	const totals = {};
	const failures = [];

	for (const { file, layout, image, clean } of fixtures) {
		const degraded = readAll(degrade(image, options), layout);
		const byReader = compareReads(clean, degraded);

		for (const [reader, s] of Object.entries(byReader)) {
			const t = (totals[reader] ??= { total: 0, ok: 0, unknown: 0, wrong: 0 });
			t.total += s.total;
			t.ok += s.ok;
			t.unknown += s.unknown;
			t.wrong += s.wrong;
			for (const f of s.failures) failures.push(`${file} ${f}`);
		}
	}

	return { totals, failures };
}

function pct(n, d) {
	return d ? `${Math.round((100 * n) / d)}%` : '-';
}

function formatCell(reader, t) {
	if (!t) return '-';
	if (reader === 'board') {
		const bad = [];
		if (t.unknown) bad.push(`${pct(t.unknown, t.total)} unk`);
		if (t.wrong) bad.push(`${pct(t.wrong, t.total)} WRONG`);
		return bad.length ? `${pct(t.ok, t.total)} (${bad.join(', ')})` : '100%';
	}
	return t.ok === t.total ? '100%' : `${t.ok}/${t.total}`;
}

const rows = [['degradation', ...READERS]];
const allFailures = [];

function addRow(label, options) {
	const { totals, failures } = evaluate(options);
	rows.push([label, ...READERS.map(r => formatCell(r, totals[r]))]);
	if (failures.length) allFailures.push({ label, failures });
}

addRow('(none)', {});
for (const [axis, levels] of Object.entries(DEGRADATION_AXES)) {
	for (const options of levels) {
		const value = Object.values(options)
			.map(v => (Array.isArray(v) ? v.map(n => n.toFixed(2)).join('/') : v))
			.join(',');
		addRow(`${axis} ${value}`, options);
	}
}
for (const [name, options] of Object.entries(DEGRADATION_PROFILES)) {
	addRow(`profile: ${name}`, options);
}

const widths = rows[0].map((_, c) => Math.max(...rows.map(r => r[c].length)));
for (const [i, row] of rows.entries()) {
	console.log(row.map((cell, c) => cell.padEnd(widths[c])).join('  '));
	if (i === 0) console.log(widths.map(w => '-'.repeat(w)).join('  '));
}

if (VERBOSE) {
	for (const { label, failures } of allFailures) {
		console.log(`\n== ${label} (${failures.length} misreads)`);
		for (const f of failures) console.log(`  ${f}`);
	}
}
