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
schemas 1–3. Offline maintenance accepts schemas 3–5. Schema 5 is used only for repaired
journals, and requires a worker with the generation repair guard. Older binaries reject it.
A code rollback needs a compatible backup and explicit generation reconciliation rather
than attaching a restored acknowledged generation. HTTP protocol version remains 1.
The director's immutable projection delivery ledger and both director databases are
untouched by worker retirement.

The central CLI below implements explicit offline raw windowing, normalized history
export and paired-backup projection-evidence import. Automatic retention, archive
inventory alarms and real disk/power-loss measurements remain pending. Keep raw archive
files, normalized exports and their backups with the meaningful history they preserve.

## Central director archive

Run these commands against the director's `analysis.sqlite` with the director stopped,
using the directory and deployment ID in its shadow configuration. The commands use
the same exclusive lock as both director recorders and refuse a different deployment
or database type. Take a consistent backup before maintenance and keep the exported
files on durable, private storage. Both the lock and SQLite files must be writable by
the operator's account. The export directory must support hard links for atomic file
publication. The director build includes this CLI as a separate entry point.

```sh
node dist/analysis-archive.mjs export /absolute/analysis.sqlite DEPLOYMENT /absolute/archive
node dist/analysis-archive.mjs retire /absolute/analysis.sqlite DEPLOYMENT /absolute/archive/RETURNED_SHA.central-raw.json
node dist/analysis-archive.mjs inventory /absolute/analysis.sqlite DEPLOYMENT
node dist/analysis-archive.mjs verify /absolute/analysis.sqlite DEPLOYMENT RECEIPT_ID
node dist/analysis-archive.mjs compact /absolute/analysis.sqlite DEPLOYMENT
```

Export scans at most 128 observations per call and writes at most 2 MiB per page.
It selects raw UCI `info` text from records whose original central receipt is at least
30 days old. An optional positive day count after the directory (or after the
archive file for retire) configures the window for that operation. Use the same
window throughout a sweep. Continue using the returned `continuation` even if
`exported` is false. Pass the token verbatim as the final argument after the window,
for example `30 '["worker","journal","42"]'`. The token is a storage key, not a worker
ACK or event-order cursor. No token means the sweep has reached the end. Start a
later sweep without a token so newly aged observations are considered. An
oversize observation fails explicitly if it cannot fit alone.

The filename hashes the complete versioned manifest. Each entry has the original
event identity, first receipt, fingerprint and original JSON payload string. Export
uses an exclusive temporary file, flushes it, publishes the hash-named file without
replacement and verifies the bytes. An interrupted export may leave a private
temporary file. Review and remove that file through normal local file maintenance.

Retirement revalidates the file hash, deployment, age and exact current row content,
then commits a receipt and removes only the raw `info` string in one transaction.
The observation references its receipt via `centralRawArchive`. The original event
fingerprint remains the replay comparison key. The score, PV, bounds, depth,
normalized telemetry, diagnostics, search and dispatch provenance, terminal
`bestmove` lines, lifecycle, projection outboxes, delivery ledger and gap markers
remain available in the central database. No stream cursor, first receipt or
delay eligibility changes. A failed transaction leaves the original rows intact.
An identical successful retry returns `duplicate: true`. Inventory returns up to
128 receipt IDs, file paths, hashes, counts and timestamps. To page it, pass the
returned numeric `continuation` as the final argument. Verify checks one
receipt's file and hash against its retained observations. An optional absolute path
after the receipt ID checks a backup copy without changing the recorded location.
Treat a missing file or disagreement as incomplete raw history until the original
archive is located and verified.

Central compaction explicitly checks for blocking SQLite readers, checkpoints, runs
`VACUUM` and truncates the WAL. It can require additional disk space and time.
Retiring raw text alone can leave the allocated size above the archive pressure
threshold. The original worker and central SQLite formats remain distinct.
The central schema version stays at 1 because the receipt table is additive and
recorder inserts, replay comparisons and projections retain their existing contracts.
Earlier readers may encounter observations with archived raw text. Existing raw
exports cannot repair a restored worker generation or missing projection evidence.
Host power-loss testing and automated online retention are still pending.

## Export normalized central history

