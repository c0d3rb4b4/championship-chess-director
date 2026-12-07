# Match recap

While waiting for a round, the programme replays the last completed game alongside the match score and countdown. After a confirmed result, the final position stays on screen for four seconds. The just-finished game then replays from move one. Both programme formats and the operator preview share the replay position and the 12-second card rotation.

| Card | What the viewer sees |
| --- | --- |
| Match scorecard | Both players’ results for each round. A win scores 1 point, a draw ½ and a loss 0. Players keep the same row when they switch colours. |
| Lichess accuracy | Each player’s published game accuracy and a match average weighted by their moves played. |
| Match analysis | Each player’s total inaccuracies, mistakes and blunders, and their move-weighted average centipawn loss and accuracy. |
| Longest thinks | The five longest recorded move times across the match, with player, game, move and elapsed time. |
| Game in focus | The latest game’s result, length, final move and opening where available. |
| Game in numbers, time used and evaluation history | A closer look at the latest game, using the moves and analysis available for that round. |

The score advances when verified results clear the programme delay. Selecting an earlier replay keeps the standings, accuracy ledger and longest thinks current through the latest released round. The replay and its game-specific cards follow the selected game. Incomplete results leave the match total pending. Both ledgers show the scheduled rounds with dashes for games still to be played. Missing analysis and move times remain visible as gaps or coverage markings. At countdown zero the programme waits for the selected game's first verified move.

## Where accuracy comes from

For every completed round, the server requests the [Lichess study chapter PGN with its analysis summary](https://github.com/lichess-org/lila/issues/19289). It verifies the chapter, players, legal main line and result against the scoresheet before caching the published accuracy, centipawn loss and mistake counts in SQLite. Both the match accuracy card and the completed game's numbers card read those published figures. Dashes indicate a summary that has yet to arrive. The overall match figure is a move-weighted average of the available published game percentages.

The evaluation history graph uses the matching Lichess PGN evaluation where a Sesse score is missing, with dashed segments for the fallback. Sesse still supplies replay evaluations where available. The portrait header uses short player names beside the match score.

The [review screenshots and source data](evidence/match-recap/README.md) show the original Sesse-based capture after Game 11 on 7 December 2026.

The [portrait Match analysis capture](evidence/match-recap/lichess-match-analysis-360.jpg) uses the published Lichess summaries for all 11 completed games. Game 11 shows 90% for Sindarov and 96% for Gukesh, as on Lichess.
