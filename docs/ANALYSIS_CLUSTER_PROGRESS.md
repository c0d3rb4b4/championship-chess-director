# Native Stockfish implementation progress

**Updated 9 December 2026.** Remote-only shadow recording is implemented and verified in development. The local worker has a durable queue, but the production director still uses its legacy scorers. Native local ownership and on-air cluster projection remain pending. Neither PR is merged. Neither Mac has been commissioned or deployed.

## Continuation point

| Repository | Baseline, branch and tested implementation |
| --- | --- |
| Director | Main `0b8cfc03a620ffb00e81e0bfad5439fd6efaedab`. Continue [draft PR #49](https://github.com/c0d3rb4b4/championship-chess-director/pull/49), `feat/native-analysis-worker`. This run resumed `0677381`. Queue `159c1ef`, director shadow `10c69c2`, final recovery tree `b8a2fc9aaa905fcb37af424bc74a74c1998725e7`. |
| Streamer | Main `9624f537397fec7cf6ccf89af0c788bd2db0f9e6`. Continue [draft PR #11](https://github.com/c0d3rb4b4/chess-stream/pull/11), `feat/analysis-shadow-diagnostics`. Tested `9f1623a0dca25f439beaf50b9b610ae702e03e0e`. [Streamer progress](https://github.com/c0d3rb4b4/chess-stream/blob/feat/analysis-shadow-diagnostics/docs/ANALYSIS_CLUSTER_PROGRESS.md). |

Merge the director API first. An older director reports diagnostics unsupported. Recheck both PR heads, reviews and checks before continuing. No unresolved review threads were found in either PR. Progress-only commits may follow the tested code revisions.

The [design](ANALYSIS_CLUSTER_DESIGN.md) governs implementation. This branch corrects the inventory of replay scoring in sections 3.1 and 6.6. The two existing embedded launch sites are the live fallback and variation scorer. `MatchHistory.boardScore` reads archived scores for a matching game, ply and FEN. Native replay integration should retain that read and request missing frame evaluations through the shared programme owner.

## Stage status

| ID | Implementation | Verification |
| --- | --- | --- |
| A1 — identity and profiles | Implemented standard-chess history replay, canonical keys, history completeness, role ceilings, binary and architecture fingerprints, and separate finite/infinite contracts. | Linux tests cover transpositions, counters, castling, en passant, promotion, repeated positions, terminal roots and rejected inputs. |
| A2 — UCI actor | Implemented separate worker bundle, approved executable check, option discovery, idle-only reconfiguration, generation/search IDs, stop barrier, cold retry, release and shutdown. | Scripted A→B→C, unsolicited ready output, split lines, stop timeout and late old-generation output. Both worker roles exercised with native Linux Stockfish. |
| A3 — observations | Implemented legal PV replay, side-to-move and White scores, bounds, WDL, 64-bit counters and release-specific coherent sets. | Captured a real mixed-depth final emission. The last coherent set stays at depth 9 when rank one reaches 10. A new Mac binary needs its own transcript qualification. |
| B1 — local scheduling | Implemented one-process in-memory queue, purpose and priority, coalescing, bounded slices, aging, expiry, milestones, no-progress backoff, cached/current views and cumulative finite accounting within a worker lifetime. | Deterministic time, late nodes, shared/cancelled requests, budget exhaustion, cached depth 24/current depth 3, and unchanged searches tested. Local probe uses this slot. |
| B2 — durable demands and accounting | Implemented revisioned demand sets, durable pre-go reservations, cumulative charges, immutable dispatch origin and cached observation references. | SIGKILL before go and during a finite dispatch, cold cache recovery, atomic rejection, clock/priority rebind and disconnected grace tested on Linux. |
| B3 — ownership and callers | Both embedded callers now use one admission and drain barrier. Persisted ownership transition, native fallback/variation/replay adapters and operator reversal remain pending. | Test fences fresh launches and waits for two actual legacy children to close, including one already signalled. No production native cutover exercised. |
| C1 — deep worker control | Implemented mTLS, certificate role mapping, bounded requests, explicit listeners, leases, fences, idempotent deep assignments, TTL/grace, desired/actual status and fenced ACKs. | Ephemeral TLS identities over loopback, competing/stale owners, rebind without restart, reboot, changed boot/fence and persisted revision tested. |
| C2 — worker journal and replay | Implemented dedicated SQLite writer, WAL/FULL, stable generation and decimal sequence, bounded history, SSE tail, ACK watermark, exclusive journal lock, storage/backlog inhibition and interrupted-search/gap records. | Killed a writer process after commit and before ACK. Recovered the same event identity and recorded gaps. Tested cursor ordering across 9→10, missing sequence, quota failure, and a commit after SSE attachment. |
| C3 — local API and remaining recovery | Local mTLS demands endpoint implemented for the fixed installation profile. Fenced path reconciliation implemented for the deep role. Retention/archive, restore-generation tooling and multiple approved runtime resource profiles remain. | Both worker roles exercised with native Stockfish over loopback. Physical path tests pending. |
| D1 — director ingest and projection | **Partial.** Validated raw-root shadow coordinator, separate durable analysis DB/cursor, first receipt, operator diagnostics and persisted shadow controls implemented. Transactional projection outbox, provider selection and on-air root/delay/HOLD projection pending. | Two-route TLS reattachment retained search/generation. Fresh authority, corrections, duplicate receipt, gap resnapshot, pressure and operator-control tests passed. No live publication was enabled. |
| E1 / F1 — management and telemetry | **Partial.** Streamer status, runtime doctor and read-only Broadcast Control panel implemented. Installation, maintenance, release inventory and streaming telemetry pending. | Actual CLI → director → mTLS worker test, stalled probe during an emergency stop, browser regression and desktop/mobile captures passed. Host commissioning remains outstanding. |
| G1 — commissioning | Pending separately authorized physical work. | No physical validation, deployment, performance result or ownership transfer on either Mac. |

## Implemented interfaces

- `src/analysis/contracts.ts`, `observations.ts` and `engine.ts` define the reusable identities, parser and UCI actor. An actual `go` receives a new search ID. A clock anchor rebind keeps its existing search. The verified worker architecture travels with the profile.
- `src/analysis/local-queue.ts` and `local-slot.ts` schedule one actor. Reads are synchronous and have no admission side effects. An exact scalar can use rank one from a compatible MultiPV search. A two-line request requires a coherent set. Fixed-budget batches have their own identity.
- `src/analysis/service.ts`, `wire.ts` and `control.ts` expose the exclusive deep slot and the opt-in local demands endpoint. See [local queue contract](ANALYSIS_LOCAL_QUEUE.md). `journal.ts`, `journal-writer.ts` and `journal-db.ts` own the durable event stream. The two output bundles must be siblings so the worker can load its SQLite writer.
- `src/server/legacy-stockfish.ts` owns embedded child admission. `src/server/providers/stockfish-backup.ts` and `src/server/variation-scores.ts` both use it. Search admission closes synchronously on drain. A successful drain means all tracked children emitted `close`.
- The development commands are `npm run build:analysis-worker`, `node dist/analysis-worker.mjs probe "$STOCKFISH_PATH" "$STOCKFISH_SHA256" "$STOCKFISH_UCI_NAME"` and `node dist/analysis-worker.mjs serve /absolute/path/to/installation.json`. The probe is an explicit off-air, finite local run. The server starts idle and accepts work only after an authenticated lease and current assignment.
- `WorkerConfig` in `service.ts` defines the installation file. Supply a worker ID, explicit listener IPs and port, absolute paths to the pinned executable, journal, CA and server key/certificate, the approved deep node profile, and client certificate SHA-256 fingerprints with roles. Only a coordinator principal maps to a coordinator ID. `tests/native-worker-service.test.ts` constructs a working isolated example. Provisioning production assets belongs to E1.
- Deep clients use the version-one health, capabilities, status, leases, deep assignment, history, events and ACK routes in design §8. The wire root includes `history` (`full` or `from-fen`), canonical FEN, moves and position key. Replies distinguish durable acceptance from the actual engine state. History/SSE authorization and cursor continuity apply on every configured address.

## Changes in this continuation

- `src/analysis/local-ledger.ts`, `durable-slot.ts`, `local-queue.ts`, `wire.ts`, `service.ts` and the journal writer implement the [local queue API](ANALYSIS_LOCAL_QUEUE.md). Accepted replacements record scene, authority, history, job and subscription membership. A reservation commits before go. A clean search end commits its actual charge. An open finite reservation after a crash stays incomplete, even if the crash was just before go.
- `src/server/game-feed.ts` emits only newly validated raw roots. `src/analysis/director/` owns the TLS client, coordinator, archive and deployment lock. Observation and cursor commit before ACK. Replay preserves the first receipt. A restored receiver behind its ACK blocks, persists a status snapshot and never advances its cursor over a gap.
- `src/server/shadow-analysis.ts`, `store.ts`, `broadcast.ts`, `http.ts` and `src/client/analysis-shadow.ts` implement a persisted revisioned shadow switch, sampled engine status and an explicit no-lease runtime doctor. Optional Compose wiring and [shadow installation notes](ANALYSIS_REMOTE_SHADOW.md) cover container secret mounts. [Desktop](evidence/analysis-shadow/operator-1440.png) and [360 px](evidence/analysis-shadow/operator-360.png) captures show fixture telemetry.
- The streamer uses `analysis_control.py`, `chessctl`, `chess_control_web.py` and `dashboard/` for read-only inspection. Stream control and worker diagnostic sampling run independently. The director remains the sole owner of analysis demand and delay.

## Verification

Linux x86-64, Node 24.22.3, streamer `9f1623a`. Final Node verification covers the director implementation through `b8a2fc9`; the change after `10c69c2` adds gap resnapshot and guarded release, with no audience or operator UI changes.

| Revision and actual command | Outcome |
| --- | --- |
| `npm ci --fetch-retries=1`, `npm run check`, `npm run build`, `npm run build:analysis-worker` | Dependencies installed, typecheck and builds passed. Separate bundles exist for the director shadow thread and worker journal writer. |
| `10c69c2` and `b8a2fc9`: `ANALYSIS_TEST_CHESSCTL="$(realpath ../chess-stream/chessctl)" ANALYSIS_TEST_STOCKFISH="$(realpath ../engine/root/usr/games/stockfish)" ANALYSIS_TEST_ENGINE_NAME='Stockfish 15.1' npm test` | **149 passed, zero skipped.** Includes real HTTPS/SSE, two TLS routes with one deliberately disconnected, clock rebind, correction, receiver rollback and cross-repo doctor. The sibling CLI test skips when its path is omitted. |
| `10c69c2`: `node dist/analysis-worker.mjs probe "$ANALYSIS_TEST_STOCKFISH" af67e5f96d92cf6a730f89291ea439ba90ca5bf7921e5d740d79ccfc4584bc92 'Stockfish 15.1'` | Linux binary, one thread, 16 MiB hash, MultiPV 2. 20 legal PV rows, nine coherent sets, 20,021 nodes against a 20,000-node cap. The [real transcript](../fixtures/analysis/stockfish-15.1-linux-multipv.uci) is pinned. |
| `10c69c2`: `npm run test:endurance` | Accelerated eight hours, one restart, matching repeat digest and zero reported scheduling drift. |
| `PLAYWRIGHT_BROWSERS_PATH="$(realpath ../test-browsers)" npm run test:e2e`; same environment and `-- --grep 'shadow analysis control'` | 60-case browser regression passed in development. The updated shadow panel passed at 360/1440 px. Full Chromium failed its process-singleton socket here. The matching Chrome for Testing Headless Shell 159.0.8154.6 worked, including videos and independent browsers. The scratch Playwright cache mapped Chromium to that shell and FFmpeg to the system binary. No production setting or repository browser default changed. |
| Streamer checks | 22 Python tests, four Node audio tests, dashboard browser regression and the cross-repo doctor passed. Hosted macOS checks and ARM container preview passed on the streamer implementation revision. Commands and evidence are in the streamer progress record. |

[Current director checks](https://github.com/c0d3rb4b4/championship-chess-director/pull/49/checks) · [Current streamer checks](https://github.com/c0d3rb4b4/chess-stream/pull/11/checks). Mocked or loopback evidence does not establish Mac performance, real network topology or deployment readiness.

## Decisions and next actions

No design revision was necessary. Deep shadow and runtime diagnostics could proceed independently of local ownership. The worker accepts one registered thread/hash profile per installation. V1 scheduling fixes the adequacy milestones. Boot-bound monotonic demand deadlines cannot be reused after restart. Worker schema 2 rejects rollback by a schema-1 reader; take a consistent backup before any eventual upgrade and do not reconnect a restored stream under a reused generation.

1. **B3 is next.** Start in `src/server/legacy-stockfish.ts`, `providers/stockfish-backup.ts`, `variation-scores.ts`, `match-recap.ts`, `broadcast.ts` and `store.ts`. Persist execution owner and recoverable transfer intent. Close legacy admission before drain and wait for every child to close before issuing any local demand. On rollback, obtain fenced proof of native release before allowing legacy launches. If native release is unconfirmed, remain at owner none. Test crashes at each handoff boundary and failure/reversal with actual children.
2. **B3 caller coverage.** Construct one server-owned demand set for current live alternatives, individual candidate children, frozen visible/future variation frames and missing replay scores. Bound prefetch and defer background work first. Test immediate reads, exact game/scene/profile validity, no increase with viewer count, queue cancellation on corrections/game end and no copied PV-root scores.
3. **D1 publication.** Add transactional outbox and broadcaster deduplication. Apply first receipt, session delay/HOLD/refill, exact released binding and correction validity before projection. Label actual providers and keep deep/MultiPV sibling scores, published Lichess grades, Sesse history and complete-coverage only-move validation separate. Test crashes in either database and both programme orientations before enabling a publication choice.
4. **C3/E1/F1.** Complete ACK-aware retention/export and restore-generation repair, node-level inhibit, process identity/orphan validation, versioned release inventory and independent launchd maintenance. Keep ordinary streaming commands unchanged. Implement structured capture metrics before any automatic protection.
5. **G1 and blockers.** Software work above can continue independently. Physical commissioning needs separate authorization, both Macs, verified bridge addresses/routes, production certificates, real container-to-worker access and an approved off-air window. Check logout/reboot, qualified ARM64 engine output, lease recovery, reversible cutover, audio continuity, memory pressure and dual-output load. No Mac, network, credential or broadcast service was changed.

## Run log

| Date | Revisions | Outcome |
| --- | --- | --- |
| 9 Dec 2026 | `0b8cfc0` → `3e1f6ca` | Created contracts, UCI actor, scheduler/probe and PR #49. |
| 9 Dec 2026 | `80489e4` → `0677381` | Added deep service, WAL journal/replay, shared legacy drain and Linux transcript tests. |
| 9 Dec 2026 | `0677381` → `159c1ef` | Reconciled both mains, draft and reviews. Implemented and verified durable local demand control and crash accounting. |
| 9 Dec 2026 | `10c69c2` → `b8a2fc9`, streamer `9f1623a` | Implemented deep shadow recording/diagnostics and dependent streamer PR #11. Verified identity-preserving failover, corrected roots, restore gaps, real CLI/engine and browser controls. |
