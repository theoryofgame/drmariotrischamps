# DrMarioTrisChamps

DrMarioTrisChamps is a browser-based capture, broadcast and rendering system for **NES Dr. Mario**, built as a fork of [NESTrisChamps](https://github.com/nestrischamps/nestrischamps).

A capture page reads the game straight off your video feed: the bottle, the next pill, the score panel and round results. It streams that game state to a server, which rebroadcasts it to one or more layouts. Each layout is a 1280x720 HTML page you drop into [OBS](https://obsproject.com/) as a [Browser Source](https://obsproject.com/wiki/Sources-Guide#browsersource). Because the layouts receive game *data* rather than video, they can redraw the bottles from scratch with the real NES sprite art and compute live stats on top.

Everything NESTrisChamps does for Tetris still works in this fork; see [Tetris](#tetris) below.

## Standing on the shoulders of giants

> "If I have seen further, it is by standing on the shoulders of giants." — Isaac Newton

This project would not exist without [NESTrisChamps](https://github.com/nestrischamps/nestrischamps) by [Timothée Groleau](https://github.com/timotheeg) and its contributors. The whole foundation is theirs, reused almost untouched:

- the Node/Express server and its WebSocket backbone
- logins, user secrets and the connection layer
- the rooms that fan a producer's frames out to views
- the layout system, where dropping an HTML file into a folder makes it a selectable OBS source

Several of our pieces are modeled directly on theirs: the per-region capture and calibration, the frame-by-frame game tracker, the live stats layer and the match room behind Speed mode. And NESTrisChamps proved the whole idea in the first place: that capturing NES gameplay as data and re-rendering it makes for a much better broadcast.

The one thing Dr. Mario needed built from scratch was the OCR. NESTrisChamps reads each Tetris block by its color, but a Dr. Mario virus and a pill can be exactly the same color. So we template-match each 8x8 cell's *shape* instead (every virus animation frame, every pill half, the "pop" ring) and sample pill colors separately. That's the same template-matching idea NESTrisChamps uses for the score digits, extended to the playfield.

Thank you, NESTrisChamps. If you play Tetris, go use the original: [nestrischamps.io](https://nestrischamps.io).

## Features

### Capture and OCR

- **Single-player and versus**: one capture feed covers both bottles in versus.
- **Reads everything on screen**: the bottle grid, the next pill, TOP/SCORE/LEVEL/VIRUS, LOW/MED/HI speed, STAGE CLEAR / GAME OVER / topout results, and versus round-win crowns. It also recognizes pause, title and menu screens, so they never get misread as gameplay.
- **Two-click calibration with auto-snap**: click the bottle's two corners, and each screen region (bottle, next pill, each panel field, crowns) snaps into place on its own. This copes with capture setups that crop or add overscan differently at the top and bottom. Each region shows a live preview and a ✓/✗ health badge, and digit fields show why they aren't reading when they don't.
- **Built for real capture cards**: a robustness harness (`npm run drmario-robustness`) synthesizes blur, noise, washed-out levels, chroma bleed and calibration error, and the test suite pins how every reader holds up.

### Live stats

- Pills per minute and viruses cleared per minute
- Color droughts and "rush" streaks (3+ identical pills in a row)
- The game's real internal fall speed, decoded from the displayed LOW/MED/HI and the pill count
- Versus: combos (garbage waves sent), combos per minute, CUR and SALT (`120 (30.0s)`: rows of garbage sent, and how long it took to fall)
- Speed races: per-level splits, time ahead, and "viruses ahead" normalized across different levels
- Qualifying practice: level and viruses remaining at the 30-minute mark, which is how DrMC Speed qualifying is scored

### Game modes

- **Versus**: one console, two bottles, first to 3 round wins.
- **Single-player**: with stats that carry across level clears within a run.
- **Speed**: DrMC's race format. Two players on separate consoles each clear the same set of levels as fast as they can, best of 3 or 5. An organizer runs the race from an admin page that never appears on stream.
- **Solo practice**: a fixed level set against the clock, or open-ended qualifying runs, with a small control page so you never have to touch OBS mid-session.

### Layouts

All in [`public/views/1p/`](./public/views/1p/):

| Layout | What it is |
|---|---|
| `drmario_versus` / `drmario_single` | Plain versus / single-player layouts |
| `drmario_versus_nes` / `drmario_single_nes` | The same, with bottles redrawn in the real NES sprite art |
| `drmario_versus_drmc` | A versus broadcast in the style of the Dr. Mario Championships, with round-end freeze-frames and stat recaps |
| `drmario_speed` | The two-player Speed race broadcast |
| `drmario_speed_practice` | Solo practice of a fixed level set |
| `drmario_qualify_practice` | Solo qualifying practice, with sprite-drawn bottle |
| `drmario_qualify_stats` | Qualifying stats only, to overlay on your real NES capture |

Sprite bottles draw at whole multiples of the 8px NES tile, so every pixel stays crisp.

## Getting started

There's no hosted version yet, so you run the server yourself (see [Local setup](#local-setup)). Then:

1. Open the **producer** page, [`http://localhost:5000/producer/drmario/producer.html`](http://localhost:5000/producer/drmario/producer.html). Pick your capture source and layout (single-player or versus), enter your secret, and click the two inside corners of the bottle to calibrate.
2. Find your secret and layout URLs on the renderers page, [`http://localhost:5000/renderers`](http://localhost:5000/renderers). A Dr. Mario layout's URL is `http://localhost:5000/view/<layout>/<secret>`, for example `/view/drmario_versus_drmc/<secret>`.
3. In OBS, add a Browser Source with that URL at **1280x720**, with hardware acceleration enabled (under Advanced Settings).
4. Play. The layout redraws your game live.

Keep the producer in its own window, not a background tab: browsers throttle background tabs, and the capture gets choppy.

Other pages, all under `/producer/drmario/`:

- **`speed_admin.html`**: runs a Speed race. Attach two players by their secrets, set the level set and best-of, call race results. Point the `drmario_speed` view at the *organizer's* secret.
- **`practice_admin.html`**: sets the level set and resets runs for the practice layouts.
- **`harness.html`**: a standalone OCR testing page with no server connection. Useful for checking a capture setup.

## Local setup

[![code style: prettier](https://img.shields.io/badge/code_style-prettier-ff69b4.svg?style=flat-square)](https://github.com/prettier/prettier)

You need [Node.js](https://nodejs.org/) 24 and a local [Postgres](https://www.postgresql.org/) database.

```bash
git clone https://github.com/theoryofgame/drmariotrischamps.git
cd drmariotrischamps
npm install
```

Set up the database by running [`setup/db.sql`](./setup/db.sql), then any dated migration files in `setup/` in date order.

Create a `.env` file at the project root:

```
DATABASE_URL=postgres://<UNAME>:<PWD>@<HOST>:<PORT>/<DBNAME>
```

Every supported environment variable is declared in [`modules/config.js`](./modules/config.js); an unrecognized one stops the server at startup.

Then:

```bash
npm start      # run the server on http://localhost:5000
npm test       # run the Jest suite
npm run lint   # run ESLint
```

Local mode has no Twitch/Google/Discord login. Instead, [`http://localhost:5000/auth`](http://localhost:5000/auth) lets you pick a local player from the database and click **GO!** to start a session as them. Pages that need a session send you there automatically.

For how the code is laid out, including a detailed map of the Dr. Mario OCR modules and the reasoning behind them, see [`CLAUDE.md`](./CLAUDE.md).

## Tetris

The original NESTrisChamps Tetris capture, layouts and competition features are all still here, unchanged. For how to use them, see the [NESTrisChamps README](https://github.com/nestrischamps/nestrischamps#readme) and the [NESTrisChamps docs](https://nestrischamps.io/docs).

## License

MIT, same as NESTrisChamps. See [`LICENSE`](./LICENSE).
