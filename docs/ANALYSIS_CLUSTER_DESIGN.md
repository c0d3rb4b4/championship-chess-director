# Native Stockfish analysis across two M4 Pro Macs

**Status:** implementation design; no worker, API, command or deployment described as new in this document exists merely because this document has been committed.  
**Prepared:** 9 December 2026.  
**Project:** world-championship-chess-stream.  
**Repositories:** `c0d3rb4b4/championship-chess-director` and `c0d3rb4b4/chess-stream`.

## 1. Decision and intended outcome

Run native ARM64 Stockfish on the two existing M4 Pro Macs. The idle compute Mac at LAN address `192.168.68.90` performs an uninterrupted, single-PV search of the selected live game. The broadcast Mac at `192.168.68.78` continues running the director, capture/streaming and controls, and runs one small Stockfish process that schedules MultiPV, variation and replay work through a priority queue after a streaming rehearsal establishes its resource budget. Both use the same worker executable with different configuration.

**User clarification incorporated:** the new `.78` runner replaces the existing short local searches; it does not run alongside them as another engine. It can stop a job, save its results, and revisit it with warm hash information. Standard Stockfish cannot resume a switched-away search at the exact saved depth. Queue resumption and search-stack resumption are different capabilities.

The director remains the authority for game selection, accepted moves, corrections, broadcast delay and presentation. Workers receive validated assignments; they do not fetch chess feeds or decide what goes on air. The workers preserve engine processes between ordinary moves, record the evolution of each search, and stream observations back to the director. A change of network path reconnects to the existing search.

This is a service with independent searches, not a distributed-memory Stockfish engine. The Macs do not combine into one 28-core search or one 128 GB memory pool. The main search does not receive the second worker's transposition table. Neither the GPU nor the Neural Engine is required for this implementation. The benefit of the second search is alternative lines and independent coverage, not an additive depth claim.

The first deployment is opt-in and runs in **shadow mode**. Existing on-air providers remain authoritative while the cluster records and exposes operator diagnostics. During the initial `.90`-only trial, legacy bounded local scoring remains the sole owner of `.78`'s analysis budget. A separate rehearsed cutover drains those legacy engines before the native `.78` queue takes ownership; the two paths never run together. After commissioning, the operator can choose existing-provider-first or local-first publication. No performance numbers, depth promises, or assumptions about Sesse's undisclosed equipment are acceptance criteria.

### 1.1 Scope

Implement continuous main and MultiPV analysis; bounded variation/replay scoring; recording and recovery; native worker installation; provider selection; and management through the existing `/operator`, `chessctl` and Broadcast Control page. Retain fixed budgets for batch analysis.

Do not include MPI, remote shared hash, Kubernetes, GPU/LCZero deployment, Maia-driven speculative search, automatic worker discovery, arbitrary remote shell execution, or an additional public dashboard in the first version. These are unnecessary for the two-host goal and would obscure the failure boundaries.

### 1.2 Reading guide

Sections 2–5 explain the review findings, current integration and network. Sections 6–13 specify resource policy, identity, protocol, UCI behavior, persistence and publication. Sections 14–18 cover controls, maintenance, commissioning and verification. Commands and schemas explicitly marked **proposed** require implementation.

## 2. Review of the earlier proposal

The role split was appropriate. The following changes close material gaps.

| Earlier proposal or assumption | Problem | Decision in this design |
|---|---|---|
| Use the Thunderbolt bridge instead of HTTP | These are different layers; bridge speed does not accelerate independent searches. | Use authenticated HTTPS over the bridge, with the LAN as a second route to the same worker. |
| `.90` has bridge address `192.168.100.3` | Only `.78`'s interface output was supplied. | Treat `.100.3` as proposed until inspected and configured. |
| Keep the existing bridge `/16` | It overlaps the LAN `/22`. | Use a non-overlapping bridge `/24`, after checking other routes. |
| Local worker at `127.0.0.1:8767` | The current director runs inside Docker; that is container loopback. | Configure and test the container-to-host endpoint separately. |
| Six local threads and 8 GB hash by default | No evidence this preserves dual-output streaming quality. | Start with remote-only shadow mode, then a measured small local allocation. |
| One infinite engine replaces existing local analysis | An unrestricted job would monopolise the runner if queueing and preemption were unspecified. | One persistent `.78` engine time-shares the work with dynamic priorities, adequacy milestones and bounded slices. `.90` stays uninterrupted. |
| Resume a queued FEN at its previous depth | UCI cannot save and restore a search stack after another position is searched. | Retain job results and shared hash, create a new search ID on each return, and report that search's actual depth. |
| Add Python, python-chess and WebSocket services | The director already uses Node/TypeScript, chess.js, SQLite and SSE. | Use a separate native Node/TypeScript worker entry point and HTTPS plus SSE. Keep Python for the existing management CLI. |
| Every new depth is a completed iteration | UCI emits repeated, partial and bounded results; MultiPV output can mix depths. | Record emissions, derive conservative coherent sets, and do not invent completion markers. |
| Two commands, set position then start | Retries, reordering and cancellation can start the wrong position. | Use one versioned desired-assignment operation with idempotency and fencing. |
| Continue indefinitely after losing the director | The worker could analyse an obsolete game forever or accept competing controllers. | Renewable ownership lease, bounded disconnected grace, explicit reconciliation. |
| Change bridge URL to LAN URL | A naive reconnect could start a duplicate engine or clear useful hash. | Verify the same worker, inspect actual assignment and replay cursor, then reattach. |
| Keep the deepest score for a FEN | Repetition history, bounds, engine version and search restrictions matter. | Preserve exact history and provenance; maintain several labelled derived views. |
| Store every update in the main broadcast database | High-volume writes and checkpointing could stall programme timing. | Separate analysis journal, asynchronous writer and idempotent projection into the broadcast journal. |
| Paused means RAM released | UCI stop retains the engine and its hash. | Distinguish pause, release-memory, service stop and restart. |
| Automatically throttle on dropped frames | Current control status does not expose trustworthy live encoder metrics. | Manual resource profiles first; structured telemetry before automatic protection. |
| `update all` is routine seamless maintenance | Today it can rebuild the director and restart native stream services. | Analysis-only updates must not touch video publishing or reload programme pages. |
| All service controls are already authenticated | The current LAN proxy uses a trusted-LAN policy and origin checks. | Keep worker authentication independent; restrict new remote maintenance to an authenticated operator boundary. |

## 3. Verified code baseline and integration points

