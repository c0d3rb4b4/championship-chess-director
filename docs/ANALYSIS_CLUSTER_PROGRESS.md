# Native Stockfish implementation progress

**Updated 9 December 2026.** The exclusive deep worker runs as a standalone service. The local scheduler runs through a bounded development probe. The director still uses its legacy scorers. Native queue ownership, director-to-worker coordination and on-air projection are pending. The code is on a draft branch. Neither Mac has been commissioned or deployed.

## Continuation point

| Repository | Baseline and work |
| --- | --- |
| Director | Started at `0b8cfc03a620ffb00e81e0bfad5439fd6efaedab` on main. Continue [PR #49](https://github.com/c0d3rb4b4/championship-chess-director/pull/49), branch `feat/native-analysis-worker`, while it is open. Last tested implementation commit `d94c5316ac2a2e1c5433206e5e3155c8cb071a00`. Later progress-only commits can follow it. |
| Streamer | Inspected main at `9624f537397fec7cf6ccf89af0c788bd2db0f9e6`, including `chessctl`, the control server and its LAN access policy. No streamer code, branch or PR in this run. When work starts there, add `docs/ANALYSIS_CLUSTER_PROGRESS.md` in that repository, link it here, and record the counterpart revision and merge order. |

The [design](ANALYSIS_CLUSTER_DESIGN.md) governs implementation. This branch corrects the inventory of replay scoring in sections 3.1 and 6.6. The two existing embedded launch sites are the live fallback and variation scorer. `MatchHistory.boardScore` reads archived scores for a matching game, ply and FEN. Native replay integration should retain that read and request missing frame evaluations through the shared programme owner.

## Stage status

| ID | Implementation | Verification |
| --- | --- | --- |
| A1 — identity and profiles | Implemented standard-chess history replay, canonical keys, history completeness, role ceilings, binary and architecture fingerprints, and separate finite/infinite contracts. | Linux tests cover transpositions, counters, castling, en passant, promotion, repeated positions, terminal roots and rejected inputs. |
| A2 — UCI actor | Implemented separate worker bundle, approved executable check, option discovery, idle-only reconfiguration, generation/search IDs, stop barrier, cold retry, release and shutdown. | Scripted A→B→C, unsolicited ready output, split lines, stop timeout and late old-generation output. Both worker roles exercised with native Linux Stockfish. |
| A3 — observations | Implemented legal PV replay, side-to-move and White scores, bounds, WDL, 64-bit counters and release-specific coherent sets. | Captured a real mixed-depth final emission. The last coherent set stays at depth 9 when rank one reaches 10. A new Mac binary needs its own transcript qualification. |
| B1 — local scheduling | Implemented one-process in-memory queue, purpose and priority, coalescing, bounded slices, aging, expiry, milestones, no-progress backoff, cached/current views and cumulative finite accounting within a worker lifetime. | Deterministic time, late nodes, shared/cancelled requests, budget exhaustion, cached depth 24/current depth 3, and unchanged searches tested. Local probe uses this slot. |
| B2 — durable demands and accounting | Pending. Local subscription, cache and finite-account state currently live in memory. | Needs crash/restore and stale-demand tests before remote local execution. |
| B3 — ownership and callers | Both embedded callers now use one admission and drain barrier. Persisted ownership transition, native fallback/variation/replay adapters and operator reversal remain pending. | Test fences fresh launches and waits for two actual legacy children to close, including one already signalled. No production native cutover exercised. |
| C1 — deep worker control | Implemented mTLS, certificate role mapping, bounded requests, explicit listeners, leases, fences, idempotent deep assignments, TTL/grace, desired/actual status and fenced ACKs. | Ephemeral TLS identities over loopback, competing/stale owners, rebind without restart, reboot, changed boot/fence and persisted revision tested. |
| C2 — worker journal and replay | Implemented dedicated SQLite writer, WAL/FULL, stable generation and decimal sequence, bounded history, SSE tail, ACK watermark, exclusive journal lock, storage/backlog inhibition and interrupted-search/gap records. | Killed a writer process after commit and before ACK. Recovered the same event identity and recorded gaps. Tested cursor ordering across 9→10, missing sequence, quota failure, and a commit after SSE attachment. |
| C3 — local API and remaining recovery | Pending local demands endpoint, durable dispatch bindings, disconnected local queue behavior, restore-generation procedure, retention/archive policy and director path reconciliation. | Needs §18.2 fault tests and two-path identity/reattachment evidence. |
| D1 — director ingest and projection | Pending validated authority coordinator, separate analysis DB/cursor, first-receipt timestamp, transactional outbox, provider selection, root/delay/HOLD projection and operator controls. | Existing broadcast regression tests exercised. Cluster-specific release, grading isolation and UI checks remain pending. |
| E1 / F1 — management and telemetry | Planned in chess-stream. Requires a versioned release manifest and stable worker/control contracts. | Installation, launchd, doctor from the container, independent maintenance locks, UI and telemetry rehearsals pending. |
| G1 — commissioning | Pending separately authorized physical work. | No physical validation, deployment, performance result or ownership transfer on either Mac. |

## Implemented interfaces

- `src/analysis/contracts.ts`, `observations.ts` and `engine.ts` define the reusable identities, parser and UCI actor. An actual `go` receives a new search ID. A clock anchor rebind keeps its existing search. The verified worker architecture travels with the profile.
- `src/analysis/local-queue.ts` and `local-slot.ts` schedule one actor. Reads are synchronous and have no admission side effects. An exact scalar can use rank one from a compatible MultiPV search. A two-line request requires a coherent set. Fixed-budget batches have their own identity.
- `src/analysis/service.ts`, `wire.ts` and `control.ts` expose the deep slot only. `journal.ts`, `journal-writer.ts` and `journal-db.ts` own the durable event stream. The two output bundles must be siblings so the worker can load its SQLite writer.
- `src/server/legacy-stockfish.ts` owns embedded child admission. `src/server/providers/stockfish-backup.ts` and `src/server/variation-scores.ts` both use it. Search admission closes synchronously on drain. A successful drain means all tracked children emitted `close`.
- The development commands are `npm run build:analysis-worker`, `node dist/analysis-worker.mjs probe "$STOCKFISH_PATH" "$STOCKFISH_SHA256" "$STOCKFISH_UCI_NAME"` and `node dist/analysis-worker.mjs serve /absolute/path/to/installation.json`. The probe is an explicit off-air, finite local run. The server starts idle and accepts work only after an authenticated lease and current assignment.
- `WorkerConfig` in `service.ts` defines the installation file. Supply a worker ID, explicit listener IPs and port, absolute paths to the pinned executable, journal, CA and server key/certificate, the approved deep node profile, and client certificate SHA-256 fingerprints with roles. Only a coordinator principal maps to a coordinator ID. `tests/native-worker-service.test.ts` constructs a working isolated example. Provisioning production assets belongs to E1.
- Deep clients use the version-one health, capabilities, status, leases, deep assignment, history, events and ACK routes in design §8. The wire root includes `history` (`full` or `from-fen`), canonical FEN, moves and position key. Replies distinguish durable acceptance from the actual engine state. History/SSE authorization and cursor continuity apply on every configured address.

## Verification

The final implementation checkout matched Git tree `0ab8e1e3f1c8bef5ef72a4702355dbff076f25b1`. The commands below ran on Linux x86-64 with Node v24.22.3. The accelerated endurance check ran at `fb42b4f` before the final worker-only status/profile refinements.

| Command or check | Observed result |
| --- | --- |
| `npm ci --fetch-retries=1`, `npm run check`, `npm run build`, `npm run build:analysis-worker` | Dependencies installed, typecheck and both builds passed. |
| `npm test` | 139 passed, including 18 new cluster tests. Test files are `tests/native-analysis.test.ts`, `native-journal.test.ts` and `native-worker-service.test.ts`. |
| `node dist/analysis-worker.mjs probe /tmp/analysis-engine/extracted/usr/games/stockfish af67e5f96d92cf6a730f89291ea439ba90ca5bf7921e5d740d79ccfc4584bc92 'Stockfish 15.1'` | Debian Stockfish 15.1-4, one thread, 16 MiB hash, MultiPV 2. Observed 20 legal PV rows, nine coherent sets and 20,021 reported cumulative nodes against a 20,000-node cap. Raw output from the same binary and position is in [the transcript fixture](../fixtures/analysis/stockfish-15.1-linux-multipv.uci). |
| `ANALYSIS_TEST_STOCKFISH=/tmp/analysis-engine/extracted/usr/games/stockfish ANALYSIS_TEST_ENGINE_NAME='Stockfish 15.1' node --import tsx --test tests/native-worker-service.test.ts` | Passed the deep HTTPS/SSE, assignment, clock rebind, ACK and worker restart test using the real binary and an ephemeral test CA. |
| `npm run test:endurance` | Accelerated eight-hour programme timeline, one restart, matching digest on both runs and zero reported scheduling drift. |
| `npm run test:e2e` | Local Playwright could not launch Chromium for the 58 cases. A standalone `chromium.launch({channel:"chromium"})` reproduced `socket() failed: Operation not permitted` before application code ran. Hosted checks on `80489e4` passed for both [Demo slice](https://github.com/c0d3rb4b4/championship-chess-director/actions/runs/48205495169) and [provider captures/endurance](https://github.com/c0d3rb4b4/championship-chess-director/actions/runs/48205495215). The [PR checks](https://github.com/c0d3rb4b4/championship-chess-director/pull/49/checks) identify the revision for later runs. |

There are no new programme screens to capture in this slice. Physical Mac commissioning, production certificates, bridge/LAN failover, Docker-to-native reachability and real capture/encode load tests have not run. The Linux node count is smoke-test evidence only.

## Next implementation work in priority order

1. **B2/C3 — durable local queue.** Start in `local-queue.ts`, `control.ts` and `journal-db.ts`. Accept and persist an atomic revisioned demand set with scene/mainline bindings and approved resource configuration. Persist originating dispatch and surviving subscriptions, time/nodes, finite completion/uncertainty and cached observation references. On a crash, mark an uncertain finite job incomplete. Reconstruct current demands on fresh lease confirmation. Test removal, correction, priority-only edits, expired requests, pause/idle, reconnect during grace and interrupted finite work. Run `node --import tsx --test tests/native-*.test.ts` and the real probe.
2. **B3 — owner handoff.** Persist `legacy | none | native` in the director, fence admission at startup and during transfer, await `LegacyStockfish.drain()`, and reconcile the latest server-owned needs. Emit separate full-history requests for live alternatives, candidate children, visible/future variation frames and missing replay frames. Bound prefetch and defer background admissions first. Prove exactly one owner through failed transfers and rollback. Opening programme viewers must never alter demand count.
3. **D1 — remote-only shadow.** Consume validated raw roots in `game-feed.ts`, authenticate the configured worker and expected journal, manage lease renewal, and reattach over a compatible route. Store observations/cursor and first receipt atomically in a separate director analysis DB. Preserve authority on interruptions and revalidate after restart. Exercise duplicate replay and gaps before any on-air projection. This work can proceed independently of local performance commissioning.
4. **D1 publication and UI.** Implement the transactional outbox and broadcast deduplication, exact released-root binding, session delay/HOLD behavior, source-labelled caching and operator controls. Verify correction, game end, delayed earlier roots, source loss and identical horizontal/vertical projections. Preserve published grading provenance.
5. **C3/E1/F1/G1.** Complete ACK-aware retention, restore-generation management, installation locking/orphan checks, service inhibit and release manifests. Implement typed streamer management and dashboard/telemetry against tested capabilities. Create cross-linked PRs when streamer code changes. Commission the actual host paths and dual-output budget only with operational authorization.

## Risks and operational status

The network service deliberately rejects the local role. Its demanded work, remaining budgets and cache need durable recovery before networked queue ownership is offered. The in-memory ledger and current process-wide WASM barrier alone cannot enforce ownership across a director restart. The director has no cluster coordinator or live publication switch in this revision. A separate staging release should also verify the real embedded NNUE/build, qualify candidate-set emission order for each pinned Mac executable, and test hard process termination with the installer’s orphan policy.

No external access blocker prevents B2/C3 or D1 development. Production commissioning needs the actual macOS runtime, confirmed bridge addresses/routes, client/server credentials, container connectivity and broadcast load measurements. PR #49 remains a draft during the local ownership and director integration work. At the last review inspection there were no review submissions or unresolved threads.

## Run log

| Date | Revision | Result |
| --- | --- | --- |
| 9 Dec 2026 | `0b8cfc0` / streamer `9624f53` | Reconciled fetched branches, design, recent PRs and code. No prior cluster branch or progress record. |
| 9 Dec 2026 | `3e1f6ca` | Added native contracts, actor, scheduler, probe and transcript tests. Opened director PR #49. |
| 9 Dec 2026 | `80489e4` | Added exclusive deep HTTPS service, durable lease fencing, asynchronous journal and cursor replay. A real engine exposed lexical ordering at sequence 10. Corrected and regression-tested numerical ordering. |
| 9 Dec 2026 | `5e3f91f` – `d94c531` | Unified legacy launch admission, added storage pressure handling, captured and tested mixed-depth Stockfish output, exercised crash replay, and verified desired state and cross-architecture profile identity. Production remains on legacy ownership. |
