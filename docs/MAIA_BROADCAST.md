# Maia championship predictions

The [Maia championship site](https://www.maiachess.com/wch) uses the CSSLab research feed at `GET https://dock2.csslab.ca/api/v1/wch/v1/live/{lichessChapterId}`. This is the route used by the [open-source web platform](https://github.com/CSSLab/maia-platform-frontend/blob/main/src/components/WCh/feed.ts). A full read returns a manifest, per-ply records, the last ply and an opaque cursor. Subsequent reads send `?since={cursor}` to receive revisions and takebacks. Coverage varies by game and field.

The feed supplies player-model move probabilities, optional generic and search-refined probabilities, candidate Stockfish scores, White/draw/Black chances, blunder risk, clocks and predicted thinking time. Completed plies carry the played move, its probability and rank, and first-choice matches for Maia and Stockfish. The broadcast verifies the chapter and the position history against the released PGN and applies the configured delay to incoming Maia revisions.

The live slide shows the top three legal predictions, outcome chances and blunder risk when supplied. Search-refined probabilities replace the first estimates once all candidates have them. The recap compares recorded first choices with the played moves for each player, reports coverage, and highlights the least expected played move by its recorded probability. A feed gap or a mismatched position keeps that slide out of rotation. The live-board legend follows the available Maia, Stockfish and Leela predictions. Coincident moves use layered shafts and graduated arrowheads.

## Live Stockfish fallback

Sesse remains the first choice. After a short grace period on a position, the director queries the [Lichess cloud evaluation API](https://lichess.org/api#tag/Analysis/operation/apiCloudEval) for up to three variations. It verifies the returned FEN, converts legal moves to SAN, and preserves the White-relative evaluation. Cloud coverage and depth depend on the position.

On a miss, timeout or rate limit, the server searches the verified game history with the bundled Stockfish WASM worker using the operator’s depth and time settings. A long think can upgrade from local to cloud. A matching Sesse update takes precedence immediately. Changing the selected game or moving to a new root cancels the old work. Backup scores and lines carry their source on the comparison card and are excluded from Sesse historical accuracy and the two-provider only-move ticker.