The review used director `main` at [`de272f3274ddf97c08a137fbbc845c9975b942fe`](https://github.com/c0d3rb4b4/championship-chess-director/commit/de272f3274ddf97c08a137fbbc845c9975b942fe), including the Maia and Stockfish fallback change, and streamer `main` at [`9624f537397fec7cf6ccf89af0c788bd2db0f9e6`](https://github.com/c0d3rb4b4/chess-stream/commit/9624f537397fec7cf6ccf89af0c788bd2db0f9e6). No repository `AGENTS.md` was present in either inspected tree. Recheck these integration points against the implementation branch before editing code.

### 3.1 Director

| Existing file / component | Observed behavior | Required integration |
|---|---|---|
| [`compose.yaml`](../compose.yaml), [`Dockerfile`](../Dockerfile) | Containerised Node server, loopback-published HTTP, named data volume; config mounted read-only. | Preserve viewer/operator exposure. Add deployment configuration and read-only worker TLS client material. Keep native engines outside the VM. |
| [`src/server/broadcast.ts`](../src/server/broadcast.ts) | Owns shared selection, settings, presentation and `VariationScores`; invokes local scoring during ticks. | Own one coordinator independent of viewer count. Expose durable analysis settings without adding per-viewer searches or blocking the tick. |
| [`src/server/game-feed.ts`](../src/server/game-feed.ts) | Validates authority, assigns journal roots, cancels root-bound provider work, records analysis with receipt plus delay. | Feed validated raw roots to the coordinator; preserve the existing release gate. Separate chess-position changes from clock/metadata-only authority events. |
| [`src/server/providers/live-analysis.ts`](../src/server/providers/live-analysis.ts) | Follows Sesse/Leela for an authority root. | Introduce a provider selector that can consume cluster observations without coupling their lifetime to an individual HTTP poll. |
| [`src/server/providers/stockfish-backup.ts`](../src/server/providers/stockfish-backup.ts) | Sesse first; Lichess cloud lookup; finite local WASM fallback. | Keep this existing preference as a selectable policy. Replace hidden local spawning with the common resource scheduler when the cluster is enabled. |
| [`scripts/variation-scores.cjs`](../scripts/variation-scores.cjs) | WASM engine, finite `go depth ... movetime ...`, sends a result on `bestmove`. | Do not mistake this for a streaming native worker. Add the native UCI actor; retain a budgeted compatibility fallback only. |
| [`src/server/variation-scores.ts`](../src/server/variation-scores.ts) | Quick pass then deeper finite searches for candidate child positions and frozen variation frames. | Replace engine spawning with demands to the one local priority runner. Supply full history, not just FEN. |
| [`src/server/match-recap.ts`](../src/server/match-recap.ts), [`archive-analysis.ts`](../src/server/archive-analysis.ts) | Replay reads a stored score for the matching game, ply and FEN; the archive fetches historical data. Neither path currently spawns an engine. | Retain published evidence and use a local runner demand for missing replay-frame scores without preempting the deep search. |
| [`src/shared/local-stockfish.ts`](../src/shared/local-stockfish.ts) | Settings are only `{depth, seconds}`, with enforced finite ranges. | Retain finite settings for explicit batch/legacy work; add automatic queue scheduling, versioned cluster configuration and a discriminated search-limit type. |
| [`src/shared/types.ts`](../src/shared/types.ts) | `EngineId` is `sesse | leela`; fallback source is a narrow string union. | Introduce explicit provider/run provenance. Do not silently call local observations Sesse data. |
| [`src/server/store.ts`](../src/server/store.ts) | Synchronous SQLite-backed authority/projection journal and saved settings; several queries name `sesse`/`leela`. | Add an explicit schema migration and projection deduplication. Keep raw analysis volume out of these synchronous queries. |
| [`src/server/providers/only-move.ts`](../src/server/providers/only-move.ts) | Requires complete legal-move coverage and compares a provider's scores internally. | Preserve this safety gate; a two-line local search cannot populate it by itself. |
| [`src/server/http.ts`](../src/server/http.ts) | Loopback/Host and same-origin controls; shared ordered SSE. | Add typed coordinator controls within the existing boundary. Keep worker credentials and raw unreleased analysis out of programme responses. |

The existing graph/accuracy paths also distinguish fallback scores from Sesse history; [MAIA_BROADCAST.md](MAIA_BROADCAST.md) describes this behavior. Preserving it requires data-model work, not just substituting a URL.

### 3.2 Streamer and controls

At the pinned streamer revision, [`chessctl`](https://github.com/c0d3rb4b4/chess-stream/blob/9624f537397fec7cf6ccf89af0c788bd2db0f9e6/chessctl) starts detached Python workers, controls Docker and manages its dashboard with locks. It does not currently install launchd analysis services. Its `update all` can rebuild web, restart services and reload pages.

[`chess_control_web.py`](https://github.com/c0d3rb4b4/chess-stream/blob/9624f537397fec7cf6ccf89af0c788bd2db0f9e6/chess_control_web.py) validates a fixed action schema and runs argument arrays rather than arbitrary shell strings. Preserve those properties and its filtering of private diagnostics. Extend status and action handling through a shared Python management module.

The [LAN Caddy configuration](https://github.com/c0d3rb4b4/chess-stream/blob/9624f537397fec7cf6ccf89af0c788bd2db0f9e6/docs/Caddyfile.lan) forwards trusted LAN access to the local director/control service. Origin validation is not authentication. No worker endpoints or private keys are to be proxied to browsers by default.

[`mac/main.swift`](https://github.com/c0d3rb4b4/chess-stream/blob/9624f537397fec7cf6ccf89af0c788bd2db0f9e6/mac/main.swift) has optional pacing diagnostics, but the control status does not expose structured encoder/backpressure health. In the 30 fps path, idle capture frames can be normal. Low observed capture FPS alone is not a reliable overload trigger.

## 4. Architecture and ownership

```mermaid
flowchart TB
    Feed["Validated game feed"] --> Director["Director and analysis coordinator"]
    Operator["Operator page"] --> Director
    Control["chessctl and Broadcast Control"] --> Director
    Director --> Deep["Native worker .90: deep search"]
    Director --> Local["Native worker .78: one engine and priority queue"]
    Deep --> Journal["Analysis journal and projections"]
    Local --> Journal
    Journal --> Gate["Root validation and delay gate"]
    Gate --> Programme["Shared programme SSE"]
    Programme --> Stream["Existing wide and portrait streamer"]
    Control -. "SSH and service lifecycle" .-> Deep
    Control -. "Local service lifecycle" .-> Local
```

The coordinator lives in the director server. Each native worker is a separate foreground service with its own local journal and exactly one managed Stockfish process in the initial deployment. The `.78` worker serially dispatches priority-queue jobs through that process. The `.90` worker has one exclusive live deep-search slot. A new `.78` job waits for the previous search's stop barrier; two roots never concurrently share a UCI command stream.

Use a standalone Node/TypeScript entry point in the director repository, built separately from the web server/client. Reuse chess.js and shared validation types; implement a tested UCI stream parser and process controller around the native executable. Do not import or launch `Broadcast` in the worker. A proposed package command is `npm run build:analysis-worker`; proposed output is `dist/analysis-worker.mjs`. They are new implementation work.

HTTPS handles commands, status and bounded history reads. Server-Sent Events carries ongoing observations. This fits the existing stack and supports replay cursors without an additional WebSocket library. Both are ordinary TCP/IP over the selected physical link. SSH is exclusively a host-side maintenance transport, not an engine data connection.

| Owner | Responsibilities |
|---|---|
| Director | Selected game, validated history, desired demands/policy, leases, provider preference, delay and publication. |
| Native worker | Resource ceilings, queue dispatch, UCI lifecycle, actual assignment, raw observations, local persistence, transport-independent search continuity. |
| `chess-stream` management | Installation, TLS provisioning, service start/stop, fixed SSH operations, versioned rollout/rollback, operational dashboard. |
| Browser | Displays sanitized state and submits typed operator commands; never owns an engine or a worker credential. |

Use one persisted desired analysis configuration in the director. Installation files describe immutable node identity, allowed endpoints, credentials and hard resource ceilings. They must not become a conflicting second copy of operator preferences. Runtime status reports both desired and effective settings.

## 5. Network and trust design

### 5.1 What is known about these Macs

The supplied `.78` output shows `en1 = 192.168.68.78/22`, `bridge0 = 192.168.100.2/16`, and an active bridge member `en3`. Its ordinary LAN covers `192.168.68.0`–`192.168.71.255`; the bridge currently covers `192.168.0.0/16`. These networks overlap. The more-specific LAN route can still work, but the broad bridge route is unnecessary and can misroute other destinations.

Recommended addresses, subject to checking the other Mac and existing VPN/VM routes:

| Interface | Broadcast Mac | Compute Mac |
|---|---|---|
| Existing LAN | `192.168.68.78`, retain existing LAN mask | `192.168.68.90`, inspect its actual mask |
| Direct bridge | `192.168.100.2/24` | Proposed `192.168.100.3/24` |
| Bridge router and DNS | None | None |

Reserve LAN addresses in DHCP or use the network's established static-address policy. Identify the actual network service names with `networksetup -listnetworkserviceorder`; do not assume that an interface number identifies the same service on both Macs. The active bridge does not establish the peer address, negotiated Thunderbolt generation or measured IP throughput. Apple documents this as IP networking [E1].

Read-only checks from `.78`, after addressing is verified:

```bash
networksetup -listnetworkserviceorder
ifconfig bridge0
route -n get 192.168.100.3
route -n get 192.168.68.90
ping -c 3 192.168.100.3
```

The bridge destination should route through `bridge0`; the LAN destination should use the LAN. Check the reciprocal paths on `.90`. Do not alter the bridge while the only maintenance connection depends on it. Configure through a local console or an independently verified LAN connection. No MTU change or throughput tuning is required for analysis messages.

### 5.2 Application endpoints

Port `8767` is proposed and must be checked for conflicts during setup.

| Client | Worker | Proposed endpoint |
|---|---|---|
| Director on `.78`, native or container | Compute worker, preferred | `https://192.168.100.3:8767` after verification |
| Director on `.78`, native or container | Same compute worker, alternate path | `https://192.168.68.90:8767` |
| Native director/control diagnostics | Local worker | `https://127.0.0.1:8767` |
| Container director | Local worker | Verified `https://host.docker.internal:8767`, or explicit `https://192.168.68.78:8767` listener |

Docker Desktop and Colima document host-service access using `host.docker.internal`, but runtime and listener configuration must be tested [E2, E3]. The deployment doctor must make an authenticated request **from the running director container using the director's credentials**. Host-side success does not prove container reachability. Do not assume the Docker VM can use every host route.

Each worker binds a configured list of explicit addresses. `.90` normally includes loopback, its confirmed bridge IP and its reserved LAN IP. `.78` includes loopback and the specific address needed by its installed runtime. Binding/retry is independent per address: a missing bridge at boot must not prevent the LAN listener or engine from working. Rebind after hotplug without restarting searches. Do not silently substitute wildcard listeners.

### 5.3 Authentication and maintenance boundary

Use TLS with client certificates on **every worker endpoint**, including health, status, history and SSE. Provision a small installation CA and distinct server credentials per worker. Server certificate SANs must cover the actual DNS names/IPs used; validate the chain, hostname/IP and expected worker identity. The two `.90` endpoints must return the same configured `workerId` and approved certificate identity.

Authorize client roles separately:

- A coordinator credential can acquire leases, submit assignments and acknowledge durable ingestion to its configured workers.
- A diagnostic credential can read status and recording information.
- Worker server credentials do not grant coordinator access to another worker.
- Service deployment, executable changes and certificate replacement are performed by host-side management over verified SSH or local installation, never a worker HTTP shell endpoint.

On each worker, map the authenticated certificate principal to an allowlisted coordinator ID, deployment and role. A caller cannot claim authority merely by supplying an approved ID in JSON. Production credentials must not be shared with rehearsal deployments; an unauthorized rehearsal client remains rejected even after a production lease expires. Diagnostic readers cannot acknowledge events or advance retention.

Keep the CA signing key, SSH keys and worker private keys out of Git, the director image, browser state and logs. Mount only the director client key/certificate and trust bundle read-only into the container. Protect local secret files with restrictive ownership/permissions. Have a defined certificate renewal workflow, expiry warnings at 30 and 7 days, and overlap for planned rotations. Revocation/replacement updates the trusted identity registry. An identity or certificate error fails visibly; it must never downgrade to plaintext or disable certificate verification.

The existing trusted-LAN control page must not silently gain unattended deployment or arbitrary remote privileges. Read-only analysis status can follow its existing access policy. New remote maintenance actions require an authenticated reverse proxy/operator session, or remain CLI/local-console-only until that is configured. Retain Host/Origin validation as an additional protection. Limit actions to registered worker IDs and typed operations; browsers cannot supply an SSH destination, binary path or shell command.

### 5.4 Path failover

Maintain one active control session per worker. Try the bridge first at initial connection; on transport failure, try the configured LAN endpoint with bounded timeouts. Authentication failure is not a normal path failure: stop and report it rather than hiding it by trying a less restrictive path.

On reconnection: authenticate, verify worker/journal identity, inspect lease and actual assignment, reconcile against desired state, then replay missing events. If the position, search options and slot already match, reattach without `stop`, `ucinewgame`, hash clear or engine restart. Repeating the desired-assignment request must be idempotent. A healthy LAN connection remains sticky until a safe boundary or explicit route switch; do not flap back whenever Thunderbolt reappears.

Thunderbolt provides a useful direct route but is not required for throughput. The fallback LAN may be Wi-Fi: the provided output does not show an active Ethernet `en0`. Measure application availability and stream behavior, not advertised link speed.

## 6. Resource allocation and the single local priority runner

### 6.1 Starting profiles

These are conservative commissioning values, not measured performance claims. Hash values below are the numbers passed to Stockfish's `Hash` option in MiB.

| Profile | `.90`: exclusive deep process | `.78`: one shared local process |
|---|---|---|
| Initial remote-only shadow commissioning | 14 threads, 16,384 MiB, MultiPV 1 | Native runner off; existing bounded legacy scoring owns the local budget until cutover |
| Remote-only operational profile after cutover | 14 threads, 16,384 MiB, MultiPV 1 | No local engine; use eligible external/deep/cached scores or show pending |
| Broadcast-safe, after rehearsal | 14 threads, 16,384 MiB, MultiPV 1 | 2 threads, 2,048 MiB; MultiPV 2 for alternatives, 1 for scalar/replay jobs |
| Streaming under pressure | Unchanged | Pause the queue; quit its engine if memory must be released |
| Off-air tuning | Benchmark 10/12/14 threads and 16/32 GiB hash | Increase only inside a revised host cap; admit bounded batch work |

An initial `.78` hard ceiling of four engine search threads and 4,096 MiB hash is an installation safety limit, not a reservation of the other CPU cores. The normal starting allocation is smaller. Include **all** native and embedded analysis in the budget. Persist a single local execution owner (`legacy`, `native` or `none`); native ownership forbids every old WASM spawning path. Cluster enablement alone does not transfer ownership during the remote-only shadow trial. Paused hash remains allocated. Total engine RSS can exceed hash, and the VM, renderer, capture, encoding and other applications also use memory.

Start `.90` at 14 threads because it is dedicated, then retain the configuration that wins the actual sustained benchmark; 10 threads does not mean macOS pins them to the ten performance cores. Use a lower scheduling priority for `.78` analysis, but do not describe `nice` or thread counts as a CPU reservation. Keep Threads and Hash stable across ordinary queue switches; change MultiPV only while the engine is idle. No default maximum-load profile runs on `.78` while streaming.

### 6.2 Job identity and demands

The director owns the authoritative set of **demands**. A demand says why a result is needed: live alternatives, visible variation frame, replay frame, candidate preview or background archive. The `.78` worker maintains the actual ready queue and dispatches it locally, avoiding a network round trip for each slice.

Each computation key includes full initial position and move history, engine/profile identity, variant and root restrictions. FEN is a useful index/display field, not the entire key. A hypothetical variation frame carries the accepted root history plus the legal hypothetical prefix and its own context label. Its result cannot become the live root's evaluation merely because it was requested by the live programme.

Coalesce compatible demands into one queue job; priority is the highest active demand, and coverage requirements are combined. A MultiPV result can satisfy a scalar demand for its own root. A scalar result cannot satisfy a request for two alternative lines. Changing a job's required MultiPV can require a new search segment, but should not create an additional engine. Removing one demand does not cancel computation still needed by another view. The root score of a PV is never copied onto all child positions in that PV.

Budget compatibility is part of coalescing. An explicitly budgeted grading/batch job is not merged into an unlimited refinement job or another job with a different cumulative-budget contract. Compatible cached results can be read separately according to their provenance, but cannot be relabelled as a newly completed fixed-budget grading run.

Maintain one demand set for the shared server-owned programme. Opening a second viewer, changing output orientation or refreshing an operator page must not enqueue duplicates. Persist desired demand revisions and useful cached results; heap order and urgency are derived again after restart from the current programme state.

### 6.3 Dynamic priorities

Use priorities that depend on both the presentation state and the result already available. These are categories, not promises of engine depth:

| Priority category | Examples | When it loses urgency |
|---|---|---|
| Visible position missing a usable score | Current variation/replay frame; live root if `.90` and external providers are unavailable | First valid exact result or a bounded quick-service attempt |
| Current live alternatives missing a set | Current raw root needs its first coherent two-line result | First coherent usable set, or its initial service slice expires |
| Foreground refinement | Improve a currently visible shallow score or live alternative set | Quality milestone reached or slice consumed |
| Upcoming presentation | Next frozen variation frames; nearby replay frames | Adequate cached result or scene cancellation |
| Background | Other historical gaps and optional analysis backfill | Finite job budget met, request expires or live work arrives |

The queue stores a quality watermark per compatible profile, total time consumed across slices, last service time, next adequacy milestone and active demands. A result reaching a milestone lowers that job's urgency; it does not erase its cached score. This implements the requested behavior of doing useful initial work on several positions, then returning to deepen them.

Serving code always returns an eligible cached/provisional result or a pending/unavailable state immediately; it never awaits the engine or queue. A matching eligible `.90` or external scalar result can satisfy a live-board scalar demand without redundant local work. The live-alternatives demand still requires its own coherent candidate set.

For automatic live-MultiPV and visible-position work, adequacy demotes a job rather than permanently completing it while a valid demand remains. Advancing its next refinement milestone does not restore the initial urgent-attempt bonus. Explicit finite batch budgets are separate completion conditions.

Depth milestones are **internal scheduling hints**, not required user inputs and not universal quality measures. A configurable initial quick threshold (for example depth 12) and subsequent increments can be tested, but reaching a threshold must never be the sole way to yield. Coherent MultiPV coverage and exact/bounded status matter too. Compare depth watermarks only within compatible settings; record them separately when MultiPV or engine version changes.

### 6.4 Time slices, fairness and preemption

Every dispatched `.78` job has an absolute monotonic wall-clock slice deadline. Start with a roughly 2-second quick slice and 5-second refinement slice, with a measured maximum of 10 seconds when other work is waiting. These are scheduler tuning values, not claims about what depth those times achieve. Stop early on an adequacy milestone if another ready job deserves service. If the job makes no depth progress, its deadline still causes a yield.

Select urgent new-position work first, then use weighted fair service with aging among the remaining admitted jobs. After an urgent job receives a quick attempt, it loses its first-attempt bonus even if it did not reach the depth milestone. Cap its immediate re-dispatch preference; accumulated waiting credit promotes other jobs. Live alternatives are always refinable, so a simple strict-priority infinite loop would starve everything else. Do not implement that loop.

Implement a deterministic fair-service policy: within a category, prefer the least recently served eligible job and charge its actual active service time. Age waiting mandatory work upward within a configured bound, and cap consecutive first-attempt slices when another admitted mandatory job exceeds its configured wait threshold. Keep these weights/thresholds in the versioned scheduling policy and test their service bounds with a simulated clock. Cancelled scene work never gains service merely through aging.

Fairness guarantees eventual service for a finite admitted set during a stable presentation. It cannot guarantee background latency during an unlimited stream of genuinely urgent new moves. Bound the queue (initially 64 jobs), expire obsolete prefetch demands, and defer background work first when full. Track deferred and cancelled work explicitly.

If no other eligible job is waiting and no finite budget is exhausted, extend the current search without sending `stop` just because a slice timer fired. Thus `.78` can deepen its current MultiPV search for a long think when there is nothing else useful to do. If the next queue choice is the same unchanged job, continuing the existing `go` avoids needless restart. A new live root or visible missing-score demand can preempt promptly; ordinary refinements should honor a minimum useful dwell to avoid thrashing. Corrections, invalid demands and operator stop bypass that dwell.

Finite budgets are cumulative across slices, reprioritisation, retries and reconnects. Charge actual monotonic active time from `go` through the stop barrier, including repeated search work, but not time waiting in the queue. Count node contributions once per search using increases in that search's cumulative node total; repeated MultiPV rows do not add duplicate work. Persist consumption and remaining budget. Apply the remaining node/time cap to the next search and stop at exhaustion even when it is the only queued job. Record bounded shutdown overshoot or crash uncertainty; a cap is not silently reset by a new search ID. If consumption cannot be recovered reliably, mark an explicitly budgeted job incomplete rather than granting it a fresh budget.

Track meaningful improvement between visits. Repeated slices that fail to improve a cached result should back off, receive a longer slice within the measured cap when possible, or wait behind unmet needs. Do not continually raise the depth target or consume every slice reconstructing the same earlier search. Expose this state as refinement pending.

Switching jobs always uses the serialized `stop` → `bestmove` barrier in section 9. The job selected for the next search is checked again after stopping, because a newer move may have arrived in the meantime. Queue timers and engine-stop deadlines never block the board release or streamer controls.

### 6.5 What resuming a queued job actually means

For example, job A produces a depth-24 result, job B then uses the engine, and A later returns to the head of the queue. A's saved depth-24 observation remains available. Its new `go` creates a fresh search ID and starts Stockfish's iterative deepening again. Shared hash entries may help; job B may also have replaced some of them. There is no supported UCI command to resume A's old stack at depth 24 [E4–E6].

Show **best stored result: depth 24** separately from **current search segment: depth 17**. Do not silently regress the displayed cached score to a shallower transient result, and do not fabricate monotonic live depth. The selection policy in section 12 governs when a new observation replaces the displayed stored result. Keep every emitted depth/PV change in history even when it is not selected for display.

Pausing a process at operating-system level would stop the only engine from doing job B. Keeping one frozen process per position would violate this design's one-runner resource model. Per-job hash snapshots, serialized search checkpoints and MPI are not part of this implementation. If interrupted `.78` searches lose too much useful work, tune fewer queued jobs and longer slices; `.90` remains the source of uninterrupted deep analysis.

### 6.6 Existing work and end-of-game policy

Replace engine spawning in the WASM fallback and `VariationScores` with demands to this scheduler when local execution ownership transfers to `native`. For a missing replay score, add a demand for the released frame’s full history at the shared programme owner. Preserve the existing immediate archive lookup. Stop admitting legacy searches, drain/reap their engines, persist the ownership transition, then reconcile the same current presentation needs into the native queue. A failed transfer leaves one explicit owner or `none`, never both. During `.90`-only shadow commissioning, `legacy` ownership preserves the original finite implementation. A native-worker failure must not quietly start an unbudgeted replacement WASM process. Any configured emergency fallback must first release the native allocation and transfer ownership inside the same host budget.

An authoritative result stops `.90`'s continuous search and removes the live-alternatives demand on `.78`. The already buffered programme timeline can still release earlier observations. The local runner then prioritises actual recap/replay frames, with optional finite backfill below them. Do not run infinite searches on terminal positions. Selecting a replay frame never redirects `.90` during a live game. A live game without a usable evaluation still advances its board and clocks.

### 6.7 Streaming protection

Version one provides a reliable manual **Remote only** action and fixed conservative limits. Automatic protection is a later acceptance-gated feature requiring structured telemetry from the streamer: writer/backpressure duration, output-clock lag, encode failures, audio continuity, sample age and process identity. Report unsupported metrics as unavailable.

When enabled, use sustained thresholds, recovery hysteresis and a minimum cooldown. First stop admitting background jobs, then reduce/pause the one local runner. Do not change stream quality, restart the streamer or reduce `.90` work in response to `.78` overload. Reconfiguring Threads can restart a search, so do not chase instantaneous CPU readings. If memory is the problem, a warm pause is insufficient; stop/recreate the engine with a smaller hash. Establish thresholds from recorded wide-and-portrait rehearsals rather than a universal FPS cutoff.

## 7. Identity, authority and broadcast time

### 7.1 Separate identities

| Identifier | Meaning and lifetime |
|---|---|
| `workerId` | Stable registered installation identity, independent of IP address. |
| `workerBootId` | New on wrapper start; useful for monotonic telemetry. |
| `journalId` | Durable event-stream generation; changes on intentional reset/restore, not ordinary restart. |
| `eventSeq` | Strictly increasing within a journal; decimal string on the wire. |
| `coordinatorId` / `incarnationId` | Stable director deployment and its current process incarnation. |
| `fence` | Worker-issued ownership generation; persisted before granting control. |
| `selectionEpoch`, `gameIdentity`, `mainlineRevision` | Director's selection and corrected game binding. |
| `positionKey` | Hash of chess variant, canonical initial FEN and complete canonical UCI move history to the root. |
| `authorityRootId` | Existing broadcast journal anchor; may change without changing the chess position. |
| `assignmentRevision` | Monotonic desired-state revision for a worker slot. |
| `demandSetRevision`, `demandId`, `jobId` | Versioned server-owned requests, their subscriptions and coalesced local queue computations. |
| `engineGeneration` | New each time an engine process is spawned. |
| `searchId` | New for every actual `go`; unchanged by transport reconnect. |
| `analysisProfileId` | Engine binary/NNUE/options/search restrictions and budget identity. |

Persist the canonical resulting FEN and verify it by replay. Preserve counters, castling and en-passant semantics; use a versioned canonicalisation shared by coordinator and worker. Support standard chess first and reject unsupported variants explicitly. A FEN reached through a different repetition history is not an interchangeable search root. Store enough initial history to distinguish known full games from an imported FEN with unknown prior play.

### 7.2 Do not restart for clock-only changes

`GameFeed.accept()` currently creates new authority anchors for some clock, metadata and interruption changes as well as moves. A new journal ID alone must not reset a native search. Compare `positionKey`, game/selection binding, mainline validity and engine configuration.

For a clock-only change with the same valid history, rebind the still-running search to the current authority anchor through a recorded coordinator mapping. A repeated identical PGN poll makes no assignment change. For a new move, correction, changed start position, selected game or unsupported history, fence the old publication binding and replace the assignment. Corrections invalidate superseded descendants even where a board diagram happens to match.

### 7.3 Choose one analysis timeline

The initial design uses **the latest committed, validated upstream root** for `.90` deep analysis and the `.78` live-MultiPV demand. This matches the existing external-engine flow in `GameFeed`: analysis is collected before its programme release. When `.78` dispatches that demand, it targets the same root as `.90`; it can also time-share other explicitly labelled jobs for released variation/replay positions. Neither worker follows a browser or independently polls a feed.

All publication continues through the director's delay gate. For a newly ingested observation:

```text
eligibleAt = max(authorityRootEligibleAt, firstCoordinatorReceiptAt + sessionDelay)
```

`firstCoordinatorReceiptAt` is assigned once by the coordinator and committed with the event. Worker UTC timestamps are diagnostic only; leases and elapsed search time use monotonic clocks. A delayed/replayed observation first received after an outage receives a new receipt time at that moment, not a backdated worker timestamp. A duplicate retains its original committed receipt/eligibility.

Keep observations for older roots while they await release. When the raw game advances, stop old computation but do not erase already recorded delayed-root observations. A programme snapshot may use only observations whose exact position binding matches its released root and whose eligibility has passed. Moving to a new raw root must not clear the still-delayed board's valid data prematurely. Moving to a new released root must clear old arrows/lines immediately.

HOLD suppresses programme publication but need not stop background computation. Changing delay follows the existing HOLD/new-session behavior and revalidates eligibility; resuming must not bypass a delay. After a director outage, preserve its existing authority revalidation/buffer-refill rules. Cached analysis and a reachable worker cannot establish that the feed was continuously observed.

The target of less than 500 ms applies to handling a **received and validated** move/root change within the application, not to observing an upstream move on the internet. The current authority poll interval is about 15 seconds; this design does not turn that into a 500 ms feed.

## 8. Worker API and ownership contract

All routes below are **proposed version-one APIs**, require mTLS and return structured errors. Status includes desired and actual state; a process existing is not equivalent to analysis being available.

| Method and route | Purpose |
|---|---|
| `GET /v1/health` | Wrapper liveness, protocol version and identity. |
| `GET /v1/capabilities` | Architecture, engine fingerprint/options, slot capabilities and local ceilings. |
| `GET /v1/status` | Lease, assignments, engines, listeners, recording and recent telemetry. |
| `POST /v1/leases` | Acquire ownership; conflicts with an active different owner. |
| `POST /v1/leases/{leaseId}/renew` | Renew the current owner using its fence and incarnation. |
| `DELETE /v1/leases/{leaseId}` | Release that ownership under a conditional fence. |
| `PUT /v1/slots/{slotId}/assignment` | Atomically set desired run/paused/idle state, position, options and limit. |
| `PUT /v1/slots/local/demands` | Atomically replace the versioned `.78` demand set and scheduling policy; the worker selects its active job. |
| `POST /v1/slots/local/park` | Fenced allocation release after an empty idle demand set and observed child closure. Durably inhibit new demands and release the lease together. |
| `POST /v1/slots/local/arm` | Explicitly reopen local admission under a current boot and fence after the director has secured native ownership. |
| `GET /v1/events?journalId=...&after=...` | Ordered SSE from a durable cursor, then live tail. |
| `GET /v1/history?journalId=...&after=...&limit=...` | Bounded replay pages and available sequence bounds. |
| `POST /v1/acks` | Acknowledge the highest contiguous durably ingested sequence. |

The local worker advertises `allocationBarrier: 1` for park/arm. Both require the current worker boot, lease guard and expected demand-set revision. A lease DELETE alone can retain a paused process and its hash. It is insufficient evidence to transfer the local resource budget back to legacy. An unclean armed worker boot requires orphan reconciliation before it can certify release.

Do not expose separate unversioned set-position/start operations, shell commands, arbitrary engine paths or network destinations. `capabilities` reports discovered UCI options; reject unsupported settings instead of ignoring them. Major protocol mismatch disables the node with an actionable status. Minor additive fields require explicit compatibility rules; unknown mutation fields are rejected.

### 8.1 Example assignment

This is an illustrative request, not a configuration to paste into today's application:

```json
{
  "protocolVersion": 1,
  "commandId": "7e994cdc-33d0-44bd-93ef-c2ccf13ac35c",
  "coordinatorId": "broadcast-mac",
  "incarnationId": "director-boot-uuid",
  "journalId": "worker-journal-uuid",
  "leaseId": "lease-uuid",
  "fence": "12",
  "expectedRevision": "40",
  "desired": {
    "revision": "41",
    "state": "running",
    "role": "deep",
    "gameIdentity": "validated-catalogue-binding-digest",
    "selectionEpoch": 8,
    "mainlineRevision": 1,
    "authorityRootId": 932,
    "position": {
      "variant": "standard",
      "startFen": "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
      "movesUci": ["e2e4", "e7e5"],
      "fen": "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
      "positionKey": "computed-from-the-canonical-history"
    },
    "analysisProfileId": "approved-native-stockfish-profile",
    "options": {"threads": 14, "hashMiB": 16384, "multiPv": 1},
    "limit": {"kind": "infinite"}
  }
}
```

A real client computes the digests; the worker independently validates them. A finite limit is a separate type such as `{kind: "budget", maxNodes: "1000000", maxTimeMs: 60000}` or the existing depth/time pair. Unlimited is not represented by zero, a huge depth, or a timeout disabled in only one layer.

For `.78`, the coordinator uses `PUT /v1/slots/local/demands` with the same command/lease/fence envelope, `expectedDemandSetRevision`, a replacement `demandSetRevision`, desired computation state (`running`, `paused` or `idle`), approved node resource/profile revision, scheduling policy, and up to 64 validated demands. Each demand has an ID, position/history, purpose, required MultiPV, priority category, adequacy policy, optional finite cumulative budget and scene/mainline binding. Replacement removes omitted demands atomically. Thread/hash settings belong to the node profile rather than being freely supplied per demand. The local scheduler produces its own dispatch IDs/search IDs under that accepted demand revision and enforces the cumulative accounting in section 6.4. Queue work remains subject to lease expiry/grace and scene validity.

Pause/resume and approved resource changes use this same queue-state envelope while retaining the demand set; they do not switch to direct-assignment mode or erase queued work. `paused` stops computation but retains its engine when permitted; `idle` stops and releases the engine, retaining durable demands/results for later reconciliation. Direct assignment and queue mode are mutually exclusive on the local slot. Every effective search receives an immutable `analysisProfileId`; supplied options must match that profile, and a changed search configuration creates a new profile rather than mutating prior provenance.

### 8.2 Idempotency and fencing

Persist a command ID and request hash with its accepted desired-state change. The same ID and same body returns the same acknowledgement; the same ID with another body is a conflict. Apply compare-and-swap on `expectedRevision` or the demand-set equivalent. Reject a lower or stale revision and any wrong lease, incarnation, journal generation or fencing token. A delayed stop command for revision 40 cannot stop revision 41. Priority-only demand updates do not restart an unchanged active search.

An unchanged search can therefore outlive its originating demand-set revision. Keep that origin immutable in events and record its attachment to surviving current demands. Eligibility depends on the valid current demand/binding and exact position/profile, not equality between an event's originating revision and the newest demand-set revision. Removed or corrected demands cannot regain authority through this mapping.

An acknowledgement reports durable desired-state acceptance, not that Stockfish has already switched. Report actual state separately (`stopping`, `initialising`, `searching`, `paused`, `failed`). Repeating a request whose desired position/options already match must not issue another `go`.

Initial timings, configurable and measured during commissioning:

| Setting | Starting value | Meaning |
|---|---|---|
| Worker heartbeat | 2 seconds | Wrapper/recording status, independent of depth output. |
| Lease renewal | Every 5 seconds | By the sole coordinator process. |
| Lease TTL | 15 seconds | Based on worker monotonic time. |
| Disconnected computation grace | 120 seconds after expiry | Keep the last search and journal running; label it unconfirmed. |
| Ordinary API deadline | 5 seconds | Shorter connection timeout; no unbounded blocking of controls. |
| Reconnect backoff | 1–15 seconds with jitter | Prefer a healthy path; bounded retries. |

Another owner can acquire a lease after expiry, receiving a higher fence. The old owner cannot renew or mutate afterward. A new director incarnation normally waits for the old lease to expire, then acquires and adopts a matching running search during the grace period. This avoids ambiguous takeover by two live director instances. A shared coordinator database has an exclusive deployment lock; separate rehearsal deployments use distinct identities and cannot claim production workers by accident.

On wrapper startup, invalidate any previous lease and durably advance the fence before accepting mutations. Report a new `workerBootId` and require fresh acquisition/reconciliation; never reuse a persisted monotonic deadline across a process/OS clock origin. An old credential principal still needs current authorization, and old lease renewals/commands remain fenced after reboot.

Reacquisition records an ownership transition. If the assignment still matches exactly, the engine/search identity remains unchanged. Earlier events keep their original fence for audit; the coordinator may ingest them as history, but publication requires a current validated binding. After grace expires, stop computation and retain warm hash if allowed by the memory policy. During disconnected grace, `.90` can deepen its last root; `.78` freezes admission and does not start new speculative/scene jobs from an unconfirmed queue, though its active search may continue within the grace policy. A worker service restart does not autonomously resume a saved game: it awaits a valid lease and current assignment.

### 8.3 Input bounds and errors

Set bounded JSON bodies (initially 256 KiB), move counts (4,096 plies), PV lengths (256 plies), history pages (1,000 events and 2 MiB), and SSE subscriber/queue limits. Reject invalid UCI moves, newlines in identifiers, unapproved options, non-integer resource counts and aggregate resource excess. Serialize 64-bit sequence/node counters as decimal strings across JSON; validate limits before constructing UCI commands. Return specific errors such as `STALE_FENCE`, `REVISION_CONFLICT`, `UNSUPPORTED_PROFILE`, `RESOURCE_LIMIT`, `HISTORY_GAP` and `RECORDING_FAILED`.

## 9. Native engine lifecycle

One actor owns each child process and all of its stdin/stdout. Readers continuously drain output; neither a database commit nor a slow SSE client runs in the pipe-reading path. Each process has its own `engineGeneration`, and exactly one active `searchId`.

### 9.1 Initialisation

Spawn the approved executable directly with an argument array. Send `uci`, await `uciok`, discover options, apply approved Threads before Hash and other supported settings, then await `readyok`. Confirm full-strength configuration and optional WDL output using the discovered options. Start a game context and send the complete `position ... moves ...` history followed by `go infinite`. No periodic depth/time limit belongs in a continuous assignment. UCI details are documented in [E4, E5].

Initial deadlines: 10 seconds for `uciok`; up to 90 seconds for resource-heavy initialisation/readiness; 5 seconds to stop an active search, then a 2-second terminate grace before killing only the owned child. These are measured setup values, not CPU performance targets. Failures create a new engine generation with bounded retry/backoff, and report cold-state recovery.

### 9.2 Replacing a search

On a genuine position change, or a `.78` queue switch:

1. On an authority/root change, the director immediately invalidates the superseded live binding. On an ordinary local A→B queue switch, preserve A's eligible cached programme results and mark its search inactive. Neither action waits for the worker to stop.
2. The actor sends `stop` and continues recording output as belonging to the old search.
3. Wait for that search's `bestmove`. `readyok` is not a stop barrier.
4. Coalesce any newer pending assignments to the latest valid revision.
5. Apply changed options while idle and wait for readiness where necessary.
6. Send the new full history, allocate a new search ID, and send `go infinite` (or the requested finite budget). The `.78` scheduler owns its slice deadline.

If stopping times out, terminate/reap the exact child and detach its output generation before starting another. Old output must never be parsed into a new search. Do not clear hash or send `ucinewgame` for an ordinary next move or a `.78` queue switch among positions in the same game. Use a new-game/reset policy when the game, engine profile or variant changes. Keeping hash preserves useful information, not an exactly resumable search stack [E4, E5].

A reconnect with unchanged assignment uses none of these replacement steps. A clock-only authority update also leaves the search intact. A feed interruption retains the last verified position as unconfirmed and uses a bounded policy; it cannot make stale observations eligible for a newly corrected line.

### 9.3 Pause, stop and completion

| Action | Engine and memory consequence |
|---|---|
| Pause computation | `stop` and drain; process/hash may stay allocated. |
| Resume | New search on the latest valid assignment; warm hash may help. |
| Release memory | Stop and quit the relevant process; hash is lost. |
| Stop worker service | Drain, terminate all owned children, close journal and disable service restart until enabled. |
| Restart worker | Retain durable history, lose engine memory; reconcile before searching. |
| Clear hash | Explicit maintenance operation, never a reconnect side effect. |

Infinite mode means no requested time/depth/node budget. It does not guarantee an update every second or an unlimited sequence of increasing depths. Terminal positions and internal search ceilings need an explicit status; do not continually restart a healthy engine because its depth has stopped rising. A `score mate N` forecast can describe a still-playable position and does not itself terminate the assignment. Only an authoritative game result or a verified terminal root invokes the end-of-game/terminal-position policy. A no-legal-move result has no invented PV [E5, E6].

## 10. Observations, scores and MultiPV

### 10.1 Immutable event model

Persist the ordered raw UCI output with normalized fields when present. An `info` message need not include depth, score or PV. The parser accepts legal partial updates, bounds, repeated depth values and unknown informational fields. Store `bestmove` and search lifecycle events separately. Do not replace a recorded row merely because another row has the same depth.

A normalized event includes the worker/journal/sequence, engine/search identities, assignment/config revision, position key and game binding; engine monotonic elapsed time; diagnostic UTC time; and optional `depth`, `seldepth`, rank, score, WDL, nodes, NPS, `hashfull`, tablebase hits and UCI PV. The coordinator adds its first-receipt and eligibility times. Raw parsing errors are visible diagnostics and cannot produce a confident published score.

Keep original units: time in milliseconds; `hashfull` in permille; nodes/NPS as integers; centipawns and mate scores as distinct types. Hash occupancy is not total RAM utilization. Record the engine binary hash, engine version/revision, NNUE hashes or embedded-network identity, build/architecture, options, Syzygy configuration and profile. A Stockfish node count is not comparable to LCZero visits, and aggregate node rate is not the speed of one combined search.

### 10.2 Score normalization

UCI scores are relative to the root side to move. Persist both the raw perspective and a White-oriented normalized value. For a Black-to-move root, negate centipawns/mate, exchange lower and upper bounds, and swap WDL wins/losses. `lowerbound -30` from Black becomes `upperbound +30` for White. Canonical mate data remains separate from centipawns; mate zero requires the side-to-move/terminal context. Tablebase outcomes remain a separate semantic type.

An unbounded score is an exact score **within that search's reported result**, not proof of game-theoretic truth. A deeper bounded result must not overwrite an exact displayed score without carrying its bound. WDL is engine-model output, not a calibrated forecast of these two human players. Validate every PV by replay from its bound root before using it for animation, arrows or labels [E4–E6].

### 10.3 Conservative MultiPV sets

MultiPV rank is not a stable move identity. Track candidates by their first legal UCI move within a search; ranks can swap. Ordinary UCI does not provide a universal transaction boundary saying an iteration completed. Stockfish can emit whole PV output batches during an iteration, including rows at different depths [E6].

The version-tested parser may derive an **observed coherent set** when it sees a fresh rank-one output followed in order by ranks two through `min(configuredMultiPv, legalMoveCount)`, all from the same search/config/root, at a common depth, with distinct legal first moves. A repeated rank one abandons an incomplete pending set. Telemetry-only lines may occur between rows. Bounded rows remain recorded but do not enter an exact-score comparison set. If the emission pattern is not validated for the pinned engine version, retain independent per-line observations and set coherence to unknown.

Name the state `coherentObservedSet`, with `iterationCompletion: "unknown"`; do not call it a completed iteration. Show per-line depth while the next set is incomplete. Store `maxReportedDepth`, `deepestExactSample` and the latest coherent set as different derived views. There may be fewer legal moves than the configured rank count.

### 10.4 Combining presentation, not evidence

The deep engine supplies the preferred main evaluation/PV; the MultiPV engine supplies a separate alternatives set when policy permits. Their scores may differ. Keep their source, search ID and depth attached; never inject the deep score into a MultiPV sibling row or manufacture a gap by comparing different runs. If the deep best move is absent from the two alternatives, show that disagreement honestly.

Preserve the existing only-move ticker's complete-coverage and cross-provider conditions. MultiPV 2 does not meet them when there are more than two legal moves. Restricted `searchmoves` work also cannot demonstrate that every unsearched move is worse. A future weaker label such as a gap between reported alternatives requires a separate product decision; it is not an implicit relaxation of the current ticker.

## 11. Recording, persistence and recovery

### 11.1 Storage boundaries

Each worker keeps its own journal on its local SSD. The director keeps a separate `analysis.sqlite` for ingested events and derived search history. The existing broadcast database remains the owner of selection, delay and published programme projections. Never put a live SQLite/WAL database on an SMB/NFS share between Macs or let the remote worker write the director's database. Synchronise events through the API [E7].

Use a dedicated writer thread/process for the analysis databases. A writer may batch for a short interval (initially at most 100 ms or 128 events) and use WAL with `synchronous=FULL` for committed-event durability. Checkpoint and retention work runs outside the programme tick. The pipe reader feeds a bounded queue; it does not wait for each disk write or subscriber.

Only durably committed worker events are exposed as replayable/recorded. An event still in memory is not claimed to be permanent. A crash or power loss can lose the current uncommitted batch; recovery marks an unfinished search as interrupted. No design can promise to record every byte through arbitrary power or storage failure.

### 11.2 Suggested logical schema

Names are implementation proposals. Store versioned payloads and indexed identity columns; do not flatten away score semantics.

| Table | Key and purpose |
|---|---|
| `analysis_nodes` | Worker ID, approved identity, capabilities and last connection state. |
| `analysis_profiles` | Engine/NNUE/options/budget fingerprint, immutable once used. |
| `analysis_positions` | Exact-history key, canonical history and FEN, context completeness. |
| `analysis_jobs` / `analysis_demands` | Coalesced computations and current/versioned reasons for requesting them. |
| `analysis_searches` | Search ID, engine generation, job/assignment, start/end reason and per-segment work. |
| `analysis_events` | Unique `(worker_id, journal_id, event_seq)`, raw and normalized event, first receipt and completeness. |
| `analysis_ingest_cursors` | Last contiguous committed sequence per worker journal. |
| `analysis_results` | Derived result references by history/profile/purpose; references events rather than inventing scores. |
| `analysis_projection_outbox` | Idempotent, delay-bound projection requests for the broadcaster. |
| Worker-local lease/command tables | Persistent fences, idempotent request hashes, desired state and event sequence allocation. |

Keep explicit schema versions and forward migrations. Add useful indexes for `(position_key, profile_id, search_id, event_seq)` and `(search_id, depth, multipv_rank)`. Bound read pages and chart ranges. Wide JSON/raw data must not be repeatedly scanned by the synchronous broadcast loop.

### 11.3 Delivery guarantees and replay

Transport delivery is **at least once**. Database insertion is idempotent. At the director, insert events and advance the contiguous cursor in the same analysis-database transaction, then acknowledge. A crash after commit and before acknowledgement produces harmless duplicates on replay. Never advance over a missing sequence without recording a gap.

Before replay, query the worker's journal ID and available sequence bounds. A normal restart continues the same durable sequence. A reset or supported backup restoration creates a new journal ID; it must not reuse old event identities. If a restored database presents a sequence below an already acknowledged cursor with the same ID, stop reconciliation and require an explicit journal-generation repair. An old journal can be imported as an archive, not silently attached as the current stream.

For a worker-only rollback below the committed receiver cursor, the repair starts a separate, cold journal. The director authorizes provenance against its exact saved cursor and matches the authenticated replacement’s first event before accepting the generation. A repair retains the old cursor and history and records the discontinuity. The repaired local journal refuses finite work until there is an explicit way to reconcile cumulative charges across the missing interval. See [generation repair maintenance](ANALYSIS_JOURNAL_MAINTENANCE.md#repair-a-worker-restored-behind-its-acknowledged-cursor).

SSE includes the journal generation and event sequence in its cursor. Reconnects resume from the **committed** receiver cursor. Deduplicate across bridge/LAN transitions. The worker must not retire unacknowledged records simply because a subscriber read them.

Make replay-to-live delivery gap-free: continuously tail committed journal rows after the last delivered cursor, using commit notifications only to wake the reader. Do not finish a history query and then independently attach a live callback that can miss an intervening commit. A slow client reconnects from its committed cursor rather than requiring an unbounded in-memory buffer.

Acknowledgements are retention authority. Accept them only from the authorized current coordinator principal with its lease/fence and journal ID; diagnostic clients cannot send them. An ACK is monotonic and cannot exceed the worker's committed high-water sequence. The coordinator sends only its highest contiguous durable-ingest cursor. Reject stale-owner or wrong-generation ACKs before they can make data eligible for retirement.

Replaying an old event does not make it a new live result. Old-game/old-root events can enrich search history after validation; only currently eligible exact-root projections reach programme output. A retained result should be marked cached when its worker is disconnected, paused or searching another queued job.

### 11.4 Crossing the two director databases

Do not assume a transaction spans `analysis.sqlite` and the broadcast database. Use a transactional outbox in the analysis database. In the broadcast database, add a projection-deduplication key (for example a table mapping `projectionId` to the feed event) and commit that key with the feed event in one transaction. Then acknowledge the outbox item. A crash between these stages retries safely.

Projection IDs include source event/set identity and the publication binding. They must distinguish a legitimate rebind under a new authority anchor from a duplicate delivery. Validation happens again at projection time. A projection rejected as superseded is recorded as rejected, not retried forever.

Preserve all meaningful score/PV changes in history, while coalescing ordinary programme projections to roughly two updates per second per source. Root changes and invalidations bypass that display throttle. A slow browser is disconnected/resnapshotted using the existing SSE behavior; it cannot backpressure engine output. Operator charts can downsample from recorded data without deleting it.

If the archive is restored behind a surviving broadcast receipt and its envelope is absent, startup fails closed. Off-air repair may recover the exact envelope from a consistent paired backup, with an explicit incident and approved export digest. Both the backup receipt and the surviving current receipt must agree with the envelope and disposition. This inserts only missing ledger evidence. The startup sweep still owns replay and normal programme eligibility. See [paired evidence repair](ANALYSIS_JOURNAL_MAINTENANCE.md#repair-missing-projection-evidence-from-a-paired-backup).

### 11.5 Retention, saturation and truthful recording status

Separate three retention classes:

- Full raw UCI/telemetry: a configurable rolling window, initially 30 days centrally; acknowledged worker spool may be retired after seven days.
- Meaningful score/PV/lifecycle observations and depth milestones: retain by default until explicitly archived/deleted; these are the requested search history.
- Selected position summaries and provenance: retain with the game record, including gaps and superseded-run identity.

Set disk quotas, free-space alarms and a bounded ingestion queue. Example starting quotas are 8 GiB of unacknowledged spool per worker and a 20 GiB central analysis budget, to be tuned from measurements. Alert well before exhaustion. At the high-water mark, stop admitting background work and request a controlled engine stop before the writer overflows. Keep draining final output. If loss still occurs, report a recording gap and stop claiming complete history. If disk failure prevents even a gap record, expose the failure immediately and mark the previously open search incomplete on recovery.

Do not silently evict unacknowledged events or old meaningful history merely to keep an unlimited search running. An operator can export/archive data and raise a quota. Use SQLite's consistent backup facilities or a fully stopped database copy; copying only the main file of an active WAL database is insufficient [E7, E8].

Storage must be measured. For illustration only, 8 events/second at 1.5 KiB/event over six hours is about 253 MiB before indexes, per worker. Actual rates vary substantially. The earlier assumption of one snapshot per depth is not an upper bound.

## 12. Result selection, provider routing and statistics

### 12.1 Cached result versus current search

Maintain separate views for latest event, current search progress, latest coherent candidate set and preferred cached result. A queued job can expose a cached deeper result while a new segment is at a lower reported depth. Its status must make this distinction visible to operators.

Select within a compatible history/profile group first. Prefer legal, unbounded observations over bounded/transient ones; compare coherent MultiPV sets as sets rather than mixing their best rows. Within the same supported profile, greater observed depth is a useful display heuristic, not a universal strength ranking. At equal comparable depth, use the more recent valid observation. A new shallower result that conflicts sharply with a cached result should mark disagreement/provisional state rather than rewriting history or forcing the cache to look current.

Handle independently verified terminal/tablebase results using their own semantics. Engine/profile changes create separate groups. Do not compare depth 30 from one engine/build/MultiPV configuration to depth 30 from another as a proof of equivalence. Record why the selector chose an observation.

### 12.2 First-class provenance

Introduce stable IDs such as `sesse`, `lichess-cloud`, `local-deep`, `local-queue`, `embedded-wasm` and `leela`. A provider record includes its actual engine/profile, position/history binding, search or source revision, freshness, score bounds and candidate provenance. The existing `sesse` presentation slot may be supported through a compatibility adapter during migration, but canonical storage must not relabel local results as Sesse.

Audit all source-specific queries and serializers in `store.ts`, `game-feed.ts`, `recap.ts`, `history.ts`, `move-quality.ts`, `only-move.ts` and client engine labels. A fallback field on `LiveAnalysis` alone is insufficient. Introduce an explicit schema/data-contract version and tests that old saved games retain their meaning.

Publication policies:

| Policy | Behavior |
|---|---|
| Shadow | Cluster live deep/MultiPV results remain diagnostic; existing on-air provider routing is unchanged. Local auxiliary scoring ownership is a separate rehearsed cutover. |
| Existing providers first | Matching Sesse, then eligible Lichess cloud, then local deep, then a matching cached/local-queue result. |
| Local first | Matching local deep, then matching local-queue result, then existing external fallbacks. |
| Local only | Use eligible local results; show pending/unavailable when absent. |

An embedded emergency fallback is a separate opt-in budgeted mode and cannot silently run beside the native local process. Leela remains an independent provider and can retain the current board-evaluation fallback behavior where its semantics are supported. Maia remains a prediction source. This design does not invent unavailable external analyses or modify Maia/Leela model interpretation.

A live provider change requires an exact matching released root and actual source labels. Network status alone does not invalidate a still-useful cached score, but cached is not live. Apply a small configurable stability interval to preference upgrades on an unchanged root, with immediate rejection for identity/legality failure, to prevent source flicker. Provider preference changes do not clear engine hash or restart searches.

### 12.3 Accuracy and historical analysis

Keep exploratory live search history separate from a comparable grading dataset. Variable time spent thinking, queue slices and interrupted searches create unequal budgets. They must not silently replace published Lichess game summaries or be combined with Sesse/Leela values into an apparently uniform accuracy metric.

A local grading profile pins engine/network, options, history handling, scoring formula and a finite node/time policy. A position that hits a time safety cap before its node target is labelled incomplete. Fixed nodes improve budget consistency but do not make multithreaded search deterministic. Preserve per-position coverage and compute grades only where the required adjacent/played-move evidence exists. Missing coverage remains missing; cached root scores do not supply every position along a PV.

Existing published recap analysis remains preferred according to its current explicit rules until a separate product change adopts local grading. New local accuracy output must state its source/profile and coverage. This implementation may record everything needed for later grading without changing current on-air percentages.

## 13. Configuration contract

Add a versioned desired configuration in the director database; a committed example is documentation, not a secret-bearing live installation file. Keep the existing finite `{depth, seconds}` settings for explicitly budgeted batch/backfill or legacy work rather than making `0` mean infinite. Do not apply that pair as a hidden permanent stop limit to every automatic demand. The operator chooses automatic live scheduling and resource profiles without entering a time or depth for every position.

Illustrative proposed director configuration:

```json
{
  "schemaVersion": 1,
  "enabled": false,
  "publicationPolicy": "shadow",
  "localExecutionOwner": "legacy",
  "recordHistory": true,
  "workers": [
    {
      "id": "compute-m4",
      "role": "deep",
      "endpoints": [
        "https://192.168.100.3:8767",
        "https://192.168.68.90:8767"
      ],
      "tlsIdentity": "compute-m4",
      "threads": 14,
      "hashMiB": 16384,
      "multiPv": 1,
      "limit": {"kind": "infinite"}
    },
    {
      "id": "broadcast-m4",
      "role": "priority-queue",
      "enabled": false,
      "endpoints": ["https://host.docker.internal:8767"],
      "tlsIdentity": "broadcast-m4",
      "threads": 2,
      "hashMiB": 2048,
      "liveMultiPv": 2,
      "scheduler": {
        "maxJobs": 64,
        "quickSliceMs": 2000,
        "refineSliceMs": 5000,
        "maxContendedSliceMs": 10000,
        "backgroundEnabledDuringLive": false
      }
    }
  ],
  "lease": {"renewMs": 5000, "ttlMs": 15000, "orphanGraceMs": 120000},
  "afterGame": {"deep": "idle", "local": "replay-priority", "backfillEnabled": false}
}
```

The bridge peer and local container hostname are provisional deployment values. Setup replaces/validates them. TLS credentials are referenced through deployment secret paths, never embedded in this JSON or returned to the browser. Node-local hard ceilings cannot be exceeded by changing this desired configuration.

The example preserves legacy local ownership for the remote-only shadow trial. Enabling native local execution requires the drain-and-transfer operation in section 6.6; an inconsistent combination of owner and enabled worker is rejected. Operational remote-only mode after cutover uses owner `none` and must not silently reactivate legacy searches.

Configuration changes are revisioned and transactional. Apply resource/engine-affecting changes at the serialized idle boundary and report pending versus applied state. On failure retain the previous working configuration or leave the worker paused with an error; do not show settings as applied when only saved. Client-visible profile choices should emphasize their practical effect: remote-only, broadcast-safe, off-air tuning and paused. A host cap/engine release change is maintenance, not a hidden consequence of a slider.

## 14. Operator, CLI and Broadcast Control

### 14.1 `/operator`: chess policy and live state

The director's operator page owns publication preference, enable/shadow state, local scheduling policy, selected resource profile and history controls. Provide an immediate remote-only action. Changing a profile explains whether the local search will stop and whether memory will be released.

For each worker show actual role, connection path, identity/version, desired/effective allocation, current position/job and its purpose, search-segment depth, cached best depth, coherent MultiPV depth, elapsed time, NPS and recording status. For `.78`, show a concise queue: current job, why it is urgent, waiting jobs, last service, stored result and next adequacy goal. A queue resume is not labelled “continue from depth X.”

Distinguish worker liveness, engine process state, latest UCI emission, node progress, last result for the requested position, and ingestion lag. A long depth iteration is normal; do not infer a crash solely from no new depth. The UI can say “cached; runner analysing next replay frame” or “worker disconnected; last same-position result retained.”

Programme output continues through the existing shared SSE. Do not add operational panels, IPs or implementation terminology to the audience layout. Both orientations, arrows, comparison cards and variation animation consume the same eligible server projection.

### 14.2 `chessctl`: one management implementation

Add a shared `analysis_control.py` module in `chess-stream`; CLI and web actions use it rather than maintaining two implementations. Proposed commands:

| Command | Scope |
|---|---|
| `./chessctl analysis setup` | Guided inventory, pairing, verified network endpoint and service installation; displays choices before changing host configuration. |
| `./chessctl analysis doctor` | Read-only checks from host and actual director runtime; sanitized actionable report. |
| `./chessctl analysis status` | Cached/coordinator and per-worker status, including queue and recording. |
| `./chessctl analysis start [deep|local|all]` | Enable/start configured worker services; jobs still require coordinator ownership. |
| `./chessctl analysis pause [deep|local|all]` | Persist computation-paused state; retain hash unless requested otherwise. |
| `./chessctl analysis resume [deep|local|all]` | Reconcile and resume current valid jobs. |
| `./chessctl analysis stop [deep|local|all]` | Stop service/children and release memory; stop remains effective. |
| `./chessctl analysis restart [deep|local]` | Explicit cold restart of that worker only. |
| `./chessctl analysis profile remote-only` | Stop local computation and release its engine memory without touching streaming. |
| `./chessctl analysis queue` | Current `.78` queue/demands and cached-result status. |
| `./chessctl analysis logs [deep|local]` | Local/remote sanitized worker logs. |
| `./chessctl analysis update [deep|local]` | Install a staged worker release, not an uncontrolled engine upgrade. |
| `./chessctl analysis engine-upgrade [deep|local]` | Explicit pinned engine/network change with new analysis profile. |
| `./chessctl analysis rollback [deep|local]` | Restore previous compatible worker release. |
| `./chessctl analysis benchmark [deep|local]` | Off-air measured workload; guarded against active broadcast use. |
| `./chessctl analysis history export` | Consistent event/history export with provenance and gap metadata. |

No listed new command should be presented to the user as already available before implementation. Setup must discover the remote username, directories, runtime and binaries; do not assume the `.90` login is also `lalitsharma` merely because `.78` is.

Keep analysis mutations bounded and independently lockable so an offline remote Mac cannot hold the existing global service lock indefinitely. Status reads do not launch SSH every dashboard polling cycle. Use concurrent bounded probes and return per-node outcomes. An explicit local pause/stop must still work when the director is down; persist a node-local inhibit that wins over cached desired run state until intentionally cleared through reconciliation.

Keep existing `start/stop/restart/update all` meanings compatible in the first release. Show analysis in status, but use explicit analysis commands or an opt-in `--include-analysis` for aggregation. Do not make an ordinary existing `update all` silently deploy remote code. In particular, no analysis-only command may call `reload_streamer()`, recreate the director container, kill capture helpers or restart RTMP publishing.

### 14.3 Broadcast Control web page

Add an Analysis section with the same state/operations and typed action validation as the CLI. Worker status and queue are read-only snapshots. Maintenance uses fixed registered IDs; reject unknown fields and arbitrary paths/hosts. Return asynchronous job IDs, per-node progress and sanitized errors. Preserve existing private-log filtering.

The current single-running-web-job design needs a bounded analysis job path that cannot prevent an emergency stream stop. Separate analysis maintenance from essential streaming controls and preserve correct serialization for operations targeting the same service. Tests must cover concurrency, not just happy-path buttons.

Remote deployment/engine-upgrade/certificate actions appear only behind the operator authentication described in section 5. Local analysis pause and stream safety controls should remain quickly accessible through the appropriate trusted operator path. At mobile width, labels distinguish “pause computation” from “stop service / release memory.”

## 15. Native installation and maintenance

### 15.1 Runtime and service mode

Install a tested native ARM64 Stockfish binary and compatible Node runtime on each Mac. Keep worker builds and engine binaries pinned by version and digest. Development may use Homebrew to obtain a binary, but deployment must not silently track a mutable symlink after an unrelated package update. Record the resolved binary and embedded/external NNUE identity in the profile.

Use launchd for the new worker service, running its foreground wrapper with absolute executable/config/log paths and an exclusive installation lock. Do not double-daemonize. The wrapper owns exactly one child engine in each initial node profile and cleans it up on termination. A startup adoption/orphan check prevents a second engine from being spawned if an old owned process survived abnormally; use process identity, not an unverified reused PID.

Offer a user LaunchAgent for initial logged-in commissioning. For `.90` unattended operation across logout, explicitly install a LaunchDaemon configured to run as an unprivileged account. This requires one-time local administrative installation and readable absolute paths; the service itself is not root. LaunchAgent alone does not provide pre-login operation. FileVault and OS startup requirements can still require a local unlock after reboot. The `.78` streamer retains its existing GUI/login and capture-permission requirements [E9].

Persist enable/paused/inhibited state. `KeepAlive` must not undo an operator stop: stop disables/boots out the appropriate service job, while start deliberately enables it. A crash may restart the wrapper, but it waits for a valid current lease before resuming work. Use bounded crash-loop backoff.

Hold an idle-sleep assertion only while computation needs it, and release it when idle/stopped. Headless analysis need not keep a display awake. An assertion does not guarantee survival through forced sleep or power failure; handle wake as a reconnect/reconciliation event. Do not alter general Mac sleep/network settings silently.

### 15.2 SSH maintenance

Host-side management invokes fixed operations with validated argument arrays. Use SSH keys and strict host-key verification, bounded connection/command timeouts and no interactive credential prompt from a dashboard job. Verify both addresses identify the same remote Mac; a configured host-key alias can support that identity. Never auto-ignore a host-key mismatch or copy private keys to `.90` [E10].

The browser cannot select an arbitrary Git repository/ref to execute. Maintain an approved release manifest with worker protocol compatibility, runtime requirement, artifact hash and engine profile compatibility. The operator may choose a known release from that inventory. Installation records its resolved paths and service label so stop/rollback targets only this application.

### 15.3 Staged update and rollback

1. Stage an immutable versioned release directory; do not edit files being used by the running worker. Prefer verified prebuilt artifacts on `.78`; perform builds off air or under a separately measured resource limit so staging itself cannot saturate the broadcasting Mac.
2. Verify artifact digest, native architecture, dependencies and protocol/schema compatibility. Avoid running a saturation benchmark on air.
3. Record the old release/configuration and take a consistent journal backup if a migration requires one.
4. Drain the selected worker, persist final events and stop its owned engine.
5. Atomically switch the service's current-release reference and restart only that worker.
6. Authenticate, check capabilities/recording and reconcile the latest assignment/demands.
7. Roll back on failure to the previous compatible release and explicit migration recovery path.

Do not roll a new writer against a database schema an older rollback binary cannot read. Prefer additive migrations and an explicit minimum reader version; otherwise require an export/restore procedure with a new journal generation. Stage nodes separately so a failed local update does not also remove the remote result. A worker update can lose search/hash; the dashboard must say so. Updating the wrapper and upgrading Stockfish are distinct actions.

## 16. Failure behavior

| Event | Required response |
|---|---|
| Thunderbolt unplugged | Authenticate over LAN, resume cursor, reattach same matching search; no automatic hash clear. |
| Bridge missing at boot | Start available loopback/LAN listeners; retry bridge bind independently. |
| `.90` unavailable | Board and streamer continue; use eligible configured fallbacks or pending state; no uncontrolled `.78` load spike. |
| `.78` queue busy | Return cached/pending results immediately; admit latest visible work and preempt within scheduler rules. |
| Director restart | Workers continue current search during bounded grace; new director validates authority and reacquires/reconciles. |
| Rehearsal/second director claims worker | Reject unauthorized certificate/deployment mappings even after lease expiry; a second authorized incarnation also respects active ownership. |
| Rapid moves while stopping | Fence old publication immediately, drain old output, start only newest valid queued root. |
| Clock-only feed update | Rebind authority anchor; keep native search/search ID. |
| PGN correction/takeback | Invalidate affected demands/results for publication; retain superseded history for audit. |
| Queue revisits a position | New search segment with actual depth, old result stays explicitly cached; no fabricated exact-depth continuation. |
| Engine exits or stop hangs | Reap only owned process; record interruption; bounded cold restart for current valid work. |
| Wrapper heartbeat healthy, depth unchanged | Show last progress; do not restart solely because a difficult iteration is slow. |
| Journal backlog/disk full | Stop admitting background work, controlled computation stop, visible incomplete-recording status. |
| History cursor no longer available | Report explicit gap, resnapshot actual state and preserve gap metadata; no silent continuity claim. |
| Wrong TLS/SSH identity | Fail closed with actionable diagnostic; never bypass verification. |
| Local streaming load excessive | Pause/release local engine; remote deep search and video service remain running. |
| Intentional pause followed by reboot | Paused/inhibited state persists; no surprise CPU saturation. |
| Authoritative game end | Stop deep/live-alternatives demand; local queue serves recap/replay; opt-in bounded backfill only. |

Freshness fields must distinguish transport disconnect, lease expiry, computation paused, computation on another job, no current-result yet, and recording failure. These states have different operational remedies.

## 17. Delivery stages and commissioning

### 17.1 Implementation sequence

| Stage | Repository and deliverable | Completion gate |
|---|---|---|
| A | Director: shared identity/profile/schema contracts and native worker entry point | Fake-engine transcripts validate startup, stream parsing and stop races. |
| B | Director: one-engine local demand queue; replace native-enabled WASM/variation/replay spawning | Deterministic queue tests, cached/current-depth distinction, no duplicate processes. |
| C | Director: leases, authenticated API/SSE, local journals and cursor replay | Competing coordinator, disconnect, duplicate command and crash-recovery tests. |
| D | Director: analysis database/outbox, delay-safe provider projection and operator UI | Existing delay/correction/HOLD/replay tests pass with cluster observations. |
| E | Streamer: shared management module, node installation, status and typed controls | Offline node cannot block streaming controls; analysis actions do not touch streamer. |
| F | Streamer: dashboard and structured telemetry, optional protection | Mobile control review and real capture/encode evidence. |
| G | Both: shadow deployment, host benchmark and failure rehearsal | Measured acceptance on both Macs before on-air preference changes. |

Implementation changes should be coordinated pull requests in the two repositories. This document is committed directly to main as requested; it does not authorize an implementation to silently reconfigure either Mac or deploy unreviewed runtime changes.

### 17.2 Physical setup checklist

Inspect both hosts: native architecture, macOS version, actual user/install path, free disk, memory pressure, Node/Stockfish identity, Docker Desktop versus Colima, and which ports/services are occupied. Confirm the remote bridge address and change the overlapping mask through a safe access path. The source IPs and configured hardware are inputs supplied by the user, not remotely verified observations.

Install worker profiles and credentials, verify authenticated host and container connectivity, then confirm a full-history test position produces valid UCI output on both Macs. Do not expose worker ports to the internet or broaden the director's existing loopback restrictions. Confirm the intended LaunchAgent/Daemon behavior by logout/reboot testing outside a broadcast.

### 17.3 Performance measurements

Use the same pinned native Stockfish build/network, identical full-history positions and options, and sustained runs after warm-up. Measure `.90` at 10/12/14 threads and 16/32 GiB hash. Record both cold and warm search behavior. Do not compare raw NPS from different versions/positions as a hardware ranking.

For `.78`, run the actual wide and portrait capture/encoding workload, first without analysis, then with the two-thread local queue. Include quiet and animated boards, music and normal control traffic. Measure output-clock lag/backpressure, audio continuity, memory pressure/swap, queue waiting time, first-result time and time to improve cached results. Evaluate switching overhead: too many shallow slices can repeatedly spend time recovering old depth. Tune lookahead, fair-service weights and slice length from that evidence.

Record exact search/profile IDs and per-job cumulative time; do not sum each MultiPV line's cumulative node count as separate work. Throughput tests such as `iperf3` and saturation benchmarks are off-air activities. An optional longer soak should include at least one long think, rapid moves, replay rotation, an upstream correction and a bridge disconnect.

### 17.4 Rollout and rollback

Start with `.90` in shadow mode and the local native runner disabled; existing bounded local scoring remains the sole `.78` owner. Confirm recorded observations, replay and delays. During a rehearsal, drain the legacy local engines, transfer ownership to the `.78` queue, and verify that every fallback/variation/replay request uses it. Cluster live-provider promotion stays in shadow while this auxiliary-scoring migration is checked. Rehearse both output orientations and operational controls. Enable live cluster publication only after evidence is recorded; preserve the existing-provider-first policy initially unless the operator selects another.

Rollback is an analysis-policy/service action: stop/inhibit the native local runner, release its memory, disable cluster publication and restore the prior budgeted finite provider configuration if required. Keep history databases available for inspection. A separate director code/schema rollback follows its compatible migration plan; no automatic `git reset --hard` or data deletion belongs in recovery.

## 18. Acceptance tests and operational evidence

Tests should focus on correctness and actual failure boundaries, using deterministic clocks and scripted UCI transcripts where possible. Native-hardware results are separate from unit-test claims.

### 18.1 Engine and scheduler

- Partial lines/chunks, repeated depths, bounded scores, unknown fields and terminal `bestmove` do not corrupt parser state.
- Black-side centipawn, mate, bound and WDL normalization is correct; illegal PVs are rejected.
- Mixed-depth MultiPV rows, rank swaps, incomplete batches and fewer legal moves than requested remain correctly labelled.
- A→B→C while A is stopping starts C, and late A `info`/`bestmove` cannot label C.
- One `.78` process services live alternatives, a visible variation frame and replay work without a second native/WASM engine.
- An initially urgent job that never reaches its depth goal still yields at its wall-clock deadline.
- After useful initial results, urgency drops and aging/fair service reaches other admitted jobs during stable demand.
- If the same job remains selected at a scheduling boundary, its search ID and running search are preserved.
- A resumed job keeps its cached depth-24 result while current depth is lower; current telemetry never falsely resumes at 24.
- Shared requests deduplicate; removing one demand leaves other valid demands intact; viewer count does not change queue size.
- Finite cumulative budgets account for repeated segments and search overhead; cancelled/expired jobs do not reappear.
- An exhausted finite job stops even when nothing else is queued; repeated MultiPV node totals are counted once.
- Ordinary A→B queue switching preserves A's eligible cached programme result.
- Priority-only demand revisions preserve the search and valid event bindings; removing a demand prevents later resurrection.
- Automatic adequacy milestones demote rather than complete a demanded job; the next milestone does not restore first-attempt urgency.
- Repeated no-progress slices back off rather than monopolising service.
- A playable root with a mate forecast continues according to its policy rather than being marked as a finished game.
- Pause retains hash allocation; release-memory frees it; settings changed while queued apply only at an idle boundary.
- Queue pause/resume/profile changes preserve demands and never enter direct-assignment mode.
- No score is copied from a PV root to its child-position frames.

### 18.2 Ownership, network and persistence

- Duplicate/reordered assignments and demand-set updates are idempotent or rejected, including same ID/different body.
- A stale fence, previous director incarnation and second live coordinator cannot change work.
- Wrapper reboot invalidates the old lease and advances the fence; rehearsal credentials cannot claim production even after expiry.
- Lease expiry, bounded grace, adoption of a matching search and subsequent conflicting assignment behave as specified.
- Both remote URLs identify the same worker; a path switch retains the matching engine/search and cursor.
- Missing bridge at boot does not block LAN startup; bridge recovery does not cause path flapping.
- Director-container connectivity is tested with real deployed TLS material, not just host ping/curl.
- Missing/wrong client certificate, wrong server SAN/identity and expired certificate are rejected without insecure fallback.
- Crash after event commit and before ACK replays duplicates without data duplication; a missing sequence is detected.
- An event committed during replay-to-live handoff is delivered; stale/read-only/wrong-journal ACKs cannot advance retention.
- Outbox delivery retried across either database crash creates one valid programme projection.
- Disk-full, writer saturation, retention gaps and restored journal generations report incomplete history honestly.
- A slow SSE subscriber cannot block reading UCI or processing a new authority move.

### 18.3 Programme and source semantics

- Same FEN with different repetition history is not treated as the same live binding.
- Clock-only authority changes do not restart `.90`; moves/corrections do.
- With a configured delay, earlier root data remains available until its release and future-root analysis never appears early.
- Offline-generated events use first coordinator receipt for eligibility; duplicate events do not acquire a second delay.
- HOLD, delay changes, retakes, authority interruptions and restart preserve existing release/revalidation rules.
- Current board/clock/arrow invalidation does not wait for engine stop, history replay or a remote timeout.
- Provider upgrades/downgrades retain actual labels and cannot mix deep/MultiPV sibling scores.
- Two-line local MultiPV cannot bypass complete-coverage only-move ticker checks.
- Live and queued results cannot silently contaminate published historical accuracy or Sesse-only data.
- Wide, portrait and operator preview use the same projection; missing local scores show pending/cached rather than blocking a scene.

### 18.4 Management and measured host behavior

- Analysis-only restart/update/rollback leaves director, streamer and publishing processes untouched.
- Remote-only shadow retains legacy local scoring; the native cutover drains it and leaves exactly one execution owner.
- Unreachable `.90` does not prevent urgent streamer controls; web jobs and locks have bounded behavior.
- Worker start is idempotent and does not leave duplicate or orphan engines; deliberate stop survives keepalive/reboot.
- Service mode behaves as documented at logout and boot; headless compute does not assume a GUI user session.
- Dashboard requests cannot supply arbitrary hosts, commands, executable paths or secret-bearing URLs.
- Existing trusted-LAN origin checks remain intact; remote maintenance is gated by its explicit authentication policy.
- Queue controls and cached/current depth labels are readable at desktop and 360-pixel widths.
- A recorded dual-output soak establishes acceptable streaming performance before increasing local resources.
- Automatic protection, if enabled, uses fresh structured metrics and hysteresis; idle 30 fps capture does not falsely trigger it.

Evidence should include tested repository/worker/engine revisions, configuration, sanitized doctor report, representative raw UCI transcript, recording/recovery results, queue wait/quality measurements and streaming telemetry. Do not claim physical-host validation from mocks or from this design review.

## 19. Sources and remaining deployment facts

Repository findings are grounded in the pinned revisions in section 3. The network interpretation is grounded in the user's supplied `ifconfig` and addresses. The following primary technical references were used for protocol/deployment decisions; recheck version-specific behavior during implementation:

- **E1.** [Apple: Use IP over Thunderbolt to connect Mac computers](https://support.apple.com/en-gb/guide/mac-help/mchld53dd2f5/mac).
- **E2.** [Docker Desktop: networking how-tos](https://docs.docker.com/desktop/features/networking/networking-how-tos/).
- **E3.** [Colima: native host services from containers](https://colima.run/docs/ai/) and [configuration](https://colima.run/docs/configuration/).
- **E4.** [Stockfish: UCI protocol and commands](https://official-stockfish.github.io/docs/stockfish-wiki/UCI-Protocol-and-Stockfish-Commands.html).
- **E5.** [Universal Chess Interface specification](https://backscattering.de/chess/uci/).
- **E6.** [Stockfish search implementation](https://github.com/official-stockfish/Stockfish/blob/master/src/search.cpp) and [Stockfish FAQ](https://official-stockfish.github.io/docs/stockfish-wiki/Stockfish-FAQ.html). These upstream links can change; pin the deployed engine revision and parser transcript fixtures.
- **E7.** [SQLite: write-ahead logging](https://www.sqlite.org/wal.html).
- **E8.** [SQLite: online backup API](https://www.sqlite.org/backup.html).
- **E9.** [Apple: creating launch daemons and agents](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html).
- **E10.** [OpenSSH: client configuration](https://man.openbsd.org/ssh_config).

Before deployment, still verify the `.90` bridge IP, remote account, runtime/port reachability from the actual director container, service mode, available disk, approved native engine/network build and streaming headroom. These are commissioning facts, not reasons to invent an address, promise an NPS target or treat the design as installed software.
