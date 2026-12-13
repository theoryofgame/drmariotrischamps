// Turns a RoundTracker's events into live derived stats -- pieces/virus-clears per minute, per-
// color droughts, a same-piece "rush" streak, and (versus only) garbage-sent stats including
// SALT. Mirrors the relationship Tetris's BaseGame.js/Player.js have with GameTracker.js: RoundTracker
// is the discrete-event state machine off raw OCR frames, this is a stats layer built on top of
// its events, not folded into it -- see RoundTracker.js's own header comment for why the two new
// events this reads (virus_cleared, garbage_entered's restRows/maxRestRows) exist there and not
// here. Pure logic, EventTarget-based, no DOM -- same discipline as RoundTracker.js, fully
// unit-testable without a browser.
//
// Named LiveMetrics, not the more obvious "StatsTracker" -- that name was tried first and shipped,
// but real playtesting found ad/tracker-blocker extensions (uBlock Origin etc.) silently blocking
// the network request for a file whose name matched "stats" + "tracker", the exact substrings
// generic analytics-blocking filter lists key on (confirmed live: ERR_BLOCKED_BY_CLIENT on
// StatsTracker.js, while the sibling RoundTracker.js -- no "stats" in its name -- loaded fine).
// Renamed to sidestep that entirely rather than asking every viewer to allowlist the domain.
//
// One instance tracks one bottle, same as RoundTracker. Dispatches a single 'stats_updated' event
// (detail = a full snapshot via getSnapshot()) on any change, rather than one event per stat, so
// a view only needs one listener.

import { COLOR_PALETTE } from './constants.js';

const COLORS = Object.keys(COLOR_PALETTE);
const RUSH_MIN_LENGTH = 3; // pieces; below this, isRushing is false even though raw counting continues
// Garbage falls at a constant rate regardless of game speed. 0.25s/row, per the user -- briefly
// changed to 0.2667 on a correction that turned out to be wrong and reverted back to the
// original 0.25 figure. Exported so a view wanting to animate a wave's SALT contribution
// "counting up" in sync with the actual fall (rather than jumping straight to the new cumulative
// total) can time that animation against the same constant this class accumulates with, instead
// of hardcoding a second copy of it.
export const SALT_SECONDS_PER_ROW = 0.25;

export default class LiveMetrics extends EventTarget {
	#carryAcrossLevels;
	#carryAcrossRetries;
	#freshRunPending = true; // the next round_start starts a run (none yet, or resetRun())
	#now;
	#roundId = null;
	#runStartTime = null;
	#lastRoundEndOutcome = null;

	#piecesCount = 0;
	#virusClearsCount = 0;
	#colorDroughts = { red: 0, blue: 0, yellow: 0 };
	#lastPieceColors = null; // [leftColor, rightColor] of the most recent piece, in that order
	#rushStreak = 0;
	#maxRushStreak = 0;

	#garbageWavesSent = 0;
	#garbageCellsSent = 0;
	#saltRows = 0;
	#saltSeconds = 0;

	// carryAcrossLevels: single-player only. Dr Mario's own round boundary fires on every level,
	// not just when a playthrough actually ends (see RoundTracker.js -- a round_end with
	// outcome: 'stage_clear' just advances to the next, harder level, same continuous
	// playthrough). Resetting the *pace* stats (pieces/virus-clears per minute) on every one of
	// those would make them visibly jump each time a level clears, which isn't the intent --
	// they should span the whole playthrough ("run"), only truly resetting when it ends
	// (round_end with any *other* outcome). Rush streak and color droughts are different: per
	// direct request, those reset fresh on every new level regardless -- they're about *recent*
	// piece patterns, not the whole run's pace, so a level boundary is a reasonable place for
	// them to start over even mid-run (see #onRoundStart/#resetLevelStats). Versus has no such
	// ambiguity today (no "advance to a harder level, same run" concept there), so it keeps the
	// simpler always-full-reset-on-round_start behavior, the default here.
	// carryAcrossRetries (Speed only, implies carryAcrossLevels): a topout doesn't end the run
	// either. In Speed the player just retries the level they died on and the race clock keeps
	// going (see SpeedRunTracker.js), so the pace stats have to keep going too. Resetting on the
	// retry was reported live: the player who topped out showed a *higher* viruses/min than the
	// winner, since their rates only covered the time after the retry. Here a run only starts on
	// the first round_start after construction or resetRun() -- the Speed views reset explicitly
	// for every new race.
	// `now`: the clock rates are timed against (see SpeedRunTracker.js's constructor -- the Speed
	// view passes the same frame-time clock to both).
	constructor(
		roundTracker,
		{
			carryAcrossLevels = false,
			carryAcrossRetries = false,
			now = () => Date.now(),
		} = {}
	) {
		super();

		this.#carryAcrossRetries = carryAcrossRetries;
		this.#carryAcrossLevels = carryAcrossLevels || carryAcrossRetries;
		this.#now = now;

		roundTracker.addEventListener('round_start', e =>
			this.#onRoundStart(e.detail)
		);
		roundTracker.addEventListener('round_end', e => this.#onRoundEnd(e.detail));
		roundTracker.addEventListener('piece_entered', e =>
			this.#onPieceEntered(e.detail)
		);
		roundTracker.addEventListener('virus_cleared', e =>
			this.#onVirusCleared(e.detail)
		);
	}

	#onRoundStart({ roundId }) {
		this.#roundId = roundId;

		const isNewRun = this.#carryAcrossRetries
			? this.#freshRunPending
			: !this.#carryAcrossLevels || this.#lastRoundEndOutcome !== 'stage_clear';
		this.#freshRunPending = false;

		if (isNewRun) {
			this.#reset();
		} else {
			this.#resetLevelStats();
			this.#emitUpdate();
		}
	}

