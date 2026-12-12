import { describe, test, expect } from '@jest/globals';
import StartSync, {
	DEFAULT_SYNC_WINDOW_MS,
} from '../public/producer/drmario/StartSync.js';

// A hand-driven clock: timers only fire when advance() moves time past them.
function makeClock() {
	let now = 0;
	let nextId = 1;
	const timers = new Map();
	return {
		now: () => now,
		setTimeout: (fn, ms) => {
			const id = nextId++;
			timers.set(id, { fn, at: now + ms });
			return id;
		},
		clearTimeout: id => timers.delete(id),
		advance(ms) {
			const target = now + ms;
			for (;;) {
				const due = [...timers.entries()]
					.filter(([, t]) => t.at <= target)
					.sort((a, b) => a[1].at - b[1].at)[0];
				if (!due) break;
				const [id, t] = due;
				timers.delete(id);
				now = t.at;
				t.fn();
			}
			now = target;
		},
		pending: () => timers.size,
	};
}

function setup(options = {}) {
	const clock = makeClock();
	const emitted = [];
	const releases = [];
	const sync = new StartSync({
		onFrame: (slot, frame, frameAt) =>
			emitted.push({ slot, frame, at: clock.now(), frameAt }),
		onRelease: info => releases.push(info),
		now: clock.now,
		setTimeout: clock.setTimeout,
		clearTimeout: clock.clearTimeout,
		...options,
	});
	return { sync, clock, emitted, releases };
}

