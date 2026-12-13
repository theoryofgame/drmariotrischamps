import { describe, it, expect } from '@jest/globals';
import DrMarioFrameLog, { parseFrameLog } from '../modules/DrMarioFrameLog.js';

describe('DrMarioFrameLog', () => {
	it('round-trips frames with their receive times, skipping exact repeats', () => {
		let t = 1000;
		const log = new DrMarioFrameLog({ now: () => t });
		log.record({ layout: 'single_player', level: 8, virus: 1 });
		t += 16;
		log.record({ layout: 'single_player', level: 8, virus: 1 }); // repeat, skipped
		t += 16;
		log.record({ layout: 'single_player', level: 8, virus: 2 });

		expect(parseFrameLog(log.export())).toEqual([
			{ t: 1000, f: { layout: 'single_player', level: 8, virus: 1 } },
			{ t: 1032, f: { layout: 'single_player', level: 8, virus: 2 } },
		]);
	});

	it('keeps the export a single valid gzip stream across many chunks', () => {
		let t = 0;
		const log = new DrMarioFrameLog({ now: () => t });
		for (let i = 0; i < 2000; i++) {
			t += 16;
			log.record({ i });
		}
		const frames = parseFrameLog(log.export());
		expect(frames).toHaveLength(2000);
		expect(frames.at(-1)).toEqual({ t: 32000, f: { i: 1999 } });
	});

	it('drops frames older than ten minutes', () => {
		let t = 0;
		const log = new DrMarioFrameLog({ now: () => t });
		log.record({ old: true });
		t = 6000;
		log.record({ old: false }); // flushes the first chunk (5s age limit)
		t = 11 * 60 * 1000;
		log.record({ recent: true });

		expect(parseFrameLog(log.export()).map(e => e.f)).toEqual([
			{ recent: true },
		]);
	});
});
