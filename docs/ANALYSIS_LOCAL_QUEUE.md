# Local worker queue protocol

The director still owns the broadcast Mac's legacy scoring. Use the network queue only in an isolated rehearsal until programme result delivery and the physical handoff are commissioned. No deployment or director default changes with this interface.

A local installation uses the same TLS, journal and pinned binary configuration as the deep installation. It also requires `node.role = "local"` and `localQueueEnabled = true`. The worker boots idle. Acquire a current lease, read the worker boot ID, installed profile and monotonic clock from the capabilities/status routes, then send a replacement to `PUT /v1/slots/local/demands`. Direct assignment is unavailable on this role.

Use the common protocol, coordinator, incarnation, journal, lease and fence fields, a unique command ID and a decimal `expectedDemandSetRevision`. The `desired` object has these fields.

| Field | Meaning |
| --- | --- |
| demandSetRevision | Decimal successor of the expected revision |
| workerBootId | Current boot, including for paused and idle commands |
| resourceProfileId | Installed profile advertised in capabilities. The first version supports one approved thread/hash allocation per installation. |
| schedulingPolicy | `v1` selects the worker's fixed ceilings, priority weights, slice durations and adequacy milestones |
| state | `running`, `paused` or `idle`. Include the complete desired subscription list for each change. Idle releases the engine allocation. |
| demands | Up to 64 rows. Omissions remove subscriptions. An empty set admits no work. |

Each row includes a unique `id`, `gameIdentity`, `selectionEpoch`, `mainlineRevision`, `authorityRootId`, `purpose`, `priority`, `multiPv`, `budget` and the independently replayable wire `position` used by the deep API. Variation, candidate and replay rows include a `sceneId`. Finite work includes an explicit `batchId`. Optional `expiresAt` is an integer millisecond deadline on **this worker boot's monotonic clock**. Reconcile scene validity and calculate fresh deadlines after a boot change. A finished or uncertain batch retains its account when removed and resubmitted with the same identity.

A successful response carries `acceptedDemandSetRevision`. Read actual engine state separately. Each `status.queue.demands` entry reports its current request, eligible sample, current segment depth and charged work. Expired entries have no view. Reads never start work. Persisted replacement events carry the full scene/mainline binding and computed job ID for each subscription. Dispatch events retain their originating revision, fence and demand IDs even when a later revision attaches or removes a subscriber. History and SSE use the same durable worker cursor as deep analysis.

## Recovery and compatibility

Schema version 2 adds local dispatch reservations, cumulative accounts and result references. A reservation commits before the worker can send Stockfish a new search. A clean end and its final charge commit together. If the worker crashes with a reservation open, committed telemetry provides a lower bound on consumption. A finite job becomes incomplete even if the crash occurred between reservation and the first output. Automatic work can be reconsidered only after fresh confirmation. Restore never reuses a previous monotonic deadline or claims a previous search is still running.

Schema 1 migrates on open. The previous release rejects schema 2, so a rollback to it requires a consistent pre-upgrade backup and a separate generation-repair procedure before reconnecting a restored journal. Do not attach a restored database under an acknowledged sequence history.

## Exclusive owner rehearsal

The director has a persisted owner and an optional rehearsal control. An ordinary installation stays on legacy scoring. A director can reserve native ownership for testing, but native result publication is still pending. Reserving ownership makes local scoring unavailable until result publication is implemented or the operator reverses the transfer. Do not use this control during a broadcast.

For an isolated rehearsal only, configure `ANALYSIS_LOCAL_REHEARSAL_CONFIG` with an absolute path to a director-readable JSON installation containing version 1, coordinatorId, workerId, journalId, analysisProfileId, endpoints, ca, key and cert. Pin the **local** installation's worker, journal and resource profile. Supply the actual container-reachable HTTPS endpoint as the first address. Credentials and paths come from the installation, never from an operator request. The separate deep shadow switch has no effect on this setting.