describe('StartSync', () => {
	test('passes frames straight through when not armed', () => {
		const { sync, emitted } = setup();
		sync.push(0, 'a');
		sync.push(1, 'b', { start: true });
		expect(emitted.map(e => e.frame)).toEqual(['a', 'b']);
		expect(sync.state).toBe('idle');
	});

	test('defaults to a 10s window', () => {
		expect(DEFAULT_SYNC_WINDOW_MS).toBe(10000);
		expect(setup().sync.windowMs).toBe(10000);
	});

	test('frames before a start pass through live while armed', () => {
		const { sync, emitted } = setup();
		sync.arm();
		sync.push(0, 'menu0');
		sync.push(1, 'menu1');
		expect(emitted.map(e => e.frame)).toEqual(['menu0', 'menu1']);
	});

	test('holds the earlier starter and lines both starts up', () => {
		const { sync, clock, emitted, releases } = setup();
		sync.arm();

		sync.push(0, 'p1-start', { start: true }); // t=0
		clock.advance(100);
		sync.push(0, 'p1-f1'); // t=100
		clock.advance(1900);
		sync.push(0, 'p1-f2'); // t=2000
		expect(emitted).toEqual([]); // player 1 held

		clock.advance(1000);
		sync.push(1, 'p2-start', { start: true }); // t=3000: both started

		expect(releases).toEqual([{ timedOut: false, delays: [3000, 0] }]);
		expect(sync.state).toBe('running');
		// Both start frames show at the same instant.
		expect(emitted).toEqual([
			{ slot: 0, frame: 'p1-start', at: 3000, frameAt: 3000 },
			{ slot: 1, frame: 'p2-start', at: 3000, frameAt: 3000 },
		]);

		// Player 1's held frames keep their original spacing, 3s late.
		clock.advance(100);
		expect(emitted.at(-1)).toMatchObject({ slot: 0, frame: 'p1-f1', at: 3100 });
		clock.advance(1900);
		expect(emitted.at(-1)).toMatchObject({ slot: 0, frame: 'p1-f2', at: 5000 });

		// New frames after release: player 1 delayed by 3s, player 2 live.
		sync.push(0, 'p1-later'); // arrives t=5000
		sync.push(1, 'p2-later');
		expect(emitted.at(-1)).toMatchObject({
			slot: 1,
			frame: 'p2-later',
			at: 5000,
		});
		clock.advance(2999);
		expect(emitted.some(e => e.frame === 'p1-later')).toBe(false);
		clock.advance(1);
		expect(emitted.at(-1)).toMatchObject({
			slot: 0,
			frame: 'p1-later',
			at: 8000,
		});
	});

	test('keeps frame order within a slot', () => {
		const { sync, clock, emitted } = setup();
		sync.arm();
		sync.push(1, 's', { start: true });
		for (let i = 0; i < 5; i++) {
			clock.advance(16);
			sync.push(1, `f${i}`);
		}
		clock.advance(500);
		sync.push(0, 's0', { start: true });
		clock.advance(5000);
		expect(emitted.filter(e => e.slot === 1).map(e => e.frame)).toEqual([
			's',
			'f0',
			'f1',
			'f2',
			'f3',
			'f4',
		]);
	});

	test('a lone starter is released after the window and catches up to live', () => {
		const { sync, clock, emitted, releases } = setup({ windowMs: 2000 });
		sync.arm();
		sync.push(0, 'start', { start: true });
		clock.advance(1000);
		sync.push(0, 'mid');
		sync.push(1, 'p2-menu'); // player 2 not started: still live
		expect(emitted.map(e => e.frame)).toEqual(['p2-menu']);

		clock.advance(1000); // window runs out
		expect(releases).toEqual([{ timedOut: true, delays: [0, 0] }]);
		expect(emitted.map(e => e.frame)).toEqual(['p2-menu', 'start', 'mid']);

		// Player 2 starting late is no longer synced.
		sync.push(1, 'p2-start', { start: true });
		expect(emitted.at(-1).frame).toBe('p2-start');
		expect(sync.getDelays()).toEqual([0, 0]);
	});

	test('start signals after release are ignored until re-armed', () => {
		const { sync, clock, emitted } = setup();
		sync.arm();
		sync.push(0, 'a', { start: true });
		sync.push(1, 'b', { start: true });
		clock.advance(100);
		sync.push(0, 'again', { start: true });
		expect(emitted.at(-1).frame).toBe('again');
		expect(sync.isHolding(0)).toBe(false);
	});

	test('arm() flushes queued frames and returns to live', () => {
		const { sync, clock, emitted } = setup();
		sync.arm();
		sync.push(0, 'a', { start: true });
		clock.advance(4000);
		sync.push(1, 'b', { start: true }); // delays [4000, 0]
		sync.push(0, 'queued'); // due at +4000

		sync.arm();
		expect(sync.getDelays()).toEqual([0, 0]);
		expect(emitted.at(-1)).toMatchObject({ slot: 0, frame: 'queued' }); // right away
		clock.advance(10000);
		expect(emitted.filter(e => e.frame === 'queued')).toHaveLength(1);
		sync.push(0, 'live');
		expect(emitted.at(-1).frame).toBe('live');
		expect(clock.pending()).toBe(0);
	});

	test('resetSlot puts one slot back to live and leaves the other delayed', () => {
		const { sync, clock, emitted } = setup();
		sync.arm();
		sync.push(0, 'a', { start: true });
		clock.advance(2000);
		sync.push(1, 'b', { start: true }); // delays [2000, 0]

		sync.resetSlot(1);
		sync.push(1, 'p2');
		expect(emitted.at(-1).frame).toBe('p2');
		expect(sync.getDelays()).toEqual([2000, 0]);
	});

	test('resetSlot on the only held slot stops the window', () => {
		const { sync, clock, emitted, releases } = setup({ windowMs: 1000 });
		sync.arm();
		sync.push(0, 'a', { start: true });
		sync.resetSlot(0);
		clock.advance(5000);
		expect(releases).toEqual([]);
		// The held start frame was emitted on the reset, not dropped.
		expect(emitted).toMatchObject([{ slot: 0, frame: 'a' }]);
		expect(sync.state).toBe('armed');

		// Still armed: the next starts sync normally.
		sync.push(0, 'a2', { start: true });
		clock.advance(500);
		sync.push(1, 'b2', { start: true });
		expect(releases).toEqual([{ timedOut: false, delays: [500, 0] }]);
	});

	test('a zero window disables syncing', () => {
		const { sync, emitted } = setup({ windowMs: 0 });
		sync.arm();
		expect(sync.state).toBe('idle');
		sync.push(0, 'a', { start: true });
		expect(emitted.map(e => e.frame)).toEqual(['a']);
	});

	test('setWindow takes effect on the next arm', () => {
		const { sync, emitted } = setup();
		sync.setWindow(0);
		sync.arm();
		sync.push(0, 'a', { start: true });
		expect(emitted.length).toBe(1);

		sync.setWindow(5000);
		sync.arm();
		sync.push(0, 'b', { start: true });
		expect(emitted.length).toBe(1);
		expect(sync.isHolding(0)).toBe(true);
	});

	test('disarm() goes back to plain passthrough', () => {
		const { sync, emitted } = setup();
		sync.arm();
		sync.push(0, 'a', { start: true });
		sync.disarm();
		expect(sync.state).toBe('idle');
		sync.push(0, 'b', { start: true });
		// The held 'a' is flushed on disarm, never dropped.
		expect(emitted.map(e => e.frame)).toEqual(['a', 'b']);
	});

	test('goLive() emits queued frames at once, in order, then passes through live', () => {
		const { sync, clock, emitted } = setup();
		sync.arm();
		sync.push(0, 'a', { start: true });
		clock.advance(3000);
		sync.push(1, 'b', { start: true }); // delays [3000, 0]
		sync.push(0, 'a1');
		sync.push(0, 'a2');
		expect(emitted.map(e => e.frame)).toEqual(['a', 'b']);

		sync.goLive();
		expect(emitted.map(e => e.frame)).toEqual(['a', 'b', 'a1', 'a2']);
		expect(sync.state).toBe('idle');
		expect(sync.getDelays()).toEqual([0, 0]);

		sync.push(0, 'live');
		expect(emitted.at(-1).frame).toBe('live');
		clock.advance(10000);
		expect(emitted.length).toBe(5); // nothing left scheduled
	});

	test('goLive() releases a held slot without waiting for the window', () => {
		const { sync, emitted, releases } = setup();
		sync.arm();
		sync.push(0, 'start', { start: true });
		sync.push(0, 'f1');
		sync.goLive();
		expect(emitted.map(e => e.frame)).toEqual(['start', 'f1']);
		expect(sync.isHolding(0)).toBe(false);
		expect(releases).toEqual([]);
	});

	test('each frame carries its time on the delayed timeline', () => {
		const { sync, clock, emitted } = setup();
		sync.push(0, 'live'); // not armed: stamped with its arrival
		expect(emitted.at(-1)).toMatchObject({ frame: 'live', frameAt: 0 });

		sync.arm();
		clock.advance(1000);
		sync.push(0, 'p1-start', { start: true });
		clock.advance(3000);
		sync.push(1, 'p2-start', { start: true }); // released: player 1 delayed 3s
		// Both starts land on the same instant on the delayed timeline.
		expect(emitted.slice(-2).map(e => [e.frame, e.frameAt])).toEqual([
			['p1-start', 4000],
			['p2-start', 4000],
		]);

		clock.advance(3000);
		sync.push(0, 'p1-next'); // arrives at 7000, due at 10000
		clock.advance(3000);
		expect(emitted.at(-1)).toMatchObject({ frame: 'p1-next', frameAt: 10000 });
	});

	test('a lone starter released by the window keeps its real arrival times', () => {
		const { sync, clock, emitted } = setup({ windowMs: 10000 });
		sync.arm();
		clock.advance(500);
		sync.push(0, 'start', { start: true });
		clock.advance(4000);
		sync.push(0, 'mid');
		clock.advance(6000); // window runs out at 10500: both emitted together
		expect(
			emitted.map(({ frame, at, frameAt }) => ({ frame, at, frameAt }))
		).toEqual([
			{ frame: 'start', at: 10500, frameAt: 500 },
			{ frame: 'mid', at: 10500, frameAt: 4500 },
		]);
	});

	test('frames flushed early are stamped no later than now', () => {
		const { sync, clock, emitted } = setup();
		sync.arm();
		sync.push(0, 'p1-start', { start: true });
		clock.advance(5000);
		sync.push(1, 'p2-start', { start: true }); // player 1 delayed 5s
		sync.push(0, 'p1-next'); // due at 10000
		clock.advance(1000);
		sync.goLive(); // everything queued comes out now, at 6000
		expect(
			emitted
				.filter(e => e.slot === 0)
				.map(({ frame, frameAt }) => ({ frame, frameAt }))
		).toEqual([
			{ frame: 'p1-start', frameAt: 5000 },
			{ frame: 'p1-next', frameAt: 6000 },
		]);
	});

	test('a held slot flushed by arm() is stamped with its arrival times', () => {
		const { sync, clock, emitted } = setup();
		sync.arm();
		clock.advance(200);
		sync.push(0, 'p1-start', { start: true });
		clock.advance(800);
		sync.arm();
		expect(emitted.at(-1)).toMatchObject({ frame: 'p1-start', frameAt: 200 });
	});
});
