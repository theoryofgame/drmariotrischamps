// Lines up the two Speed players' race starts on screen. The idea comes from upstream NTC's
// GameSyncBuffer.js (rushroyale's start sync), reworked for Dr Mario's 2-slot Speed view rather
// than copied: that one detects a start from Tetris-only frame fields (gameid/score/lines) and
// replays frames by producer capture timestamp (needed for its replays), neither of which applies
// here.
//
// How it works: once armed (a new race), each slot's frames pass through live until the view
// reports that slot's race has started (push(..., { start: true })). From that frame on, the slot
// is held -- its frames queue up instead of being emitted. When every slot has started, or
// windowMs after the first start, the held slots are released together: each gets a fixed delay
// equal to how much earlier it started than the last starter, and from then on every one of its
// frames is emitted at its own arrival time plus that delay. So both races appear to start at the
// same instant and stay lined up, while each player's own frame pacing is exactly what the live
// view would have shown (arrival time, not producer capture time -- the alignment is meant to
// cancel each feed's own latency too, since that skews the live comparison just as much as a late
// start does).
//
// Everything downstream (RoundTracker, SpeedRunTracker, LiveMetrics) consumes the delayed frames,
// so a player's elapsed time and splits are unchanged: their whole feed shifts by one constant.
//
// A slot that hasn't started when the window runs out plays live (delay 0), and whoever did start
// is aligned to the latest starter among them. A slot that started alone gets delay 0 too, so its
// held frames all come due at once and it catches straight back up to live.
//
// onFrame(slot, frame, at) also gets each frame's time on the delayed timeline: arrival time plus
// the slot's delay (never later than now), or plain arrival time for frames that were held and
// released with no delay. The trackers downstream stamp their events with it rather than with the
// moment the frame happens to be emitted -- otherwise a burst of held frames, all emitted at once
// when the window runs out, would start that player's run clock at the release instead of at their
// real start (reported live: the board jumped to live after the 10s window, the timer read 0:00).

export const DEFAULT_SYNC_WINDOW_MS = 10000;

const STATE = {
	IDLE: 'idle', // not syncing: frames pass through at each slot's current delay
	ARMED: 'armed', // waiting for starts
	RUNNING: 'running', // released; delays fixed until the next arm()
};

export default class StartSync {
	#onFrame;
	#onRelease;
	#now;
	#setTimeout;
	#clearTimeout;
	#windowMs = DEFAULT_SYNC_WINDOW_MS;
	#state = STATE.IDLE;
	#windowTimer = null;
	#slots;

	constructor({
		numPlayers = 2,
		onFrame,
		onRelease = () => {},
		windowMs = DEFAULT_SYNC_WINDOW_MS,
		now = () => Date.now(),
		setTimeout: setTimer = (fn, ms) => setTimeout(fn, ms),
		clearTimeout: clearTimer = id => clearTimeout(id),
	}) {
		this.#onFrame = onFrame;
		this.#onRelease = onRelease;
		this.#now = now;
		this.#setTimeout = setTimer;
		this.#clearTimeout = clearTimer;
		this.setWindow(windowMs);
		this.#slots = Array.from({ length: numPlayers }, () => this.#newSlot());
	}

