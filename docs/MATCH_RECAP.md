# Match recap

While waiting for a round, the programme replays the last completed game alongside the match score and countdown. After a confirmed result, the final position stays on screen for four seconds. The just-finished game then replays from move one. Both programme formats and the operator preview share the replay position and the 12-second card rotation.

| Card | What the viewer sees |
| --- | --- |
| Match scorecard | Both players’ results for each round. A win scores 1 point, a draw ½ and a loss 0. Players keep the same row when they switch colours. |
| Sesse accuracy | Each player’s accuracy for each game and across the match. Coverage shows how many played moves contributed to the percentage. |
| Longest thinks | The five longest recorded move times across the match, with player, game, move and elapsed time. |
| Game in focus | The latest game’s result, length, final move and opening where available. |
| Game in numbers, time used and evaluation history | A closer look at the latest game, using the moves and analysis available for that round. |

The score advances when verified results clear the programme delay. Selecting an earlier replay keeps the standings, accuracy ledger and longest thinks current through the latest released round. The replay and its game-specific cards follow the selected game. Incomplete results leave the match total pending. Both ledgers show the scheduled rounds with dashes for games still to be played. Missing analysis and move times remain visible as gaps or coverage markings. At countdown zero the programme waits for the selected game's first verified move.

## Where accuracy comes from

The server uses the Lichess broadcast scoresheets to identify the players and reconstruct the positions. It requests each completed game's final position from the [Sesse analysis archive](https://analysis.sesse.net/), reads the earlier evaluations in that response, and requests individual position files for gaps. Later positions can also contain evaluations for earlier moves. Once each game's first pass finishes, the server checks the remaining files that could fill a gap. It verifies the players, move sequence and board position before accepting a response. This also works when the server first starts several rounds into the match.

The server calculates how each move changed its player's winning chances using the [Lichess accuracy method](https://lichess.org/page/accuracy). Per-game figures combine a volatility-weighted mean and a harmonic mean. The match figure pools the underlying move contributions across games, following the player through colour changes. Each graded move needs Sesse evaluations on both sides of the move and throughout its volatility window. One missing position can keep several neighbouring moves out of the percentage. Archive files sometimes return 404 or contain a position without an evaluation. Temporary upstream failures are retried.

The evaluation history graph uses the corresponding Lichess PGN evaluation where a Sesse score is missing, with dashed segments for the fallback. The evaluation must belong to the verified replay position. These annotations are used only by the graph. An incomplete game shows its coverage, and a player with no usable analysis shows a dash.

SQLite stores the verified evaluations, the archive checks already completed, and the calculated recap figures. The programme reads the local cache while the server fetches missing data in the background. A restart resumes the archive check. The local Stockfish board evaluator and Leela's live analysis are independent of recap accuracy.

The [review screenshots and source data](evidence/match-recap/README.md) show the Gukesh–Sindarov match after Game 11 on 7 December 2026.