1. Read `GET /api/operator/analysis/local-owner` or run `./chessctl analysis owner`. An open transfer reports owner `none`, its target and revision.
2. A same-origin JSON POST to that path takes only `target` and `expectedRevision`. Targets are `legacy`, `native` or `none`. The corresponding CLI operation is `./chessctl analysis transfer native --expected-revision N`. A successful transfer increments the revision twice. A failed or interrupted operation can leave just its first increment. Read the owner again before retrying.
3. The director records intent before doing I/O, stops legacy admission and waits for child closure. Each production WASM child takes a shared SQLite lock and checks the durable owner before loading Stockfish. An exclusive lock proves no guarded child is still running, even after its parent disappears. This guarantee covers children of this release. Reap old-version children during the initial off-air upgrade.
4. The director verifies the pinned worker, acquires a fence, sends an empty idle set if needed and requests `POST /v1/slots/local/park`. This endpoint requires the current boot, fence and expected demand-set revision. It validates that reservations and dispatches have ended and the actual process has closed. The journal transaction parks admission and releases the lease. A normal lease DELETE does **not** provide this guarantee.
5. The director commits its selected owner only after that authenticated receipt. An explicitly authorized native coordinator must then acquire a fresh fence, verify director ownership and `POST /v1/slots/local/arm` with the same guard fields before sending demands. Do not arm from streamer or viewer code. A competing active lease blocks a transfer. Quiesce the owning coordinator or wait for expiry and retry from the reported revision.
6. To reverse, use the same operation with target `legacy`. When release cannot be confirmed the director does not reopen legacy admission. A restarted worker starts parked. An unclean shutdown while armed sets a persistent orphan warning that blocks arm, park and demand admission. Process identity verification and repair tooling remain pending. Never clear the latch by deleting the journal or its locks.

The broadcast database is now schema 5 and the worker journal is schema 4. Older binaries reject their respective new schemas. Rehearse using copies and take consistent backups before any upgrade. Do not restore an acknowledged journal generation or revert only one side during a transfer.

### Rehearse automatic demand admission without publication

With a rehearsal installation, `ANALYSIS_LOCAL_DEMAND_SHADOW=1` additionally enables the director's native demand coordinator. Selecting native ownership permits this coordinator to arm the local worker on verified inputs. With the flag absent, transfer only reserves ownership and leaves the worker parked.

One server thread turns fresh raw roots, released candidate children, the current frozen variation frame and up to two following frames, and missing replay frame scores into a revisioned demand set. Replay keeps its existing archive score when available. Every child is replayed from the verified start. Scene subscriptions expire on the worker's clock and renew while relevant. Unchanged viewer reads do not issue commands. Queue status is available from the owner endpoint. The local worker records results in its own durable journal. With the director shadow recorder also enabled, the same dedicated archive writer tails the local journal over authenticated SSE. The two workers use separate journal cursors. Only the existing local demand lease may acknowledge a contiguous committed cursor, and only for its pinned worker, journal and current boot. A parked worker can be recorded without acquiring an execution lease. With recording disabled, local events remain in the worker journal for later replay.

The operator diagnostics API reports local recording separately from deep recording. An incompatible cursor blocks that stream, records a gap and withholds ACKs. A blocked local recorder closes new demand admission and sends an empty set under a held lease. Archive lookup can reconstruct the immutable dispatch origin and demand membership at a named revision. Membership alone does not establish current scene eligibility or override expiry, delay or HOLD. Local observations can reach the broadcaster in shadow as described below. Auxiliary score reads can be enabled separately for a rehearsal. Physical host commissioning remains pending.

During a transfer the coordinator checks the durable owner and releases its lease. The handoff briefly allows that release, then reports a conflict if another controller still owns the lease. On a network failure the coordinator checks the configured routes, boot, fence and desired revision before confirming work. A changed boot needs a fresh ownership rehearsal. Do not treat a parked response or a shadow demand result as a production cutover.

### Shadow archive result lookup

The archive thread indexes new local exact rank-one observations and qualified coherent sets as it records them. Each reference points to the original journal event. A caller of `ShadowArchive.localResult` must supply the authenticated current boot, fence, revision, worker monotonic time, registered installation and the authority anchor, purpose, scene and position key independently derived for the requested director demand. The receipt cutoff is director time. The return value preserves the actual search/profile, dispatch origin, current subscription and first receipt. A miss creates no work. This read is internal. It does not apply HOLD, release a board, change a dataset or publish a feed event.

Existing observations are preserved on upgrade. For an existing archive that needs historical lookups, stop the archive writer off air, take a consistent backup and run the following from the director checkout with its development dependencies. Use the archive's actual deployment ID and configured quota.