	#newSlot() {
		return {
			delayMs: 0,
			holding: false,
			startedAt: null, // arrival time of this slot's start frame, while armed
			queue: [], // { frame, arrivedAt, dueAt } (dueAt null while holding)
			timer: null,
		};
	}

	// 0 (or less) disables syncing: arm() becomes a plain reset to live.
	setWindow(ms) {
		const value = Number(ms);
		this.#windowMs = Number.isFinite(value) && value > 0 ? value : 0;
	}

	get windowMs() {
		return this.#windowMs;
	}

	get state() {
		return this.#state;
	}

	getDelays() {
		return this.#slots.map(slot => slot.delayMs);
	}

	isHolding(slotIdx) {
		return Boolean(this.#slots[slotIdx]?.holding);
	}

	// A new race: back to live, then wait for both starts. Anything still queued is emitted
	// first, in order, never dropped (see #clearSlot()).
	arm() {
		this.#stopWindow();
		this.#slots.forEach((_, idx) => this.#clearSlot(idx));
		this.#state = this.#windowMs > 0 ? STATE.ARMED : STATE.IDLE;
	}

	// Back to plain live passthrough, nothing armed.
	disarm() {
		this.#stopWindow();
		this.#slots.forEach((_, idx) => this.#clearSlot(idx));
		this.#state = STATE.IDLE;
	}

	// Sync switched off mid-race: jump straight to live without losing anything. The delayed
	// player's board just skips ahead to live.
	goLive() {
		this.disarm();
	}

	// One slot's run was aborted: flush its queued frames and put it back to live, leaving the
	// other slot's delay alone. If that slot was the only one held while armed, the window stops
	// too (nothing left to wait on).
	resetSlot(slotIdx) {
		if (!this.#slots[slotIdx]) return;
		this.#clearSlot(slotIdx);
		if (this.#state === STATE.ARMED && !this.#slots.some(s => s.holding)) {
			this.#stopWindow();
		}
	}

	push(slotIdx, frame, { start = false } = {}) {
		const slot = this.#slots[slotIdx];
		if (!slot) return;

		const now = this.#now();

		if (this.#state === STATE.ARMED && start && !slot.holding) {
			slot.holding = true;
			slot.startedAt = now;
			if (!this.#windowTimer) {
				this.#windowTimer = this.#setTimeout(() => {
					this.#windowTimer = null;
					this.#release(true);
				}, this.#windowMs);
			}
		}

		if (slot.holding) {
			slot.queue.push({ frame, arrivedAt: now, dueAt: null });
			if (this.#state === STATE.ARMED && this.#slots.every(s => s.holding)) {
				this.#release(false);
			}
			return;
		}

		if (slot.delayMs <= 0 && slot.queue.length === 0) {
			this.#onFrame(slotIdx, frame, now);
			return;
		}

		slot.queue.push({ frame, arrivedAt: now, dueAt: now + slot.delayMs });
		this.#schedule(slotIdx);
	}

	#release(timedOut) {
		this.#stopWindow();
		const held = this.#slots.filter(s => s.holding);
		const lastStart = Math.max(...held.map(s => s.startedAt));

		this.#state = STATE.RUNNING;

		this.#slots.forEach(slot => {
			if (!slot.holding) return;
			slot.delayMs = lastStart - slot.startedAt;
			slot.holding = false;
			slot.startedAt = null;
			// Held frames get their real due times now that the delay is known: arrival + delay.
			// Anything already due (the last starter, whose delay is 0) flushes right away.
			slot.queue = slot.queue.map(({ frame, arrivedAt }) => ({
				frame,
				arrivedAt,
				dueAt: arrivedAt + slot.delayMs,
			}));
		});

		this.#onRelease({
			timedOut,
			delays: this.getDelays(),
		});

		this.#slots.forEach((_, idx) => this.#flush(idx));
	}

	#schedule(slotIdx) {
		const slot = this.#slots[slotIdx];
		if (slot.timer || slot.queue.length === 0) return;
		const wait = Math.max(0, (slot.queue[0].dueAt ?? 0) - this.#now());
		slot.timer = this.#setTimeout(() => {
			slot.timer = null;
			this.#flush(slotIdx);
		}, wait);
	}

	#flush(slotIdx) {
		const slot = this.#slots[slotIdx];
		if (slot.holding) return;
		if (slot.timer) {
			this.#clearTimeout(slot.timer);
			slot.timer = null;
		}
		const now = this.#now();
		while (slot.queue.length && (slot.queue[0].dueAt ?? 0) <= now) {
			const entry = slot.queue.shift();
			this.#onFrame(slotIdx, entry.frame, StartSync.#frameTime(entry, now));
			if (slot.holding) return; // a reset from inside onFrame
		}
		this.#schedule(slotIdx);
	}

	// Back to live, emitting anything still queued right away, in order. Never dropped: the
	// trackers downstream have to see every frame, or they miss what was in them -- a dropped
	// stretch can hide a level clear, or a round's start (the bottle filling with viruses), which
	// left the viruses-ahead count stuck on a level's full target for the whole level (reported
	// live, after a reset between races while a player's start was still being held).
	#clearSlot(slotIdx) {
		const slot = this.#slots[slotIdx];
		if (slot.timer) this.#clearTimeout(slot.timer);
		const queued = slot.queue;
		this.#slots[slotIdx] = this.#newSlot();
		const now = this.#now();
		queued.forEach(entry =>
			this.#onFrame(slotIdx, entry.frame, StartSync.#frameTime(entry, now))
		);
	}

	// A queued frame's time on its slot's delayed timeline: when it was due (arrival + delay), or
	// its arrival if it was still held (no delay known yet). Capped at now, for frames flushed
	// early (goLive/arm/resetSlot) -- a frame can't be stamped in the future.
	static #frameTime({ arrivedAt, dueAt }, now) {
		return Math.min(dueAt ?? arrivedAt, now);
	}

	#stopWindow() {
		if (this.#windowTimer) {
			this.#clearTimeout(this.#windowTimer);
			this.#windowTimer = null;
		}
	}
}
