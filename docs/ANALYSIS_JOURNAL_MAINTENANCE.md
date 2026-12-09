# Worker journal archive maintenance

These are explicit local-console operations in the native worker bundle. They never
start an engine, acquire a coordinator lease, contact a worker API, or control streaming.
Nothing runs automatically. Production use still requires separately authorized host
maintenance and commissioning.

## Preconditions

Use the worker ID and absolute journal path from the approved installation. For a local
worker, complete the existing fenced park handshake before cleanly stopping its service.
For a deep worker, stop the search and cleanly stop its service. Stop service keepalive
using the installed host controls before maintenance. The CLI requires the same exclusive
SQLite lock as the worker and refuses session markers, active searches, reservations,
an armed local allocation or an unverified orphan. It does not repair those conditions.
Never delete session, allocation or lock state to make maintenance pass.

Take consistent backups of the stopped journal and director databases. Use an existing
private archive directory on local durable storage. Archive files contain full raw history
and should have the same access restrictions as the journal. Export creates files with
mode 0600 where supported. Protect and back up the directory separately.

## Export, verify and retire

```sh
node dist/analysis-worker.mjs archive export /absolute/worker.sqlite WORKER_ID /absolute/archive
node dist/analysis-worker.mjs archive retire /absolute/worker.sqlite WORKER_ID /absolute/archive/RETURNED_SHA.worker-archive.json
```

Export considers the oldest contiguous prefix after the replay floor. Every exported
event must be at or below the persisted coordinator ACK and at least seven days old.
The default page contains at most 128 events and 2 MiB. A recent or unclassifiable row
stops the prefix. An oversized first row requires a future large-record export path;
it is not skipped. `exported: false` means no page was produced. Repeat export and
retire explicitly for subsequent pages.

The archive is a versioned JSON manifest containing worker/journal identity, exclusive
starting cursor, inclusive ending cursor, cutoff and ordered entries. Each entry keeps
its decimal event sequence and the exact original JSON payload string. Raw telemetry,
scores, PVs, lifecycle events and recording gaps are all preserved. The SHA-256 of the
whole manifest determines its filename. Export creates a new file exclusively, flushes
it, reads it back and verifies the bytes. It does not delete any row. A crash leaving a
partial file cannot make retirement succeed; quarantine it through normal local file
maintenance and export again. Never hand-edit an archive to bypass verification.

Retire rereads a bounded regular file, validates its generation/range, verifies every
payload against the current journal and rechecks both the seven-day cutoff and ACK.
It flushes the file again before committing. POSIX also flushes the directory entry.
Windows directory flush is unavailable through this implementation; power-loss durability
on the target Macs still requires commissioning. Rows, logical replay floor and archive
receipt commit in one FULL-synchronous SQLite transaction. A failed transaction leaves
the replay prefix intact. Repeating the same retirement returns `duplicate: true`.

Retirement preserves command idempotency, desired state, fences, cumulative job charges
and exact/coherent result references. Referenced cached-result rows remain physically
present below the logical floor so cold queue recovery keeps their actual depth and
event identity. They are not exposed as a new replay stream. Later retirement also removes
previously pinned rows whose references have since been superseded. Archive receipts
record the range, hash, path and retirement time.

## Replay and space reclamation

The high-water sequence comes from SQLite's durable AUTOINCREMENT allocator, even if
all replay rows have been retired. IDs are never reused. With the whole prefix retired,
`first = last + 1`; a receiver at `last` can tail an empty page. A cursor below the replay
floor receives `HISTORY_GAP`, including when an old pinned result still exists physically.
A restored director behind the worker ACK continues to fail closed. Export does not
provide automatic archive import or journal-generation repair.

Retirement makes pages reusable but does not promise a smaller database file. Existing
storage pressure checks count allocated bytes. To shrink the stopped database explicitly:

```sh
node dist/analysis-worker.mjs archive compact /absolute/worker.sqlite WORKER_ID
```

Compaction holds the same exclusive lock, verifies the same clean-stop conditions,
checkpoints the WAL, runs SQLite VACUUM, and truncates the final WAL. It may need substantial
temporary free space and time. A failure is reported; it does not undo earlier retirement.
Check storage and backups before deliberately restarting only the selected worker.
No CLI command restarts it or changes the director's ownership setting.

## Compatibility and remaining work

Worker schema 4 adds the replay floor and archive receipts. Normal startup migrates
schemas 1–3; offline maintenance accepts schemas 3–4. Old worker binaries reject schema 4.
A code rollback needs a compatible backup and explicit generation reconciliation rather
than attaching a restored acknowledged generation. HTTP protocol version remains 1.
The director's immutable projection delivery ledger and both director databases are
untouched by worker retirement.

Central raw-telemetry windowing, central meaningful-history export, online automatic
retention, configurable retention windows, archive import/restore repair, archive
inventory alarms and real disk/power-loss measurements remain pending. Keep archive
files and their backups: acknowledged worker deletion is not permission to delete the
requested meaningful history from the director or its archives.
