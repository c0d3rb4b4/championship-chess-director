# Championship Chess Director

An OBS-ready chess programme with optional music and a separate local control room. Take a championship round once and close the control room. The server directs the actual board, eligible analysis, statistics, result and replay for every viewer. A separate **DEMO** rehearsal includes animated boards, clocks and engine statistics.

## Run with Docker

With Docker running, start the container from this directory. Run the same command after changing application code to rebuild and restart the container with your changes. Port 3000 must be free on first launch.

```sh
docker compose up --build -d
```

To restart the existing container without rebuilding, run this from any directory. This reloads the game catalogue and music folder.

```sh
docker restart chess-director
```

Use `docker stop chess-director` to stop the programme, `docker start chess-director` to bring it back, or `docker logs -f chess-director` to follow its output. The operator and both OBS views use the same local URLs as the native server. [Operator](http://127.0.0.1:3000/operator) · [Programme](http://127.0.0.1:3000/programme) · [Portrait programme](http://127.0.0.1:3000/programmevertical)

Compose publishes port 3000 on host loopback and mounts the checkout’s `config/` and `music/` folders read-only. Docker stores the selection, settings and game journal in the `director-data` volume across stops, starts and rebuilds. A fresh volume starts with an empty database.

To migrate an existing native broadcast, stop the native director and run the following from the checkout before the first container start. This creates a consistent snapshot of the default database, including committed moves in its write-ahead log, and imports it into a fresh Docker volume.

```sh
docker compose build
node -e "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync('data/demo.sqlite', {readOnly:true}); db.prepare('VACUUM INTO ?').run('data/docker-import.sqlite'); db.close();"
docker compose run --rm --no-deps -v ./data:/native:ro director sh -ec 'test ! -e /app/data/demo.sqlite && cp /native/docker-import.sqlite /app/data/import.tmp && mv /app/data/import.tmp /app/data/demo.sqlite'
docker compose up -d
```

## Run locally with Node.js

Use Node.js 24 LTS (minimum 22.13, for built-in SQLite), then run from this directory:

```sh
npm ci
npm run dev
```

- Open `/programme` for an adaptive output. A browser source taller than it is wide uses the 9:16 portrait composition. Wide and square sources use 16:9 landscape.
- Open `/programmevertical` for a dedicated 9:16 output, including when previewing it on a wide monitor. Both outputs fit their canvas to the window and follow the same game, scene, theme and replay frame.
- Open `http://127.0.0.1:3000/operator` to select a game, preview either format, choose a theme and check the feeds.

The server binds to loopback only. Keep it running while using OBS. `npm run dev` builds both bundles and starts the persistent server; rerun it after code changes. For a built checkout, `npm start` starts without rebuilding. `PORT=3100 npm run dev` selects another port.

## Native Stockfish development

Build the standalone worker and its SQLite writer with `npm run build:analysis-worker`. For a bounded local check of an approved native Stockfish executable, run the following in an isolated development checkout.

```sh
node dist/analysis-worker.mjs probe "$STOCKFISH_PATH" "$STOCKFISH_SHA256" "$STOCKFISH_UCI_NAME"
```

The probe searches the position after 1.e4 with one thread, a 16 MiB hash and two candidate lines, then exits. The separate `serve <installation.json>` command runs a worker with mutual TLS. An explicitly enabled local installation accepts fenced demand sets and otherwise starts idle. See the [worker queue contract](docs/ANALYSIS_LOCAL_QUEUE.md) before using it in an isolated rehearsal. The director continues using its existing providers and embedded local scorers. The current interface, verification evidence and remaining integration work are in the [analysis cluster progress record](docs/ANALYSIS_CLUSTER_PROGRESS.md).

## Programme themes and music

Choose a **Programme theme** in `/operator`. **Pulse**, the default, has a music-reactive background with selectable colours. **Classic** uses silver and graphite, **After Dark** uses violet and lime, and **Meridian** has a slow teal aurora. Changes apply immediately to the preview and all open programme windows, including OBS. The theme, palette and visualizer choices carry across games and server restarts.

Put audio files directly in the repository’s `music/` folder and restart the server after changing the files. Both programme URLs play the folder in a loop, in natural filename order (for example, `2` before `10`). MP3, M4A, Ogg/Opus, FLAC, WAV, AAC and audio WebM are supported when the file has a readable duration and the browser can decode it. The folder starts empty.

Each programme window joins the current song at the same point. If a window cannot play a track, it stays silent for that slot and joins the next track on schedule. A failed file is tried again on the next loop. The operator preview follows silently. A small **Now playing** bubble shows the track title for ten seconds when playback starts. It uses the filename without its extension when the track has no title tag. If your browser blocks autoplay, click **Play music** once in that programme window. Emergency HOLD silences the playlist until the programme resumes.

Choose **Pulse** to have the background respond directly to the playing track. **Colour palette** switches between **Cobalt & Rose**, the darker **Graphite**, and **Ember**. Each works with **Spectrum** (frequency bars), **Waveform** (an audio-energy ribbon) and **Orbit** (a radial halo).

With the folder empty, you can use an external source for Pulse. In `/operator`, click **Share tab audio** and enable audio sharing in the picker, or select an input and click **Connect audio input**. Keep the operator tab open for capture and mix that external audio into OBS separately. [Browser audio sharing](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getDisplayMedia)

Use **Sensitivity** to adjust how strongly the visuals react to the music. Use **Dynamism** to slow and smooth the motion or make it faster and more responsive. Changes take effect in the preview and programme when you release a slider. Both settings carry across Pulse presets and server restarts. **Reset tuning** restores 100% for both.

On macOS, BlackHole is one option for routing music from a desktop player to the browser's **Audio input** selector. A Multi-Output Device can also send the music to your speakers or headphones. [BlackHole setup](https://github.com/ExistentialAudio/BlackHole/wiki/Use-BlackHole-as-a-Virtual-Microphone)

When neither playlist music nor external audio is available, Pulse uses ambient motion. When the operating system requests reduced motion, both animated themes use a static background. The control room keeps the audio and shared screen content local to the tab, passing only short-lived frequency and volume summaries to the loopback programme server.

The bundled visualizers use Web Audio for analysis and Canvas for rendering. To add another built-in preset, register it in `src/shared/themes.ts` and implement its renderer in `src/client/programme-backdrop.ts`. Web Audio is a W3C standard. MilkDrop is an established preset format with open-source engines such as Butterchurn for WebGL and projectM for native apps. The bundled picker lists the app's own presets. [Web Audio API](https://www.w3.org/TR/webaudio/) · [Butterchurn](https://github.com/jberg/butterchurn) · [projectM](https://github.com/projectM-visualizer/projectm)

## Select a championship game

On each normal server launch, the director checks the championship round states and automatically takes the live game. It keeps a completed game for up to one hour after its reported finish, then selects the next game. Before any games start it selects the first; after all games finish it selects the last. If the lookup fails, it keeps the saved selection, or uses the published schedule on a fresh install. On `/operator`, choose a round and click **Take Game N to programme** to override the launch choice. Browsing the list leaves the current programme on air. Both viewers and the preview receive the same switch. The selector uses the browser’s local timezone and the programme uses the event timezone.

The server polls the selected Lichess chapter every 15 seconds, backs off after failures, and retries after a result to pick up amendments. Both viewers and the preview share one connection to each enabled source. A move or explicit result updates the actual board independently of the engines. An authority interruption retains the last verified board. **Clear selection** returns every viewer to the neutral slate.

A finished selection shows the final position for 30 seconds, then loops Game in numbers, any supported time and evaluation pages, and a labelled replay of the accepted moves. Cold archives and games that finish on air share this rundown. Viewers who join or reconnect see the current page and replay position.

The scoreboard beneath the live board shows each player’s name, clock and match points. A red dot and underline mark the active clock. The centre shows the game count, move number and current think. Match points come from verified results for earlier rounds and show a dash until every result clears the broadcast delay. The time-used graph includes the ongoing think when the feed supplies a running clock. Its leading point pulses, and the longest-thinks table ranks the five longest observed moves, including the current one if it qualifies.

Under **Local Stockfish** in `/operator`, set the target depth (6–32 plies) and maximum search time (1–60 seconds per position). The defaults are depth 12 and five seconds. The server starts on the released candidates and upcoming variation positions while other panels are playing, gives each a quick score, then deepens the searches. Both outputs share the results. **Local SF** is measured from White’s perspective. A new position cancels superseded analysis. Settings carry across games and server restarts.

The evaluation graph fills from the starting position when you select a game mid-play or after the result. It combines Sesse’s per-position scores and Leela’s White win, draw and Black win probabilities with the scores already recorded for that game. The two counts above the graphs show how many positions each provider covers. Missing values leave a gap.

Set `PROGRAMME_DELAY_SECONDS=60` for a one-minute delay (default zero). The selected session keeps its delay across restarts. To change delay on air, open **Programme direction**, choose **Emergency HOLD**, set the delay, then **Resume programme**. A fresh bound buffer fills on the new delay. A cold result waits in the buffer. A freshly validated previously released final can rejoin immediately when it covers the configured delay. PGN header dates and HTTP server dates do not establish move or result times.

The control room shows the latest upstream read, engine status and the delayed programme preview. Enable Sesse for a verified round with `binding.sessePlayers` in the catalogue. Games 7–14 use the Sesse names confirmed in Games 1–6, assigned by each round’s colours. The director checks both names, the full move history and the current position against the selected game before accepting analysis. Leela matches the advertised chapter and both FIDE IDs, then checks the legal candidate and the sequence of positions from the initial board to the subscribed ply. For the classical championship rounds, the director uses the published clock control and Leela’s deep, White-oriented win/draw/loss estimates. Candidate visit shares have a separate verification gate. The board-side evaluation bar prefers a matching Stockfish score and falls back to Leela’s signed one-million-node evaluation or White expected score for the same position. The [provider contracts](docs/PROVIDER_CONTRACTS.md) track source checks and broadcast permissions.

The [championship catalogue](config/championship.json) contains the published rounds, verified pairings, UTC starts and round/chapter bindings. Edit a round's verified UTC start in that file to reschedule a pinned pairing. The programme adopts the update on its configured delay. Restart to load changes to the published rounds or provider bindings, or set `CHAMPIONSHIP_CATALOGUE` to use another catalogue. Use `null` for an unknown start or pending binding. An invalid or missing configuration falls back to the last validated catalogue when available. The control room reports binding mismatches and authority failures. The schedule comes from [FIDE](https://worldchampionship.fide.com/schedule) and colour assignments from its [pairings](https://worldchampionship.fide.com/games).

SQLite stores the selection, receipt and release times, accepted mainlines and revisions, authority interruptions and matching analysis. Restart reconstructs the currently eligible position from the journal while checking the launch selection. Keep this database private because it includes source payloads. Set `BROADCAST_DB` to choose the database path. The default remains `data/demo.sqlite` so existing installations keep their rehearsal checkpoint. A normal launch automatically selects a championship game; rehearsal checkpoints remain available through **Enter demo rehearsal**.

Before play, the selected pairing and countdown share the programme with the latest earlier completed round whose score is eligible. At zero, the programme waits for a verified first move. A round without a playable predecessor keeps the static waiting layout. A confirmed first move or result takes over on the same timeline used by the operator preview and OBS.

During play the ordinary rotation is engine comparison, time used, evaluation history and game in numbers. Game in numbers compares White and Black on Sesse accuracy, book moves, inaccuracies, mistakes and blunders. The move list stays in the footer. A single eligible panel holds between move announcements. Time totals, longest thinks and time-axis ticks use HH:MM:SS. The pawn axis centres on zero, with a ±1 range when at least 80% of observations fit. Edge triangles mark excursions and the chart prints their extremes. A settled legal line can take the second board after 75 seconds with trusted clocks above five minutes. Three rapid moves suppress spotlights. Every eligible move updates the actual position immediately, gets six seconds of emphasis, and releases the programme back to automatic direction. The thin line beneath the right-hand graphic fills towards its next scheduled change. A released move resets it. The actual board carries a slow red pulse for ten seconds, or a steady outline with reduced motion. Pinning, pausing automatic direction or losing the feed hides the timer when there is no scheduled change. [Unattended rehearsal and live-source evidence](docs/evidence/unattended/README.md)

The numbers panel uses the released main line, from the starting position to the latest played move. The server grades moves using verified Sesse evaluations. It fetches historical positions from Sesse for earlier games and stores the resulting recap statistics in SQLite. Both views share the same server-side figures. **Moves analysed** shows coverage for each player. Accuracy and error counts update as adjacent scores arrive. A dash means no grade is available. Using the [Lichess accuracy method](https://lichess.org/page/accuracy), each side’s percentage combines volatility-weighted and harmonic means. For ordinary positions, losses of 5, 10 and 15 percentage points in winning chances mark an inaccuracy, mistake and blunder respectively. Forced mates follow the [Lichess mate judgements](https://github.com/lichess-org/lila/blob/master/modules/tree/src/main/Advice.scala).

**Book moves** counts each player’s moves from the standard start until the first move outside the opening book. Lookup uses the position and played move, so transpositions are recognised. Book membership is independent of the engine grade. The bundled index comes from the five CC0 [Lichess opening volumes](https://github.com/lichess-org/chess-openings/tree/48a8c0e733facfdc9a3723fe882e51ec28014074). Regenerate it with `node scripts/build-opening-book.mjs /path/to/chess-openings` from a checkout of that revision.

## Match-day runbook

1. For a private rehearsal, start a separate local instance with its own database and port. For example, run `PORT=3100 BROADCAST_DB=data/rehearsal.sqlite npm run dev`. Open that port's `/operator` and `/programme`. For a public take, first confirm the source permissions, required delay and production-host checks in the [release record](docs/evidence/game-day-g5/README.md#public-broadcast-readiness).
2. Confirm the round, start time, White/Black assignments and authority binding. Check the configured delay before taking the game. Browse a round, then click **Take Game N to programme**. Check the embedded preview against the OBS programme source. Demo cues require **Enter demo rehearsal**.
3. Before play, identify the selected pairing and countdown on the right. The previous replay carries its own round, result and colours on the left. Game 1 has no previous board. At zero, wait for the first eligible move. If the feed is unavailable, check the control-room diagnostic and retain the last verified position.
4. You can close the control room. Reopening it joins the current scene and variation ply. During play, compare the actual board and move list with the selected chapter on the delayed timeline. The control room can report a newer upstream read. Let coverage continue on the move authority when either engine lacks a verified matching root. Check an unexpected colour, chapter or result against the binding before taking another game.
5. At the confirmed result, check the final position and the 30-second hold. Watch Game in numbers, available charts and the labelled replay. Selecting a completed round cold follows the same rundown after its result becomes eligible. To leave the recap, explicitly take the next round or **Clear selection**.
6. To repeat the fixture rehearsal locally, run `npm ci`, `npx playwright install --with-deps --no-shell chromium` and `npm run screenshots:providers`. For encoded clips, use the PR/main **Provider simulation screenshots** artifact and open `MATCH-DAY.md`. Record the tested SHA when signing off. For a deployed check, keep the source recording under ignored `data/` and use the [capture and replay instructions](docs/PROVIDER_CONTRACTS.md#record-a-deployed-round).

### Optional direction controls

Open **Programme direction** to advance the panel, pin the current layout, pause rotation, request an eligible variation, or return to the actual board. A move releases the pin immediately. Content-bearing commands use the programme delay and a superseded root-bound request expires. **Emergency HOLD** conceals the programme immediately. **Resume programme** takes the currently eligible picture. Changing the delay under HOLD starts a new session for the selected round.

**Export profile** places the current versioned JSON in the text box. Copy it for reuse. **Import profile** validates the panel order, durations, settling and provisional gates, long-think threshold, cooldown, pressure threshold, ply count and playback budget before accepting the new cadence. Version 1 profiles retain the order and dwell times of the four remaining graphics when imported or restored. Exports use version 2. The saved profile carries to the next take. Active overrides and frozen scenes survive restart. A missing journal interval or sufficiently long observation gap refills the delay from a freshly bound PGN.

For a verified source, `binding.clockConvention` may enable `"post-move"` clocks. Supply `binding.timeControl` only for a verified additive control, with `startingMs`, `incrementMs`, `incrementFromMove` and a `bonuses` array of `{afterMove, ms}`. Unknown elapsed intervals remain gaps. A cold take immediately shows recorded clocks. The optional round-status request matches the chapter, last move, FEN, player IDs and both clock readings before applying the current think time. An observed adjacent move can also anchor the running clock. The Leela fields `binding.leelaFields.rootWdl` and `evaluationVisits` each need their own verification. See the [Game 4 field record](docs/evidence/unattended/README.md#deployed-game-4-observations--28-november-2026-utc).

## Watch the demo

Open both routes. Click **Enter demo rehearsal** in the operator view, then **Restart demo**. The fixture follows this sequence.

1. White thinks in the Italian Game after `9...h6`. The actual board is 768 pixels square. Three fixture analysis revisions settle over six seconds.
2. At **1:15**, a frozen Stockfish line takes focus. The 416-pixel actual board, clocks and turn remain visible. The separate 768-pixel board carries **ANALYSIS LINE NOT PLAYED** throughout. It holds the root for two seconds and advances one hypothetical ply every two seconds.
3. At **1:23**, the authoritative **DEMO move `10.d4`** interrupts playback, including a coincident PV deadline. The large actual board returns, the old scene is discarded, and both engines show an updating state. The move is emphasised for six seconds; Black’s clock runs from the move anchor.
4. At **1:30**, Stockfish returns with +0.18. A late Leela update for the old position at **1:32** leaves its sheet pending. At **1:36**, Leela returns with 26% White win, 54% draw and 20% Black win. At **1:50**, Black plays **10...exd4**, both sheets clear and White’s clock starts.

For a quick walkthrough, click **Cue variation**, watch a few hypothetical plies, then **Play actual move**. These cues advance the shared presentation clock; the automatic sequence uses the same state machine. **Return to actual board** cancels the variation without playing a move. Restart to repeat. The demo does not silently loop.

All programme windows, the operator preview and OBS share one server-owned scene. A browser refresh resnapshots the current state. SQLite checkpoints and command IDs are stored in `data/demo.sqlite`; after a server restart the demo resumes from the saved presentation time, pausing during downtime. Use `START_IN_DEMO=1 BROADCAST_DB=:memory: npm run dev` for an ephemeral rehearsal. The startup flag can start a fresh rehearsal or restore a selected demo. A normal restart takes rehearsal off air and retains its checkpoint for explicit re-entry. A saved real selection takes precedence over the flag. **Leave demo rehearsal** returns to the neutral slate. Taking a championship game switches directly from the demo.

## Add the programme to OBS

Run the app on the same machine as OBS. For simultaneous broadcasts, use a Browser source on each output canvas.

| Output | Browser source URL | Width × height |
| --- | --- | --- |
| YouTube horizontal | `http://127.0.0.1:3000/programme` | 1920 × 1080 or 1280 × 720 |
| Instagram / YouTube vertical | `http://127.0.0.1:3000/programmevertical` | 1080 × 1920 or 720 × 1280 |

1. Add a **Browser** source with **Local file** off. Enter the URL and dimensions for that canvas. Enable **Use custom frame rate**, set **FPS** to **30** and fit the source to the scene.
2. Leave **Shutdown source when not visible** and **Refresh browser source when scene becomes active** unchecked to preserve continuity.
3. Choose a game once in `/operator`. Use **Preview format** to inspect either output. The vertical layout places analysis and statistics below the live board. During an engine line, the actual board and move list sit above the larger analysis board.
4. Configure each stream destination in your broadcasting software. For folder music, enable **Control audio via OBS** on the Browser source and route its audio to the stream. If both formats share an audio mix, include only one programme source in that mix to avoid doubling the music.

The property names and their effects are documented in [OBS Browser Source](https://obsproject.com/kb/browser-source). The application needs no OBS control permissions. Actual OBS capture performance has not yet been benchmarked.

## Repeatable verification

```sh
npm run check
npm test
npx playwright install --no-shell chromium
npm run test:e2e
```

The deterministic Node tests use an injected presentation clock: no 83-second wait. They check interruption at the root and several playback plies, equal-time move priority, stale-scene cancellation, engine invalidation, exact-history binding, legal PVs, idempotent commands and SQLite recovery. The HTTP test measures command-to-SSE release against 500 ms.

The Chromium tests drive the actual operator buttons and two programme viewers. They verify board sizes, the persistent hypothetical label, the unchanged actual position during playback, return within 500 ms, browser refresh, offline clock freeze and 720p scaling without scrolling. They regenerate screenshots and the local timing measurement in [docs/evidence](docs/evidence/README.md). CI runs both suites.

## Implementation and scope

The persistent Node/TypeScript server owns chess rules, a deterministic director, a SQLite WAL checkpoint/command journal and a shared ordered SSE stream. The browser renders validated board frames; it schedules no variation timers. Fixture score meanings and full history bindings are explicit. See [slice architecture and limits](docs/DEMO_SLICE.md) and [fixture contract](fixtures/README.md).

The real selector, continuous delayed feed, finished-game rundown, and pre-game countdown and replay implement game-day G1 through G4. G5 adds the [match-day rehearsal and release record](docs/evidence/game-day-g5/README.md). The [unattended programme](docs/AUTOMATED_PROGRAMME.md) adds the live director, producer profiles, HOLD and accelerated endurance verification. Operator commands are local and same-origin. The release record lists the remaining production-field and host checks.

- [Phased development plan and next implementation tasks](docs/PHASED_PLAN.md)
- [Game-day implementation plan and repeatable prompt](docs/GAME_DAY_PLAN.md) for choosing real championship games, countdowns, replays and post-game statistics.
- [Technical design](docs/DESIGN.md)
- [Two-Mac native analysis design](docs/ANALYSIS_CLUSTER_DESIGN.md) for continuous deep search, the shared local priority runner, recording and operational integration (planned).
- [Product requirements](docs/Live_Chess_Broadcast_UI_PRD.docx)

## Where to make a change

| Change | Start here | Check |
|---|---|---|
| On-air labels, score layout or transitions | `src/client/app.ts`, `src/client/styles.css` | Compare the three scenes in the browser evidence. Confirm the opponent’s clock, actual move list and board identity at 720p. |
| Board rendering or highlighting | `src/client/board.ts` | Verify both actual and hypothetical boards against their own FEN and from/to squares. |
| Engine fixture or score meaning | `fixtures/`, `src/server/fixtures.ts`, `src/server/director.ts` | Replay every PV from its bound root. Check candidate depths and the order and units of the outcome tuple. |
| Scene timing or interruption | `src/server/live-director.ts`, `tests/unattended.test.ts` and `tests/browser/unattended.spec.ts` | Drive the injected clock either side of the boundary; an authoritative move wins a tie with a PV step. |

The product requirements define what the audience sees. The design records the data and timing contracts. The plan breaks remaining work into reviewable changes. The [demo guide](docs/DEMO_SLICE.md) describes what this checkout can demonstrate today.

During a variation, the heading pairs the line provider with a White-perspective evaluation of the displayed position. The same local Stockfish worker scores both providers’ variation positions and displays a White-perspective score beside each available move. Finished recaps rank completed thinks only.

The SF bar at the left of the actual board shows Stockfish’s current White-perspective evaluation. White fills from the bottom and Black from the top, with five pawns filling either half from equality. The bar follows the actual board through spotlight motion. A striped bar and dash indicate that the programme is waiting for an evaluation of the released position.

Finished-game boards and the previous-game replay on the waiting screen also carry the SF bar. The server analyses the released archive with the configured local Stockfish limits, starting with the displayed position, and reuses the per-position scores on subsequent replay loops. The demo includes a recorded Stockfish response for its final position after 10…exd4.

For the isolated compute-worker trial, see [deep-worker shadow recording](docs/ANALYSIS_REMOTE_SHADOW.md). It describes the optional container mount, persisted operator switch, runtime diagnostics and separate analysis archive.