Use an unchanged, stopped archive or a consistent standalone SQLite backup for
the **entire** sweep. A live archive, replacement snapshot or database restored
between calls can insert keys behind an already exported cursor. Use a private
archive directory on a filesystem that supports hard links. Set the archive and
deployment variables to the snapshot and its configured director deployment.

```sh
node dist/analysis-archive.mjs export-history "$analysis_db" "$deployment" "$out" observations
node dist/analysis-archive.mjs export-history "$analysis_db" "$deployment" "$out" gaps
node dist/analysis-archive.mjs export-history "$analysis_db" "$deployment" "$out" cursors
```

Run each section independently. Save the JSON response. If it contains
`continuation`, pass that string unchanged as the final argument to the next
call for the same section. Stop when the response has no continuation.
`exported: false` indicates an empty range. Each file holds at most 128 rows
and 2 MiB. A row that cannot fit an empty page fails the call without advancing
the cursor. The recorded `after` key links each page to its predecessor.
Keys use SQLite text order, so sort decimal sequences numerically when
reconstructing a worker's timeline.

The versioned `*.central-history.json` files are written atomically with
private permissions and named for their SHA-256. Verify the file hash before
archiving it off-host. Repeating a page on the same snapshot returns the same
digest and checks the existing file. The original observation fingerprint is
for the stored event before normalization. The page SHA-256 covers the export.

- `observations` preserves worker, journal and sequence in the key, original
  receipt and fingerprint, search, position and profile provenance, and event
  data. It keeps normalized score bounds, ranks, PVs, depths, lifecycle and
  worker gap events. Raw `info` text and central raw retirement markers are
  omitted whether retirement has already run. Terminal lines stay intact.
- `gaps` preserves the worker, journal, cursor and reason along with the original
  detection time and details, including generation-repair discontinuities.
- `cursors` records the director's committed sequence for each worker journal.
  A cursor describes ingest progress. Check both gap records and worker gap
  events before treating the history as complete.

The export takes the existing maintenance lock and opens the archive read-only.
It has no importer or retirement action. Continue backing up both original
director databases and retaining raw export files and receipts for restore
and paired projection repair. Exported history can include exact game positions
and internal identifiers. Keep it with the private analysis data.

## Repair a worker restored behind its acknowledged cursor

Use this offline sequence when the director retains a committed worker cursor
that is above the high-water sequence in the worker backup. Restore the backup
as a separate, cleanly stopped and checkpointed file. Keep the source, old
generation archives and director backups for the incident. Confirm the old
installation is stopped and cannot automatically start on the old path. For a
local runner, establish exclusive ownership through the existing parked/none
handover. If the old process cannot certify release, physically reconcile its
allocation before rearming it. Run maintenance only on the selected node.

1. Read the decimal committed cursor for the old worker and journal from the
   director archive's `streams(worker,journal,cursor)` row while the director is
   stopped. Check this against the incident record and preserve the old cursor.
   Verify the SHA-256 of the exact standalone backup file against its backup
   inventory. The sidecar WAL must be absent or empty.
2. Prepare a private incident request file. The cursor is a JSON string.

   ```json
   {
     "workerId": "compute",
     "previousJournalId": "OLD_JOURNAL_ID",
     "expectedDirectorCursor": "1234",
     "backupSha256": "64 lowercase hexadecimal characters from the backup inventory",
     "incidentId": "restore-2026-12-09"
   }
   ```

3. Create a new journal at an unused path. The command prints its provenance
   receipt. Preserve that receipt with the backup and transfer it to the
   director over the usual administrative path.

   ```sh
   node dist/analysis-worker.mjs archive repair-generation /absolute/backup.sqlite /absolute/replacement.sqlite /absolute/incident.json > /absolute/repair-receipt.json
   node dist/analysis-archive.mjs authorize-generation /absolute/analysis.sqlite DEPLOYMENT /absolute/repair-receipt.json
   ```

4. Point the worker configuration at the replacement file and pin the receipt's
   new journal ID in the director connection for that worker. Use matching
   repaired-generation software on both components. Bring up the recorder
   before rearming local execution. Over authenticated HTTPS the director
   matches sequence one to the authorized receipt and commits the new cursor
   with a gap record for the old stream. Check that the former cursor is
   preserved, the new recorder proceeds, and the worker only acknowledges the
   new generation. Authorization and worker receipt creation are idempotent
   when repeated with the same stopped inputs.