```sh
node --import tsx scripts/backfill-local-analysis.ts "$ARCHIVE" "$DEPLOYMENT" "$ARCHIVE_QUOTA_MIB"
```

The migration acquires the archive lock, indexes pages of at most 128 observations and commits a checkpoint with each page. Re-running after interruption resumes the scan. Duplicate references are harmless. No worker connection, engine or feed delivery is involved. This does not reconcile broadcaster receipts after restoring mismatched databases.

### Local results in the shadow broadcast journal

The existing rehearsal switches also gate local projection. The recorder samples the authenticated local slot at connection and on its two-second status poll. It checks the lease owner, boot, fence, demand revision, recording health and worker clock. It looks up retained evidence independently of which job is running. The local worker receives no new search command from this path.

Live alternatives use the same validated live root as the deep worker and carry a single coherent observed set. Candidate and variation samples identify the evaluated child or frame. Replay samples identify the archive or selected finished game and replay ply. Each envelope carries the source sequence, actual profile, search, dispatch, original demand IDs and current subscription. Scene inputs changing invalidates the previous scene scope. A short-lived need may disappear between polls and receive no projection. Its observations remain recorded.

The archive uses half-second receipt buckets for feed copies and holds dispatched payloads immutable until settlement. A persisted source fingerprint allows already staged items to drain after a director restart with the worker offline. The broadcaster checks the current owner and installation, delay, authority history and selection, then the applicable released-board or scene gate. It commits the shadow feed row and its deduplication receipt together. Candidate and replay results remain separate from deep scores and grading. The default exposes these rows only through operator diagnostics.

Archive schema 1 gains additive tables. Broadcast schema 5 reuses its existing receipt table with separate projection identities and feed sources. Startup now reconciles delivery evidence and receipts after restore, as described below. Downgrade during a rehearsal still requires off-air backups and consistent ownership.

### Reading a released local scene score

In rehearsal, `GET /api/operator/analysis` can include `releasedLocalScores` for the current scene. Each entry identifies its purpose, candidate move or frame, exact White-relative score, retained depth, position key, actual profile, source search, first receipt and eligible time. The field is omitted when there is no eligible score. A read never submits a demand. The wide and portrait programme snapshots exclude these diagnostics.

The local coordinator issues an in-memory read permission only for a scene demand inside an acknowledged replacement. A size-deferred demand receives none. The permission is bound to the director input, owner revision, boot, fence and continuous demand revisions, and expires conservatively from the start of the worker status request. An unchanged renewal can retain an older accepted result. Explicit re-admission can reuse a recorded observation after it has been staged under the new membership. An ambiguous command reply, restart or failed presentation gate can temporarily leave the operator without a score.

The director selects the dedicated scalar profile first, then a compatible automatic two-line profile. It compares exact rank-one results within the chosen profile. An accepted historical row remains subject to the current owner, subscription, scene, delay and released authority. A deeper retained result can remain visible while another search runs. A queued result says nothing about the current engine depth or a uniform grading budget.

### Rehearsing auxiliary programme scores

The `ANALYSIS_LOCAL_AUXILIARY_PUBLICATION=1` director environment setting opts into auxiliary publication. Leave it unset for the default shadow rollout. For an authorized off-air rehearsal, pass it to the actual director runtime and use the separately installed local rehearsal configuration and `ANALYSIS_LOCAL_DEMAND_SHADOW=1`. The shadow recorder must be enabled, its paired-database reconciliation must have finished successfully, and local execution must have transferred to the native runner. The normal HOLD, authority, delay, scene and current-permit checks still apply.

The shared programme snapshot supplies exact cached White-relative scores for released candidate children and the corresponding variation frames. The preview and both orientations use the same score provenance. Replay first looks for the existing exact archive score; when this is missing, it may display an eligible cached local score labelled LSF. A missing grant or result leaves a pending score and does not wait or schedule work on a presentation read. The native fallback does not satisfy the underlying archive-miss demand, so it cannot withdraw the subscription that authorizes it. Disable shadow recording to withdraw these scores immediately, or remove the installation flag on an off-air restart. This switch leaves deep/MultiPV and live evaluation provider routing, the critical ticker and historical grading on their existing policies.

### Reading released coherent alternatives

