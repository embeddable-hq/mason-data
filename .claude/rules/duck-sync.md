---
paths:
  - "src/duck/events.ts"
  - "src/duck/publication.ts"
  - "src/duck/stream.ts"
  - "src/duck/sync.ts"
  - "src/duck/reference-keys.ts"
  - "tests/integration/duck-reference-keys.itest.ts"
  - "tests/integration/duck-reference-keys-stale.itest.ts"
  - "src/cli/dev.ts"
  - "tests/duck-events.test.ts"
  - "tests/duck-publication.test.ts"
  - "tests/duck-stream.test.ts"
  - "tests/duck-sync-added.test.ts"
  - "tests/duck-sync-facts.test.ts"
  - "tests/duck-sync-schedule.test.ts"
  - "tests/integration/duck-poll.itest.ts"
  - "tests/integration/duck-stream.itest.ts"
  - "tests/integration/duck-table-rename.itest.ts"
  - "tests/integration/cli-table-rename.itest.ts"
  - "tests/integration/cli-table-drop.itest.ts"
  - "tests/integration/cli-join-open.itest.ts"
  - "tests/integration/duck-writers-read.itest.ts"
  - "src/duck/kept.ts"
  - "src/duck/compact.ts"
  - "tests/duck-compact.test.ts"
  - "tests/duck-compact-room.test.ts"
  - "tests/integration/duck-compact.itest.ts"
  - "src/duck/key-lookup.ts"
  - "tests/duck-key-lookup.test.ts"
  - "tests/integration/duck-key-lookup.itest.ts"
---

<!-- Loaded only when a matching file is read or edited (the paths above). CLAUDE.md lists every rules file. -->

## Keeping a copy current

- **A copy runs BESIDE the stream and the polls, never instead of them** (one 195 M-row copy stopped
  every other table's freshness, and held the slot's WAL, for 35 minutes): on a DuckDB connection of its own
  (`rebuilder`), one rebuild at a time (the memory limit is one), writing only its table, side table and ledger rows. A pass never stops the stream; `stop` stops all of it. ("A copy beside the stream")
- **Everything else that writes takes a turn on the writer (`onWriter`)**: a statement on a connection lands inside
  whatever transaction is open there, so the stream's batches, the polls, the source's attach/detach (instance-wide,
  counted per user) and every rebuild's SWAP (a DROP under another transaction's write fails its commit) each wait for
  the one before. A turn never queues another and waits for it: it would wait for itself.
- **A rebuilt table is caught up by ONE poll from its watermark before it is kept current again**: a whole read's
  poll runs into its side table BEFORE the swap (`catchUpSide`; duck-copy.md "A whole read is served only together
  with its catch-up", issue 1066: swapped in first, a table served what its whole read kept until that poll, 0 rows
  after a TRUNCATE and a reload around an open transaction), and a table marked behind otherwise (`_mason.catch_up`: a
  slot new to it, a sync switched to replication, a key refused, a crash between a swap and its held changes) is
  caught up by `catchUp`, skipped by the stream and the polls until then. In replication mode the stream HOLDS its
  changes from just before that poll and applies them after it — the stream acknowledges what it skips, so a table
  joining late is missing exactly what that poll reads (src/duck/stream.ts "why replaying is safe"). A table whose sync
  is `off` is caught up too: one scan per rebuild, then served as of it.