The old generation remains historical evidence. The new generation is a cold
start with an empty result cache, new search and lease identities, and no
restored desired state. The old ACK, command IDs and sequence numbers never
carry over. Finite local work is refused on a repaired generation because the
missing interval may contain spent resources or completed batches. Existing
automatic, visible and live alternatives demands can be re-admitted through
their normal gates. Recovering finite accounts and importing projection
evidence require separate reconciliation. A central backup that has itself
lost an already acknowledged cursor still fails closed.

## Repair missing projection evidence from a paired backup

Use this procedure when the director reports `PROJECTION_EVIDENCE_MISSING`
and the current broadcast database still has the matching receipt. Work off air
with the director stopped. Keep copies of the current databases for rollback.
Use a consistent **pair** of backup databases from the same deployment. Each
must be a SQLite backup or a clean, checkpointed copy taken with the director
stopped. Keep the pair fixed during export and record its provenance with the
incident. Use a new output filename in a private directory.

```sh
umask 077
node dist/analysis-archive.mjs export-evidence /backup/analysis.sqlite DEPLOYMENT /backup/broadcast.sqlite PROJECTION_ID > /private/evidence.json
node dist/analysis-archive.mjs import-evidence /absolute/analysis.sqlite DEPLOYMENT /absolute/broadcast.sqlite /private/evidence.json APPROVED_SHA256 INCIDENT_ID
```

Export accepts up to 32 explicitly selected IDs per page. The output includes
the exact envelopes, the receiver dispositions and a SHA-256 digest of the
serialized page wrapped in a one-element JSON array. Record that digest from
the trusted export after reviewing the IDs, timestamps and dispositions. Import
requires it as a separate argument. Backups from the window after the broadcaster
committed and before the archive settled are supported. The backup receiver
determines the disposition when a matching delivery is still pending.

Import also checks every **current** receipt independently. An accepted receipt
must link to a matching original feed event, including source, root, game identity,
first receipt and eligibility. It adds only missing immutable ledger rows. The page
and its incident receipt commit together. Repeating the same page and incident is
safe. The procedure preserves existing gaps, cursors and broadcast receipts. It
never invents a receipt or a score. If either backup lacks matching evidence, the
current receipt is absent, or any row disagrees, the page fails. Preserve the
databases for investigation or restore a verified pair. Do not edit cursors or
forge evidence to unblock startup.

On the next director startup, confirm projection recovery completes and verify
the repaired IDs. If the broadcast database is later restored again and loses
an accepted receipt, the startup sweep can retry the original envelope only
through the normal eligibility, HOLD, authority, ownership and scene checks.
Superseded receipts stay superseded. The repair command does not run a worker,
touch programme output or apply any changes to the broadcast database.

## Schedule raw retention

Omit `rawRetention` in each installation to keep maintenance manual. To enable one
archive-before-retire cycle on the existing worker writer or central recorder,
configure an existing absolute archive directory owned by that service account.

```json
{"rawRetention":{"enabled":true,"directory":"/absolute/raw-pages","intervalMs":60000,"minimumFreeMiB":64}}
```

The worker defaults to a seven-day window and the central recorder to 30 days.
Optional `days` sets the window. The worker accepts a minimum of seven days and the central recorder a minimum of one day. One cycle scans at most 128
rows and writes at most 2 MiB. Worker retirement covers only an old contiguous
prefix within the acknowledged cursor. Pinned result rows remain in the spool.
Central retirement removes inline raw UCI info text after verifying the page
against its source rows. Normalized observations, first receipts, gaps, cursors,
projection receipts and repair evidence remain available. The central scan
position persists across restart.

A cycle skips retirement below the configured free-space reserve on either volume.
An interrupted export can leave an unreferenced page, which is harmless. Keep
archive pages and receipts backed up together. A reported `reusableBytes` count
measures SQLite freelist space. Reported main/WAL sizes are physical file lengths.
Use the existing stopped compaction procedure to shrink a file. Scheduled cleanup
does not run `VACUUM`, delete archive files or clear a recording failure.