	#onRoundEnd({ outcome }) {
		this.#lastRoundEndOutcome = outcome;
	}

	#onPieceEntered({ cells }) {
		this.#piecesCount++;

		const colors = cells.map(cell => cell.color);

		for (const color of COLORS) {
			if (colors.includes(color)) {
				this.#colorDroughts[color] = 0;
			} else {
				this.#colorDroughts[color]++;
			}
		}

		// Same piece including orientation, not just the same color set -- e.g. red-blue then
		// blue-red does NOT continue the streak (confirmed report).
		if (
			this.#lastPieceColors &&
			colors.length === this.#lastPieceColors.length &&
			colors.every((color, i) => color === this.#lastPieceColors[i])
		) {
			this.#rushStreak++;
		} else {
			this.#rushStreak = 1;
		}
		this.#lastPieceColors = colors;
		if (this.#rushStreak > this.#maxRushStreak) {
			this.#maxRushStreak = this.#rushStreak;
		}

		this.#emitUpdate();
	}

	#onVirusCleared({ count }) {
		this.#virusClearsCount += count;
		this.#emitUpdate();
	}

	// Versus only. Garbage a wave sent to the OPPONENT's bottle is credited here, on the SENDER's
	// own LiveMetrics -- the consumer calls this on player A's tracker when player B's
	// garbage_entered fires. Cross-player coordination living in the consumer, not either
	// per-bottle instance, mirrors RoundTracker.js's endRound()/syncRoundStart() split for exactly
	// the same reason. Feeds garbageWavesSent (a plain running total -- views display this as
	// "combos", the term the user actually uses for a wave of garbage) plus the derived
	// per-minute rate, average wave size, and SALT (saltRows, and saltSeconds at
	// SALT_SECONDS_PER_ROW each).
	recordGarbageSent({ cellCount, maxRestRows }) {
		this.#garbageWavesSent++;
		this.#garbageCellsSent += cellCount;
		this.#saltRows += maxRestRows;
		this.#saltSeconds += maxRestRows * SALT_SECONDS_PER_ROW;

		this.#emitUpdate();
	}

	// Manual override, independent of the automatic round/run detection above -- a pragmatic
	// safety valve for the operator (e.g. restarting a recording session) regardless of what the
	// game/OCR currently reports. Also forgets the last round's outcome, so with
	// carryAcrossLevels the next round_start begins a fresh run (clock restarted at the real
	// start) rather than carrying on from a stage_clear: a reset between races would otherwise
	// count the idle time before the next race in pills/min.
	resetRun() {
		this.#lastRoundEndOutcome = null;
		this.#freshRunPending = true;
		this.#reset();
	}

	#reset() {
		this.#runStartTime = this.#now();
		this.#piecesCount = 0;
		this.#virusClearsCount = 0;
		this.#resetLevelStats();
		this.#garbageWavesSent = 0;
		this.#garbageCellsSent = 0;
		this.#saltRows = 0;
		this.#saltSeconds = 0;

		this.#emitUpdate();
	}

	// Rush streak and color droughts specifically -- split out from #reset() so a level-up
	// within the same carryAcrossLevels run (see #onRoundStart) can reset just these two without
	// touching the pace stats (piecesCount/virusClearsCount/runStartTime), which are meant to
	// span the whole run.
	#resetLevelStats() {
		this.#colorDroughts = { red: 0, blue: 0, yellow: 0 };
		this.#lastPieceColors = null;
		this.#rushStreak = 0;
		this.#maxRushStreak = 0;
	}

	#emitUpdate() {
		this.dispatchEvent(
			new CustomEvent('stats_updated', { detail: this.getSnapshot() })
		);
	}

	getSnapshot() {
		const elapsedMinutes = this.#runStartTime
			? (this.#now() - this.#runStartTime) / 60000
			: 0;
		const rate = count => (elapsedMinutes > 0 ? count / elapsedMinutes : 0);

		return {
			roundId: this.#roundId,
			piecesPerMinute: rate(this.#piecesCount),
			virusClearsPerMinute: rate(this.#virusClearsCount),
			colorDroughts: { ...this.#colorDroughts },
			rushStreak: this.#rushStreak,
			maxRushStreak: this.#maxRushStreak,
			isRushing: this.#rushStreak >= RUSH_MIN_LENGTH,
			garbageWavesSent: this.#garbageWavesSent,
			garbageWavesSentPerMinute: rate(this.#garbageWavesSent),
			averageGarbageWaveSize:
				this.#garbageWavesSent > 0
					? this.#garbageCellsSent / this.#garbageWavesSent
					: 0,
			// SALT as total rows fallen (the farthest-falling cell of each wave) and as time.
			saltRows: this.#saltRows,
			saltSeconds: this.#saltSeconds,
		};
	}
}
