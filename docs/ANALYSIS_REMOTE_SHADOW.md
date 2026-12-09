# Deep-worker shadow recording

The director can record the compute Mac's analysis without publishing it. Local scoring stays under legacy ownership. Mounting a client configuration alone leaves a fresh director disabled. No worker addresses or credentials are distributed to programme browsers.

## Director installation

The optional Compose overlay `compose.analysis-shadow.yaml` mounts one operator-provisioned directory read-only at `/run/analysis`. It contains `installation.json`, the CA certificate, and a coordinator certificate/key pair readable by the unprivileged director process. Keep the private key out of Git, the browser and public reverse proxies. Use a separate director-local archive on its data volume. The worker journal must never be mounted at that path.

The example below shows the fields. Replace placeholders with independently verified worker values. The expected journal generation is mandatory. Verify the corresponding server certificate SAN and route from the actual director container. The compute bridge address below is provisional.

```json
{
  "version": 1,
  "coordinatorId": "broadcast-director",
  "workerId": "compute-m4",
  "journalId": "<registered-worker-journal-generation>",
  "analysisProfileId": "<registered-deep-profile-sha256>",
  "endpoints": ["https://192.168.100.3:8767", "https://192.168.68.90:8767"],
  "archive": "/app/data/analysis.sqlite",
  "quotaMiB": 20480,
  "ca": "/run/analysis/ca.pem",
  "cert": "/run/analysis/client.pem",
  "key": "/run/analysis/client-key.pem"
}
```

For a native director, set `ANALYSIS_SHADOW_CONFIG` to the installed JSON path and use native absolute paths. The optional Compose overlay belongs to an explicitly authorized installation window. This change does not restart or rebuild a deployed director.

## Operation and failure behaviour

- The **Compute Mac analysis** panel on `/operator` appears for an installed configuration. Its toggle persists the desired shadow state in the broadcast database. It only controls the shadow coordinator. Each change checks the selection epoch and settings revision.
- The native worker accepts assignments only under its own mTLS lease. A fresh authority poll supplies the exact history and current root binding. Corrections replace the search, clock updates rebind it, a feed interruption pauses it, and a finished game releases it. No viewer requests a search.
- A separate director thread opens its own database and deployment lock. It tails committed SSE frames, validates worker/journal/sequence identities, stores the first receipt with each event and advances the cursor in one transaction. ACKs cover only contiguous committed events. The event database also stores release anchors and delay at acceptance. Shadow recordings have no pathway to on-air data or published grading.
- Transport loss retries the alternate configured path. The coordinator verifies worker, boot, journal and deep profile before reattaching. An identity conflict, unrecoverable cursor gap or storage inhibition blocks reconciliation. Gaps are retained when storage permits. Do not reset the cursor or reuse a restored journal identity to suppress an error.
- The archive defaults to a 20 GiB quota. Storage pressure stops ingestion, preserves its cursor and requests fenced release. An unreachable worker falls back to its bounded lease grace. Automatic retention, export and generation repair are still pending. Keep the database on local storage and preserve the WAL when making a consistent backup.
- `GET /api/operator/analysis` returns a sanitized version-one status with desired state, current route, recorded-through cursor and sampled engine telemetry. `POST /api/operator/analysis/doctor` accepts only `{}` under the existing operator-origin rules. It probes the installed routes concurrently from the director runtime without opening the archive, acquiring a lease, starting a search, or changing services. Ordinary status reads never initiate probes.

The [progress record](ANALYSIS_CLUSTER_PROGRESS.md) identifies the remaining ownership and publication work. The local worker on the broadcast Mac has a [separate demand-set contract](ANALYSIS_LOCAL_QUEUE.md).

## Released-board diagnostic

The operator panel and status API can show one cached deep score for the released board.
Current engine depth describes the active search segment. Cached depth describes the
strongest eligible exact observation retained for that authority anchor. Their depths
can differ. The optional `releasedSample` uses a White-relative centipawn or mate
score and carries the original receipt, eligibility time, search ID and position key.
HOLD, refill, unverified authority and a released correction suppress the read.
Neither programme orientation consumes these shadow records.

The archive commits exact rank-one observations, their outbox requests and replay cursor
together. It matches the configured deep worker, journal, profile, assignment revision,
fence, history and authority binding. Before dispatch, the deepest observation in each
500 ms receipt bucket wins. A dispatched item is immutable. Clock-only anchors can
rebind retained evidence without changing its original receipt or search ID. At most
eight eligible requests cross to the broadcaster per half second. It rechecks the
released history and commits the feed event and its deduplication receipt together.
Retries recover the prior decision. Superseded items have no feed event. Existing
archive observations from before the upgrade remain history without automatic backfill.

Broadcast DB schema 5 is a one-way migration. Stage it off air with a consistent
backup of both databases before upgrading. A previous binary needs its matching
backup to roll back. No native source is enabled for viewers by this migration.
