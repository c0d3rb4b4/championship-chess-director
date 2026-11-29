# Portrait review at phone size

## Evaluation rail alignment

The Pulse fixture shows **SF +1.37** on the same position in both orientations. In landscape the badge shares both edges with the evaluation bar. In portrait the source, score and unit share its left edge and the turn aligns with the board’s right edge. The bar spans exactly eight ranks in both frames.

[Landscape, 1280 × 720](rail-1280x720.jpg) · [Portrait, 720 × 1280](rail-720x1280.jpg)

## Design revision

Compare the first version of PR #41 (left, `6240f8a`) with the revised vertical broadcast (right). The three pairs use identical positions and clocks.

[Live engine comparison, 320 px](revision-live-320.jpg) · [Hypothetical line, 360 px](revision-spotlight-360.jpg) · [Final result, 320 px](revision-result-320.jpg)

## Main-branch baseline

Each paired JPEG below shows the same released fixture on main (left, `2b00d45`) and on the implementation branch (right). Display the image at its intrinsic width: for example, each half of the 640 px image is a 320 px video. Each still includes the complete frame. The phone images are Lanczos reductions of the 720 × 1280 capture. [Fixture positions, clocks, frames, scenes and source dimensions](fixtures.json)

| Fixture | 320 px | 360 px | 390 px |
| --- | --- | --- | --- |
| Demo, three candidates per engine | [Pair](live-320.jpg) | [Pair](live-360.jpg) | [Pair](live-390.jpg) |
| Real programme, one available candidate and long names | [Pair](sparse-320.jpg) | [Pair](sparse-360.jpg) | [Pair](sparse-390.jpg) |
| Spotlight, local score pending | [Pair](spotlight-320.jpg) | [Pair](spotlight-360.jpg) | [Pair](spotlight-390.jpg) |
| Live history, Stockfish 21/21 and Leela 20/21 | [Pair](live-history-320.jpg) | [Pair](live-history-360.jpg) | [Pair](live-history-390.jpg) |

| Other scenes at 320 px | Inspection point |
| --- | --- |
| [Time](time-320.jpg) | Current thinker, both totals, coverage and elapsed units |
| [Live numbers](numbers-320.jpg) and [recap numbers](recap-numbers-320.jpg) | Side headings, castling and opening |
| [Waiting](waiting-320.jpg) | Game 2 countdown above the Game 1 replay |
| [Result](result-320.jpg) and [replay](recap-replay-320.jpg) | Final score, last move, game identity and replay progress |
| [Recap evaluation](recap-evaluation-320.jpg) | Independent latest values on a shared move axis |
| [152-ply history](long-history-320.jpg) and [decoded H.264 frame](long-history-encoded-320.jpg) | Singleton, gaps, White M3, −7.45 beyond the ±1 display range, a WDL spike and the missing terminal WDL sample |

| Native output | Before | After |
| --- | --- | --- |
| Dense demo · 1080 × 1920 | [Still](before-live-1080.jpg) | [Still](after-live-1080.jpg) |
| Sparse real programme · 720 × 1280 | [Still](before-sparse-720.jpg) | [Still](after-sparse-720.jpg) |
| Same dense demo · 1280 × 720 landscape | [Still](before-live-1280.jpg) | [Still](after-live-1280.jpg) |

[720 × 1280 spotlight entrance, advancing variation and played-move interruption (H.264 MP4)](spotlight-interruption.mp4)

## Reproduction

Use Node 24, the repository dependencies, Chromium for Playwright and FFmpeg. Run `npm run build`, then `node --import tsx scripts/portrait-captures.mjs`. The script opens the ordinary programme route for 720 × 1280 and landscape, and the dedicated vertical route for 1080 × 1920. It checks the rendered scene before capturing. The provider workflow includes the native captures and all three phone widths for every scene in the downloadable artifact.

To reproduce the left column, build commit `2b00d45` in a second checkout. Run the **same capture script from this branch** with the output directory as its first argument and that checkout's built `dist/public` directory as its second. Compare the two generated fixture manifests. The injected clocks and engine observations come from the fixture, independent of capture time.
