# Local worker queue protocol

The director still owns the broadcast Mac's legacy scoring. Use the network queue only in an isolated rehearsal until the persisted ownership handoff is implemented and exercised. No deployment or director default changes with this interface.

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