- **A stream change is written as the COPY's columns, never the publication's or the sources file's of the moment**
  (`Sync.asCopied`, the copy's own column list, set at its swap; `projectTuple` in src/duck/stream.ts): a column the
  publication sends and the copy lacks is dropped, and every write — a batch, the held changes, `updateCarried`, a delete
  by key, the catch-up's poll — names only the copy's columns; changes decoded in another shape are never applied to a
  new copy (its snapshot holds them). The sources file changes while a copy runs: the test server's 22 M-row table once had a
  column removed and restored mid-copy, and the held changes were written naming a column the new copy lacked (`Binder
  Error`). A relation that stops carrying a column the copy holds (a DDL, a narrower publication) refuses THAT table by
  name with the way out, marked behind before anything past it is acknowledged; the others stream on — and its columns
  are checked at once (next bullet). ("Logical replication")
- **A table's columns changed on the database are read again without a restart** (issue 977: a running Mason polled a
  table's old columns for ever, a column renamed or dropped failed every poll, and a new `api_token` was synced without a
  word at the next start): its SHAPE (src/cdc/shape.ts, one SQL fragment for the catalog's read and the sync's check:
  `pg_attribute`'s names, type oids and typmods, no lock, no row read) is compared with the catalog's before every poll
  (`shapeGate`: the catch-up's and `mason sync`'s too) and after a stream relation message (`relationSeen`: at once when
  its columns are not the copy's, else once a minute), over the source already attached, never a connection or a timer of
  its own (about 0.2 ms on the database, measured). A shape that differs has that table's catalog read again ALONE
  (`onColumnsChanged`, `refreshTables`, src/cli/source-catalog.ts), once a shape (`reshapedTo`), and the tables set
  again, so `needsCopy` syncs it again whole while its old copy serves; meanwhile it is polled with its old columns only
  while they all still exist, and `mason sync` of it answers that it is read again whole. A secret-looking column that
  arrived in an every-column entry is left out, `exclude:` written as `mason add` writes it (src/cli/dev.ts `leaveOut`,
  `leftOutArrivals`), and said in the log, as a `columns_changed` event and among the run's warnings; a name of
  `exclude:` gone while the run is up FAILS CLOSED: every column that arrived with it is left out in its place (a rename
  keeps its data: the review of PR 995 served a salary renamed annual_pay), and one gone with nothing arrived is taken
  out. Where the file cannot be written, what the run left out and the columns it last looked at are ONE record
  (`LeftOutRecord`, src/cli/sources.ts), and the arrivals are found against the file AS THE RUN TAKES IT, never the file
  alone (issue 1026: two lists that only grew refused the file at an excluded column's second rename, and every column
  change after it for the run). Both move at every look, whether its re-read is taken or refused (the review of PR 1065:
  moved apart by a file refused for another reason, they parted for the run). A name of the file's `exclude:` back on
  the table is left out again (`keptBack`). The table's line to write in `mason status` is replaced by its newest, and is
  the writer's own (`writeLine`: `{}`, never `exclude: []`, which a start refuses). **A whole read that fails checks its table's shape again** (`reshapeAfterFailure`; the same review: a column
  dropped during a resync, or renamed during a first sync, failed it for ever with the same columns), so a change
  re-plans it. A relation message whose columns, type oids or typmods are not the shape's is checked at once.
- **A column is known by its identity, its table's oid and its `attnum`, never by its name alone** (issue 1073: a swap
  of two names served an excluded salary as `a`, and so did a rename followed by a start, and a column renamed to a name
  `columns:` lists). What the run took of each table's columns is recorded by identity in `_mason.column_identity`
  (src/duck/column-identity.ts `identityVerdict`, applied by `placeColumns` each time the tables are set). A column left
  out stays out under ANY name, its old one included: no name in the file re-admits it, since the run writes `exclude:`
  itself and takes a gone name out (the review of PR 1078 served a column renamed away and back). When the file would
  sync it, the table is HELD (`unplaced`): it is not copied, polled, caught up or streamed, it serves what it holds, and
  its line says why with the line to write. Only `mason add` confirms it (through the run, or recorded in `.mason/` while
  Mason is stopped, src/cli/confirmed.ts), and only for the table's shape as the add read it, or its entry removed. A
  table whose ENTRY the run's re-read cannot take is held the same way (`setTables`' `held`, issue 1074), as the run
  took it before, its record left as it was: one entry's problem never stops the others being kept current. Such a
  table is still LOOKED AT on the database as its `sync:` would read it (`lookAtHeld`): its catalog row read again
  alone, and the sources file read against it when the row differs, in what an entry is checked by, from the row the
  file was last read against (src/cli/dev.ts `onHeldLook`, `heldReadAgainst`; never the catalog's row before the look,
  which a whole read of the catalog by `mason status` or the page refreshes without reading the file: the third review
  of PR 1091 found such a look saw no change, and the table stayed held for the run). A polled one
  at its interval (`heldLooks`), a replicated one every `HELD_LOOK_REPLICATED_MS` and at a relation message
  (`relationSeen`), one under `sync: off` at `mason sync` of it (`/api/sync` looks before it refuses). So a hold the
  database fixes (a rename put back, a `key:`'s unique index restored) is let go with no restart (the reviews of PR
  1091: never looked at, such a hold stayed for good, where main's kept table was polled again and recovered). A
  table is placed against EVERY record of its oid, every entry's and the ones kept by oid
  (`_mason.column_identity_former`), all read before any is written (issue 1080: two tables or schemas swapped names and
  the entry syncing every column served the other's left-out column). In a project deployed read-only the committed file is
  the owner's word, the run never writing it: a column that did not move is taken as the file says, and a hold's way
  out is one that works there. Every read checks its columns too: the poll, each chunk of a copy and the stream's read
  of a row again by key (`sourceRows`, issue 1081) ask `pg_identify_object` in their own transaction after the read
  (`readStillPlaced`). The stream refuses a relation with a name out of its place (`relationMoved`), and checks every
  other relation message once against the catalog before applying a change of it (`verifyStreamed`): names in place can
  still be other columns after a drop. The shape carries the table's oid and each column's number, so a swap, a drop and
  an add of one name, or a table made again under its name changes it; a table of another oid is decided again by name,
  a name its predecessor left out kept out, and read again whole. ("Which column is which")
- **A table is known by its oid, and the sources file names it: a table whose name is no table now is held by its
  entry, never followed and never passed over** (issue 1199: a streamed table renamed on the database arrived under its
  new name, matched no synced table, and its changes were acknowledged and lost for good, while `mason status` said it
  was current; a polled one failed every poll with the engine's Binder Error; one Mason's own publication named stopped
  the stream for every table). The stream knows a table by its oid too (`StreamTarget.byOid`, `renamedFrom`): a relation
  of a streamed table's oid under another name refuses that table (`refuse`'s `renamed`), marked behind with a mark of
  its own before anything past it is acknowledged, and its name checked at the next pass. Its name is looked for in ONE
  catalog query (`placesNow`: the shape at its name, and where its oid is, `placeSql`), everywhere a shape is checked:
  before every poll (`shapeGate`), after a whole read or a catch-up that failed (`reshapeAfterFailure`), at a relation
  message's check, and at each pass's replication check (`prepareReplication`) before the publication is set. A name
  that is no table (`nameGone`) is a change of its own: its catalog is read again (`columnsChanged`, said once with where
  its oid is now), and the run holds its ENTRY, as one entry's problem is held (issue 1074, the bullet above): said on
  its line, looked at again on its schedule, let go and caught up by one poll once its name is a table again. One hold,
  one look: never a second mechanism. A rename, a move and a drop are held under polling and under replication.
  **A poll or a catch-up whose read fails asks first whether its table changed under it** (`reshapeAfterFailure`; issues
  1216, 1241: a poll whose read met a rename made after its check logged `poll_failed` 42P01, and a catch-up that took
  a table, then met its name swapped with another's and read again, failed and backed off 5 minutes, serving stale
  data; a whole read still fails, then checks). A change new to
  the run, or a table the run has set again since the read took it (`setAgain`: another oid or shape), is the change's:
  said in the log, never a failure, an error on its line or a back-off, and planned again from the table as it is now.
  `shapeGate` never polls a table the run has taken as another oid since. A `placesNow` answer that holds two states of
  the catalog (its name no table, and its oid still at its name: `to_regclass` reads the catalog now, `pg_class` the
  statement's snapshot, and a rename committed between them) is never acted on: asked again, `PLACES_ATTEMPTS` times,
  then a failed check (it named "public.ev now" as where a renamed `ev` was). A table whose oid changed has its back-off
  cleared, as a column change does (`setTables`). DETECTOR: `tests/integration/duck-table-rename.itest.ts` "issue 1216",
  "issue 1241".
  **A replicated table's name is looked at on a schedule, never only when a pass is kicked** (issue 1208: a DROP, a
  CREATE or a RENAME sends the stream no change, so a table dropped and made again under its name stayed `synced` with
  its old rows, and the new table's rows never arrived): `lookAtPlaces`, ONE `placesNow` query for every replicated
  table on `databasePosition`'s connection, every `PLACE_LOOK_MS` (30 s, `armPlaceLook`) and whenever `mason status`,
  `mason wait` or `mason sync` asks where the stream is (at most every 5 s), and at each pass's replication check.
  What it finds (`placeVerdict`: `gone`, or `other`, another oid at its name) is acted on by ONE function
  (`placesMoved`): the table marked behind at once, its mark written on the writer's turn, and its catalog read again.
  A streamed table is current only as of the last look that answered (`streamedSyncedAt`, `placesLookedAt`), so a
  look that keeps failing leaves it behind (fail closed). Mason's own publication names a renamed table as it is now
  (Postgres carries a table by its oid, so nothing is dropped and added back), a dropped one not at all, and the table
  made again at its name as soon as a pass sees it; a named one is not checked for a gone one, and one that does not
  carry the new table says it as its gap. A table the
  run syncs or holds that the catalog no longer names is still listed by `/api/state` (src/cli/run-server.ts
  `runState`), so `mason status` and `mason wait` never count it out. A name that is another table now (made, renamed or
  swapped into its place) is the sources file's: read again whole. A start refuses a file naming a table that is not
  there. DETECTOR: `tests/integration/cli-table-rename.itest.ts`, `tests/integration/duck-table-rename.itest.ts`,
  `tests/integration/cli-table-drop.itest.ts`. ("A table renamed on the database", "A replicated table dropped or made
  again")
- **A batch holds a table's changes of ONE STAY in the stream, and only the stay it is in now is applied**
  (`StreamedTable.stay`: a new number when the table enters `streamed` or its copy is swapped, never used twice;
  `streamOnce`, `applyStreamed`): an ended stay's changes committed before the next copy's catch-up, so that copy or
  catch-up holds them. Never tell them apart by columns: two copies inside one flush (a sources file edited and restored,
  0.2 s each on CI) mixed two shapes in one batch (`VALUES lists must all be the same length`, then the 5-minute
  back-off), lost the changes after the catch-up's poll (a batch that began in a copy gone by the flush), or replayed an
  old change over the poll that read a newer one (same columns). `duck-stream.itest.ts` "a batch open across" forces each
  order. ("Logical replication")
- **A table is never left neither streamed nor copied**: after every rebuild, a table that still needs a copy or a
  catch-up gets a pass at once (`followUp`; a change of its columns during its copy re-copies it at once), or when its back-off
  ends (`wakeAt`) — replication mode runs a pass only when kicked, and on the test server a failed catch-up left that table dead
  for good. **Each schedule has a timer of its own, never one field for two** (issue 908): `timer` is the next pass's and a
  kick clears it; the stream's restart is `streamTimer` (a kick inside its wait ran a pass too soon to start the stream,
  cleared the restart, and the stream stayed stopped for the run); `wake` holds the earliest back-off and is set again
  for the next after every pass (`wakeForBackOffs`). **Every schedule's timer is a `timerAt`, which never fires before
  its time by `Date.now()`** (issues 925, 937): a timer's clock can run a millisecond ahead of `Date.now()`, and a pass
  that fired early attached the source and polled nothing. DETECTOR: `duck-stream.itest.ts` "a pass kicked while the stream
  waits", `tests/duck-sync-schedule.test.ts`. A failed catch-up backs off as a failed copy does (`backOff`, `copyRetryDelayMs`), its whole error and next
  attempt said in the log and `mason status` (`catchUp.retryAt`). ("Logical replication")
- **A table removed while its sync runs has that sync cut short at once** (`cutShort`, issue 1034: a removed table's
  first sync ran for hours while every table queued behind it waited): its first sync, whole read again or catch-up
  (`rebuildingNow`), or the writer's poll of it (`writerPolling`), interrupted every 50 ms, and its reads cancelled ON
  THE SOURCE by `pg_cancel_backend` of the backend each lane noted (`noteBackend`), only while that backend is still in
  the transaction noted (`xact_start`) — DuckDB's interrupt never reaches a query that waits there. No chunk commits
  after, no swap follows, and what it read is dropped on the writer's turn as its rebuild ends (`droppedCut`,
  `dropRemoved`), said as `sync_stopped`, never a failure or a back-off. A rebuild the queue took before a removal and
  started after it is cut short too (`removals`), so a table added again starts anew. DETECTOR:
  `tests/integration/duck-remove.itest.ts`.
- **Which synced table a removal drops is decided by `relationKey`, never by the name as written** (issue 1071; the
  ledger is keyed by the source's spelling, the synced data by `relationKey`): an added entry whose name differs from
  the removed one's only in case shared its table, so `dropRemoved` forgets its ledger too and syncs it again whole,
  said as `sync_stopped`, never serving rows that may be the other's. A table the ledger says is synced with no table
  under it is synced again whole (`forgetMissing`: at `open`, and when the catalog meets one), and **one table the
  catalog cannot read is left out and said, never failing the catalog** (`catalogTypes`; it served no table at all, the
  others included, through restarts). DETECTOR: `tests/integration/duck-case-remove.itest.ts`. **A table is served only
  once the listener's catalog holds it** (`useCatalogProbe`, issue 1197): every rebuild that changes the schema asks
  the catalog first (`PgCatalog.probe`), and a table it leaves out is left out of the schema too. Its state carries
  the reason as its error (`notServed`), so `mason wait` and `mason status` never call it served. Why: a column of a
  type new in Postgres 19 refused the catalog's start, and every table was said synced while none could be read.
  DETECTOR: `tests/duck-sync-added.test.ts` "issue 1197". **The check costs no start where the catalog's own facts
  decide it** (`catalogVerdict`, issue 1206; postgres-api.md says how), so a table added is served without waiting
  for one. **A check that fails is fail closed** (`schemaBuilt`): a table it never saw held is not served, its line
  saying why, and the tables served before, as they were, stay served. **It is made again on its own schedule** until
  it answers (`checkCatalogAgain`, a `timerAt` of its own: 5 s, doubled at each failure to 5 min), and the line says
  when. Why: nothing else rebuilds the catalog for a `sync: off` table, and the review of PR 1221 left one unserved
  until a restart. DETECTOR: `tests/duck-sync-added.test.ts` "issue 1206".
- **A stop cancels on the source every read its interrupt has not ended within 200 ms** (`stop`, `cancelOnSource`,
  issue 1037: a chunk, a catch-up or a poll waiting on a lock in the source held `mason stop` until the lock was
  released). It uses the cut's guarded `pg_cancel_backend` (`cancelBackends`), and that statement fails as `Stopping`,
  never as a failed read (`cancelSent`), so committed chunks are kept and nothing backs off. One round is bounded
  (`CANCEL_DEADLINE_MS`), and a failed cancel is said once a cut or a stop, never at every round. DETECTOR:
  `tests/integration/duck-stop.itest.ts`.
- **A multi-line reason is ONE log entry**, its further lines indented (`textEntry`, src/lib/log.ts: the
  run's log, mason.log, is written through it, src/cli/dev.ts) — the test server's Binder Error was read as its first line.
- **A table being caught up holds its decoded changes in Node's heap** until its catch-up poll ends (`held`, `catchUp`):
  unbounded for a migration's transaction during a long catch-up. Known, not fixed ("What stands between this and
  production").
- **The poll is ONE DuckDB transaction per table over ONE source snapshot**, its rows and new watermark committed
  together (`_mason.poll_state`), so a poll that dies is read again; it costs the source a full scan per table (no index
  covers `xmin`). ("The poll")
- **How often a table is polled is ITS `sync:`, never the run's** (src/lib/table-sync.ts; one 22 M-row table and a
  776-row one shared one interval, and a row limit in the run left the big one never polled, said only on its line):
  `off` (the default) is read again only at `mason sync`, `poll <interval>` at that interval, 1 s to 24 h. ONE pass loop
  polls the tables due (`dueAt`), never a timer a table; a table's next poll is its interval after its last, stretched
  to four times that poll's time (`nextPollAt`), and the passes to four times the last pass (`passDelayMs`). The sync a
  table was last polled or copied under is `_mason.poll_state.sync`: a change (live or made while Mason was down) keeps
  the copy and catches it up by ONE poll, logged, never a copy again. The engine never decides by size: the row count
  is `mason add`'s (src/cli/source-edit.ts), which writes `sync: off` for a table over `BIG_TABLE_ROWS` under a file
  that polls, and warns a poll of over `COSTLY_POLL_ROWS` under a minute with its estimate and basis. A setting that
  sets an interval for every table (`MASON_POLL_MS`) refuses the start. DETECTOR: `kept` on every table's line
  (`mason status`, `wait`, EXPLAIN, the MCP tools) says its sync and its copy's age; `tests/duck-sync-schedule.test.ts`
  and `tests/integration/duck-poll.itest.ts` hold the schedule and the switch. ("Each table's sync") **A polled table's
  `kept.pending` is `pollable`'s answer, never a second check**: nothing pending means a `mason sync` of it runs, so a table
  stays pending until its rebuild ended, the writer's turn after its catch-up, and says so in its own words
  (`notStreamedReason`; `rebuildingNow.kind` turns to `catch-up` as the whole read ends). A pass is ONE
  attachment of the source (`attach` / `detach`: a new connection on the database), so at `poll 1s`, the floor, a
  table costs the source a connection a second beside its scan; holding the attachment across close passes is a later
  step, measured first.
- **Replication has no gap, by construction**: a table is copied only after the publication carries it and the slot
  exists, joins the stream only once caught up, and a key's changes replayed in commit order end at its state whatever
  they start from; a slot new to the copy is caught up the same way, by ONE poll from the watermarks, never a fresh
  copy. (`src/duck/stream.ts`; "Logical replication")
- **A replicated table's catch-up covers it only once every transaction that writes it, read as that catch-up first
  begins, has ended** (issue 1212: Postgres publishes none of an open transaction's changes from before its table joined
  the publication, the catch-up's poll ran while it was open, and the row was lost while `mason status` said synced and
  streamed). Read at the CATCH-UP, never at the join: a join no step of the run sees (an owner's `ADD TABLE` before the
  entry is added; an `ALTER PUBLICATION` committed before its step failed) lost the row in the review of PR 1215, and
  nothing reaches the stream without a catch-up. ONE read of `pg_locks` (`writersSql`: the transactions holding a write
  lock on the table or a partition of it, found in `pg_inherits`, never `pg_partition_tree`, which locks every
  partition), never `pg_stat_activity`, which hides other roles: once a mark (`writerWaits`, `writersOverNow`), so a
  busy table's later writers never hold it back; before a whole sync's catch-up poll too (`writersOpenNow`), which
  swaps it in still behind when one is open (`swapCaughtUp`). A catch-up that waits holds nothing and reads no row, is
  not queued (`writersPending`, `work`), is checked at each pass (`checkWriters`, `openSql`: which of those ids are
  still locked), woken by `wakeForWriters` after a quarter of the wait, 2 s to 30 s, and says what it waits for on its
  line (`streamTable`: phase `waits`, `catchUp.waits`, `kept.waits`). No lock is taken on a table, and nothing waits on
  the database. A read that fails is a failed catch-up (backed off), or keeps a whole sync behind; a pass's check that
  fails leaves the wait, said once, and never fails the pass. On a standby the snapshot decides instead
  (`writersOver`). DETECTOR: `tests/integration/cli-join-open.itest.ts`, `tests/integration/duck-writers-read.itest.ts`,
  `tests/duck-publication.test.ts`. ("A table that joins a publication")
- **A batch is committed before it is acknowledged**: whole transactions applied in one DuckDB transaction with the
  position they end at (`_mason.stream_state`), and only then sent to Postgres; a run that dies between skips what its
  record says it applied.
- **The stream says when a table joins or leaves and where it is; a stream that is silent is a bug** (the
  test server's first run printed one stream line in 35 minutes and `mason status` showed no position): a join and a leave are a
  line each with the position, found in ONE place (`refreshStreamed`), never a line per batch; a periodic line at most
  once a minute when something moved (`reportStream`); `mason status` / `wait` / `--json` show the position, the
  database's (a connection at most every 5 s, never the keepalive's: that is the walsender's read position), the lag in
  bytes and as the newest change's age, the WAL the slot holds on the database (`stream.slotWal`: one row of
  `pg_replication_slots` on that same connection, at most every 30 s, `SLOT_READ_MS` — its status, and the cap left, or
  that `max_slot_wal_keep_size` is unset and nothing caps it), and each table's state and changes applied
  (`streamStatus`). A new state of a table is a state there too. ("Logical replication")
- **A table is streamed only when its `sync:` is `replication`; the others are polled beside the stream, or `off`**
  (`Sync.replicated`, `Sync.streams`): one slot and ONE publication per project, the publication carrying the
  replicated tables ALONE — Mason's own `SET TABLE` to exactly that list, verified against `pg_publication_tables`
  afterwards (a polled table's writes in the slot's WAL are WAL held for nothing), a named one never altered. A `key:`
  table and a `REPLICA IDENTITY NOTHING` one under `replication` are refused at the file's read with the line to write
  (`entryProblems`; the stream cannot apply a keyless change, and publishing NOTHING fails the app's own UPDATEs).
  A sync change keeps the copy in every direction: into replication it is marked behind in `_mason.catch_up` and caught
  up by one poll while the stream holds its changes; out of it, it leaves the stream and is caught up by one poll.
  `mason start --replication` / `--poll` / `--publication` and `MASON_CHANGES` are gone: each answers with the line to
  write in the sources file, starting nothing (`removedStartFlags`, `changesRetired` at `mason start` and `mason serve`, src/lib/table-sync.ts). **A table set to `replication` while the run is
  up, in a run that never checked the database for it, is held to the start's own checks first** (`checkReplication`,
  src/cli/dev.ts; `liveReadinessFailure`): refused with what the database lacks and the line that polls it, the file put
  back byte for byte — a review finding: on `wal_level = replica` the add said success and the table, polled until then,
  was frozen for ever; the engine's own failure to set replication up says the same way out on the table's line.
  DETECTOR: `tests/integration/duck-stream.itest.ts` (a mixed project, the publication's list, a switch each way held to
  the ledger), `tests/cli-run-server.test.ts` (the live refusal). ("Each table's sync")
- **Mason's own publication names each table whole, never a column list** (`ensurePublication`; issue 978): a column
  list made the database refuse the application's own `DROP COLUMN` and hid every column added later, so the stream
  carries every column and `projectTuple` drops the ones the copy lacks. Do not bring a list back without the owner's
  decision (docs/DESIGN.md "Mason's own publication names each table whole", 2026-11-14).
- **The slot outlives `mason stop` and holds the source's WAL** (said at the stop); it is dropped, with Mason's own
  publication, VERIFIED gone, when the file says no table's sync is `replication` any more (`retireReplication`: at the start, and live
  when the last one leaves) and at `mason destroy`, from what the config records (`config.replication`). A project with
  a slot recorded (or an older Mason's `config.changes`) under a file naming tables with no `sync:` anywhere is refused
  instead, nothing dropped (`recordRefusal`), and a run up keeps the tables read before (`silentOverSlot`,
  `rereadSources`): the drop is a full scan of every table to undo, and a silent file is no decision.
- **A NAMED publication is read and verified, never created, altered or dropped; Mason makes its own only when none is
  named** (a read replica takes no CREATE PUBLICATION, and on a production primary the slot is the one
  object Mason creates). Named by `publication:` at the top of the sources file (`${PG_PUBLICATION}` allowed, read by
  `readSource`), else `PG_PUBLICATION` (`namedPublication`) — never the one a
  start recorded, read silently: a replicating file that names none over a recorded one is refused before anything is
  made (`recordRefusal`), and the literal `publication: null` asks for Mason's own on purpose (refused beside a set `PG_PUBLICATION`); **a start that
  reads another publication than the record (Mason's own → named, named → own, named → named) drops the SLOT, verified
  gone, with Mason's own publication when that was the one read, before the record moves (`staleReplication`; issue
  893: a slot resumed under a new publication decodes a transaction open across its creation without it — Postgres 18
  skips its changes with a WARNING alone, 16 fails the stream for good)**: the run makes the slot anew and catches each
  replicated table up by one poll, a full read of it, said at the start with that price. **A slot about to be made has
  its tables marked behind, with its record at 0/0, in one transaction committed BEFORE `CREATE_REPLICATION_SLOT`**
  (`prepareReplication`; the review of PR 897: marked after it, a `kill -9` between the two left the next start
  streaming the new slot under the old one's record, never caught up — the switch keeps the slot's name), **and no
  catch-up ends a mark while it is made (`makingSlot`); the marks a catch-up compares are set anew only once it exists**
  (the second review: a catch-up queued behind a copy polled while the slot's creation waited on an open transaction,
  took a mark set before the slot, and ended it — the transaction reached neither the poll nor the stream); verified by the ClickHouse reader's own `checkPublication` (src/duck/publication.ts), never a
  second verifier. A gap in one table refuses that table alone, the others stream on; the way out is the found
  publication plus the gap as `ALTER PUBLICATION … ADD TABLE …`. On a standby a named one is required, refused before
  any slot is made. ("Logical replication")
- **A write by key is a DELETE of its keys by ONE join against the table's key column, then an INSERT** (`writeByKey`,
  `writeStaged`, `deleteKeys`), in the piece's one transaction; an unchanged-TOAST update is ONE `UPDATE … FROM` per set
  of carried columns (`updateCarried`). Never `INSERT OR REPLACE` (it needs a key constraint) and never a statement per
  row: each is a scan of the key column — 4 ms a 10,000-change piece on 1 M uuid rows, 0.35–1.8 s on 195 M, tens of
  seconds on the test server's disk — so a stream batch that changes a table over `BIG_TABLE_ROWS` is applied by time as well
  (`applySize`: at most every 5 s, pieces of up to 50,000). A bigserial key prunes (heap order puts its zonemaps in order).
  **A write of at most 50 keys to a table whose side table covers something deletes by row id** (`keyedRowids`,
  `KEYED_DELETE_KEYS`, src/duck/key-lookup.ts; issue 1157). Its key must be one column. Its caller counts the batch's
  rows (each holds a key once), and `keyedRowids` counts its distinct keys again. It reads the row ids with the
  keys written as constants, from the side table below `covered` and from the table past it, then runs `DELETE … WHERE
  rowid IN (<constants>)`. Every other write joins as above. Why: at 100 M uuid rows, cold, a write of 1 to 50 keys
  took 80–265 ms and read 1–115 MiB, where the join took 1.4–1.56 s and read 1.6 GiB, and past 50 keys the side table
  cost more than the join (DuckDB's `dynamic_or_filter_threshold`, which is GLOBAL and is left alone). No join filter
  on a row id is pushed into a scan of the table written (issue 1161). **A constant is compared only where the engine
  holds it equal to a key the batch stages, both ways**: a key is its text cast back, and a timestamptz's text is
  written in the session's zone in whole minutes (Dublin's 1900 offset is -00:25:21), so its constant was another
  instant, and the review deleted another row in its place. A batch whose constants are not exactly its keys joins.
  **Only a side table over the table's key now is searched**: the ledger's `built_column`, set at the swap, never at a
  build's beginning. A key moved to another column without a whole sync (a `key:`, a primary key moved) searched the
  old column's side table with the new column's values, and kept the old rows. Such a side table is due a build at
  once (`lookupDue`). **A store an earlier Mason wrote names no column until its side table is built again**: that
  Mason set `key_column` as a build began and left it when the build ended unswapped, so it could name a column its
  side table does not hold. The open drops it unread (`openLookups`). No write and no lookup reads that side table,
  and it is due a build at once. DETECTOR: `tests/duck-key-lookup.test.ts` "a write by key of at most 50 keys",
  "compares only keys the engine reads back", "no longer the table's key" and "an earlier Mason wrote".
- **A key is written by only while the database enforces it, asked at every read that writes by it** (`keyNotHeld`,
  src/cdc/key-held.ts; issue 1027: a `key:` whose unique index was dropped while Mason ran let two rows share a key, and
  a poll deleted both synced rows and inserted only the one it read). Every key column NOT NULL and a valid, whole-table
  unique index over columns only, its key columns all the key's (`enforcingIndexSql`, which `TABLES_SQL`'s `unique_keys`
  reads too), asked by ONE catalog query: inside each poll's own snapshot (the catch-up's and `mason sync`'s too), so the
  index it sees holds for the rows it reads, and before a whole read's first page and at its distinct-key check. A key
  not held refuses that table's read, rolled back, the synced data as it was, said at the sources file's entry and key
  with a unique index the file would take (`AddedTable.entryAt`, `KeyNotHeld`). A polled table's primary key dropped is
  said the same way. **An index's key is its key columns alone, never its INCLUDE columns** (`indexKeyColumnsFrom`,
  read by `TABLES_SQL`'s primary key and unique indexes and by the check; the review of PR 1057: `PRIMARY KEY (id)
  INCLUDE (v)` was the key [id, v], and the check refused it for ever as v may be NULL). DETECTOR:
  `tests/integration/duck-poll.itest.ts` "a key: whose unique index is dropped" and "never holds an index's INCLUDE
  columns", `tests/key-held.test.ts`.
- **The stream asks for a table's key before its first change after each of its relation messages** (`keyed`,
  src/duck/stream.ts; issue 1062: with the primary key dropped, a duplicate's INSERT replaced the synced row it shared a
  key with, under every replica identity and in the DDL's own transaction). Postgres sends one after any change of the
  table's definition, before its next change. The message shows the key held when its identity is the default or
  `USING INDEX` and its flagged columns are all the key's (`keyShown`), with no read. Else (`FULL`, the key gone) the
  same `keyHeldSql` is asked on a connection of its own (`streamKeyHeld`), never the writer's turn or the attachment,
  and never per batch or on a timer. **The default identity with no column flagged shows the primary key GONE when the
  change was written** (`keyShownGone`): an immediate primary key the catalog has now was restored since, and refuses
  the table too (the review of PR 1068: dropped, a duplicate inserted, deleted under `FULL` and the key restored, all
  before the stream decoded them, a "now" read let the duplicate's INSERT replace the synced row). A DEFERRABLE primary
  key (never the identity) and a key held by another unique index while the primary key stays dropped are as the first
  read says. A key not held refuses THAT table as a missing column does (`refuseKey`): out of the stream, marked behind
  before anything past it is acknowledged, its synced data serving as it was, said in the log, a `stream_failed` event
  and its error, with the way out (restore the primary key, or poll it by a unique index; never `key:` under
  replication). Its catch-up asks for the key every `KEY_RETRY_MS`, never a failure's growing back-off nor counted as a
  failure (`keyRetryAt`: 7 minutes refused made the next ordinary failure back off 6 hours), reads no row until it
  holds, and says its wait ONCE, again only when the words change (`keyWaitSaid`; a line and an event a minute
  otherwise). **Its changes are held only once the stream has passed a position past every commit the key's read could
  see** (`keyBackPassed`, `visibleLsn`; its mark `KEY_REFUSED_WHY`, so after a restart too): the way out deletes the
  duplicate and restores the key, often in one transaction, and that DELETE, held or streamed from before the stream
  decoded it, deleted the duplicate's KEY and with it the synced row. That position is the INSERT position on a primary
  (a commit's record is inserted before it is made visible), taken back to a page's start when just past its header,
  and the RECEIVED position on a standby. NEVER the write position (`currentLsn`): an asynchronous commit is visible
  before its WAL is written (2 to 197 ms, 40 of 40 on the review's server), and the review lost the row so. A table is
  checked by its STAY, never its `tables()` entry, which is made again at every batch. A read that fails ends the
  stream, nothing past it acknowledged (fail closed). NOT COVERED: the key dropped, a duplicate written and deleted,
  and the key restored, all before the stream decodes the first, when the duplicate was written under `FULL` or an
  identity over other columns, or the key came back as a unique index, not a primary key (docs/DESIGN.md "Logical
  replication"). DETECTOR: `tests/integration/duck-stream.itest.ts` "a primary key dropped on the database under the
  stream" and "a key restored with synchronous_commit = off", `tests/duck-stream.test.ts`, `tests/key-held.test.ts`,
  `tests/duck-sync-schedule.test.ts` "never grows its ordinary back-off".
- **How a copy is kept current is derived ONCE, by the sync** (`Sync.keptOf`, carried on `Sync.state` as `kept`):
  `mason status` (`kept`: its sync, `syncedAt`, `nextAt`; `streamStatus`'s tables) and EXPLAIN's first line (`keptText`, src/duck/explain.ts) both
  read it, never the poll's ledger (a project switched to replication keeps its last poll there: EXPLAIN said "kept
  current by polling" of a streamed table). `tests/duck-sync-added.test.ts` and `tests/duck-wire.test.ts` hold it.
  ("EXPLAIN")
- **What a table's `sync:` promises is derived ONCE, by the sync** (`keptPromise`, carried on `kept` as
  `promisedSeconds` and `lateWhy`): a polled table its interval plus max(60 s, twice its own last poll), a recopied one
  the run's interval plus max(60 s, twice the last pass), a streamed one `REPLICATION_BEHIND_SECONDS`, an `off` one
  nothing. It reads what the schedule reads (`lastPollMs`, `lastPassMs`) and changes neither load rule: it SAYS them —
  `poll 15m` behind a 13-minute pass is polled about hourly, and said nowhere before (issue 106). Whether a table is
  behind is compared ONCE, at the moment asked, from the ledger's time (`kept.syncedAt`), never a schedule, a phase or
  `CopyState.synced.at` (src/cli/readiness.ts `behindOf`: `tables[].sync.state` `behind`). DETECTOR:
  `tests/duck-sync-schedule.test.ts`, `tests/cli-run-server.test.ts`.
- **A synced table is compacted by Mason, never by a checkpoint** (issue 851; src/duck/compact.ts, `Sync.compact`;
  docs/DESIGN.md "Compaction"): the checkpoint merges no row groups (issue 371), so a table's dead rows and its row
  groups past the fewest are read every 10 minutes on a connection of its own (`checkCompaction`, metadata only) and a
  table whose waste is half its blocks and 4 MiB is queued LAST, one rebuild at a time, never beside a first sync. It
  reads the synced data alone: the table frozen on the writer's turn (no poll, `mason sync` refused, stored JSON fills
  paused, a streamed table's changes SPILLED to `_mason.compact_held` in each batch's transaction, never held in Node's
  heap, and marked in `_mason.catch_up` for a stop or a crash), its rows into a side table in pieces held to
  `store.memoryLimitBytes` (halved at 53200) and, before each, to the free disk (`diskShortFor`: none, and the table
  waits, said), swapped as a copy is, the spill replayed after in pieces of 50,000. Its failure is an ordinary
  statement's, that table's alone: never its `error`, never fatal, backed off. A new writer of a synced table checks
  `rebuildingNow`, or it writes under a compaction and its write is lost at the swap. **A table whose changes are
  spilled is never marked current past what it serves** (issue 904: the batch's position moved its `synced`, so `mason
  status`, `wait` and `caughtUp` said current while the newest changes waited in the spill; the bulk itest read
  DuckDB 7,000–17,000 changes short): its part in the stream is `compacting`, its `kept.syncedAt` the moment its spill
  began (`heldFrom`), its `synced` left as it was by every batch until the replay's last piece, which sets it to the
  stream's last position; `caughtUp` waits for the spill; a stop or a replay that fails before it ends leaves it
  `behind`, as its mark says. DETECTOR: `tests/duck-compact.test.ts`, `tests/integration/duck-compact.itest.ts`, the
  bulk test of `tests/integration/duck-stream.itest.ts` (compaction checked every 3 s).
- **Every transaction that may add rows to a table with a side table for its lookups by key first lowers its
  `covered`** (`lowerCovered`, src/duck/key-lookup.ts; issue 1148; docs/DESIGN.md "A lookup by key"). Once a table's
  last row groups are all deleted and a checkpoint drops them, DuckDB gives their row ids again, below what the side
  table covers, and a lookup would miss the new row. A small write by key would miss it too, and leave two rows of one
  key (issue 1157). A poll's and a batch's `writeStaged`, the stream's `applyChanges` and the stored JSON fills lower
  it. A new writer of a synced table must too. A table replaced whole (a copy's swap, a compaction's) calls
  `coverNothing` in the swap's transaction. A build takes its snapshot on the
  writer's turn (`beginBuild`), and swaps on it (`swapBuilt`). No write path writes the side table. DETECTOR:
  `tests/duck-key-lookup.test.ts` "a row id given again" and "a write by key of at most 50 keys",
  `tests/integration/duck-key-lookup.itest.ts`.
- **No INSERT … SELECT into an empty CREATE TABLE AS of the same transaction** (`writeByKey`; the review of PR 856):
  DuckDB 2.0.0 reads back NOTHING of a table made by `CREATE TABLE AS … LIMIT 0` and filled by one INSERT … SELECT of a
  row group's rows (122,880) or more in that transaction (`count(*)` says them all; lost even after the COMMIT), and a
  write by key of more keys deleted none and inserted every row twice. Fill it by VALUES, or make it before the
  transaction or by an explicit CREATE TABLE. DETECTOR: `tests/duck-compact.test.ts` "a held set of 300,000 changes".
- **A reference's hidden integer keys are numbered on the writer alone** (src/duck/reference-keys.ts, issue 1144). A
  key's number is given once, in its dictionary (`_mason.ref_keys_…`), and never changed, so two connections giving
  numbers at once could give one twice: only the writer adds to a dictionary. A stream batch and a writer's poll number
  the rows they wrote in their own transaction (`fillIn`), and an update in place that sets a key's column unnumbers its
  row in the same statement (`unnumberedSet` in `updateCarried`). Both decide from the store, in the write's own
  transaction: the hidden columns the table holds now, never what an earlier turn found (`present`), which a swap or a
  compaction leaves behind until the next turn. A catch-up, a compaction and a first sync's rows are numbered on the
  writer's turn after (`numbersRun`, `fill`, a chunk a turn). A side table is numbered from the dictionaries as they are
  before its swap (`fillSide`): a key new since is left for the writer, and a failure there drops the side's hidden
  column, never the sync. A dictionary belongs to its key's types (`dictionaryOf`), a hidden column's name begins with
  its dictionary's, and a dictionary is dropped only once no column holds its numbers: so a type changed at the source
  gives new dictionaries and columns, and a number is never read against another dictionary. A row is numbered only
  where its key's columns are of its dictionary's types (`fits`), so no cast fails or matches two values. Never join on
  `rowid` in a numbering statement: DuckDB 2.0.0's join filter on a row id corrupted the heap (`numberRows`). A new
  write path into a synced table leaves its rows NULL in the hidden column, which costs the faster join and never an
  answer. The schema names a reference to the listener once both its hidden columns are there (`schemaBuilt`), and is
  built again whenever the numbering's references differ from those it was built with. DETECTOR:
  tests/integration/duck-reference-keys.itest.ts, tests/integration/duck-reference-keys-stale.itest.ts.

## What the sync records

- **The source's password is in no string the engine repeats, and in no error's words the sync repeats** (issue 599: the
  extension's `Unable to connect to Postgres at "<path>"` repeated `password='…'` into the log, the ledger, `mason
  status` and the web page when a source restarted under a run). The ONE `ATTACH … (TYPE postgres)` (`attach`) takes
  `attachPath` (`sslmode` and `application_name`, nothing else) and the credentials as a TEMPORARY secret
  (`sourceSecretSql`), dropped right after the ATTACH; never a keyword string, a PGPASSWORD or a new attach site. The
  secret's statement is the one text that holds the password, so its error is said by its code alone. A caught engine or
  driver error becomes words ONCE, where it enters, through `this.errorText` (src/lib/secret-mask.ts `errorText`; the
  stream is handed it), which masks only a `password=` value — never a substring of the password, which a table's,
  a user's or a slot's name may hold (the reviews of PR 620: `public.****ices`, `public.****_archive`, `for user
  "****"` showed where it sat, and stuck `mason wait`). **A decision never reads those words**: it reads `messageOf`
  (`widerIn`, `endedTransaction`, the stream's `away`). No answer is walked by a mask. `open` scrubs the `password=`
  value from the ledger's `error` and `message` an earlier Mason wrote (`scrubLedger`, bound parameters). DETECTOR:
  `tests/integration/duck-secret.itest.ts` (the engine alone, the mask alone through `attachSeamForTest`, a password
  inside names, `mason start` under `dev`, `mason start` searched whole), `tests/secret-mask.test.ts` (the forms, and
  sync.ts / stream.ts making an error's words only through `errorText` and deciding only on `messageOf`). ("Security
  comes first")
- **Every sync failure is a row of `_mason.sync_events`, kept as the request log is** (src/duck/events.ts: a failure
  was kept only as a table's CURRENT error, wiped by the next success, and earlier ones only in the log file): the sync
  says each where it logs it (`Sync.event`: copy, poll, catch-up and stream failures, the database out of reach, a copy
  finished, a table current again — the last detected in `record`, the one place an error is cleared — and a sync asked
  by hand, `synced`, in the words mason sync answers: without it a person who synced read the list as a sync lost — and its failure, `sync_failed` (`POST /api/sync` answers the page as it starts, issue 1007), and a whole sync that waits for an open transaction, `sync_waits`, which is no failure (issue 1066) —
  and the scheduled syncs that succeed, `polled` a poll and `streamed` ONE a table a minute of the stream's changes
  (`reportStream`, never one a batch), which a reader gets only when it asks (`SCHEDULED`, `?scheduled=1`,
  `--scheduled`: in the query, so they never take a failure's place among the newest asked for)), `SyncEvents`
  writes them in batches on a connection of its own, never the writer's turn, a failed write said once and never
  failing the sync; a failure repeated word for word within an hour is one event unless it was over between — a
  table's when it is current again (`recovered`) or copied anew (`full_sync`), the whole sync's (`table: null`) when the
  sync says so (`recovered` of no table: the stream applied a batch WITH A POSITION, the publication and slot were made
  ready, the database attached — `wholeFailure`); never a failure whose end nothing says. **A copy's replication error
  is over only when the stream applies a batch with a position** (`applyChanges`: every table it keeps current is current
  as of it), **or says it has everything the database wrote** (`streamCurrent`: a keepalive with nothing pending, the
  same proof — an idle database sends no batch, and a run-old stream error stayed on a healthy table, which `mason wait`
  read as failed once readiness read the state, issue 254), never at a pass's publication check (`settlePrepared`, which runs while the stream waits out its back-off)
  nor at a piece of a large transaction; the check clears only what it owns — a named publication's gap once the table is
  carried again, and its own failure on a table never copied.
  **A failure carries a `code` and an `origin`, read from the error it caught (`cause`) by ONE module**
  (src/lib/failure-facts.ts; issue 924: grouping failures took reading their words): the SQLSTATE, the errno, the
  engine's class, else `unknown`, never empty; the first frame in Mason's `src/` as a file and a line, never a path,
  a name or a word of the message. An engine error's frames are its caller's (src/duck/executor.ts `withSite`), and a
  failure that caught nothing has its origin where it is said (`originHere`).
  The supervisor's restarts stay in `.mason/restarts.json` (a process of its own cannot open the file) and are merged
  when read (`withRestarts`). `mason logs --events` and `mason status` (`recentErrors`) read them through the command
  server's `/api/events`.
- **A copy's `rows` is its count after every write that changes it** (`CopyState.rows`): the copy's own count at the
  swap, the poll's reconciled count at its commit, and after every stream batch the rows its writes inserted less the
  rows they deleted (`rowsChanged`, `writeByKey`) — never a `count(*)` per batch (a write by key's deletes make it a
  scan) — written to `copy_state` IN the batch's transaction. When it was last brought current, and how,
  is `CopyState.synced` (`Synced`: the swap, a poll's start, the stream's last batch); `/api/state` derives each
  table's state in one word (`syncStateOf`, src/cli/readiness.ts) and its age at the moment asked. **A poll's or a
  batch's time is ONE value, the ledger's**: taken once before the sync's transaction, written in it (`polled_at`,
  `applied_at`) and remembered as written (`polledAt`, `synced`), never `now()` in the ledger beside a `new Date()`
  here — the two stood until `readPolledAt` replaced one with the other, and a table's `syncedAt` went 8 ms backwards
  under `mason status`. **A copy has TWO, each one value**: its watermark's `polled_at`, taken before the swap, which
  `kept.syncedAt`, `dueAt` and `nextAt` read, and `copied_at`, taken after it, which `CopyState.synced.at` and
  `copiedAt` read; they differ by the swap's length, and `copied_at >= polled_at` is how `readSynced` tells a copy from
  a later poll. **`readPolledAt` only ever moves a time forward** (its SELECT's snapshot may be older than a commit on
  the rebuilds' connection), and drops a table the ledger no longer holds only when no commit gave it a time meanwhile.
  `tests/duck-sync-facts.test.ts` and `tests/integration/duck-poll.itest.ts` hold what the run says to the ledger.

## What review probes

Run each probe that applies: the implementer before each push, and the fresh reviewer at each review (CLAUDE.md
"How work is done here"). A new probe is proposed to the owner; each bullet names the PR or issue it was met in.

- A store written by the previous release (a `copy_state` row without the new field, a `point` copied as a STRUCT, an
  enum column): synced again exactly where the layout differs, and quiet on the second start (PR 153).
- A kept form or ledger column changed: a store from the previous release, or from an earlier commit of the branch, read
  again or refused plainly, never decoded as `NaN` or failing a SELECT (PR 135, 156).
- A replicated table leaving the stream for a re-sync whose column change is reverted before it swaps: back in the
  stream with no catch-up (issue 79).
- A slot invalidated for another reason (a conflict on a standby): blamed on `max_slot_wal_keep_size` (issue 74).
- A table with a side table for its lookups by key (`lookup: { minRowGroups: 0 }`), its last row group's rows all
  deleted at the source, synced, a checkpoint, then new rows inserted by a poll and by the stream: each new row found
  by `WHERE id = $1`, and the same through a compaction and a copy (issue 1148).
