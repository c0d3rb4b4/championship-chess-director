# Native Stockfish implementation progress

## Current continuation — release, retention and commissioning software, 9 December 2026

Continued [director #49](https://github.com/c0d3rb4b4/championship-chess-director/pull/49)
from `c420f590d648dfb964a49905c9f9f74a061563f8` and [streamer #11](https://github.com/c0d3rb4b4/chess-stream/pull/11)
from `48bc14a80bf8510232b9e633c3516539c7f4aa89`. Both drafts were open, had no
inline review threads, and their starting workflow runs passed. Merge director first.
The [streamer progress record](https://github.com/c0d3rb4b4/chess-stream/blob/feat/analysis-shadow-diagnostics/docs/ANALYSIS_CLUSTER_PROGRESS.md)
tracks the compatible version-one maintenance, diagnostics and capture interfaces.

| ID | Implementation | Verification or remaining evidence |
| --- | --- | --- |
| C3.1c | Explicitly enabled bounded worker and recorder retention on their existing owner threads. Atomic file publication precedes deletion, first receipt and evidence remain stable, and the central scan cursor persists. | SQLite tests cover interrupted receipt rollback, repeat execution, unavailable archive storage, disk reserve, unchanged normalized export, ACK boundary and reusable pages versus file size. Sample runtime cadence on the intended disks during commissioning. |
| D1 | Opt-in existing-first, local-first and local-only live routing. Optional revisioned operator policy. Shared presentation preserves actual source, cached depth, exact native history/profile and coherent sets, plus delay and HOLD. Legacy grading and only-move completeness gates remain separate. | Deterministic upgrade/loss and legal-line tests. Chromium tests cover wide, portrait and preview with delay, HOLD, correction, policy and auxiliary read parity. [Wide](evidence/analysis-native-live/wide.webp) · [Portrait](evidence/analysis-native-live/portrait.webp) |
| E1 | Worker maintenance v1 reads durable inhibit/pause, verifies one-use node-local reconciliation on dirty boots, and publishes a boot/journal-bound local readiness receipt. Streamer stages approved releases and verifies the launched worker over diagnostic mTLS before committing activation. | Linux dirty-boot/one-use recovery and streamer failure injection. Actual launchd domains, service-account permissions, approved ARM64 artifacts and diagnostic TLS material need separate provisioning and verification. |
| F1 | Added sanitized local queue/backpressure and cached/current depth diagnostics. The companion dashboard has an independent maintenance lane and sampled per-layout capture, writer/pipe and audio counters. | Streamer tests run stalled-maintenance and urgent stop concurrently. Desktop and 360 px fixture evidence is on #11. Actual ScreenCaptureKit/encoder/headroom needs the dual-output rehearsal. Automatic protection stays disabled. |
| G1 | Bounded Stockfish qualification and transcript output, approved MultiPV transcript profile, authenticated director-runtime route checks for both workers, read-only evidence command and commissioning runbook. | Linux smoke, loopback mTLS and transport fixtures exercise the commands. Real bridge/LAN routing, production container mTLS, launchd logout/reboot, ARM64 qualification and simultaneous load remain physical commissioning. |

Run from the director checkout on Linux with Node 24.22.3:

```sh
npm ci --offline
npm run check
npm run build
npm run build:analysis-worker
NODE_OPTIONS=--require=./tests/support/offline-fetch.cjs ANALYSIS_TEST_STOCKFISH="$engine" ANALYSIS_TEST_ENGINE_NAME='Stockfish 15.1' ANALYSIS_TEST_CHESSCTL="$streamer/chessctl" ANALYSIS_TEST_RELEASED_SAMPLE=1 ANALYSIS_TEST_ARCHIVE_CLI="$PWD/dist/analysis-archive.mjs" ANALYSIS_TEST_WORKER_CLI="$PWD/dist/analysis-worker.mjs" npm test
NODE_OPTIONS=--require=./tests/support/offline-fetch.cjs PLAYWRIGHT_BROWSERS_PATH="$browsers" npm run test:e2e
node dist/analysis-worker.mjs probe "$engine" "$(sha256sum "$engine" | cut -d' ' -f1)" 'Stockfish 15.1' --transcript "$evidence/uci.txt"
npm run test:endurance
git diff --check
```

Verification of published implementation `e6224b34903f289694df3625d1ab6111ef069a50`
(tree `7b7e7444d390b3661732365769ba7f10c951d35b`) and compatible streamer
`9d6bf2ba979ac67ba7e84aa991cafa17147d5e0f`: 199 Node tests passed, all 64
Chromium tests passed, and the accelerated eight-hour run repeated with the same
digest, one restart and zero measured schedule drift. The real Linux Stockfish
probe recorded 20 legal PV lines, nine coherent sets, 20,021 nodes and a 22-line
transcript. Linux type checking and both builds passed. The streamer passed 31
Python tests, four programme-audio tests and the desktop/mobile Chromium fixture.

The follow-up verifies live managed pause, same-engine resume with a new search
ID, deliberate inhibit releasing memory, and readiness bound to the live journal.
All 31 focused Node tests passed with external Fetch and WebSocket blocked and
real loopback mTLS enabled. Managed Darwin workers acquire an idle-sleep assertion
only during computation. The assertion's behavior on the installed Macs belongs
to the physical rehearsal.

The engine and Chromium paths refer to the pre-existing Linux Stockfish 15.1
and Playwright Chromium fixtures. Use the PR's checks for hosted verification.
Actual production network, release approval, host credentials and service modes
were not supplied. No deployment, network change or Mac benchmark occurred.
The [companion commissioning runbook](https://github.com/c0d3rb4b4/chess-stream/blob/feat/analysis-shadow-diagnostics/docs/ANALYSIS_COMMISSIONING.md)
records the remaining checks in rollout order.

| Date | Starting revisions | Outcome |
| --- | --- | --- |
| 9 Dec 2026 | Director `c420f59`, streamer `48bc14a` | Verified starting drafts, implemented scheduled retirement, native live policy, version-one host management and commissioning paths. Published on the existing draft branches. |
| 9 Dec 2026 | Director `e6224b3`, streamer `9d6bf2b` | Recorded paired verification and added the live maintenance gate regression, managed Darwin search sleep assertion and a WebSocket guard for offline test runs. |

## Previous continuation — normalized central history export, 9 December 2026

Continued [draft director #49](https://github.com/c0d3rb4b4/championship-chess-director/pull/49)
on `feat/native-analysis-worker` from `4fc533ae598879748a72e6f18b9987361cd971b5`.
Director main is `0b8cfc03`. No review submissions or unresolved threads on either
draft. Both hosted workflows at each starting head passed. Streamer
[draft #11](https://github.com/c0d3rb4b4/chess-stream/pull/11) remains at
`48bc14a80bf8510232b9e633c3516539c7f4aa89` on `feat/analysis-shadow-diagnostics`.
Its runtime and [canonical progress](https://github.com/c0d3rb4b4/chess-stream/blob/feat/analysis-shadow-diagnostics/docs/ANALYSIS_CLUSTER_PROGRESS.md)
are unchanged. Merge director first. Neither draft has merged or been deployed.

| ID | Implementation | Verification |
| --- | --- | --- |
| C3.1b.2 — meaningful-history export | Implemented bounded read-only export of observations, recorded gaps and ingest cursors. Atomic SHA-256 pages resume independently by section. | Linux SQLite and bundled CLI verified byte-identical exports across raw retirement, row and byte pagination, output conflict handling, deployment and lock checks. |
| C3.1c — scheduled retention | Planned. Offline raw retirement and compaction still require explicit action. | Pending crash/retry, disk-pressure and latency verification. |
| D1 / E1 / F1 | Native live provider policy, approved release installation and service maintenance, and streaming telemetry remain open. | Auxiliary wide, portrait and operator preview regression passed locally. |
| G1 | Physical commissioning requires separate authorization. | Both Macs, ARM64 binaries, production mTLS/container reachability, launchd recovery and off-air dual-output load are pending. |

`src/analysis/director/history-export.ts` exports original event IDs and fingerprints,
first receipt, normalized scores/PVs/depths and search/profile provenance. It keeps
terminal output and lifecycle evidence. Retired raw text is unnecessary for the export.
Cursors carry the deployment and section. The sweep requires one unchanged stopped
database or consistent backup. Releases are unchanged. No schema, wire protocol or
design change. See [commands and file format](ANALYSIS_JOURNAL_MAINTENANCE.md#export-normalized-central-history).

### Verification

Linux x64 / Node 24.22.3 tested local implementation
`73021db50eeccd433d48d453fedc7c157d37b405`. Published implementation
`05ab13644095073377005fd2d566c46a4a2dd284` has identical tree
`b88c690a04be6995b78a87fe5358bf5f8f2c495f`. Native Git HTTPS push lacked credentials.
Published via the connected GitHub API with an expected-head fast-forward.

```sh
npm ci --offline
npm run check
npm run build
npm run build:analysis-worker
node --import tsx --test tests/native-history-export.test.ts tests/native-central-raw.test.ts
analysis_probe_engine=/workspace/scratch/e11566ce96ef/engine/root/usr/games/stockfish
NODE_OPTIONS=--require=./tests/support/offline-fetch.cjs ANALYSIS_TEST_STOCKFISH="$analysis_probe_engine" ANALYSIS_TEST_ENGINE_NAME='Stockfish 15.1' ANALYSIS_TEST_CHESSCTL="$PWD/../chess-stream/chessctl" ANALYSIS_TEST_ARCHIVE_CLI="$PWD/dist/analysis-archive.mjs" ANALYSIS_TEST_WORKER_CLI="$PWD/dist/analysis-worker.mjs" npm test
NODE_OPTIONS=--require=./tests/support/offline-fetch.cjs PLAYWRIGHT_BROWSERS_PATH=/workspace/scratch/e11566ce96ef/test-browsers npm run test:e2e -- tests/browser/native-auxiliary.spec.ts
node dist/analysis-worker.mjs probe "$analysis_probe_engine" "$(sha256sum "$analysis_probe_engine" | cut -d' ' -f1)" 'Stockfish 15.1'
npm run test:endurance
git diff HEAD^ HEAD --check
```

Typecheck and both builds passed. All seven focused archive tests and all 194 Node
tests passed with zero skips, including real Stockfish over loopback mTLS and the
actual companion CLI. All three focused auxiliary programme browser cases passed.
The Stockfish probe returned 20 legal PV lines, nine coherent sets and 20,021 nodes.
Two accelerated eight-hour simulations matched with one restart and zero measured
scheduling drift. External providers were stubbed. The full browser suite, streamer-specific suites
and real-host rehearsals were outside this CLI-only change. Hosted verification is
tracked on [director #49 checks](https://github.com/c0d3rb4b4/championship-chess-director/pull/49/checks).

The initial hosted Demo slice failed because its Node suite builds the worker before
testing and builds the director bundle later. The history CLI regression now follows
the central raw test: it invokes the TypeScript entry point by default and uses the
bundle when `ANALYSIS_TEST_ARCHIVE_CLI` is set. Tested fix `84f8ebe2e36676709c3d726d567965e01958be84`
passed typecheck and all seven focused archive regressions in both modes. Runtime
implementation and bundle are identical to the revision exercised above.

### Next actions

1. Start C3.1c with one bounded, explicitly configured raw retention cycle in the
   worker/recorder ownership path, outside programme ticks. Reuse the existing verified
   file-before-receipt rules, honor worker ACKs, preserve projection and repair evidence,
   and test interrupted writes, duplicate execution and reclaimed-space accounting.
2. Continue D1 live provider selection only with provenance and exact-root release
   gates intact. Continue E1 with an approved release manifest and node-local
   inhibit/orphan reconciliation. F1 telemetry and physical G1 remain open.
3. Recheck branch CI and review feedback. Commissioning needs separately authorized
   host access, production credentials and an off-air window on both Macs.

| Date | Revisions | Outcome |
| --- | --- | --- |
| 9 Dec 2026 | `4fc533a` → `05ab136` | Added normalized central history export and regression coverage to #49. Streamer #11 unchanged. |

## Previous continuation — paired projection evidence repair, 9 December 2026

Continued [draft director #49](https://github.com/c0d3rb4b4/championship-chess-director/pull/49)
on `feat/native-analysis-worker` from `c96e988e08e2fbd33d7f1f18a4bc8df4f4028465`.
Main is `0b8cfc03`. No review comments or unresolved threads were present on either
draft. Both repositories' hosted workflows passed on their starting heads. The
[streamer progress](https://github.com/c0d3rb4b4/chess-stream/blob/feat/analysis-shadow-diagnostics/docs/ANALYSIS_CLUSTER_PROGRESS.md)
and [draft #11](https://github.com/c0d3rb4b4/chess-stream/pull/11) stay at
`48bc14a80bf8510232b9e633c3516539c7f4aa89`, branch `feat/analysis-shadow-diagnostics`.
The director still merges first. Neither PR has merged or been deployed.

| ID | Implementation | Verification |
| --- | --- | --- |
| C3.2c — paired backup evidence import | Implemented bounded offline export and atomic import for a missing immutable delivery with a surviving matching receiver receipt. | SQLite, bundled CLI and startup sweep regression passed on Linux. Actual Mac restore rehearsal pending. |
| C3.1b.2 — meaningful-history export | Pending. Preserve normalized scores and their provenance as a separate export. | Pending. |
| C3.1c / D1 / E1 / F1 / G1 | Scheduled retention, live native-provider policy, worker install/service maintenance, streaming telemetry and physical commissioning remain open. | No real-host validation this run. |

`src/analysis/director/evidence-repair.ts` checks the archive's deployment and each
exact envelope against the backup receipt. Import also checks the surviving
receipt and, for accepted deliveries, the linked feed event's identity, source,
root and original timestamps. An approved page digest and incident identify
the operation. The new ledger rows and incident receipt commit together. Repeating
the operation is safe. The import cannot repair missing receipts or conflicting
evidence, advances no ingest cursor and leaves historical gaps intact. Restart
still performs the bounded cross-database audit before allowing delivery.
[Offline recovery procedure](ANALYSIS_JOURNAL_MAINTENANCE.md#repair-missing-projection-evidence-from-a-paired-backup).

### Verification

Linux x64 / Node 24.22.3, locally tested `ccdfdf7984ac2a27573d3a930bbafdbabc770d6d`,
published implementation `4855db1eec6454318ac86dfdd1c092c84b35cdd0`, identical tree
`1742afaea58802e234cc4f93a258fd69b5d5015e`. HTTPS Git lacked push credentials.
The connected GitHub API publishes the identical tree to the existing feature branch
with an expected-head check.

```sh
npm ci
npm run check
npm run build
npm run build:analysis-worker
engine=/workspace/scratch/e11566ce96ef/engine/root/usr/games/stockfish
NODE_OPTIONS=--require=./tests/support/offline-fetch.cjs ANALYSIS_TEST_STOCKFISH="$engine" ANALYSIS_TEST_ENGINE_NAME='Stockfish 15.1' ANALYSIS_TEST_CHESSCTL="$PWD/../chess-stream/chessctl" ANALYSIS_TEST_ARCHIVE_CLI="$PWD/dist/analysis-archive.mjs" ANALYSIS_TEST_WORKER_CLI="$PWD/dist/analysis-worker.mjs" npm test
node dist/analysis-worker.mjs probe "$engine" "$(sha256sum "$engine" | cut -d' ' -f1)" 'Stockfish 15.1'
NODE_OPTIONS=--require=./tests/support/offline-fetch.cjs PLAYWRIGHT_BROWSERS_PATH=/workspace/scratch/e11566ce96ef/test-browsers npm run test:e2e -- tests/browser/native-auxiliary.spec.ts
NODE_OPTIONS=--require=./tests/support/offline-fetch.cjs PLAYWRIGHT_BROWSERS_PATH=/workspace/scratch/e11566ce96ef/test-browsers npm run test:e2e
npm run test:endurance
git diff HEAD^ HEAD --check
```

Typecheck, both builds and whitespace checks passed. All **192 Node tests**
passed with zero skips, including a real Stockfish worker over loopback mTLS and
the actual streamer CLI. Recovery verifies deep, local alternatives and scene
envelopes, missing and altered receipt evidence, an injected second-row failure,
repeat import, original first receipt and delay, HOLD and a corrected root. All
three focused wide/portrait/preview browser tests passed in isolation. The full
Playwright run then passed all **63 browser tests**, including the 60-second delay
rehearsals. Generated captures were excluded from the change. The native Linux probe
returned 20 legal PV lines, nine coherent sets and 20,021 nodes. Two accelerated
eight-hour runs matched with one restart and zero measured drift. External provider
calls were stubbed. The companion runtime and its own separate suites were not
changed or rerun. See [director hosted checks](https://github.com/c0d3rb4b4/championship-chess-director/pull/49/checks).

### Next actions

1. Implement C3.1b.2 in the director archive CLI. Export normalized history in
   bounded, resumable pages with original identity, receipt, lifecycle/score/PV
   provenance and recorded gaps. Test export before and after raw retirement and
   verify that no source observations, cursors or programme projections are rewritten.
2. Continue E1 in the streamer only after specifying the approved release manifest
   and independent node-local inhibit/orphan contract. Keep service lifecycle
   separate from streamer actions and the director in shadow/default-off mode.
3. Production mTLS through the container, both real network paths, actual launchd
   behavior, ARM64 engine qualification and dual-output/audio load remain blocked
   on separate authorization and an off-air window on both Macs.

### Run log

| Date | Revisions | Outcome |
| --- | --- | --- |
| 9 Dec 2026 | `c96e988` → `4855db1` | Implemented and verified C3.2c on draft #49. Streamer #11 has no new dependency. |

## Previous continuation — audited worker generation repair, 9 December 2026

Resumed director `1be34d21ddea3a5332bb9872cf3fb783562a5699` on
`feat/native-analysis-worker`, [draft #49](https://github.com/c0d3rb4b4/championship-chess-director/pull/49).
Director main remains `0b8cfc03`. The [streamer progress](https://github.com/c0d3rb4b4/chess-stream/blob/feat/analysis-shadow-diagnostics/docs/ANALYSIS_CLUSTER_PROGRESS.md)
and [draft #11](https://github.com/c0d3rb4b4/chess-stream/pull/11) remain at
`48bc14a80bf8510232b9e633c3516539c7f4aa89`, branch `feat/analysis-shadow-diagnostics`.
Both streamer workflows passed on that revision. Merge director first. No review feedback
was present in the PR discussions. The streamer code and operator/CLI interface are unchanged.
Neither PR is merged or deployed.

| ID | Implementation | Verification |
| --- | --- | --- |
| C3.2a — worker generation repair | Implemented for a worker backup behind the director's committed cursor. Offline repair verifies the exact standalone backup digest, preserves the old file, and publishes a clean replacement with a new journal ID and provenance at sequence one. | SQLite and bundled CLI fixtures verify repeat repair, invalid provenance, lock exclusion, stale ACKs, and finite-budget refusal. |
| C3.2b — director adoption | Implemented explicit offline authorization and authenticated genesis matching. The old generation and its committed history are preserved. The gap, adopted genesis and new cursor commit together. | SQLite injected transaction failure and loopback mTLS passed. Before authorization the deep director acquired no lease. After authorization it acknowledged the new generation. |
| C3.2c — paired backup evidence import | Pending. Existing projection recovery remains fail-closed when immutable evidence is absent. | Pending. |
| C3.1b.2 / D1 / E1 / F1 / G1 | Normalized-history export, scheduled retention, live native provider selection, installation/service maintenance, streaming telemetry and physical commissioning remain open. | No physical verification or live actions this run. |

`src/analysis/journal-repair.ts` creates the standalone replacement under the
stopped-worker lock. `src/analysis/director/archive.ts` authorizes and adopts
the successor under the central archive lock. Both recorders check the new
generation over mTLS. The local demand controller waits for the recorder to
commit its genesis on the current boot before leasing it. Ordinary worker
journals retain schema 4. Repaired journals use schema 5 to prevent older workers
from bypassing the finite-budget restriction. A repaired journal is a cold start.
Automatic demand remains eligible under existing gates. Finite budgets cannot
be recovered from a missing interval and are refused on the repaired journal.
[Commands and rollback procedure](ANALYSIS_JOURNAL_MAINTENANCE.md#repair-a-worker-restored-behind-its-acknowledged-cursor).

### Verification

Tested Linux x64 / Node 24.22.3 implementation `a565b810ae8b98f9866affb02206fdf9799a2e48`,
tree `b0edee75cd071715398582f2208a56ae7f22d32f`. Published as
`5fedecd150edbfc90585e67ce1595e678b8b136f` with the identical tree. HTTPS Git
lacked push credentials. The connected API advances the existing feature branch
with an expected-head check. External provider fetches were
stubbed offline. SQLite, HTTP/TLS, Stockfish and the companion CLI were real.

```sh
npm ci
npm run check
npm run build
npm run build:analysis-worker
engine=/workspace/scratch/e11566ce96ef/engine/root/usr/games/stockfish
NODE_OPTIONS=--require=./tests/support/offline-fetch.cjs ANALYSIS_TEST_STOCKFISH="$engine" ANALYSIS_TEST_ENGINE_NAME='Stockfish 15.1' ANALYSIS_TEST_CHESSCTL="$PWD/../chess-stream/chessctl" ANALYSIS_TEST_ARCHIVE_CLI="$PWD/dist/analysis-archive.mjs" ANALYSIS_TEST_WORKER_CLI="$PWD/dist/analysis-worker.mjs" npm test
node dist/analysis-worker.mjs probe "$engine" "$(sha256sum "$engine" | cut -d' ' -f1)" 'Stockfish 15.1'
NODE_OPTIONS=--require=./tests/support/offline-fetch.cjs PLAYWRIGHT_BROWSERS_PATH=/workspace/scratch/e11566ce96ef/test-browsers npm run test:e2e -- tests/browser/native-auxiliary.spec.ts
npm run test:endurance
git diff HEAD^ --check
```

Dependency install, typecheck, both builds and whitespace check passed. All **190 Node
tests** passed with zero skips. The three focused wide/portrait/preview browser checks
passed. Linux Stockfish 15.1 produced 20 legal PV lines, nine coherent sets and 20,021
nodes in the native probe. Two accelerated eight-hour runs matched their digest,
with one restart and zero measured drift. The full browser suite and screenshots are left to
[hosted checks](https://github.com/c0d3rb4b4/championship-chess-director/pull/49/checks).
No Mac service, filesystem power-cut or real broadcast load tests were run.

### Next concrete task

Start C3.2c in `src/analysis/director/projection-recovery.ts` and `archive.ts`.
Use a stopped, consistent paired backup fixture to export and authorize missing
immutable projection delivery evidence. Verify original fingerprints, identities,
receipt and eligibility timestamps, and disposition. Exercise tampered and partial
imports, interrupted commit, repeat import, and HOLD and corrected-root cases.
Never synthesize unknown evidence or move the committed cursor to make an import
fit. Normalized-history export and the companion's independent installation and
orphan management can proceed without the physical Macs. Production TLS/container
paths, actual launchd modes, and both Macs' dual-output and audio qualification
require separate authorization.

### Run log

| Date | Revisions | Outcome |
| --- | --- | --- |
| 9 Dec 2026 | `1be34d2` → tested `a565b81` | Continued director #49 with C3.2a/b worker repair and director adoption. All 190 Node tests, three focused browser checks and the real Linux engine probe passed. Streamer #11 unchanged. |

## Previous continuation: central raw archive, 9 December 2026

Resumed director `0707b0ef1e80054cd3002a72d8f7e307de91743d` on
`feat/native-analysis-worker`, [draft #49](https://github.com/c0d3rb4b4/championship-chess-director/pull/49).
Main remains `0b8cfc03a620ffb00e81e0bfad5439fd6efaedab`. PR discussion showed no reviews
or unresolved feedback on either draft. Both hosted PR workflows passed on the
director baseline. The [streamer progress](https://github.com/c0d3rb4b4/chess-stream/blob/feat/analysis-shadow-diagnostics/docs/ANALYSIS_CLUSTER_PROGRESS.md)
and [draft #11](https://github.com/c0d3rb4b4/chess-stream/pull/11) remain at streamer
`48bc14a80bf8510232b9e633c3516539c7f4aa89`, branch `feat/analysis-shadow-diagnostics`.
Both streamer PR workflows passed there. Merge director first. No change to the
streamer runtime or the shared diagnostics contract. Neither PR is merged or deployed.

| ID | Implementation | Verification |
| --- | --- | --- |
| C3.1b.1 — central raw retention | Implemented offline bounded export, verification, transactional retirement, inventory and compaction. Raw UCI `info` defaults to a 30-day receipt window. Normalized history, terminal lines, original fingerprints, receipt times, stream cursors, gaps and all projection evidence remain in the database. | Local Linux build and SQLite/CLI tests passed, including loss of the file, verification with a backup copy, transaction rollback, exact duplicate replay, cache backfill and paired database restore. |
| C3.1b.2 — archive automation and meaningful history | Pending. Automatic windowing and longer-term meaningful-history archival/export need a maintenance schedule, monitored quotas, and measured backup/restore behavior. | Pending. |
| C3.2 — evidence/journal generation repair | Pending. The immutable delivery ledger remains online and repairs still fail closed when evidence is absent. | Pending. |
| D1 / E1 / F1 / G1 | Gated auxiliary rehearsal remains available. Live provider selection, independent installation and service management, capture/audio telemetry, and commissioning remain open. | No live provider validation, Mac maintenance, deployment, network change or commissioning this run. |

`src/analysis/director/raw-archive.ts` owns the retention boundary and versioned
manifest. `archive-cli.ts` is bundled as `dist/analysis-archive.mjs`. The live
recorder and offline CLI share `archive-lock.ts`. Export publishes a durable
hash-named page before retirement. Retirement matches each full row and commits
the raw-field change and receipt together. The existing event fingerprint still
validates worker replay. The cache backfill and both paired-database restore
directions are covered against retired raw observations. The director schema
remains 1 with an additive receipt table, and no worker version, wire or release
gate changes. See [central archive commands and constraints](ANALYSIS_JOURNAL_MAINTENANCE.md#central-director-archive).

### Verification

Tested implementation `f7f7b238fb4bbeaa5b121162d227b676df9d50a5`, tree
`30ed79acaec0eecb4335e8affbc51aa423c84645`, in Linux x64 with Node 24.22.3.
Published implementation `91babdd41c352d1dc062b5de47bf44249d790b76` has the identical tree. HTTPS Git could fetch but lacked push credentials, so the existing feature branch advanced through the connected GitHub API with an expected-head check and without force.
The work environment used a previously installed Debian Stockfish 15.1 binary.
External chess providers were stubbed offline while SQLite, localhost HTTP/TLS,
the engine and the actual companion CLI ran normally.

```sh
npm ci
npm run check
npm run build
npm run build:analysis-worker
node --import tsx --test tests/native-central-raw.test.ts tests/native-local-results.test.ts tests/native-projection-recovery.test.ts
engine=/workspace/scratch/e11566ce96ef/engine/root/usr/games/stockfish
NODE_OPTIONS=--require=./tests/support/offline-fetch.cjs ANALYSIS_TEST_STOCKFISH="$engine" ANALYSIS_TEST_ENGINE_NAME='Stockfish 15.1' ANALYSIS_TEST_CHESSCTL="$PWD/../chess-stream/chessctl" ANALYSIS_TEST_ARCHIVE_CLI="$PWD/dist/analysis-archive.mjs" npm test
node dist/analysis-worker.mjs probe "$engine" "$(sha256sum "$engine" | cut -d' ' -f1)" 'Stockfish 15.1'
NODE_OPTIONS=--require=./tests/support/offline-fetch.cjs PLAYWRIGHT_BROWSERS_PATH=/workspace/scratch/e11566ce96ef/test-browsers npm run test:e2e -- tests/browser/native-auxiliary.spec.ts
npm run test:endurance
git diff HEAD^ --check
```

Dependency install, typecheck, both builds and whitespace check passed. **12/12**
focused tests and **186/186** full Node tests passed with no skips, including the
bundled central CLI, real Stockfish over loopback TLS and the sibling's actual
`chessctl`. The probe produced 20 legal PV lines, nine coherent sets and 20,021
nodes. **3/3** targeted browser tests passed on shared candidate, variation and
replay release across wide, portrait and operator preview. No new visual evidence
was generated because this changes archive maintenance only. The full browser
suite and captures are covered by hosted checks and were not repeated locally.
Accelerated endurance ran two eight-hour simulations with the same
`b8fc76f33e764f6fb0351b655ccf2678dcee67461828af053cadaf2aac7fd212` digest,
one restart and zero reported worst drift per run. Linux fixture results do not
qualify ARM64 binaries, production TLS, power-loss recovery or streaming load.
[Hosted checks](https://github.com/c0d3rb4b4/championship-chess-director/pull/49/checks)
on the new implementation and handover should be rechecked before merge.

### Next concrete task

Start C3.2 with audited journal-generation repair in `src/analysis/journal-db.ts`,
`journal-retention.ts` and the director's cursor reconciler in `archive.ts`.
Use a stopped fixture restored below a previously acknowledged cursor. Require
an explicit provenance record and a fresh journal identity before adopting it,
keep the previous generation's evidence and cursor, and exercise old lease,
wrong generation, repeat repair and crash-before-commit paths. Then design
explicit projection evidence import from a consistent paired backup. Never
advance a cursor over an unexplained gap. C3.1b.2 normalized-history export and
alarm sizing can proceed independently. Physical tests require separately
authorized access to both Macs, real launchd/service modes, container TLS over
LAN and Thunderbolt, and an off-air dual-output and audio rehearsal.

### Run log

| Date | Revisions | Outcome |
| --- | --- | --- |
| 9 Dec 2026 | `0707b0ef` → `91babdd4` | Continued director #49 with C3.1b.1 offline central export, verified retirement, inventory and compaction. Passed 186 Node tests, three release browser checks, native Linux probe and repeat endurance. Streamer #11 is unchanged. |

## Previous continuation: worker spool archive, 9 December 2026

Resumed exact upstream `ef8a54a2fdee8676fac7a4016def7b849bd8e6b6` on existing draft
[#49](https://github.com/c0d3rb4b4/championship-chess-director/pull/49), branch
`feat/native-analysis-worker`. All three baseline hosted checks passed; neither draft
has unresolved review threads. Main still has the design baseline and no progress file.
Native Git DNS is unavailable here; the connected API supplies exact files and publishes
normal child commits with an expected-head guard. Local `a419def` is a verification
snapshot, not upstream history, and must not be pushed over the shared branch.

| ID | Implementation | Verification |
| --- | --- | --- |
| C3.1a — stopped worker spool export/retirement | Implemented local-console bounded export, ACK/age/evidence-checked retirement, atomic replay floor/receipt, cached result and finite-account preservation, and explicit offline compaction. | Eleven focused SQLite/CLI tests pass in Windows x64 / Node 24.15.0. Final broader results and tested revision follow below. |
| C3.1b — central history and online retention | Planned. No central event, meaningful history or immutable delivery evidence is pruned. Automatic/configurable windowing and archive inventory remain. | Not claimed. |
| C3.2 / E1 / F1 / G1 | Generation/evidence import repair, installation/release/orphan management, streaming telemetry and real-host commissioning remain pending. | No deployment, network change, host restart, new engine smoke or Mac measurement. |

`src/analysis/journal-retention.ts` implements the maintenance boundary and archive format;
`index.ts` exposes `archive export`, `archive retire` and `archive compact`.
`journal-db.ts` migrates to schema 4 and preserves decimal high-water identities after
full retirement. The original worker exclusive lock prevents racing a live writer.
Retirement requires a clean parked stop and does not reset any fence or job budget.
See [maintenance commands and rollback implications](ANALYSIS_JOURNAL_MAINTENANCE.md).
No HTTP/streamer contract, audience switch or design deviation is introduced.

Streamer #11 remains unchanged at `48bc14a80bf8510232b9e633c3516539c7f4aa89`, with
the [same companion progress](https://github.com/c0d3rb4b4/chess-stream/blob/feat/analysis-shadow-diagnostics/docs/ANALYSIS_CLUSTER_PROGRESS.md)
and director-first merge order. Its historical references to pending audience selection
are superseded by this director record's already implemented default-off auxiliary gate;
live provider selection remains pending. Companion runtime tests are not rerun for this
director-only change.

Next: extend C3.1b in `src/analysis/director/archive.ts` with explicit retention classes
and verified export before any pruning. Preserve `projection_delivery_evidence` and
receipt reconciliation, meaningful score/PV/lifecycle history, first receipt and gaps.
Test central export/retirement interruption and paired-restore recovery; then implement
audited archive import/generation repair. Worker automatic retention and retention
configuration remain separate follow-ups. Independent software work remains available.
Physical commissioning still requires separately authorized access to both Macs,
production TLS/container routes, ARM64 engine qualification, service/logout/reboot and
dual-output/audio/load rehearsals. Both drafts remain unmerged and undeployed.

### Spool archive verification and published revision

Tested local implementation `045629d2ac5f95803d321520040beb777ceb47ff`, published as
normal upstream child `80729f9668ef616846c1321eab50abef9d0685e7` of `ef8a54a2`.
The seven published blobs match the tested local files. Local commits descend from a
verification snapshot; the upstream commit preserves the actual shared history. This
verification note is a documentation-only follow-up, not its own tested-code SHA.

Windows x64, Node 24.15.0; exact locked dependencies already installed:

```powershell
npm.cmd run check
npm.cmd run build
npm.cmd run build:analysis-worker
node --import tsx --test tests/native-retention.test.ts
$env:NODE_OPTIONS='--require=./tests/support/offline-fetch.cjs'
$testFiles=Get-ChildItem tests/*.test.ts | Where-Object Name -NotIn @('native-journal.test.ts','native-worker-service.test.ts','music-folder.test.ts') | ForEach-Object FullName
node --import tsx --test @testFiles
npm.cmd run test:endurance
git diff --check
```

Typecheck, both builds and whitespace check passed. The final focused suite passed
**11/11**; the final broader applicable suite passed **165/165**, zero failures/skips.
Tests use real SQLite and execute all three bundled maintenance commands against a
stopped fixture journal. They cover lock exclusion, wrong identities, unacknowledged
rows, stale fences after reboot, export without retirement, duplicate retirement,
altered manifests, age/page/byte limits, decimal ordering through 9–10, cursors beyond
JavaScript's safe integer range, full-prefix retirement without identity reuse,
cached depth-24 results and finite charges, schema-3 migration, failed-receipt transaction
rollback, physical file compaction and director reconnect versus receiver rollback.
Existing paired projection-recovery tests are included; the central delivery ledger
is unchanged. These are deterministic development fixtures, not a power-cut rehearsal.

The endurance command completed two accelerated eight-hour simulations with identical
`b8fc76f33e764f6fb0351b655ccf2678dcee67461828af053cadaf2aac7fd212` digests, one restart
per simulation and zero reported worst drift. An early byte-bound fixture exposed
lexicographic sequence ordering; qualifying `ORDER BY events.seq` fixed it before the
passing final runs. The Windows archive flush uses a writable descriptor as required
by that platform. Neither issue remains unresolved.

Not run locally: Unix executable/TLS/crash suites (`native-journal.test.ts` and
`native-worker-service.test.ts`), the previously established sandbox-denied symlink
fixture (`music-folder.test.ts`), browser captures (no UI change), sibling Python/CLI
checks (no streamer runtime change), or a real-engine smoke (no approved native Windows
binary). No physical Mac, ARM64, deployed TLS/container, power-loss, archive-size/load
or streaming-performance validation is claimed. Hosted Linux typecheck, worker build
and full `npm test` passed on implementation `80729f96` in both push and PR workflows
([push verification](https://github.com/c0d3rb4b4/championship-chess-director/actions/runs/48312480703),
[PR verification](https://github.com/c0d3rb4b4/championship-chess-director/actions/runs/48312494239)).
This includes scripted-engine TLS/crash suites excluded locally; it is not a new real
Stockfish or sibling-CLI smoke claim. Browser/capture workflows were still running,
with no reported failure, at final inspection. Documentation-only follow-up checks
may still be queued/running; recheck the exact head's PR checks before continuing.

| Date | Revisions | Outcome |
| --- | --- | --- |
| 9 Dec 2026 | `ef8a54a2` → `80729f96`; local tested `045629d` | Implemented C3.1a stopped-worker spool export/retirement/compaction, eleven focused tests and schema-4 replay floor. 165 applicable tests and accelerated endurance passed. Continued #49; streamer unchanged. Next C3.1b central history export with delivery evidence preserved. |

**Updated 9 December 2026.** Both worker journals and local projections are recorded in shadow. The operator can inspect retained deep scores, admitted candidate/variation/replay scores and now coherent live alternatives for the released board. Live-only read grants renew without restarting the unchanged search. Legacy ownership remains the installation default; native demand admission is separately opt-in. Auxiliary candidate, variation and replay scores can be published to both orientations and preview only during an explicitly enabled rehearsal. Live native provider promotion remains in shadow. Neither PR has merged and neither Mac has been deployed or commissioned.

## Continuation point

| Repository | Baseline, branch and tested implementation |
| --- | --- |
| Director | Main `0b8cfc03a620ffb00e81e0bfad5439fd6efaedab`. Continue [draft PR #49](https://github.com/c0d3rb4b4/championship-chess-director/pull/49), `feat/native-analysis-worker`. Latest continuation resumed `1be34d2`. See the audited worker generation repair above. |
| Streamer | Main `9624f537397fec7cf6ccf89af0c788bd2db0f9e6`. Continue [draft PR #11](https://github.com/c0d3rb4b4/chess-stream/pull/11), `feat/analysis-shadow-diagnostics`. Companion CLI tested unchanged at `0eaa2c055068527d44f97fd41e5c25244ee198d5`; documentation synchronized at `48bc14a80bf8510232b9e633c3516539c7f4aa89`. [Streamer progress](https://github.com/c0d3rb4b4/chess-stream/blob/feat/analysis-shadow-diagnostics/docs/ANALYSIS_CLUSTER_PROGRESS.md). |

Merge the director API first. An older director reports diagnostics unsupported. Recheck both PR heads, reviews and checks before continuing. No unresolved review threads were found in either PR. Progress-only commits may follow the tested code revisions.

The [design](ANALYSIS_CLUSTER_DESIGN.md) governs implementation. This branch corrects the inventory of replay scoring in sections 3.1 and 6.6. The two existing embedded launch sites are the live fallback and variation scorer. `MatchHistory.boardScore` reads archived scores for a matching game, ply and FEN. Native replay demand admission retains that lookup and requests missing frame evaluations through the shared programme owner. The broadcaster now records eligible replay scores separately in shadow. The archive-first audience lookup has not changed.

## Stage status

| ID | Implementation | Verification |
| --- | --- | --- |
| A1 — identity and profiles | Implemented standard-chess history replay, canonical keys, history completeness, role ceilings, binary and architecture fingerprints, and separate finite/infinite contracts. | Linux tests cover transpositions, counters, castling, en passant, promotion, repeated positions, terminal roots and rejected inputs. |
| A2 — UCI actor | Implemented separate worker bundle, approved executable check, option discovery, idle-only reconfiguration, generation/search IDs, stop barrier, cold retry, release and shutdown. | Scripted A→B→C, unsolicited ready output, split lines, stop timeout and late old-generation output. Both worker roles exercised with native Linux Stockfish. |
| A3 — observations | Implemented legal PV replay, side-to-move and White scores, bounds, WDL, 64-bit counters and release-specific coherent sets. | Captured a real mixed-depth final emission. The last coherent set stays at depth 9 when rank one reaches 10. A new Mac binary needs its own transcript qualification. |
| B1 — local scheduling | Implemented one-process in-memory queue, purpose and priority, coalescing, bounded slices, aging, expiry, milestones, no-progress backoff, cached/current views and cumulative finite accounting within a worker lifetime. | Deterministic time, late nodes, shared/cancelled requests, budget exhaustion, cached depth 24/current depth 3, and unchanged searches tested. Local probe uses this slot. |
| B2 — durable demands and accounting | Implemented revisioned demand sets, durable pre-go reservations, cumulative charges, immutable dispatch origin and cached observation references. | SIGKILL before go and during a finite dispatch, cold cache recovery, atomic rejection, clock/priority rebind and disconnected grace tested on Linux. |
| B3 — ownership and callers | Persisted owner/intent, guarded WASM children, fenced native park/arm, CLI reversal and shared live/candidate/variation/replay demand admission implemented. The archive lookup and delivery to the shadow broadcast journal are implemented. Released scalar reads support operator inspection and gated auxiliary rehearsal. Live audience source selection remains pending. | Linux TLS and real engine, competing lease, director SIGKILL between receipt and final commit, child surviving its original pool, corrected raw root ahead of delayed release, duplicate inputs and cold rebind verified. No production cutover. |
| C1 — deep worker control | Implemented mTLS, certificate role mapping, bounded requests, explicit listeners, leases, fences, idempotent deep assignments, TTL/grace, desired/actual status and fenced ACKs. | Ephemeral TLS identities over loopback, competing/stale owners, rebind without restart, reboot, changed boot/fence and persisted revision tested. |
| C2 — worker journal and replay | Implemented dedicated SQLite writer, WAL/FULL, stable generation and decimal sequence, bounded history, SSE tail, ACK watermark, exclusive journal lock, storage/backlog inhibition and interrupted-search/gap records. | Killed a writer process after commit and before ACK. Recovered the same event identity and recorded gaps. Tested cursor ordering across 9→10, missing sequence, quota failure, and a commit after SSE attachment. |
| C3 - local API and remaining recovery | Local mTLS demands endpoint and deep fenced path reconciliation implemented. C3.1a stopped-worker export/retirement/compaction and C3.1b.1 stopped-director raw archive maintenance are implemented. C3.2a/b audited worker repair and director adoption and C3.2c paired evidence import are implemented. Automatic retention, normalized-history export and multiple approved runtime resource profiles remain. | Worker and central SQLite/CLI suites pass locally, including paired restore and native loopback integration. Physical path tests pending. |
| D1 — director ingest and projection | **Partial.** Validated raw-root shadow coordinator, one durable analysis writer for both worker journals, independent contiguous cursors, revision-specific local dispatch membership, first receipt, operator diagnostics and persisted shadow controls implemented. Deep shadow outbox, atomic broadcast receipts and indexed retained-score reads implemented. Local demand-bound reads and offline index backfill are implemented and verified in Linux. Local outbox delivery, per-scene validation and atomic broadcast receipts are now implemented in shadow. Indexed candidate, variation and replay reads now feed off-air operator inspection. Released coherent-set reads now feed operator diagnostics. Bounded two-way broadcaster/archive restore reconciliation is implemented in shadow; Auxiliary projection is separately gated for rehearsal. Worker generation repair is verified in Linux. Offline projection-evidence import is verified in Linux. Live audience provider selection remains. | Two-route TLS reattachment retained search/generation. Fresh authority, corrections, duplicate receipt, gap resnapshot, pressure and operator-control tests passed. Deep delivery tested against a real Linux worker, crash boundaries and the real director release/HOLD/refill path. Production publication stays disabled. |
| E1 / F1 — management and telemetry | **Partial.** Streamer status, runtime doctor, owner inspection, revisioned rehearsal transfer and read-only Broadcast Control panel implemented. Installation, maintenance, release inventory and streaming telemetry pending. | Actual CLI → director → mTLS worker test, stalled probe during an emergency stop, browser regression and desktop/mobile captures passed. Host commissioning remains outstanding. |
| G1 — commissioning | Pending separately authorized physical work. | No physical validation, deployment, performance result or ownership transfer on either Mac. |

## Implemented interfaces

- `src/analysis/contracts.ts`, `observations.ts` and `engine.ts` define the reusable identities, parser and UCI actor. An actual `go` receives a new search ID. A clock anchor rebind keeps its existing search. The verified worker architecture travels with the profile.
- `src/analysis/local-queue.ts` and `local-slot.ts` schedule one actor. Reads are synchronous and have no admission side effects. An exact scalar can use rank one from a compatible MultiPV search. A two-line request requires a coherent set. Fixed-budget batches have their own identity.
- `src/analysis/service.ts`, `wire.ts` and `control.ts` expose the exclusive deep slot and the opt-in local demands endpoint. See [local queue contract](ANALYSIS_LOCAL_QUEUE.md). `journal.ts`, `journal-writer.ts` and `journal-db.ts` own the durable event stream. The two output bundles must be siblings so the worker can load its SQLite writer.
- `src/server/legacy-stockfish.ts` owns embedded child admission. `src/server/providers/stockfish-backup.ts` and `src/server/variation-scores.ts` both use it. Search admission closes synchronously on drain. A successful drain means all tracked children emitted `close`.
- The development commands are `npm run build:analysis-worker`, `node dist/analysis-worker.mjs probe "$STOCKFISH_PATH" "$STOCKFISH_SHA256" "$STOCKFISH_UCI_NAME"` and `node dist/analysis-worker.mjs serve /absolute/path/to/installation.json`. The probe is an explicit off-air, finite local run. The server starts idle and accepts work only after an authenticated lease and current assignment.
- `WorkerConfig` in `service.ts` defines the installation file. Supply a worker ID, explicit listener IPs and port, absolute paths to the pinned executable, journal, CA and server key/certificate, the approved deep node profile, and client certificate SHA-256 fingerprints with roles. Only a coordinator principal maps to a coordinator ID. `tests/native-worker-service.test.ts` constructs a working isolated example. Provisioning production assets belongs to E1.
- Deep clients use the version-one health, capabilities, status, leases, deep assignment, history, events and ACK routes in design §8. The wire root includes `history` (`full` or `from-fen`), canonical FEN, moves and position key. Replies distinguish durable acceptance from the actual engine state. History/SSE authorization and cursor continuity apply on every configured address.

## Earlier queue and deep-shadow implementation

- `src/analysis/local-ledger.ts`, `durable-slot.ts`, `local-queue.ts`, `wire.ts`, `service.ts` and the journal writer implement the [local queue API](ANALYSIS_LOCAL_QUEUE.md). Accepted replacements record scene, authority, history, job and subscription membership. A reservation commits before go. A clean search end commits its actual charge. An open finite reservation after a crash stays incomplete, even if the crash was just before go.
- `src/server/game-feed.ts` emits only newly validated raw roots. `src/analysis/director/` owns the TLS client, coordinator, archive and deployment lock. Observation and cursor commit before ACK. Replay preserves the first receipt. A restored receiver behind its ACK blocks, persists a status snapshot and never advances its cursor over a gap.
- `src/server/shadow-analysis.ts`, `store.ts`, `broadcast.ts`, `http.ts` and `src/client/analysis-shadow.ts` implement a persisted revisioned shadow switch, sampled engine status and an explicit no-lease runtime doctor. Optional Compose wiring and [shadow installation notes](ANALYSIS_REMOTE_SHADOW.md) cover container secret mounts. [Desktop](evidence/analysis-shadow/operator-1440.png) and [360 px](evidence/analysis-shadow/operator-360.png) captures show fixture telemetry.
- The streamer uses `analysis_control.py`, `chessctl`, `chess_control_web.py` and `dashboard/` for read-only inspection. Stream control and worker diagnostic sampling run independently. The director remains the sole owner of analysis demand and delay.

## Earlier verification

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

## Previous ownership implementation and verification

- `src/server/local-transfer.ts`, `legacy-stockfish.ts`, `store.ts`, `scripts/variation-scores.cjs` and the worker control/journal code persist transfer intent, drain both allocation types and leave the owner at none on ambiguous release. State and lock files belong to the same installation. Worker boot checks and a new lease fence protect re-entry.
- `src/server/broadcast.ts`, `game-feed.ts`, `local-analysis.ts` and `src/analysis/director/local-{needs,thread}.ts` build the local demand set independently of viewer reads. The worker thread reconstructs full histories, checks scene frames, limits prefetch and renews its lease. The worker records observations even though the director does not publish them. No change to stream lifecycle or scoring datasets.
- `GET/POST /api/operator/analysis/local-owner` and streamer `analysis owner` / `analysis transfer` are the rehearsal controls. See [protocol and switches](ANALYSIS_LOCAL_QUEUE.md). `ANALYSIS_LOCAL_REHEARSAL_CONFIG` enables transfers. `ANALYSIS_LOCAL_DEMAND_SHADOW=1` additionally enables automatic demand submission under native ownership. Neither is enabled by default.
- Tested director `74c4d453f16a83f7e44a4e95868796736e217d57` with streamer `f2bff36` on Linux x86-64, Node 24.22.3. `npm run check`, `npm run build`, `npm run build:analysis-worker` passed. `ANALYSIS_TEST_CHESSCTL=$PWD/../streamer/chessctl ANALYSIS_TEST_STOCKFISH=/workspace/scratch/e11566ce96ef/engine/root/usr/games/stockfish ANALYSIS_TEST_ENGINE_NAME='Stockfish 15.1' npm test` passed **154/154, zero skipped**. Substitute absolute fixture paths in a fresh checkout. The published implementation trees match the tested trees. A second run of `node --import tsx --test tests/native-worker-service.test.ts` with the scripted engine passed six tests and skipped the two optional sibling CLI tests. Both CLI tests ran in the full suite.
- The CLI integration actually ran Python → director HTTP → local worker mTLS → Linux Stockfish. It exercised active MultiPV, rejected rollback during a competing lease, reported owner none, then reacquired and proved process exit before restoring legacy. Another test killed the director after worker park but before its own commit. Running, cached, and physical-host assertions remain separate.
- `PLAYWRIGHT_BROWSERS_PATH=/workspace/scratch/e11566ce96ef/test-browsers npm run test:e2e` and `npm run test:endurance`: 60 browser tests passed (4.8 minutes). The accelerated eight-hour run restarted once, reported zero worst scheduling drift and reproduced its digest. The native Linux probe at the ownership implementation used the previously pinned binary and returned 20 legal PV lines, nine coherent sets and 20,021 nodes. No new UI was introduced. No physical path, ARM64 transcript, on-air performance or production service was tested.
- On the streamer, `python3 -m unittest discover -v` passed 24, `node --test tests/programme-audio.test.cjs` passed four, and `NODE_PATH=$PWD/../director/node_modules PLAYWRIGHT_BROWSERS_PATH=/workspace/scratch/e11566ce96ef/test-browsers node --test tests/control-browser.test.cjs` passed. Python compilation and shell syntax checks passed. Hosted macOS audio/dashboard and ARM container preview passed on the streamer implementation.

## Central recording verification, 9 December 2026

Continued the existing draft with no review threads. `src/analysis/director/local-recorder.ts` tails local replay/SSE on the existing shadow archive thread. The local demand coordinator alone sends fenced ACKs. The recorder checks the configured identity, profile, boot, recording health and contiguous cursor. An idle/parked worker can be ingested without taking a lease. Operator diagnostics expose a separate local recording state. `archive.localLineage` looks up dispatch origin and subscriptions at an explicit revision. The production defaults, broadcast feed, engine budgets and streamer interface remain unchanged. See [configuration and limits](ANALYSIS_LOCAL_QUEUE.md). This run adds indexes compatible with archive schema 1. No design change.

Verified published implementation `5684fd2` (identical tree to the tested local commit). Linux x86-64, Node 24.22.3, companion CLI from streamer `d754f29`.

```sh
export ANALYSIS_TEST_CHESSCTL="$PWD/../chess-stream/chessctl"
export ANALYSIS_TEST_STOCKFISH=/workspace/scratch/e11566ce96ef/engine/root/usr/games/stockfish
export ANALYSIS_TEST_ENGINE_NAME='Stockfish 15.1'
npm ci
npm run check && npm run build && npm run build:analysis-worker
node --import tsx --test tests/native-*.test.ts tests/game-feed.test.ts tests/director.test.ts
node dist/analysis-worker.mjs probe "$ANALYSIS_TEST_STOCKFISH" "$(sha256sum "$ANALYSIS_TEST_STOCKFISH" | cut -d' ' -f1)" 'Stockfish 15.1'
```

Both builds and typecheck passed. All 48 focused tests passed with zero skipped. The simultaneous TLS workers produced two independent archive cursors. Tests inspected the committed rows, checked ACK against the durable watermark, recovered original dispatch membership after detachment, and blocked a receiver restored behind its ACK. The Linux probe recorded 20 legal PV lines, nine coherent sets and 20,021 nodes. These numbers are fixture verification only.

Full local `npm test` was stopped by automatic approval review on an unexpected connection to `dock2.csslab.ca`, including an attempt with a Node loopback guard. No full local pass is claimed for this revision. See [hosted CI](https://github.com/c0d3rb4b4/championship-chess-director/pull/49/checks). No local browser or endurance rerun this time. No UI changed. No physical commissioning, deployment or on-air cutover took place.

## Decisions and next actions

Section 8 now distinguishes releasing a lease from releasing the native allocation. A paused engine can still hold its hash. The local worker therefore advertises a boot- and revision-fenced park/arm handshake. Worker journal schema 3 and broadcast DB schema 5 reject incompatible readers. Stage upgrades off air using consistent backups. A previously armed worker that exits uncleanly cannot certify that an old native process has exited. The durable orphan latch blocks execution and rollback until a trusted repair procedure exists. Do not reset it by deleting state. Initial upgrades must reap any legacy children launched by older binaries.

1. **C3.2 - generation and projection evidence repair.** Start with the stopped-worker generation repair and director adoption tests above. C3.1b.2 still needs meaningful-history export and automatic retention. Keep stable identities, first receipts, gap markers and pending outboxes throughout recovery.
2. **C3.2 — explicit restore repair.** Add an audited route to import evidence or resolve a worker-generation rollback. Verify that a behind-ACK restore continues reporting a gap until an operator can prove the recovered history. Paired director database reconciliation already runs before auxiliary display.
3. **E1/F1 — independent maintenance and telemetry.** Complete node-level inhibit, process identity/orphan validation, approved release inventory and independent launchd setup/release/rollback. Add structured encode/backpressure/audio telemetry before any automatic protection. Exercise failure independence from urgent streaming controls.
4. **D1 — live provider policy.** Auxiliary scores can already be rehearsed. The live provider selector still needs exact released-root matching, profile/freshness and bounds handling, provenance, a stability interval and whole-set alternatives. Test fallback/upgrade on both orientations and preview, and preserve complete-coverage ticker rules and existing grading. Keep promotion off until commissioning evidence is recorded.
5. **G1 — physical commissioning.** Requires separate authorization, both Macs, verified bridge routes, production certificates, real container-to-worker access and an approved off-air window. Rehearse logout/reboot, native ARM64 transcript qualification, lease and restore recovery, reversible cutover, audio continuity, memory pressure and dual-output load.

## Run log

| Date | Revisions | Outcome |
| --- | --- | --- |
| 9 Dec 2026 | `0b8cfc0` → `3e1f6ca` | Created contracts, UCI actor, scheduler/probe and PR #49. |
| 9 Dec 2026 | `80489e4` → `0677381` | Added deep service, WAL journal/replay, shared legacy drain and Linux transcript tests. |
| 9 Dec 2026 | `0677381` → `159c1ef` | Reconciled both mains, draft and reviews. Implemented and verified durable local demand control and crash accounting. |
| 9 Dec 2026 | `10c69c2` → `b8a2fc9`, streamer `9f1623a` | Implemented deep shadow recording/diagnostics and dependent streamer PR #11. Verified identity-preserving failover, corrected roots, restore gaps, real CLI/engine and browser controls. |
| 9 Dec 2026 | `7f52c2d` → `74c4d453f16a83f7e44a4e95868796736e217d57`, streamer `f2bff36` | Added persisted/reversible ownership, process-lifetime guards, typed CLI and shadow demand admission from programme state. Both existing draft PRs continued. Next is durable local result ingest and delay-safe projection. |
| 9 Dec 2026 | `ff0fb2e` → `5684fd2`, streamer CLI `d754f29` | Recorded both worker journals centrally, verified leased local ACKs and revision-specific dispatch membership. Next is the projection outbox and broadcaster deduplication. |
| 9 Dec 2026 | `414d55d` → `87148c93c2d87f2a92dcbe76f64710e340dce8b0`, streamer `7ac7460f1decd239badac5617b04c5e6e8244fb4` | Deep observations cross both databases in shadow. The operator and streamer distinguish eligible retained scores from active segment depth. Local result delivery is next. |
| 9 Dec 2026 | `a31d037` → `085ce39`, streamer unchanged at `0eaa2c0` | Added local score and alternatives lookup and restartable offline backfill. Verified archived replay against the actual director, TLS worker and Linux Stockfish. |
| 9 Dec 2026 | `25a72cd` → `601f8d1`, streamer unchanged at `0eaa2c0` | Local scalar and alternatives outboxes now commit shadow feed events with receipts. Immediate released-result reads and provider preference remain pending. |
| 9 Dec 2026 | `d29b21c` → `acb03e43cb2e7e8bfd7b6566c4af7b332b78d248`, streamer unchanged | Added acknowledged-demand reads and cached local scene scores in operator diagnostics. Verified delay, interruption, retake and owner guards. |

## Deep projection verification, 9 December 2026

The reviewed implementation trees are director `87148c93c2d87f2a92dcbe76f64710e340dce8b0` and streamer `7ac7460f1decd239badac5617b04c5e6e8244fb4`. See [shadow protocol and migration](ANALYSIS_REMOTE_SHADOW.md). `archive.ts` records the deep outbox atomically with observations. `shadow-thread.ts` sends bounded batches to the director. `store.ts` commits each accepted feed event with its deduplication receipt and records supersession. `broadcast.ts` gates operator reads against the released board. The archive handles a clock rebind without claiming another search segment. Broadcast schema advances from 4 to 5. No design change. No audience preference, service, engine allocation or physical host configuration changed.

Linux x86-64 and Node 24.22.3. Commands below were run from the director checkout.

```sh
npm ci --prefer-offline --fetch-retries=1
export ANALYSIS_TEST_CHESSCTL="$PWD/../chess-stream/chessctl"
export ANALYSIS_TEST_STOCKFISH=/workspace/scratch/e11566ce96ef/engine/root/usr/games/stockfish
export ANALYSIS_TEST_ENGINE_NAME='Stockfish 15.1' ANALYSIS_TEST_RELEASED_SAMPLE=1
npm run check && npm run build && npm run build:analysis-worker
npm test
node dist/analysis-worker.mjs probe "$ANALYSIS_TEST_STOCKFISH" "$(sha256sum "$ANALYSIS_TEST_STOCKFISH" | cut -d' ' -f1)" 'Stockfish 15.1'
export PLAYWRIGHT_BROWSERS_PATH=/workspace/scratch/e11566ce96ef/test-browsers
npm run test:e2e
npm run test:e2e -- --grep 'shadow analysis control'
npm run test:endurance
```

Typecheck and both builds passed. 156 Node tests passed without skips, including the real streamer status CLI reading a released score, Linux Stockfish over TLS, archive rollback, simulated lost ACK, broadcaster rollback on receipt failure, conflicting retry, profiles, corrected roots, HOLD and refill. Real Linux probe produced 20 legal PV lines, nine coherent sets and 20,021 nodes. Endurance simulated eight hours with one restart, matching repeat digests and zero reported drift. All 60 browser regressions passed, followed by two focused operator-panel checks against the final UI at 360 and 1440 px. For the browser suite the earlier commit's hosted failure was a check for a transition completing before four independent views could be sampled. The interruption test now slows that transition on its single probe page. All other outputs and the recorded page use normal speed.

Linux tests do not validate actual Thunderbolt/LAN routes, container TLS, sustained Mac performance, release installation, logout/reboot, audio continuity, or failover during a real broadcast. Both PRs remain drafts; merge the director before the streamer. No deployment.

## Local archive reads, 9 December 2026

Continued [director #49](https://github.com/c0d3rb4b4/championship-chess-director/pull/49) after checking both open drafts, heads and review threads. Both earlier heads had green hosted workflows. No open review findings. Streamer #11 remains unchanged and depends on the director API. The implementation trees tested locally match published director commits `1fe0f9f` and `085ce39`. Neither change was deployed.

- `src/analysis/director/local-results.ts` and `archive.ts` index observation references in the recording transaction. Reads verify the exact current demand revision, authority, scene, purpose, boot, fence, expiry and position key. They keep the source search, actual profile, coherent set and original receipt. An automatic scalar may reuse rank one of a coalesced two-line search. No depth comparison crosses profiles. A miss causes no engine work. This API trusts the caller to supply a fresh authenticated slot snapshot. It is internal and is not a release decision.
- `scripts/backfill-local-analysis.ts` rebuilds historical references offline using the existing archive writer lock, archive quota and restartable 128-observation transactions. See [local archive procedure](ANALYSIS_LOCAL_QUEUE.md#shadow-archive-result-lookup). New observations need no migration. This backfill covers the local index only. It does not repair missing worker records, deep projections or divergent broadcaster databases.
- No design change, wire protocol change, UI change, host configuration change or new engine process. No streamer edit. A live director archive, current demand coordinator and broadcaster still need the local outbox integration described under next action 1.

Linux x86-64, Node 24.22.3, companion CLI from `0eaa2c0`. Commands run from the director checkout:

```sh
npm ci --prefer-offline --fetch-retries=1
npm run check && npm run build && npm run build:analysis-worker
export ANALYSIS_TEST_CHESSCTL="$PWD/../chess-stream/chessctl"
export ANALYSIS_TEST_STOCKFISH=/workspace/scratch/e11566ce96ef/engine/root/usr/games/stockfish
export ANALYSIS_TEST_ENGINE_NAME='Stockfish 15.1' ANALYSIS_TEST_RELEASED_SAMPLE=1
node --import tsx --test tests/native-local-results.test.ts
npm test
node dist/analysis-worker.mjs probe "$ANALYSIS_TEST_STOCKFISH" "$(sha256sum "$ANALYSIS_TEST_STOCKFISH" | cut -d' ' -f1)" "$ANALYSIS_TEST_ENGINE_NAME"
npm run test:endurance
```

Typecheck and both builds passed. The focused archive test covered expiry, removal and explicit re-admission, a new shallower segment, bounds, origin, delayed receipt cutoff, clock rebind, reopen and interrupted backfill. The full final suite passed 157/157 with zero skipped, including an independently derived replay frame looked up from a consistent snapshot of the running recorder. The Linux smoke probe produced 20 legal PV lines, nine coherent sets and 20,021 nodes. The endurance check on `1fe0f9f` simulated eight hours with one restart, matching repeat digests and zero worst drift. Browser tests were left to hosted CI on this backend-only change. Production archive migration, ARM64 engine qualification, container-to-host connectivity and physical commissioning remain untested. No live service was contacted for commissioning.

## Local broadcast journal delivery, 9 December 2026

Continued the existing [director draft](https://github.com/c0d3rb4b4/championship-chess-director/pull/49) from `25a72cd`. Both starting PR heads had green hosted checks and no review threads. Director implementation commits `dde7be148ad7017de1dc6b423538bfea0975ab7f` and `601f8d162761dd91447069369190886fa11c9f28` match the tested local trees. Final implementation tree `533245e9458a6ae1e390aa25c73f108d82a8f840`. Companion CLI remained [streamer #11](https://github.com/c0d3rb4b4/chess-stream/pull/11) at `0eaa2c0`. There is no new cross-repository contract. Merge the director first. Neither PR was merged or deployed.

The archive recorder samples current authenticated slot status and independent director needs. `src/analysis/director/scene-projection.ts` derives child position keys, scene scopes, candidate moves and frame indices. `archive.ts` stages eligible score references and coherent live sets with search, dispatch, original membership and receipt. `shadow-thread.ts` delivers bounded batches. `src/server/store.ts` commits accept/supersede receipts and shadow feed events atomically. `broadcast.ts` gates on the released board, HOLD/refill and scene membership. A stored source fingerprint lets an already-staged batch retry after a director restart without reconnecting to the worker. None of these rows is an audience source or grading input. See [local projection details](ANALYSIS_LOCAL_QUEUE.md#local-results-in-the-shadow-broadcast-journal).

**Verification.** Linux x86-64, Node 24.22.3. From the director checkout:

```sh
npm ci --prefer-offline --fetch-retries=1
npm run check && npm run build && npm run build:analysis-worker
export ANALYSIS_TEST_CHESSCTL="$PWD/../chess-stream/chessctl"
export ANALYSIS_TEST_STOCKFISH=/workspace/scratch/e11566ce96ef/engine/root/usr/games/stockfish
export ANALYSIS_TEST_ENGINE_NAME='Stockfish 15.1' ANALYSIS_TEST_RELEASED_SAMPLE=1
node --import tsx --test tests/native-*.test.ts tests/game-feed.test.ts tests/director.test.ts tests/match-recap.test.ts
node dist/analysis-worker.mjs probe "$ANALYSIS_TEST_STOCKFISH" "$(sha256sum "$ANALYSIS_TEST_STOCKFISH" | cut -d' ' -f1)" "$ANALYSIS_TEST_ENGINE_NAME"
npm run test:endurance
```

Typecheck and both builds passed. All **58 focused tests passed, zero skipped** on the final implementation. Coverage includes real local and deep workers over TLS, the companion CLI, candidate/variation coalescing with distinct delivery identities, replay of a previous game's earlier frame, coherent alternatives, loss of receipt after commit, broadcaster write rollback, correction and owner/scene invalidation. The Linux probe produced 20 legal PV lines, nine coherent sets and 20,021 nodes. Accelerated endurance simulated eight hours with one restart, matching repeat digests and zero reported scheduling drift. The paired integration also passed with the scripted engine during development. The scripted binary is deliberately ineligible for coherent sets.

**Verification limits.** Automatic approval review rejected the full local `npm test` when tests attempted external provider connections to Maia and Leela. One identified recap fixture now injects an offline transport. A local full-suite pass is not claimed. Hosted full-suite and browser results are tracked on [PR checks](https://github.com/c0d3rb4b4/championship-chess-director/pull/49/checks). No UI changed and local browser tests were not rerun. Production archive size, Mac binaries, container reachability, launchd recovery and broadcast performance remain unmeasured.

**Handover at `d29b21c` (subsequently advanced below).** Start with B3/D1 released reads in the prioritized list above. Accepted shadow events are durable historical evidence. A reader still needs to revalidate the current scene, ownership, authority and delay, check the actual provider/profile, and return immediately on a miss. Add indexed lookups and tests for the two programme orientations and operator preview before considering an installation-gated source policy. During shadow sampling, a scene may expire before the next worker status poll. Historical local projection backfill, restore reconciliation, E1/F1 maintenance and separately authorized G1 commissioning remain open. The implementation adds archive tables without a design or wire-version change and keeps disabled/shadow installation defaults.

## Released scene read verification, 9 December 2026

Continued director #49 from `d29b21c`. Tested implementation `acb03e43cb2e7e8bfd7b6566c4af7b332b78d248`, tree `bbd143be7b11267b290c0998b6abe2560b613c86`. Streamer #11 stayed at `0eaa2c0`. Both starting heads had successful hosted checks and zero review threads. No streamer changes or new deployment dependency. Merge director first. No design change, publication switch or physical-host validation.

`src/analysis/director/local-thread.ts` returns read permissions only after the worker acknowledges the replacement demand set. The runner rejects late replies to obsolete inputs and expires permissions using a monotonic clock. Continuous renewals can retain an eligible score across revisions. Withdrawal, expiry and reacquisition narrow the permitted revision range. An in-flight outbox item remains immutable. A settled scalar can be staged again for a new membership revision. `src/server/store.ts` checks the current native owner, fence, boot, approved profile, full-history position, released authority, delay and scene in indexed synchronous reads. An eligible interruption to a previous game revokes the local score. `broadcast.ts` applies HOLD/refill and scene gates. `src/client/analysis-shadow.ts` shows retained White-relative scores in the operator panel. Audience snapshots and historical grading have no new score source. Desktop and mobile fixture captures are in `docs/evidence/analysis-shadow/`.

Linux x86-64, Node 24.22.3. Commands from the director checkout, with the unchanged streamer checked out beside it:

```sh
npm ci --offline
npm run check && npm run build && npm run build:analysis-worker
export ANALYSIS_TEST_CHESSCTL="$PWD/../streamer/chessctl"
export ANALYSIS_TEST_STOCKFISH=/workspace/scratch/e11566ce96ef/engine/root/usr/games/stockfish
export ANALYSIS_TEST_ENGINE_NAME='Stockfish 15.1' ANALYSIS_TEST_RELEASED_SAMPLE=1
NODE_OPTIONS="--require=$PWD/tests/support/offline-fetch.cjs" npm test
node dist/analysis-worker.mjs probe "$ANALYSIS_TEST_STOCKFISH" "$(sha256sum "$ANALYSIS_TEST_STOCKFISH" | cut -d' ' -f1)" "$ANALYSIS_TEST_ENGINE_NAME"
NODE_OPTIONS="--require=$PWD/tests/support/offline-fetch.cjs" npm run test:endurance
PLAYWRIGHT_BROWSERS_PATH=/workspace/scratch/e11566ce96ef/test-browsers NODE_OPTIONS="--require=$PWD/tests/support/offline-fetch.cjs" npm run test:e2e
```

Typecheck, both builds and all 159 Node tests passed with zero skipped. Full-suite fetch calls to external providers were deliberately offline. Tests used real loopback TLS, SQLite, the sibling CLI and Linux Stockfish. The real probe gave 20 legal lines, nine coherent sets and 20,021 nodes. The accelerated eight-hour endurance test passed twice on the final implementation with matching repeat digests, one restart per simulation and zero reported drift. All 60 Playwright tests passed, including wide, portrait, operator preview, delay, interruption and both operator panel captures. The handover adds a deterministic settlement and same-scope re-admission case in `tests/native-local-results.test.ts`. The focused test and the full 159-test suite passed with that case included.

**Next concrete task.** Extend the released read to coherent live alternatives. Start in `local-thread.ts`, `projection.ts` and `store.ts`. Verify a delayed root, clock rebind, interruption, confirmed ownership, stale fence and a shallower active search. Never combine lines from distinct observations. Then exercise shared auxiliary publication on both orientations behind an explicit installation gate. A short scene can still end between recorder samples. Recovery after a paired database restore, retention/repair, E1/F1 maintenance and telemetry remain open. Live external provider reachability, ARM64 engine qualification, actual Macs, network paths and streaming load were not tested. See G1 above for prerequisites.

## Released coherent alternatives, 9 December 2026

Continued existing draft #49 from `47dabfb7ef69a3d2dd4f6b485df191aa0fbcab97`. The starting director head had three successful hosted checks and no review comments/submissions. Both mains still lack implementation progress records; the open implementation branches remain authoritative. Streamer #11 remains unchanged at `0eaa2c0` with the same director-first merge order. No new cross-repository dependency, design deviation, audience switch, deployment or physical-host validation.

`src/analysis/director/read-permits.ts` derives scene and live grants only after a demand replacement is acknowledged. `local-thread.ts` renews live-only grants every six seconds instead of leaving them to expire during a long think. `local-analysis.ts` revokes both grant types immediately on input change and rejects stale replies. `store.ts` adds an indexed, immediate `retainedAlternatives` read bound to exclusive ownership, boot/fence, acknowledged membership range, exact profile, released full-history authority and delay. It retains one coherent set when the active search is shallower. The optional `releasedAlternatives` operator diagnostic preserves actual profile/search and unknown iteration completion. HOLD/refill, interrupted/unverified authority and missing permission suppress the report. Both audience orientations, preview projections and grading remain unchanged.

`archive.ts` allows a settled coherent result to be staged under a new membership revision/fence. A dispatched pending envelope stays immutable, and an unchanged settled identity is not sent again. The existing local archive test closes both SQLite handles before deleting its Windows fixture directory. Tests cover continuous renewal across decimal revision widths, withdrawal/re-admission, changed roots/history, owner reversal, stale boot/fence/profile, delayed release, HOLD and a deeper cached set versus a shallower search. The TLS service integration also asserts actual grant renewal without a search restart; that Unix executable fixture is not runnable in this Windows environment.

### Verification for this continuation

Windows x64, Node 24.15.0. Source snapshot was retrieved at the exact starting GitHub commit because native Git cannot resolve github.com and its CLI authentication is invalid. Publishing uses the connected GitHub API with the expected branch head; no history is overwritten. Local snapshot commit `1fb75e9` is verification-only and must not replace the upstream history. Implementation commit identity and final hosted results are recorded in the follow-up below.

| Actual command | Result |
| --- | --- |
| `npm.cmd ci --offline --ignore-scripts --no-audit --no-fund --cache C:\Users\lalit\AppData\Local\npm-cache --logs-dir .npm-logs` | 24 exact locked dependencies installed from the existing cache. The first attempt using the sandbox's empty default cache failed with ENOTCACHED. |
| `npm.cmd run check`, `npm.cmd run build`, `npm.cmd run build:analysis-worker` | Typecheck and both builds passed. |
| `$env:NODE_OPTIONS='--require=./tests/support/offline-fetch.cjs'; node --import tsx --test tests/native-alternatives.test.ts tests/native-local-results.test.ts tests/native-analysis.test.ts tests/native-projection.test.ts tests/native-shadow-archive.test.ts tests/game-feed.test.ts tests/director.test.ts` | **43 passed, zero failures/skips.** Real SQLite, director authority/release and deterministic UCI transcripts; no external provider calls. |
| Same offline preload; `Get-ChildItem tests\*.test.ts` excluding `native-journal.test.ts` and `native-worker-service.test.ts`, passed to `node --import tsx --test` | **148 passed / 1 failed.** The unchanged music-folder test fails before streaming its fixture because this sandbox denies file-symlink creation (`EPERM`, line 17). Native journal crash/process and Unix executable/TLS suites were excluded on Windows. A full local suite pass is not claimed. |
| Same offline preload; `npm.cmd run test:endurance` | Two accelerated eight-hour simulations, one restart each, identical `b8fc76f33e764f6fb0351b655ccf2678dcee67461828af053cadaf2aac7fd212` digest and zero worst scheduling drift. Fixture evidence only. |

Local browser checks and hosted Linux checks are finalized below. No native Windows engine is installed; no new real-engine smoke result is claimed. Earlier Linux evidence remains historical. No Mac binary, actual TLS routes, service lifecycle, restore/retention, streaming load, audio continuity or host performance was validated.

**Published implementation:** `5dfbc82178ef80827b683010e297f8d76a5b8cbe` (local code commit `64e740a`; upstream parent `47dabfb7`). The connected API created a normal child commit and advanced the existing branch with an expected-head guard. Hosted Linux typecheck, worker build and full `npm test` passed on both push and PR workflows; browser workflows were still running when this note was written. The operator UI follow-up renders both observed alternatives, exact White-relative values, cached depth and unknown completion separately from current search depth. Browser fixtures verify both rows and clearing on disable. [360 px capture](evidence/analysis-shadow/alternatives-360.png) · [1440 px capture](evidence/analysis-shadow/alternatives-1440.png).

The final local UI typecheck/build passed. The focused operator browser suite passed **2/2** with Chromium 159.0.8154.6 from the existing cache. It used `PLAYWRIGHT_BROWSERS_PATH=C:\Users\lalit\AppData\Local\ms-playwright`, the offline preload, a temporary config importing the repository config and changing only the loopback base URL / server launcher, and a direct `node dist/server.js` subprocess on port 4298. The test runner was `node node_modules/@playwright/test/cli.js test --config .verify-attached.config.ts --grep 'shadow analysis control'`. The direct subprocess was terminated after the test. Temporary configs/launchers are excluded from the PR.

A wider local browser attempt reported 15 passing cases and one Windows geometry failure in the unchanged evaluation-rail test; its npm-managed server teardown did not return a final summary in this sandbox. A first attempt used the sandbox's empty browser cache and could not launch Chromium. An attempted attached-server rerun timed out because the earlier server was not reachable across command sandboxes. These attempts are not counted as successful full browser runs. Final hosted Linux browser results are reported on [PR checks](https://github.com/c0d3rb4b4/championship-chess-director/pull/49/checks); no UI or test geometry was changed to accommodate the Windows failure.

**Next concrete task:** reconcile a restored broadcast database against settled deep/local archive outboxes, before enabling audience use. Start in `archive.ts`, `shadow-thread.ts` and `store.ts`. Add a bounded reconciliation handshake and paired-restore tests proving exactly one eligible projection, original first-receipt delay and explicit gaps when evidence is missing. Then connect immediate auxiliary reads to shared programme projections behind an installation gate, preserve archive-first replay and provider labels, and test wide/portrait/operator preview. C3 retention/repair, E1/F1 installation/maintenance/telemetry and separately authorized G1 commissioning remain pending. Independent software work is available; physical-host prerequisites are unchanged.

| Date | Revisions | Outcome |
| --- | --- | --- |
| 9 Dec 2026 | Resumed `47dabfb7`; implementation revision recorded below | Implemented acknowledged coherent-alternative reads, live-only grant renewal and settled-result re-admission. Continued #49; streamer unchanged. |

**Final tested implementation range:** upstream `47dabfb7ef69a3d2dd4f6b485df191aa0fbcab97` → `dd77dcbe2bdf4b1edd2cfc78193387447807d822`, through backend `5dfbc821` and operator UI `a9ba1e27`. Local verification commits are `64e740a`, `09bd644` and `43191db`; they are snapshot descendants, not upstream history. The last UI follow-up spans alternative rows across the narrow inspector and refreshes both committed captures. Typecheck/build and **2/2 operator browser tests passed again** with the same direct-subprocess procedure, using loopback port 4299. Both screenshots were visually reviewed. No further backend change followed the 43-test passing run.

At final inspection the initial implementation's hosted Linux typecheck/build/Node steps had passed. Its browser jobs were still running. Latest implementation checks were queued/running with no reported failure; their pending state is not a pass. Recheck [current #49 checks](https://github.com/c0d3rb4b4/championship-chess-director/pull/49/checks) before starting further work. The PR remains draft for the outstanding integration and commissioning, not for missing publishing access. Streamer #11 was rechecked at `0eaa2c055068527d44f97fd41e5c25244ee198d5`, open/draft with no review comments and no changes from this run. Both branches remain unmerged and undeployed.


## Database restore reconciliation continuation, 9 December 2026

Work in progress from upstream `26334a621aaf6e818d4d9d1e032c3a8052b3d768` on existing draft #49. Starting hosted checks passed; neither PR has review threads. Native Git DNS/authentication remain unavailable; connected GitHub API publishing is required with the expected-head guard. Relevant local file blob hashes match the exact upstream baseline. Streamer progress is synchronized without runtime changes. No deployment or Mac commissioning.

Implemented a bounded startup receipt handshake, immutable delivery evidence and ordinary-gate replay after broadcaster rollback. Verification results and tested revisions are recorded below; worker journal-generation repair, audience publication, retention and E1/F1/G1 remain pending.


### Current handover and verification

| ID | Implementation | Verification |
| --- | --- | --- |
| D1.4 — paired director database restore | Implemented bounded startup sweep, immutable delivery ledger, restored-receipt retry, reverse audit and explicit gaps. Audience publication remains disabled. | Six recovery tests passed on Windows x64 / Node 24.15.0, with real SQLite and stopped-database snapshot/restore; scripted thread bridge. Hosted Linux full Node tests, typecheck and worker build passed on exact implementation `cd9bfae9` and progress head `69b7f422`; browser checks remained in progress. |
| C3.2 — generation/evidence repair | Planned. Worker rollback behind its ACK still fails closed; no automated generation repair or missing-evidence import exists. | No repair or physical restore rehearsal claimed. |

`src/analysis/director/projection-recovery.ts` owns the 32-summary handshake. `archive.ts` retains every dispatched deep/local envelope before sending and audits surviving older outboxes lazily. `shadow-thread.ts` waits for reconciliation, then drains recovered entries only under configured source profiles. `store.ts` verifies broadcaster receipts and accepted feed fingerprints. `shadow-analysis.ts` routes the handshake and keeps recovery failures visible despite healthy recording heartbeats. `broadcast.ts` attaches the real store callback. No wire/service/streamer contract or design change. Director-first merge order and streamer #11 at `0eaa2c0` remain unchanged.

Tests cover broadcaster rollback after settlement, archive rollback before settlement, duplicate delivery, absent archive evidence, accepted receipt without its feed row, conflicting fingerprints, stale response tokens, multiple bounded pages, immutable first receipt/delay, HOLD, corrections, scene withdrawal, native owner reversal and source-profile filtering. Local-envelope fixtures seed already-dispatched evidence; the unchanged local-results suite independently verifies its derivation, dispatch and demand membership. The thread bridge test uses a scripted worker; it is not a real-engine/network qualification.

Operational limits: restore requires a stopped director or consistent SQLite backup. Pre-ledger outbox envelopes already coalesced away may be unrecoverable and correctly block with a gap. Missing evidence requires a consistent paired backup or future audited repair. The sweep is bounded per page, but total startup time depends on retained history. Retention/repair and real archive-size measurement remain open. Native/legacy defaults, off-air diagnostics and both audience orientations are unchanged.

**Prioritized next work:**

1. Recheck #49 hosted Node/TLS/browser jobs and resolve any new failure. Keep the PR draft while integration is incomplete.
2. D1/B3: add an explicit installation gate for immediate auxiliary reads in the shared programme projection; test wide, portrait and preview parity, archive-first replay, corrected roots, HOLD/refill and absent/stale grants. Keep original provider/profile labels and grading datasets separate.
3. C3: add ACK-aware archive/retention and explicit generation/evidence repair tooling. Do not delete immutable delivery evidence while a broadcaster receipt still depends on it.
4. E1/F1: implement approved release manifests, independent service inhibit/orphan reconciliation, installation/rollback and structured streaming telemetry in the owning repositories.
5. G1: separately authorized commissioning on both Macs, including native ARM64 transcript qualification, TLS/container paths, launchd reboot/logout, stop/restore/failover rehearsals and dual-output/audio/load measurements. No physical work is authorized by this implementation continuation.

Independent software work remains available. Native Git cannot resolve github.com and gh authentication is invalid; publishing uses the connected API with an expected-head guard and preserves upstream history. No new cross-repository blocker; streamer implementation remains accessible and unchanged. Missing real hosts/credentials/off-air authorization blocks commissioning only.


### Tested revisions and actual commands

Resumed upstream `26334a621aaf6e818d4d9d1e032c3a8052b3d768`. Final tested local implementation `bf44aca50090a2c48a34e7e841506d56a996d486` is a verification-snapshot descendant and **must not be pushed over upstream history**. Published normal-child implementation range is `26334a62` → `0b23939817cd4bb17dc40c34a7254e26d0f0ec6d` → `cd9bfae9a330c2e79c2a210d57d11c40b8ec8f4a`. The last commit restores the existing validation message's exact UTF-8 bytes after console text transport normalized two en dashes. All nine published implementation/document blob hashes match the tested local files after that correction. Progress-only commits follow; no force push.

Windows x64 / Node 24.15.0, locked dependencies already present from the preceding continuation:

```powershell
npm.cmd run check
npm.cmd run build
npm.cmd run build:analysis-worker
$env:NODE_OPTIONS='--require=./tests/support/offline-fetch.cjs'
node --import tsx --test tests/native-projection-recovery.test.ts
$testFiles=Get-ChildItem tests/*.test.ts | Where-Object Name -NotIn @('native-journal.test.ts','native-worker-service.test.ts','music-folder.test.ts') | ForEach-Object FullName
node --import tsx --test @testFiles
npm.cmd run test:endurance
git diff --check
```

Typecheck, both builds and whitespace check passed. The six new recovery tests passed; final broader applicable suite passed **153/153, zero failures/skips** at `bf44aca`. The 48-test focused development run also passed before the final bridge test and pending-delivery index were added. Final accelerated endurance produced two identical `b8fc76f33e764f6fb0351b655ccf2678dcee67461828af053cadaf2aac7fd212` digests, one restart per eight-hour simulation and zero reported scheduling drift. These are development fixtures, not on-air Mac performance results.

Not run locally: the Unix process/crash/TLS suites (`native-journal.test.ts`, `native-worker-service.test.ts`), because this environment is Windows; `music-folder.test.ts`, whose unchanged symlink fixture was already proven to fail with sandbox EPERM in the preceding run; browser captures, because this change adds no UI; real-engine smoke, because no eligible native Windows Stockfish is installed; companion Python/CLI tests, because companion runtime is unchanged. No fresh physical-network, ARM64 engine, container, service, database-size or streaming-load result is claimed.

Hosted Linux `npm test`, typecheck and worker build passed on `0b239398` ([verification run](https://github.com/c0d3rb4b4/championship-chess-director/actions/runs/48304772956)); browser work was still running when inspected. This exercises scripted-engine TLS/crash paths omitted locally; it is not a native-engine or sibling-CLI smoke claim. Recheck the exact final head's [PR checks](https://github.com/c0d3rb4b4/championship-chess-director/pull/49/checks). No unresolved review submissions/threads were found. Both drafts remain unmerged and undeployed.

| Date | Revisions | Outcome |
| --- | --- | --- |
| 9 Dec 2026 | `26334a62` → `cd9bfae9`; tested local `bf44aca` | Added bounded paired-database projection recovery, immutable delivery evidence and six failure/restore tests. Continued director #49; synchronized streamer #11 handover only. 153 applicable Node tests, both builds/typecheck and accelerated endurance passed. |


Final publication inspection: director `69b7f422329fbaec88f89e4b7d05bfdbda14e976` and streamer documentation commit `48bc14a80bf8510232b9e633c3516539c7f4aa89` are on the existing draft branches. Hosted typecheck, worker build and full `npm test` passed on both exact director implementation `cd9bfae9` and progress head `69b7f422`. Their browser workflows were still running, with no reported failure, at this inspection. Streamer documentation-only checks were queued/running. This final note changes no implementation. Both PR descriptions identify remaining publication/maintenance/commissioning scope and the director-first merge order. Local worktree is committed; no Mac or live service was touched.

## Auxiliary programme projection, 9 December 2026

Continued draft director #49 from `2a64bee115ecd97362afd580ed1d8a31131d0973`. Streamer #11 remains at `48bc14a80bf8510232b9e633c3516539c7f4aa89`. Both PRs had zero review threads. Both director and both streamer workflows passed at these baselines. This continuation adds installation-gated auxiliary publication after the projection recovery handshake, with recording, local native ownership and fresh release permits still required.

| ID | Implementation | Verification |
| --- | --- | --- |
| D1.5 — auxiliary programme projection | Implemented an installation-only, default-off selector for exact cached candidate, variation and replay scores. Current acknowledged demand membership, restored projection evidence, latest eligible authority, delay and HOLD remain prerequisites. Existing exact replay archive scores win. Native replay remains a separate display field so displaying a score cannot cancel its own demand. | Real SQLite and the shared release path exercise disabled/opted-in behavior, startup recovery readiness, stable repeated reads, stale fence, HOLD/resume, retake and an arriving archive score. Playwright exercises all three score types in wide, portrait and operator preview, including prior-frame/expired permits. |

`src/server/broadcast.ts` resolves acknowledged scene scores once for the shared output and uses the same release checks as diagnostics. The director opt-in is `ANALYSIS_LOCAL_AUXILIARY_PUBLICATION=1`; see [rehearsal prerequisites](ANALYSIS_LOCAL_QUEUE.md#rehearsing-auxiliary-programme-scores). `shadow-thread.ts` signals successful receipt recovery before auxiliary publication can begin. `game-day.ts`, `match-recap.ts` and `app.ts` distinguish cached Local Stockfish from the other displayed scores. Deep and coherent alternatives stay diagnostic. The critical ticker and historical grading retain their existing sources. No worker wire change, design deviation, Mac deployment or change in the director-first merge order. Streamer runtime and progress were unchanged and [#11](https://github.com/c0d3rb4b4/chess-stream/pull/11) is still the companion draft.

Linux x86-64 / Node 24.22.3. Implementation published at `cffae3bdbc2e74e00adc18ee08cf1085139dc764`, identical Git tree `f09fabf270ef32380789929f446217fba5bfda3f` to tested source commit `e637594cc6cc7719f38bf5c2ce01d4e1e6e99fed`. The handover follow-up changes only documentation, screenshots and the replay browser fixture, which now tests a replay frame rather than the initial final-position card.

```sh
npm ci --offline
npm run check
npm run build:analysis-worker
export NODE_OPTIONS="--require=$PWD/tests/support/offline-fetch.cjs"
export ANALYSIS_TEST_CHESSCTL="$PWD/../streamer/chessctl"
export ANALYSIS_TEST_STOCKFISH=/workspace/scratch/e11566ce96ef/engine/root/usr/games/stockfish
export ANALYSIS_TEST_ENGINE_NAME='Stockfish 15.1' ANALYSIS_TEST_RELEASED_SAMPLE=1
npm test
node dist/analysis-worker.mjs probe "$ANALYSIS_TEST_STOCKFISH" "$(sha256sum "$ANALYSIS_TEST_STOCKFISH" | cut -d' ' -f1)" "$ANALYSIS_TEST_ENGINE_NAME"
npm run test:endurance
PLAYWRIGHT_BROWSERS_PATH=/workspace/scratch/e11566ce96ef/test-browsers npm run test:e2e
git diff --check
```

Typecheck, both builds and all 170 Node tests passed with zero skips. All 63 Playwright tests passed on the published implementation. Node tests used real Linux Stockfish, the unchanged streamer CLI, loopback mTLS and SQLite. The probe returned 20 legal PV lines, nine coherent sets and 20,021 nodes. The two accelerated eight-hour endurance runs produced matching `b8fc76f33e764f6fb0351b655ccf2678dcee67461828af053cadaf2aac7fd212` digests, one restart and zero reported scheduling drift. The final three focused Playwright cases also passed against the compiled build using the repository configuration with its demo web server disabled and a temporary output directory. The tests started their own real loopback director. [Candidate landscape](evidence/analysis-auxiliary/candidate-landscape.webp) · [Candidate portrait](evidence/analysis-auxiliary/candidate-portrait.webp) · [Variation landscape](evidence/analysis-auxiliary/variation-landscape.webp) · [Variation portrait](evidence/analysis-auxiliary/variation-portrait.webp) · [Replay landscape](evidence/analysis-auxiliary/replay-landscape.webp) · [Replay portrait](evidence/analysis-auxiliary/replay-portrait.webp).

The optional offline preload blocks external provider fetches. Real upstream reachability, ARM64, container networking, launchd and streaming load on the Macs were outside this verification. Brief scenes can expire between recorder samples. Streamer-specific Python/dashboard checks were not repeated for this director-only change. Native Git fetch works, but HTTPS push lacks credentials; publishing uses the connected API and a fast-forward ref update from the exact starting head. Check [director CI](https://github.com/c0d3rb4b4/championship-chess-director/pull/49/checks) for the hosted result. Both PRs remain draft and unmerged.

| Date | Revisions | Outcome |
| --- | --- | --- |
| 9 Dec 2026 | `2a64bee1` → `cffae3bd` | Enabled gated native auxiliary projection for rehearsals, wired the recovery readiness signal and verified provenance, replay precedence and shared display. Continue with C3.1 retention/export above. |