`GET /api/operator/analysis` can also include `releasedAlternatives`. This is one qualified observed set, with exact White-relative rows, the actual two-line profile and search, full-history position key, original receipt and release time. `iterationCompletion` remains `unknown`. The field is omitted on a miss; a scalar observation never fills a missing alternative. It is diagnostic only and is excluded from programme snapshots and grading.

The acknowledged coordinator supplies a separate live grant. It renews the grant from authenticated status every six seconds even when there are no scene demands. An uninterrupted demand retains its earliest permitted revision; withdrawal, expiry, reacquisition or a root rebind narrows that range. An accepted coherent observation can be staged again for a newly acknowledged membership after its earlier delivery is settled. Pending deliveries remain immutable.

`Store.retainedAlternatives` uses a dedicated additive index and rechecks confirmed native ownership, boot/fence, profile, membership revision range, released authority history, delay and position key. It returns the deepest eligible set from that profile without consulting the active search depth or creating work. HOLD, buffering, unverified/interrupted authority and a detached live grant suppress the report. A queue switch may leave a deeper cached set visible. This does not enable audience provider preference or certify complete legal-move coverage for the only-move ticker.


### Reconciling restored director databases

When the shadow thread starts, projection delivery waits for a two-way identity/fingerprint sweep. Each request contains at most 32 summaries; one page is exchanged per 500 ms delivery interval. The coordinator continues recording while the sweep runs. The broadcast store checks each accepted receipt against its referenced feed row and payload fingerprint. A receipt pointing to a missing or conflicting feed event fails closed.

Before dispatch, the archive stores the complete immutable envelope in `projection_delivery_evidence`. This evidence survives outbox bucket coalescing. If a restored broadcaster lacks a previously accepted receipt, the archive retries that original envelope through the normal selection, history, owner, delay, HOLD/refill and scene gates. Its first receipt and eligibility never change. A rejection is recreated as a rejection, rather than reconsidered when an old replay scene becomes visible. A broadcast receipt can settle an archive delivery that was still pending at the restored snapshot.

The reverse sweep detects receipts with no surviving archive delivery evidence. It records `PROJECTION_EVIDENCE_MISSING` and blocks projection delivery. Conflicting evidence and missing accepted feed rows also record an explicit recovery gap and leave a blocked diagnostic that subsequent recording heartbeats cannot clear. Ingestion continues independently. Do not delete receipts, advance worker ACKs, reset first receipt times or fabricate evidence to clear this condition. Restore a consistent pair of stopped/SQLite-consistent backups, or implement an explicit audited repair/import. Worker journal-generation repair remains a separate pending capability.

New installations retain evidence for all dispatched deep, coherent-alternative and scene envelopes. Existing installations lazily import surviving dispatched/settled outbox entries in bounded pages. An older version may already have replaced a settled bucket; if its receipt survives but its envelope does not, automatic recovery cannot prove continuity and reports the gap. Keep delivery evidence until a future ACK-aware archival policy explicitly preserves the corresponding receipts/provenance. These additive tables do not enable audience publication.

Restore only while the director is stopped; copying a live WAL main file is unsupported. Restart starts a fresh sweep. Recovery sends at most eight retained envelopes per interval and only for the currently configured worker, journal and approved scalar/alternatives profiles. Current read permissions and release validation still apply. Large retained histories can delay projection readiness; actual archive size and startup duration remain commissioning measurements.

## Native live provider rehearsal

`ANALYSIS_LIVE_PROVIDER_POLICY` defaults to `shadow`. Explicit rehearsal values
are `existing-first`, `local-first`, and `local-only`. The optional
`ANALYSIS_LIVE_PROVIDER_CONTROL=1` enables the operator form and its versioned,
revision-checked desired setting. Remove the control flag to use the installation
setting again. Upgrades on the same history wait for
`ANALYSIS_LIVE_PROVIDER_STABILITY_MS` (default 2000). An absent or ineligible
current provider falls back immediately. No policy action restarts Stockfish.

The shared programme exposes a version-one `liveStockfish` presentation field.
Native choices retain their source/profile, search, observation identity, first
receipt and eligible time. They are labelled cached. Lichess cloud remains the
existing legal FEN-matched fallback and is not promoted to verified full-history
evidence. Native scores and coherent alternatives require the released full-history
witness and the current configured profile or local grant. The original analysis
fields continue to supply grading, recap and Sesse-only history. The only-move
ticker still requires verified complete Sesse and Leela evidence.
