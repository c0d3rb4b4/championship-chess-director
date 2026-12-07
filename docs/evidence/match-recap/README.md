# World Championship recap after Game 11

On 7 December 2026, Javokhir Sindarov led Gukesh D 6–5. Sindarov won Games 5 and 6, Gukesh won Game 11, and eight games were drawn. The next scheduled start was 14:00 UTC on 8 December.

| Programme view | Capture |
| --- | --- |
| Waiting for Game 12, match scorecard | [1920 × 1080](scorecard-1920.jpg) |
| Waiting for Game 12, Sesse accuracy | [1280 × 720](accuracy-1280.jpg) · [360 × 640](accuracy-360.jpg) |
| Waiting for Game 12, longest recorded thinks | [1920 × 1080](longest-thinks-1920.jpg) |
| Game 11 result and replay | [360 × 640](finished-360.jpg) |

The [saved scoresheet](2026-12-07.pgn) contains the first eleven completed mainlines, 925 post-move clock annotations and the empty Game 12 record as of 22:30 UTC. This copy retains the game identifiers, opening and time-control headers from the [Lichess event export](https://lichess.org/api/broadcast/qfkdt8mn.pgn?clocks=true&comments=false). The programme could establish 917 individual move times from those clocks.

## Accuracy calculated from Sesse evaluations

These captures used 878 verified position scores from Sesse, including its exact tablebase outcomes. A move needs consecutive position scores and a complete volatility window to contribute to accuracy. The director used each terminal archive, available position files for missing scores and the next position file after each gap. That provided enough data to grade 663 of 925 played moves. The accuracy card shows the two-player graded count for each game and marks partial percentages with an asterisk. [Game 6 final archive response](https://analysis.sesse.net/history/move50-2r3k1-pp2p1bp-6p1-3b4-2qpNBQ1-P7-1nP1RPPP-2K4R_w_-_-_0_26.json) · [Game 11 final archive response](https://analysis.sesse.net/history/move136-8-8-8-R5p1-5k2-p7-r7-6K1_w_-_-_2_69.json)

| Game | Sindarov accuracy | Moves graded | Gukesh accuracy | Moves graded |
| --- | ---: | ---: | ---: | ---: |
| 1 | 99.6% | 35/38 | 99.7% | 34/38 |
| 2 | 99.2% | 20/20 | 99.2% | 20/20 |
| 3 | 99.6% | 53/60 | 99.6% | 53/60 |
| 4 | 99.5% | 27/33 | 99.4% | 28/34 |
| 5 | 99.5% | 34/47 | 72.6% | 33/46 |
| 6 | 88.0% | 25/25 | 69.4% | 25/25 |
| 7 | 99.4% | 35/48 | 99.4% | 35/48 |
| 8 | 100.0% | 23/40 | 100.0% | 24/41 |
| 9 | 97.8% | 19/41 | 80.6% | 17/40 |
| 10 | 98.8% | 29/42 | 92.7% | 30/43 |
| 11 | 99.6% | 31/68 | 99.4% | 33/68 |
| **Match** | **97.5%** | **331/462** | **89.4%** | **332/463** |

Both accuracy views show the same programme snapshot at 22:33:46 UTC. The scorecard shows the previous card at 22:33:34 UTC, and the longest-thinks and Game 11 final-position views follow at 22:33:58 UTC.

## Reproduce the original Sesse capture

Use the [original capture script at the Sesse recap revision](https://github.com/c0d3rb4b4/championship-chess-director/blob/d1c0d1338f14ae6a547bbcfeee55d2c14efa79e4/scripts/match-recap-captures.mjs).

From the repository root, install the project dependencies and Playwright Chromium, then run the capture script with Node 22.13 or later.

```sh
npm run build
node --import tsx scripts/match-recap-captures.mjs \
  docs/evidence/match-recap/2026-12-07.pgn 2026-12-07T22:32:00Z \
  docs/evidence/match-recap
```

The script checks the Sesse archive for each completed game, including later position files that can contain earlier scores, then starts the director with a fresh SQLite database and selects Game 12 through the operator interface. It waits for each player's published accuracy and graded move count to match the verified history. Playwright then captures the programme as the cards rotate. The fourth argument can point to previously downloaded Sesse responses, keyed by their archive filenames, with a `.404` extension for recorded missing files. A fresh download can change the figures if Sesse revises its archive.

## Lichess match analysis

The [updated portrait capture](lichess-match-analysis-360.jpg) uses the published analysis summaries for all 11 rounds. Game figures are taken directly from each study chapter's summary. The director weights average accuracy and centipawn loss by each player's moves played.

| Metric | Sindarov | Gukesh |
| --- | ---: | ---: |
| Inaccuracies | 13 | 8 |
| Mistakes | 2 | 3 |
| Blunders | 2 | 4 |
| Average centipawn loss | 11.9 | 13.6 |
| Average accuracy | 95.6% | 94.8% |

The current capture script reads the Lichess study chapter exports. Its optional fifth argument is a directory containing `game-N.pgn` and `game-N.headers` files saved from those exports.
