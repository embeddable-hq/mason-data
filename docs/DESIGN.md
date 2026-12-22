# How Mason works, and why

Mason copies the tables a project names out of a Postgres, keeps the copy current, and serves it over the Postgres wire
protocol. **Postgres decides, DuckDB computes**: a real Postgres analyses every statement, DuckDB computes it over the
copy, and what cannot be answered exactly as Postgres would is refused by name. The [README](../README.md) has the rest.

This is the decision record, by subsystem in the order of the code: each decision, why, and the number that decided it;
the operative rules are `.claude/rules/`. "The test server" is an m7g.xlarge (4 cores, 15 GiB, EBS at ~125 MB/s) reading
an RDS read replica; "a laptop" an Apple M5 (10 cores, 32 GiB) under other sessions' load: ranges of runs, not benchmarks.

## Security comes first (Tom, 2026-11-02)

**Decision.** Security is the first design principle of everything Mason does. The owner stated it as a priority
above all others. When it pulls against convenience, speed or a smaller change, security wins, and the change says
what it traded.

**Why.** Mason sits between a production Postgres and whatever queries it. It holds the source's URL, it holds a copy
of the data, and it answers on a network port. A flaw anywhere in that chain is a flaw in someone's access control
over their production data.

**What it means in a review.** A security hole was already a blocking finding. Under this decision, the review also
asks of every change what it exposes and to whom, even when the diff does not look like security code.

**What it built on.** Several existing pieces already followed this rule:

- the local servers' guard (`src/cli/security.ts`);
- TLS required off loopback (`src/api/postgres/listener.ts`);
- users whose password is a MAC and whose list holds no secret (`src/duck/users.ts`);
- a tunnel token kept off the command line (`src/cli/tunnel.ts`).

**The source's password in the engine's errors (issue 599, 2026-11-03).** The sync attached the source with a libpq
keyword string, `password='…'` inside, and DuckDB's postgres extension repeats an ATTACH's path whole when it cannot
connect. A source that restarted, failed over or had its password changed under a run therefore wrote the password to
the run's log, the ledger (each table's error, each event), `mason status`, `mason wait`, `mason sync` and the web page.
Redacting at the catch would have been the symptom; the decision is that the engine never holds the password in a string
it repeats: the credentials go through the extension's secret manager (a temporary, in-memory secret named by the ATTACH
and dropped right after it), and the path says only `sslmode` and `application_name`. Measured on the pinned extension: its error then quotes
that path, `duckdb_secrets()` redacts, the attachment keeps what it merged (new pool connections and reconnects work with
the secret gone), and it quotes each value for libpq itself. PGPASSWORD was the other way and was not taken: the process's
environment is every child's, and setting it races the engine's threads reading it.

**How wide the mask is, and why.** Where the password can still reach an error decides it: in the temporary secret's
own statement alone, whose error is said by its code; the ATTACH's path holds no credential, and the sync's own Postgres
client sends the password only inside its auth messages. So no error the sync meets holds it, and the mask
(`errorText`, src/lib/secret-mask.ts, applied once where a caught error becomes Mason's words) masks only the form a
regression would bring back, a libpq `password=` value; it also scrubs rows an earlier Mason wrote, at open. It never
masks a substring of the password. Two review rounds found why: walked over whole answers, a substring mask turned
`public.devices` into `public.****ices` under the password `dev`, and `mason wait` never matched the table to its synced
data; moved into an error's words, it showed `public.****_archive` under `orders2024` and `for user "****"` under a
password equal to its user's name — each telling where the password sat — and a branch matching those words (a
catch-up's wider numeric, a ROLLBACK already ended) flipped into a stuck state. So structure is never masked, a
decision reads an error's raw words (`messageOf`) and never the ones Mason repeats, and a test holds the sync and the
stream to both. **The trade:** a dependency that one day repeats the raw password in some other form than `password=`
is not masked; the engine-alone and whole-run integration tests are what catch it, at the extension's next upgrade.
Old log files are not rewritten (a log a person or a collector already read cannot be unread): the release note says
to rotate the password and delete them. Until they are, every reader of a log file masks the same form as it reads
(issue 621): the files are named and read in one module (src/lib/log-read.ts `LogReader`, a convention test refusing any
other read), a line released only whole whatever the reader's chunks, and a value that runs past its line masked to its
end within its log entry, never past it, so a quote an older line left open cannot hide the rest of the file. The run's
memory of its log (`/api/logs`) is masked by the same mask as an entry is kept.

**The public boundary.** The repository is public, so the same day the owner ruled that no private service's code,
infrastructure, hostnames or plans land here. A change such a service needs is made here as a generic feature, in
generic words, which keeps this repo useful to every operator and reveals nothing that is not ours to publish.

## The copy

### Heap order, no index

**Decision.** Every copy holds its rows in the order the source's scan delivers them, with no PRIMARY KEY, UNIQUE or
index (`duckdb_constraints()` is empty for every copied table). Uniqueness is the write path's — a key is written by
deleting it first — and the oracle holds every copy to the source.

**Why.** The copy was first kept in primary-key order under its key (`ORDER BY id LIMIT 1000` on 1 M wide uuid-keyed
rows: 140 → 6 ms). On the test server's 195,895,087-row table (a uuid key, 17 columns, two wide JSON columns; DuckDB at
2.7 GiB) that cost:

| what | in key order |
|---|---|
| time-window queries (a random uuid puts each day in every row group: no zonemap prunes) | per day over 30 days 20 s; errors by code 30 s; p95 by origin over 7 days 45 s; a join over 7 days 58 s; `payload::jsonb ? 'key'` over ONE day 255 s |
| the copy (staged, partitioned into parquet, sorted per key range) | 56 minutes (25 partitioning, 27 sorting); three times the table on disk at its peak |
| one `INSERT … SELECT … ORDER BY key` | failed at 16 GiB (`failed to pin block`, [duckdb/duckdb#26712](https://github.com/duckdb/duckdb/issues/26712)) |
| the index | ~21 GB of the 53 GB file; RESIDENT for any write of random keys (~45 B a key: ~8.8 GB, past 2.7 GiB): the first poll after the copy ran out of memory at 13 minutes, and at 64 MB a DELETE that did not fit was FATAL, invalidating the database until a restart |
| low-cardinality uuid columns | uncompressed, 3.1 GB each (no runs in key order) |

The index served point lookups (73 ms) and nothing analytical. An index-less insert writes its row groups as they fill,
so its transaction does not grow with the table (DuckDB 2.0.0, `duckdb_memory()` sampled every 50 ms):

| table | memory limit | copy | DuckDB's peak | file |
|---|---|---|---|---|
| 400,000 wide rows (uuid key, two jsonb; 407 MB in Postgres) | 64 MB | 2.3 s | 64 MiB | 181 MiB |
| 5,000,000 rows of the test server's shape (5.1 GB in Postgres) | 256 MB | 82 s | 244 MiB | 1.9 GiB |
| the same | 2 GB | 42 s | 1.9 GiB (the buffer pool) | 1.9 GiB |

Over those 5 M rows inserted in time order a day's window reads 1 of 41 row groups; on a heap updated for years heap
order is only roughly time order, so pruning by time is good, not exact.

**Writes by key**: a poll piece or stream batch deletes its keys by ONE join against the key column, then inserts; an
unchanged-TOAST update is ONE `UPDATE … FROM` per set of carried columns. Each scans the key column: 10,000 changes into
1 M uuid rows 4 ms, 10 M 20 ms, 195 M 0.35–0.86 s to delete and 1.5–1.8 s to update (laptop NVMe); on the test server
the 3 GB key column is read from EBS, tens of seconds. So a stream batch touching a table over `BIG_TABLE_ROWS` (1,000,000) is
applied at most every 5 s in pieces of up to 50,000 (`BIG_APPLY_MS`, `BIG_PIECE_CHANGES`): a 12 M-row migration is 240
scans, not 1,200, and the batch's other tables wait seconds with it. A bigserial key prunes (its zonemaps are in order).

**Given up**: a wide uuid-keyed table's `ORDER BY id LIMIT 1000` is seconds (7.9 s on 2.8 M rows); a point lookup by a
random uuid is a scan (the benchmark: Postgres 41× faster). The later remedy is a sort by a declared time column. A copy
in the old key-ordered layout (`RETIRED_LAYOUT`) serves until it is copied again, never converted in place. **Where.**
`src/duck/sync.ts` (`copy`, `writeByKey`), `src/duck/stream.ts`; `tests/integration/duck-poll.itest.ts`.

### The copy in chunks, smallest first

**Decision.** Copies are queued and taken smallest first by the catalog's row estimate (unknown last, ties by bytes then
name). A copy fills `<table>__mason_copy` a range of heap pages at a time — a passthrough read of `ctid >= '(p,0)' AND
ctid < '(q,0)'` (a TID range scan, never an `ORDER BY` on the source; the last chunk open-ended) — each chunk committed in
its own transaction with its own row in `_mason.copy_chunks`. A copy that dies continues with exactly the ranges no chunk
committed, when its columns are the same.

**Why.** On the test server a 196 M-row, 28 GB table copied in 1,392 s while three small tables (776, 15 k and 22 M rows)
waited all 23 minutes, and a copy that failed at 90 % started from zero, re-reading the replica (~738 GB over a day).

**Held to the first snapshot.** Each chunk is a new Postgres snapshot, so unheld a row updated between chunks is read twice
or missed. Every chunk keeps only rows written before the FIRST snapshot's xmin (`xminBeforeSql`, `src/cdc/poll.ts`); the
catch-up poll from that watermark reads exactly the complement (`tests/cdc-poll.test.ts`: "never neither" over every
32-bit xmin, wraparound and frozen included). A range on the id, never `pg_visible_in_snapshot` (a savepoint's
subtransaction id is not in the snapshot). Written with `age()`: over 3 M rows a `count(*)` took 320 ms plain, 437 ms
with the `age(xmin)` test, 1,642 ms with `xmin::text::bigint` — five times the scan's CPU, on the source database. A
rewrite of the source table (found by `pg_relation_filenode` after each chunk, under its read's lock) or a billion
transactions starts the copy over, said; the swap asserts as many distinct keys as rows. Without the hold the resume
test reads 250 keys twice; without the file check the copy silently differs.

**What a chunk costs** (laptop, disposable Postgres 18, 3,000,000 rows, 707 MB, 75,000 pages):

| | one statement (the attached scan) | 2 chunks of 50,000 pages |
|---|---|---|
| copy at 256 MB / at 2 GB | 2.5 – 4.4 s / 1.5 – 3.1 s | 2.7 – 5.5 s / 3.7 – 4.0 s (+ ~1 s catch-up) |
| DuckDB's peak at 256 MB / at 2 GB | 244 MiB / 466 – 555 MiB | 244 MiB / 299 – 301 MiB |
| the process's CPU | 94 – 141 % | 47 – 88 % (one core) |
| a `count(DISTINCT …)` over 5 M rows in the file (~85 ms alone), beside it | 331 – 533 ms | 97 – 106 ms |

15 chunks read in 2.39 – 2.52 s against 2.03 – 2.08 s in 2: ~30 ms a chunk for its commit, snapshot and file check.
**Where.** `src/duck/sync.ts` (`copyOrder`, `chunksToRead`, `StartOver`); `tests/integration/duck-poll.itest.ts`.

### Chunks read N at a time

**Decision.** A copy reads `MASON_COPY_PARALLEL` chunks at once (1 to 8, default 3), each on its own DuckDB connection and
so ONE Postgres backend, all appending to the one side table. The chunk ceiling (~2 M rows by the estimate,
`COPY_CHUNK_ROWS`, at most 1 GiB of pages) does not grow with N.

**Why.** On the test server a 22 M-row table (two wide text/json columns) took 72 s in 11 chunks of ~6.1 s where the
attached scan took 28 s: in one chunk the `age(xmin)` hold was ~1 %, the TID Range Scan 641 ms, and ~5.5 s one backend
detoasting, formatting and sending at ~150 MB/s. A chunk is ONE backend's throughput; the attached scan was faster only
by reading with ~10 backends — the load the chunks exist to remove. Laptop, 4,000,000 rows (~1.1 kB of json and text a
row, 5.2 GB, 12 chunks), DuckDB at 2 GB, beside it a 2 M-row aggregate on the SOURCE and a 5 M-row `count(DISTINCT …)`
in DuckDB:

| | copy | source backends | source query: alone → beside | DuckDB query: alone → beside |
|---|---|---|---|---|
| the attached scan | 28.7 – 40.6 s | 10 | | |
| N = 1 | 98.2 – 137.1 s | 1 | 415 → 300 – 458 ms | 73 – 134 → 147 – 204 ms |
| N = 2 | 50.2 – 59.3 s | 2 | 118 – 160 → 295 – 325 ms | 79 – 106 → 135 – 143 ms |
| **N = 3** | **31.5 – 39.7 s** | **3** | 127 – 132 → 258 – 298 ms | 70 – 78 → 117 – 118 ms |
| N = 4 | 18.5 – 30.6 s | 4 | 82 – 129 → 196 – 227 ms | 49 – 98 → 108 – 125 ms |

At N=3 the copy takes the attached scan's time on three backends instead of ten (the test server's 72 s should be ~25–30
s, not measured there); a source query beside it takes ~2× its time at N=2 to 4, hence 3, not 8 (never past 8: the
extension's pool is 15 connections). Memory sets no bound: the peak was the limit at every N, and at 512 MB N=4 read the
table in 22.8 s at 490 MiB (N=1: 130 s, 491 MiB). Chunks commit out of order but stay whole, so heap order breaks at
most at a chunk's edge (0 places at N=1, 1–4 at N=2 to 4). **The ceiling stays ~2 M rows whatever N**: a copy takes
about ⌈chunks ÷ N⌉ chunk-times, so 11 chunks at N=3 are 4 rounds against 3.7 (9 % idle) where 5 M-row chunks would be 2
against 1.7 (20 %), and re-read N times more at a stop. **Where.** `src/duck/sync.ts` (`COPY_PARALLEL`, `readChunks`);
`tests/duck-copy-order.test.ts`, `duck-poll.itest.ts`.

### A table removed while it syncs (issue 1034, 2026-11-15)

**What happened.** A real deployment removed a ~150 M-row table partway through its first sync. The sync ran on to its
end, because the pass skipped dropping a table while its rebuild ran, and the copy never checked between chunks. Two
small tables added beside it waited behind it in the one rebuild queue, and the source kept scanning a table nobody
wanted. **Decision.** A removal cuts that table's sync short (`cutShort`): its first sync, its whole read again, its
catch-up, or the writer's poll of it. DuckDB's interrupt alone is not enough. Measured on Postgres 16, a chunk whose
query waited on the source (a lock) never saw it, as the extension checks it only between the rows it fetches. So each
lane notes its backend and its transaction's start (`pg_backend_pid()`, `now()`), and the cut cancels exactly that
backend's query with `pg_cancel_backend`, guarded by `xact_start` so a backend the pool gave to another read is never
touched. That is Mason's own query cancelled, never a write. What it read is dropped on the writer's turn once nothing
writes the side table. A cancel that fails (refused, or the source's connection limit reached) is said once a cut, and
changes nothing. The read then runs until DuckDB's interrupt reaches it between two rows, or until its query ends, and
the cut waits for it. Measured with every cancel failing (issue 1037), a chunk waiting on a lock held the cut for as
long as the lock was held. **Where.** `src/duck/sync.ts` (`cutShort`, `cancelBackends`, `rebuild`, `droppedCut`);
`tests/integration/duck-remove.itest.ts`.

### A stop while a read waits on the source (issue 1037, 2026-11-15)

**What happened.** `mason stop` interrupts each of its DuckDB connections, and waits for the work on them to end. A
first sync's chunk, a catch-up or a poll whose query waited on a lock in the source never saw that interrupt (the same
measurement as above). So the stop waited until the lock was released, which can be never. The test held a lock on the
source, and each stop took longer than its 10 s bound. **Decision.** The stop cancels on the source what the interrupt
has not ended. Every lane still in flight 200 ms after the stop began has its noted backend's query cancelled, guarded
by `xact_start`, as a removal's cut does. It is asked again every 200 ms until the lane ends. Its failure reads as the
stop, never as a failed read (`cancelSent`), so a first sync keeps its committed chunks and resumes, and nothing backs
off. One round of cancels is bounded to 5 s, its connect included (`CANCEL_DEADLINE_MS`), and the stop waits for the
round in flight, so no connection of Mason's is left open on the source. A cancel that fails is said once a stop, and
the stop then waits for that query, as every stop did before. With the change each stop took 4–8 s in the test, most
of it the test's own setup and checks. **Where.** `src/duck/sync.ts` (`stop`, `cancelOnSource`, `cancelBackends`,
`interruptible`); `tests/integration/duck-stop.itest.ts`.

### Chunks sized by time, and progress between commits

**Decision.** A copy's first chunks (one per reader) are a tenth of the ceiling, at least 128 pages; every later one is
what a reader reads in `MASON_COPY_CHUNK_SECONDS` (12 s, 1 to 300) at a moving average of the committed chunks' rate,
the newest weighing 0.7 when slower and 0.3 when faster (`nextChunkPages`, `nextRate`). `mason wait` / `mason status`
render the chunks in flight between commits at that rate, held under 90 % of their expected rows (`READING_SHARE_CAP`), and the
share is of the heap's PAGES, never the rows.

**Why.** A laptop copying a 20,126,276-row, 5.4 GB table over the internet: chunks of 43,104 pages took ~180 s each, and
`mason wait` showed `0 of ~20,126,276 rows` for minutes, then jumped 27 % (the same chunk was ~6 s on the test server).
Replayed, that copy is ~150 chunks of ~12 s. With 0.3 both ways, a reader slowed from ~3,500 to ~480 pages a second took
four or five chunks of 1.3 – 2.7 s against a 0.5 s target to adapt. The estimate covered 23,719,703 rows, and a share of
rows sent the bar back to 0 % past it. **Where.** `src/duck/sync.ts` (`takeChunk`, `CopyLive`), `src/cli/commands.ts`;
`tests/duck-copy-order.test.ts`.

### Large values out of line (2026-11-02, issue 96)

**Decision.** A chunk's ceiling is also held to what its pages hold OUT OF LINE: the source table's TOAST bytes
(`pg_table_size(reltoastrelid)`, read from the catalog each attempt) a heap page's share of them, against an eighth of
`store.memoryLimitBytes` split between `MASON_COPY_PARALLEL` readers, at least one page (`chunkCeiling`,
`COPY_CHUNK_MEMORY_SHARE`); a table with nothing out of line keeps the rows ceiling exactly. A chunk that still runs out
of memory (53200, `pgErrorOf`, a commit that cannot pin a block included; never 53400) rolls back, its range is given
back (`giveBack`), and the copy reads on with one reader, each chunk at most half the one that ran out; a one-page
chunk read alone that runs out fails the copy with the way out in the operator's words (`tooLargeText`), its chunks
kept. No table is refused before it is read: whether the engine can write its values is the engine's to say, at the
write.

**Why.** A deployment's table of ~20,000 rows of ~68 KB of compressed `jsonb` (up to ~20 MB) had a heap of a few
hundred pages, so its rows ceiling (131,072 pages at most) was the whole table: ONE chunk, which ran out of a 7.8 GiB
limit at one reader and synced at 12 GB. Measured on DuckDB 2.0.0 (a laptop, `duckdb_memory()` sampled every 50 ms,
synthetic tables, one reader unless said):

| table on the source | one chunk (the base) | one page a chunk |
|---|---|---|
| `blobs`: 400 rows of ~1 MB of text, `STORAGE EXTERNAL`, 3 heap pages, 416 MiB of TOAST | fails at 128, 256, 384 MB; syncs at 448 MB (peak 427 MiB), 512 MB, 1 GB (peak 915 MiB, 803 of it overflow strings) | fails at 128 MB (a page is 136 MB); syncs at 384 MB (peak 367 MiB), and at 384 MB with 3 readers after one out of memory |
| `docs`: 600 rows of ~512 KB of `jsonb` and one of ~8 MB, 5 heap pages, 320 MiB of TOAST | fails at 256, 384, 768 MB and 1.5 GB (1.3 GiB in the allocator) | fails at 384 MB; syncs at 768 MB (peak 505 MiB; one page read 366 MiB in the allocator, ~5.5 times its 67 MB on the source), and with 3 readers after one out of memory |
| 4,000 rows of ~100 KB of text, 30 heap pages, 400 MiB of TOAST | syncs at 384 MB | at 128 MB: 14 chunks committed, then a checkpoint FATAL that invalidated the database; syncs with the checkpoint's vacuum off (peak 72 MiB) |

So a chunk's memory follows its values, not its heap pages: uncompressed text held 1 to 2 times its bytes, `jsonb`
about 5.5 times while it read (an eighth of the limit leaves that room, and the readers beside it, the stream, the
polls and the queries their share). The third row is a limit chunks cannot lift: a checkpoint merges a table's small
row groups (one a chunk of a few rows) into one of up to 122,880 rows, holding their values at once, and when that does
not fit DuckDB invalidates the database (issue 371; 400 MiB merged under 366 MiB of limit, failed under 244 and 122 MiB).
No checkpoint merges row groups since ("No checkpoint merges row groups", below). Before that, a first version of this change refused, before reading, a table whose out-of-line bytes in one
row group times 0.75 passed the limit, and its review found that wrong (fix round 1 of PR 380): 140,000 rows of ~2.6 KB
stored EXTERNAL (~1,030 heap pages, 365 MiB out of line) sync through a 128 MB limit, at the base in one chunk (4.9 s)
and here in 37, and their checkpoint and reopen are fine. A formula over the source's catalog measured on one shape is
no authority for what the engine can write; the engine's own failure at the write is.
**Where.** `src/duck/sync.ts` (`chunkCeiling`, `readChunks`, `outOfLineBytes`), `src/duck/store.ts` (`pgErrorOf`:
a commit out of memory is 53200); `tests/duck-copy-order.test.ts`, `tests/integration/duck-poll.itest.ts`.

### No checkpoint merges row groups (issue 371; the owner, 2026-11-11)

**Decision.** The instance runs with `max_vacuum_tasks = 0` (`INSTANCE_SETTINGS`, src/duck/store.ts), and every open
reads it back where the checkpoint reads it and refuses to serve without it (`instanceSettingsProblem`). DuckDB's
checkpoint never merges a table's row groups. It still drops a row group whose every row is deleted. The owner chose it
on 2026-11-11 over keeping the merge, with its cost below, which Mason's own compaction now bounds ("Compaction", below; issue 851).

**Why.** A real deployment met it on 2026-11-11, on v0.16.0: 2 vCPU, 8 GiB, a 50 GB volume, five tables added at once,
one of ~154 M rows with two wide `jsonb` columns. A checkpoint during the first syncs failed with `failed to offload
data block of size 256.0 KiB (5.3 GiB/5.3 GiB used)`. DuckDB then invalidated the database. Every other first sync failed
after it, and the run stood broken until a restart by hand. The mechanism was measured on DuckDB 2.0.0 (`d54cbbe3df`)
against a local Postgres 16, synthetic tables, `MASON_COPY_PARALLEL` 3:
- A first sync of a wide table commits it as many small row groups: one or a few a chunk, since a chunk is held to
  the memory (issue 96). A table of 700,000 rows with two ~1 KB `jsonb` (1.6 GB on the source) is 52 row groups of a
  median 13,650 rows, where 122,880 is DuckDB's size.
- While the readers' transactions are open, a checkpoint is a concurrent one, and does no vacuum. The first FULL
  checkpoint after the read (in practice the one at the swap's commit, once the log passes 16 MiB) merges them all at
  once (`ScheduleVacuumTasks`: up to 3 row groups into fewer, up to 100 tasks a table). The merge holds the values. In
  the runs where it fired, at 128MB it spilled 1.4–1.7 GB as `IN_MEMORY_TABLE` blocks and rewrote the whole table: a
  776 MiB file grew to 1,519 MiB.
- That merge fails INSIDE the checkpoint, which invalidates the database. It fails at the spill's ceiling (the
  deployment's error: the 5.3/5.3 GiB is the temp directory's ceiling, not the memory): with a ceiling of 256 MB in
  force, the 700,000-row table ended `failed to offload data block … (244.0 MiB/244.1 MiB used)`. It also fails in the
  memory alone, with no ceiling at all: 4,000 rows of ~100 KB stored EXTERNAL (30 heap pages, one a chunk) at 128MB
  ended `failed to pin block of size 256.0 KiB (121.8 MiB/122.0 MiB used)`.
- A restart resumed the same sync ("its swap is next") and met the same failure within 4 s, three times in a row. Issue
  830's crash path said it each time, and the supervisor gave up after 5. Opened with `max_vacuum_tasks = 0`, the same
  file synced on, and its checkpoint succeeded.
- With 0, both shapes synced, nothing spilled, and the 700,000-row table's file was 784 MiB. One merge task a
  checkpoint (`max_vacuum_tasks = 1`) was not enough: one merge of 100 KB values does not fit 128MB. No setting bounds a
  row group's bytes, and fewer readers or smaller chunks do not help: the merge comes after the read, over what it left.

**What it costs: two things grow, until Mason's own compaction rewrites the table ("Compaction", below).** Neither grows in Mason's own
history tables, whose 7-day trim empties whole row groups.

*Dead rows from updates by key.* A table written by key (the poll's and the stream's write: its keys deleted, its rows
inserted) keeps its deleted rows' space and reads past them, until a whole row group is deleted. Measured offline: a table of 2 M
rows, each round one transaction that deletes and inserts 5 % of its keys and adds 0.5 % new rows, then a checkpoint:

| rounds, which keys | vacuum on: stored rows, file, a scan | vacuum off: stored rows, file, a scan |
|---|---|---|
| 20, random | 4.98 M, 110.5 MiB, 122 ms | 8.30 M, 143.8 MiB, 154 ms |
| 20, the newest tenth | 4.46 M, 80.5 MiB, 116 ms | 7.55 M, 127.8 MiB, 144 ms |
| 60, random | 5.72 M, 147.3 MiB, 163 ms | 16.9 M, 305.0 MiB, 282 ms |

It grows with the churn: after 60 rounds (the table rewritten three times over), 2.1 times the file and 1.7 times a
scan's time.

*A row group per checkpoint, per table written.* After a checkpoint, the next append to a table starts a new row group,
and with no merge it stays: each holds at least one 256 KiB block, however few its rows. Checkpoints come when the
log passes 16 MiB and at every stop, so this grows with the number of checkpoints, not with the churn, and an
append-only table that is polled or streamed gets it too (the review of PR 854 found it; an earlier version of this
section said the opposite). The review measured:
- a 1 M-row table, then 2,000 rounds of "insert 20 rows, CHECKPOINT": 2,009 row groups and 535.8 MiB, where main had 13
  row groups and 30.8 MiB; a `count(*)` took 2.8 ms, where main took 1.2 ms;
- 8 polled tables of 100,000 rows over 25 `mason start` / `mason stop` cycles: the file grew 50 MiB, where main's grew
  1 MiB, with 26 row groups a table, where main had 2.

*What an operator could do before the compaction (v0.17.0 alone; no longer needed).* A table synced again whole is compacted. With Mason running, run `mason remove
<table>`, wait until `mason logs` shows `dropped <table>'s synced data: it is no longer added`, and only then run `mason
add <table>`, which syncs it again from the source; the table is not served in between. The drop happens at the run's
next pass (`pass`, src/duck/sync.ts), and only if the table is still removed then. An add made while Mason is stopped,
or before the drop, cancels the remove, and nothing is compacted (the re-check of PR 854: running and idle, 32 row
groups became 3; stopped, or with a pass held up, nothing dropped, still 32; no data lost either way). Measured offline: a table of 209 row groups (287 blocks) with half its rows deleted, dropped
and written again whole, was 5 row groups (42 blocks). The freed blocks are reused, but the file does not shrink.
`mason sync` of a table is a poll, which does not compact it.

*EXPLAIN's "about N rows" counts the dead rows.* It is `duckdb_tables().estimated_size` (src/duck/store.ts), which
counts deleted rows still stored: measured 1,004,000 for a table of 504,000 live rows. **Where.** `src/duck/store.ts` (`INSTANCE_SETTINGS`, `instanceSettingsProblem`, `DuckStore.open`);
`tests/duck-checkpoint.test.ts` (the copy's write pattern offline, and a store invalidated by the merge opened again),
`tests/integration/duck-poll.itest.ts` (five tables added together under 64MB, and the 100 KB shape under 128MB, each with a
checkpoint the test forces).

### Compaction (issue 851; 2026-11-12)

**Decision.** Mason compacts a synced table itself (`src/duck/compact.ts`, src/duck/sync.ts `compact`,
`checkCompaction`): what the checkpoint no longer gives back ("No checkpoint merges row groups", above) is given back by
an ordinary statement whose failure is that table's alone.
- **When.** The sync reads every synced table's space a minute after it opens (`COMPACT_FIRST_CHECK_MS`: a run started
  and stopped often leaves a row group a table each time) and every 10 minutes after (`COMPACT_CHECK_MS`), on a DuckDB
  connection of its own: `duckdb_tables().estimated_size` (the rows stored, deleted ones included), and from
  `pragma_storage_info` the row groups and the distinct blocks (metadata only; 6 to 50 ms a table here, as the usage
  sampler's size). The waste is the dead share of the table's blocks plus a block for each row group past the fewest
  its live rows fill (`wasteOf`; the two add up — 300,000 rows churned 5 % a round grew 27 → 63 blocks in 12 rounds,
  23.6 of them the dead rows' share and 12 the extra row groups). A table is DUE when that waste is half its blocks
  (`COMPACT_WASTE_SHARE`) and at least 16 blocks, 4 MiB (`COMPACT_MIN_WASTE_BLOCKS`), so a table is held to about
  twice what it holds compacted, and a small table never rewritten for a few blocks. A few row groups of large values
  are no waste (4,000 rows of 100 KB in 20–30 row groups: 5 MiB of 210 MiB), so such a table is not rewritten for them.
- **How.** A due table is queued as a rebuild, behind every first sync and catch-up, one at a time, so it never runs
  beside a first sync. On the writer's turn the table is FROZEN: no poll starts on it, a `mason sync` of it is refused
  by name, its stored JSON paths' fills pause (`rebuildingNow` kind `compact`), and a streamed table's changes are
  SPILLED: each batch writes them, in the batch's own transaction, as rows of `_mason.compact_held` (a key's net change
  as JSON, a column an UPDATE left unchanged told from a NULL) instead of into the table, and the table is marked in
  `_mason.catch_up` (`after its compaction was cut short`). Then, on the rebuilds' connection, its rows go into `<table>__mason_compact` (its columns from
  `duckdb_columns()`, NOT NULL and defaults kept, the stored JSON paths' columns among them), a piece of rows by rowid
  at a time, each its own transaction, in rowid order (heap order kept), and the count is held equal to the table's.
  The swap is the copy's (one transaction on the writer's turn: a session reads the old table or the new one, never
  none and never half — `tests/duck-compact.test.ts` reads it 3 ways through 3 compactions); the compaction is
  recorded with it (`_mason.compactions`); then the spill is read back in commit order, 50,000 rows a piece, each piece
  folded as a batch is and written as a catch-up writes what it held, its rows deleted from the spill in its own
  transaction, each on a writer's turn of its own (the table's later batches keep spilling behind it), and the piece
  that finds nothing left ends the spilling and removes the mark (`replaySpill`). A stop does not wait for the replay:
  the mark stands, the spill is cleared at the next open, and that start catches the table up by one poll, as after a
  crash. A side table a stop or a crash left is dropped at the next open.
- **Never said current past what it serves** (issue 904, 2026-11-13). The first version marked every streamed table
  synced as of each batch's position, the one being compacted included, so `mason status`, `mason wait` and
  `Sync.caughtUp` said current while the newest changes waited in the spill. `duck-stream.itest.ts`'s bulk test read
  DuckDB straight after `caughtUp`, 1 run in 8, while the first check (60 s after the open) compacted its 600,000-row
  table mid-transaction: 7,000 changes short, sometimes 9,900 more; with the checks every 3 s, every run. Now the
  table's part in the stream is `compacting`, as of the moment its spill began; its `synced` moves to the stream's last
  position only at the replay's last piece, `caughtUp` waits for the spill, and a stop or a failed replay leaves it
  behind, as its mark says. A compaction past `REPLICATION_BEHIND_SECONDS` shows the table behind until it ends.
- **Never a reason to stop the synced data.** Before a compaction is queued, and before each of its pieces, the disk
  where the synced data is must hold the rows it has left to write plus a quarter of the table's blocks and at least
  64 MiB (`diskShortFor`, the copy's `diskFree`; a disk that cannot be read is no room). Without it the table WAITS,
  said on its line and in the log (`Compaction.waiting`), never tried; a compaction that runs out of room between
  pieces stops there (`CompactNoRoom`) and backs off. The review of PR 856 measured why: on a 200 MB volume holding a
  120 MiB table, a rewrite with no such check filled the disk at a commit's checkpoint, and the synced data was
  invalidated until the run started again. Measured with the check, on a 200 MB tmpfs (a table of 2 md5s a row, a third
  of its stored rows deleted, low threshold): 103 MiB of file with 97 MiB free waited ("it needs 130.4 MiB free");
  83 MiB with 117 MiB free was queued and stopped before its first piece (113.7 MiB free by then), backed off; 72 and
  62 MiB with 128 and 138 MiB free compacted in 1.2 and 1.1 s; every store checkpointed after, none invalidated. A
  table with a column named `rowid` waits for ever, said: the pieces read
  the engine's row ids, which that column hides (every try had ended `wrote 180000 of 200000`).
- **Memory.** A piece is `COMPACT_MEMORY_SHARE` (an eighth) of `store.memoryLimitBytes` over a row's bytes on disk
  times 8 (`pieceRows`: forced zstd stores text 2.5 to 4.5 times smaller; a jsonb read takes about 5.5 times its
  bytes), at most 8 row groups' rows; a piece out of memory (53200, a statement's or its commit's) is rolled back and
  the next is half of it, and one row that does not fit fails the compaction (`CompactTooLarge`), said with the limit.
- **Failure.** Never the table's `error` and never fatal: logged, a `compact_failed` event, on its `mason status` line
  with when it is tried again (`copyRetryDelayMs`: at least 5 minutes, doubled per failure, at most 6 hours). What
  was spilled is applied to the table as it was, and the side table dropped.
- **Memory outside the engine: none that grows with the stream.** The first version held a streamed table's changes in
  Node's heap for the whole rewrite, as a catch-up holds them; the review of PR 856 measured ~590 bytes a key for a
  220-byte row and ~1,470 for 1.1 KB, so a 50 M-row table's 6–7 minutes at 4,000 keys a second would pass the ~2 GiB
  heap and kill the run, and the table be due again a minute after its restart. Spilled, measured here (`--expose-gc`,
  1,000,000 changes of ~200 B rows in batches of 50,000 during one compaction): the heap moved by under 0.1 MiB after
  any batch, against +520 MiB (545 B a key) for the same changes held; the spill wrote at ~13,000 changes a second on
  this loaded laptop, and its replay of the million took ~2 minutes, 50,000 at a time. What the spill takes is disk,
  in the synced data's file, and the check before each piece reads the free disk then, the spill's growth with it.
- **The next pass is never moved later by a compaction.** Every rebuild's end re-times the passes (`followUp` →
  `rearm`); `rearm` set the timer from now, four times the last pass on, so with frequent compactions no polled table
  was polled for 20 minutes (the review of PR 856). It now only ever moves the next pass earlier (the timer's `at`, `timerAt`).

**Why it cannot be the merge issue 371 met.** That merge ran INSIDE a checkpoint, and a checkpoint that fails
invalidates the database. A compaction is statements, measured on DuckDB 2.0.0 (a laptop, synthetic tables, one store
each; `duckdb_memory()` sampled every 50 ms; "crashed" is the store's `onCrash`, the invalidation):

| what | at 64 MB | 128 MB | 256 MB | 384 MB |
|---|---|---|---|---|
| ONE `CREATE TABLE AS` (and the swap) of 4,080 rows of 100 KB (~400 MiB, 210 MiB on disk) | fails: `Out of Memory Error` at the statement | fails at its COMMIT: `failed to pin block … (121.7 MiB/122.0 MiB used)` | the same at 244 MiB | commits in 4.7 s, peak 366 MiB |
| the same in pieces (`rewrite`, `pieceRows`) | 227 pieces of 18 rows, 16.6 s | 114 pieces of 36 rows, 12.0 s | | |

Each failure left the transaction ended, the table whole and served, the next CHECKPOINT fine and the store never
invalidated; 140,000 rows of ~2.6 KB (190 MiB) compacted as one statement at 64 and 128 MB. 400 rows of 1 MB at 128 MB:
136 pieces of 3 rows, 24 s; asked as one piece of the whole table at 32 MB, 100 KB rows halved to 25-row pieces and
ended whole. The commits a compaction makes may run DuckDB's own checkpoint (the log past 16 MiB), as a first sync's
chunks do; with the merge off that checkpoint writes what the pieces committed, a piece's memory at most, never a
merge of row groups.

**The bound and the cost, measured** (`max_vacuum_tasks` 0, the rule above applied after every round, a laptop under
load; "a round" is one transaction then a CHECKPOINT; the scan is `sum(n), max(s)` over the table, best of 3):

| table, memory limit, rounds | compactions, each | at most, against just compacted: blocks used, a scan | without compaction, at the end | the compactions against the rounds' own writes |
|---|---|---|---|---|
| 2 M narrow rows (id, timestamp, int, md5), 256 MB, 60 rounds of 5 % rewritten by key + 0.5 % new | 2, 1.3 s each (128,000-row pieces, peak 204 MiB) | 2.7×, 2.5× | 5.4× the blocks, 4.6× the scan (81.7 ms against 19.7) | 21 % |
| 300,000 rows with a 1 KB payload, 128 MB, 60 such rounds | 2, 7.6 and 8.7 s (3,400-row pieces, peak 122 MiB) | 2.3×, 2.0× | 4.4×, 4.6× | 57 % |
| the same, 1 GB, 30 rounds | 1, 5.1 s (26,666-row pieces, peak 432 MiB) | 2.3×, 1.7× | | 43 % |
| 5 M narrow rows, 1 GB, 25 rounds | 1, 2.2 s (560,915-row pieces) | 2.4×, 2.4× | | 24 % |
| 1 M narrow rows, 256 MB, 300 rounds of "insert 20 rows" | 3, 0.5 s each, every ~90 rounds | 2.0×, 1.7× | (the review of PR 854: 2,009 row groups, 17× the blocks after 2,000) | 53 % of 2.8 s |
| 300,000 rows of 1 KB, 128 MB, 300 rounds of "insert 20 rows" | none (75 MiB of extra row groups against 239 MiB) | 1.5×, the scan unchanged (6.2 ms) | | 0 |

A compaction costs a rewrite of the live rows (here ~2.7 M narrow rows a second, ~130,000 rows of 1 KB a second) once
per about a table's worth of churn at this threshold: a third (1.5×) would rewrite twice as often for a scan about a
third shorter at its worst. The rounds above write far more between checkpoints than a real run does (a checkpoint
comes every 16 MiB of log), so a real table is compacted far less often than here. The share of 0.5 is the bound the
issue's measurement put the knee at (2.1× the file, 1.7× the scan after 60 rounds) and a cost a run pays rarely.

**What it gives up, said.** While a table is compacted its polls wait (its synced data is as old as the compaction is
long) and a streamed table's changes wait in the spill, applied after its swap. At the rates above, a 22 M-row table
with two wide JSON columns would take minutes, and a 195 M-row one tens of minutes: rare (half its space must be waste
first) but at any hour; a window for it (an operator's setting, or quiet hours) is the owner's to decide. The file does
not shrink: the freed blocks are reused by later writes. A stop or a crash during a streamed table's compaction catches
it up by one poll, a scan of the source, at the next start.

**A write by key never INSERT … SELECTs into an empty CREATE TABLE AS of its transaction** (src/duck/sync.ts
`writeByKey`; the review of PR 856, a bug of main too). DuckDB 2.0.0 reads back nothing of a table made by an EMPTY
`CREATE TABLE AS` (`… LIMIT 0`, `WHERE false`) and then filled by one INSERT … SELECT of a full row group's rows (122,880)
or more in the same transaction: `count(*)` says them all, a scan and a join none, and the rows are lost even after the
COMMIT. `writeByKey` made its keys table so, in the batch's transaction, so a write of more keys than that deleted none
of them and inserted every row again: a catch-up replaying 1.34 M held changes after ~10 minutes down left 935,331 keys
twice in a 2 M-row table, and the first version of this compaction's held replay 298,927 of 300,000. Measured here on
that version, by fill: 120,000 and 300,000 rows by one INSERT … SELECT into an empty CREATE TABLE AS of the transaction
read back empty, TEMP or not; the same table filled by VALUES of 500 at a time reads back whole up to 1.5 M rows, as does
one made before the transaction or a CREATE TABLE AS that holds the rows itself; the review found an explicit `CREATE
TABLE (cols)` whole too. So the keys deleted are read from the keys table and the rows table at once, never gathered.

**Where.** `src/duck/compact.ts`, src/duck/sync.ts (`checkCompaction`, `compactBlocker`, `diskShortFor`, `compact`,
`spill`, `replaySpill`, `writeByKey`, `rearm`); `tests/duck-compact.test.ts` (the rule, an append-only table through 200
checkpoints and a churned one held to the bound, out of memory, readers through the swap, the sync's own compaction,
300,000 held changes replayed as a catch-up replays them, 300,003 changes spilled during a compaction, the waits for disk
and for a rowid column, the next pass never later), `tests/duck-compact-room.test.ts` (no room before a piece),
`tests/integration/duck-compact.itest.ts` (a polled table churned through 12 polls within the bound, a streamed table's
changes spilled during its compaction, a compaction stopped half way and caught up at the next start).

### A copy beside the stream

**Decision.** A rebuild runs on a DuckDB connection of its own, one at a time, writing only its table, side table and
ledger rows; everything else that writes (stream batches, polls, attach/detach, every swap) takes a turn on the writer
(`onWriter`). A rebuilt table is caught up by ONE poll from its copy's snapshot; in replication mode the stream holds
its changes from just before that poll and applies them after.

**Why.** On the test server one 195 M-row copy stopped every other table's freshness for ~35 minutes and held the slot's
WAL throughout. Two connections' writes of different keys both commit (the same key: "Conflict on update!"), but a DROP
under another transaction's write fails its commit, hence swaps on the writer's turn. **Where.** `src/duck/sync.ts`,
`src/duck/stream.ts` ("why replaying is safe"); `tests/integration/duck-stream.itest.ts`.

### Smaller decisions of the copy

- **Wide numerics are copied exactly** (`NUMERIC_TYPE`): the extension reads an unconstrained `numeric` (Rails) and a
  `numeric(p > 38)` (Prisma's numeric(65,30)) as DOUBLE, 15 digits; Mason reads their text into DECIMAL(38, s), s the
  most decimals the values use (at scale 30 a sum past 10⁸ would overflow 38 digits). A wider later value re-copies the
  table (at most three times a run); past 38 digits or a NaN stays a double, said.
- **A plain numeric keeps each value's own scale** (issue 946, `src/duck/scale-column.ts`): Postgres prints an
  unconstrained `numeric` at each value's own scale (`12.5` beside `12.49`), and DECIMAL(38, s) has one. So the copy holds
  a hidden UTINYINT beside it, the decimals of the source's text, written by every write (the copy's chunks, the poll's
  stage, the stream's rows and its unchanged-TOAST update) and never listed (the copy's view of its visible columns, made
  whether stored JSON paths are on or off). The value stays the engine's DECIMAL, so keys, filters, joins and aggregates
  are native; only a reader that prints reads the scale: the column's program is `rescale(value, scale)`, which the wire
  evaluates on the text (0.06 µs a value; 1.4 µs through BigInt), and `x::text` is the engine's text cut natively. A copy
  an older Mason made without the column is read again once (`SCALE_LAYOUT`), serving as it was until then. Not yet:
  the readers `mixed-scale-numeric` lists (array_agg's numeric[], a scalar subquery, a set operation without ALL, a
  generated table …) keep the column's one scale. Every reader that turns the value into text reads `pgText`, whose
  `plainNumericText` cuts the engine's text natively: of a column, of arithmetic over one (`rowScale`), and of a min,
  max or sum (`arg_min` / `arg_max` / `max` of the scale, only there: min / max themselves stay the engine's). In a
  grouped SELECT the list's copy of an expression the engine groups as written (`GROUP BY concat(x)`, a grouping set's
  member too) is cut as the GROUP BY's is, so the engine still finds it among its keys, and a column the group's key
  decides reads its scale per group beside it (`decidedByKey`'s any_value): the review of PR 1004 met 42803 where the
  two were cut apart and where a whole row's scale was read bare. The hidden column's name is hashed again where
  the table holds a column of that name (`scaleColumn`), and a copy's view lists the source's own columns, never a
  pattern of names. Measured on 4 M rows of 0–2 decimals: the hidden column is 1.5 MiB beside the value's 12.5 MiB, the
  copy's time is unchanged within noise. min / max print at the column's one scale (the owner's decision, 2026-11-14:
  picking the row's scale by `arg_min` / `arg_max` cost about 2× grouped and 10× ungrouped, for a value already equal).
- **A failed copy backs off** (`copyRetryDelayMs`: four times the attempt, at least 5 minutes, doubled per failure, at
  most 6 hours; at once after a restart or a column change) and keeps its committed chunks.
- **A whole read is served only together with its catch-up** (issue 1066, 2026-11-15; `catchUpSide`). The chunks keep
  the rows written before the first snapshot's xmin, and the catch-up poll from that watermark brought the copy
  current — after the swap, so the table served in between held only what the chunks kept. The review of #1058 met the
  worst case: a TRUNCATE, then a transaction left open, then the reload committed. No rewrite came after the open
  transaction began, so #1058's wait did not apply, and every row was past the watermark: the sync again swapped in 0
  rows and served them until its catch-up. Waiting on more cases would not close the class: any load or update since
  the oldest open transaction began was missing the same way, for the catch-up's time or, when the catch-up failed,
  for its back-off. So the decision is that what a swap puts in is the whole table as of one snapshot: the one poll
  runs into the side table first, the swap carries that poll's snapshot as the watermark, and under replication the
  changes the stream held from before that poll are applied in the swap's own writer's turn. It costs the source
  nothing more (the same poll, earlier); the table serves its previous data for the poll's time longer. The review of
  PR 1084 found what the stream holds meanwhile is acknowledged as it is held: a sync again whole whose column change
  was reverted while it read (issue 79) had its table back in the stream, served, and a side poll that failed dropped
  those changes for good, and let changes decoded in the side table's wider columns reach the narrower table served.
  So a table served is marked behind, in the ledger, as the side table's catch-up begins, and a catch-up that ends
  without a swap ends its stay: one poll from its own watermark catches it up, as main's catch-up after a swap did. #1058's wait
  stays for a rewrite after the open transaction began: there the chunks read nothing, and the catch-up would read every
  row in one read of the source.
- **A sync that waits is never a failure** (issue 1066). #1058 recorded a first sync that waited for an open
  transaction as `failed`, and kept an error on the line of a table synced again whole, so `mason status` and the page
  said Failed and `mason wait` exited 1, while Mason only waited and would go on by itself. A wait is now its own state
  (`CopyState.syncWaits`, `sync.state` `waiting`, a `sync_waits` event), and its words name the transaction only while
  it is still open, read at every check (`holderSql`): with two transactions older than the rewrite, #1058's words kept
  naming the first after it ended, a pid another session may hold by then.
- **`mason stop` interrupts a copy**, re-sent every 50 ms (DuckDB loses an interrupt that arrives before its statement
  starts), and cancels on the source a chunk the interrupt has not ended within 200 ms ("A stop while a read waits on
  the source"); the table is `waiting`, never failed.
- **The catalog serves a table the moment its copy commits**, on a connection no copy holds (after a restart it had been
  empty for hours behind a large copy).
- **An enum array is read as `text[]`**: a passthrough read hands it over as one VARCHAR DuckDB cannot cast.
- **ZSTD strings by default, the dictionary for short or repeated text**: `.claude/rules/duck-memory.md` "Memory and the
  machine" (JSON text 0.66 → 0.26 GB/M rows); "Text compression by column" (a status 645 → 41 MB at 100 M rows).

## Keeping a copy current

### The poll

**Decision.** Each table is polled by ONE DuckDB transaction over ONE source snapshot: rows whose `xmin` is at or past the
watermark are written by key, an anti-join deletes what the source lacks only when the counts differ, and the watermark
commits WITH the rows. Over `POLL_PIECE_ROWS` (50,000) changed rows the deletes go first and the rows 50,000 to a commit,
the watermark moving with the last. Which tables are polled, and how often, is the sources file's `sync:` (next
section); a table's next poll is its interval after its last, stretched to four times that poll's time (`nextPollAt`).

**Why.** At 64 MB on 1 M uuid keys (while copies had a key) one upsert of 600,000 changed rows ran out of memory; in
pieces of 50,000 all 1 M went in, in 1.5 s; 8,000 deletes after 720,000 upserts ran out where before them they did not.
A poll is a full scan of every polled table (no index covers `xmin`): 13–17 s per poll for 13 GiB ("Measurements"), so a
5 s interval stretches to about a minute; a stretch once capped at 60 s capped an hourly interval too (a 10 GB table
polled every 74 s for seven hours). On the test server one 22 M-row table cost the replica 12 s of scan and 2 s of count
per poll. **Where.** `src/duck/sync.ts`, `src/cdc/poll.ts`; `tests/integration/duck-poll.itest.ts`.

### Each table's sync (issue 33)

**Decision** (2026-10-29). How a copy stays current after its first copy is the sources file's `sync:`, at the top of
the file for every table and on an entry for that one: `off` (the default) reads it again only at `mason sync <table>`,
`poll <interval>` (`<n>s|m|h`, 1 s to 24 h) polls it at that interval. One grammar (`parseSync`, src/lib/table-sync.ts)
read by the file's reader and by `mason add --sync`; `replication` streams the table from the change log (below, PR 2
of 3). The run is ONE pass loop that polls
the tables due (`Sync.dueAt`), never a timer a table: a pass also queues copies, drops removed tables and attaches the
source once. Two bounds on what the polls cost the source: a table's own (`nextPollAt`, four times its last poll) and
the passes' (`passDelayMs`, four times the last pass). The sync each table was last polled or copied under is a column
of `_mason.poll_state`, so a change made by hand while Mason was down is seen at the next start; a change keeps the
copy and catches it up by one poll. The row limit moved from the run to `mason add`: a table over `BIG_TABLE_ROWS`
(1,000,000) added under a file whose default polls is written `sync: off` on its entry and said, and a poll of more than
`COSTLY_POLL_ROWS` (10 M) more often than every minute is warned of with an estimate and its basis (the table's last
poll measured, else the copy's read rate a reader, else the catalog's rows at an assumed 1.8 M rows a second).
`MASON_POLL_MS` is no longer read, and refuses the start naming the line to write.

**Why.** The project-wide interval and the run's row limit made one decision for every table, and the second was found
only by its effect: a table over the limit was copied, served and never polled, said only as "NOT kept current" on its
line, and an operator who wanted a small table every 5 s and a big one hourly could not say so. A poll is a full scan
(above), so the cost of polling is the table's size times its frequency: the file is where the developer weighs it,
table by table, and `off` by default means Mason reads nothing it was not told to. The copy's age is said wherever a
copy is read (`mason status`, `wait`, `sync`, EXPLAIN, the MCP tools), since an `off` table is as old as its last sync.
**Where.** `src/lib/table-sync.ts`, `src/duck/sync.ts`, `src/cli/source-edit.ts`; `tests/cli-sources.test.ts`,
`tests/duck-sync-schedule.test.ts`, `tests/integration/duck-poll.itest.ts`.

**`sync: replication`, per table** (2026-10-29, PR 2 of 3). A table whose sync is `replication` is streamed; the others
are polled beside the stream or left `off`, in one run. The project still has ONE slot and ONE publication, and the
publication carries the replicated tables alone: Mason's own is `ALTER PUBLICATION … SET TABLE` to exactly that list
(created with it when missing) and verified against `pg_publication_tables` afterwards, so a polled table's writes
are never decoded into the slot's WAL; a publication the operator names (`publication:` at the top of the sources
file, `${PG_PUBLICATION}` allowed, read by `readSource` as `url:` is) is never altered, and a replicated table it lacks
is refused alone with the `ALTER PUBLICATION … ADD TABLE` its owner runs. What cannot be replicated is refused at the
file's read, on one report with the line to write: a `key:` table (no primary key, so the stream cannot apply its
changes by key) and a `REPLICA IDENTITY NOTHING` one (publishing it would fail the app's own UPDATEs), the latter read
from the catalog; `mason add` of either under a file whose default is `replication` writes `sync: poll 5m` on its
entry and says why. A change of sync keeps the copy in every direction: into replication the table is marked behind
(`_mason.catch_up`, so a restart owes the same) and its changes are held from before its one catch-up poll — the
publication carries it before that poll starts, which is what makes the replay safe (src/duck/stream.ts) — then it
joins the stream; out of it the table leaves the stream (`refreshStreamed`) and is caught up by one poll from its
watermark, then polled as its sync says. When no table is replicated any more the slot is dropped, and Mason's own
publication with it, VERIFIED gone (`retireReplication`: the stream stopped first, the slot waited inactive), at the
start that finds none and live when the last one leaves; the project's config records what was made
(`config.replication`) through the run's hook, so `mason destroy` drops what exists, never a name computed again.
`mason start --replication` / `--poll` / `MASON_CHANGES` were taken only where they agreed with the file and refused
otherwise, naming the `sync:` line to write, until PR 3 removed them (below).

**Why.** One decision per project made the developer choose between a slot that decodes every table's writes (a busy
log table the dashboards never read included) and polls that scan every table; the file already weighs each table's
cost, so the change log is one more choice there. A publication of the replicated tables alone keeps the slot's WAL to
what Mason reads. The slot is dropped when unused because it holds the source's WAL for ever otherwise (CLAUDE.md
"A replication slot outlives its reader"). The copy's age of a replicated table is the stream's position and the last
instant the stream was known current (`kept.syncedAt`: the later of its last poll and the stream's last keepalive or
flush with nothing pending), said as `replicated, at <lsn>, <age>` on its line, so a stopped stream's copy is never
read as current. **Where.** `src/duck/sync.ts` (`replicated`, `streams`, `ensurePublication`, `retireReplication`),
`src/cli/replication-mode.ts`, `src/cli/sources.ts`; `tests/cli-sources.test.ts`,
`tests/integration/duck-stream.itest.ts` (a mixed project, a switch each way, a named publication, REPLICA IDENTITY NOTHING).

**The flags and `MASON_CHANGES` gone** (2026-10-30, PR 3 of 3). `mason start --replication`, `--poll` and
`--publication`, and `MASON_CHANGES` on a server, are removed: each flag answers, before the options are parsed and
before anything starts, with the line to write at the top of the sources file (`sync: replication`, `sync: poll 5m`,
`publication: <name>`) and exit 2, on one report however many are given; `MASON_CHANGES` set is one line of `mason
serve`'s settings report, naming its `sync:` line (`removedStartFlags`, `changesRetired`, `src/lib/table-sync.ts`).
The way out names the EDIT, read from the file (`sourcesTop`, `topEdit`): every file `mason init` writes has a `sync:`
line at its top already, so "write `sync: replication` at the top" made a second one, a file the run refuses (the
independent review); it says "change `sync: poll 5s` … to `sync: replication`", "keep", or "write" only where the file
has no such line — `MASON_POLL_MS`'s too. A test applies each way out to an init-made file as written and parses it.
**Why.** Taken where they agreed with the file (PR 2) they said nothing the file did not, and two places to say how a
table is kept current is one more than production can be held to: the committed file is what runs. A removed setting
refuses rather than runs a default (CLAUDE.md "Conventions"). `config.json`'s `changes`, the mode an older Mason
recorded, is still READ — never written — so `mason destroy` drops that older run's slot, and a start under a file that
says `sync: off` or `poll` drops it too; the first start past that deletes it. **A file naming tables with no `sync:` at all
REFUSES the start of a project with a slot, and a run up keeps the tables it read** (2026-10-30, before v0.8.0;
`recordRefusal`, src/cli/replication-mode.ts; `rereadSources`; the independent review widened it from 0.7.0's record to
any recorded slot): that start used to drop the slot and go on, so an operator who merely omitted a line paid a full
scan of every table on their production database. A silent file is an omission; any `sync:` at the top or on an entry is a decision, so a project that chose polling has
its way through. The same for a recorded `publication` no line names, which silently became a publication Mason made
on the source (0.7.0 read the record at each start; the literal `publication: null` is the way to Mason's own on purpose, since a
keyword could be someone's publication and taking the line out is what the omission looks like; a bare `publication:`
is a mistake, and `publication: null` beside `PG_PUBLICATION` is refused, since it is a CREATE on the source). `MASON_CHANGES` set
refuses `mason start` too. **Where.** `src/cli/registry.ts`, `src/cli/serve.ts`,
`src/lib/table-sync.ts`; `tests/cli-commands.test.ts`, `tests/serve.test.ts`.

### Which column is which (issue 1073, 2026-11-15)

**Decision.** Mason knows a column by its identity on the database: its table's oid and its `attnum`. A rename keeps
both, and a dropped column's number is never given to another. The sources file still decides by name. But what the run
took of each table's columns is recorded by identity (`_mason.column_identity`), so a restart knows it too. A column the
file left out stays out under any name, its old name included, until the person confirms it. When the file would sync
it, Mason holds the table. It keeps serving what it holds, and says why on the table's line, with the line that keeps
the column out and the command that syncs it.

**Why.** The review of PR 1065 served an excluded column three ways, at main and at that PR's head. Two names swapped in
one transaction served `SECRET_salary` as `a`. A rename while Mason was stopped, then a start from the file as it was,
synced the renamed column. A column renamed to a name a `columns:` entry lists was synced under that name. Each time the
file was written about the old names. Mason cannot tell a rename from a choice, so it fails closed.

**Why no name re-admits a column** (the review of PR 1078, 2026-11-15). The first version let the file decide again by
name once the column was back under the name it was first left out under. In a writable project that leaked. `c` was
renamed `d`, and the run wrote `exclude: [d]`. A new `c` was added and synced. Then the new `c` was dropped and `d`
renamed `c`, in one transaction. The run took the gone `d` out of `exclude:`, so the file read `{}` and synced `c`, the
secret, at every look and after a restart. The file is not only the person's words: the run writes `exclude:` itself
(issue 977) and takes a gone name out. So a name proves nothing about which column it is. A column left out is synced
again only once confirmed. The cost: a name taken out of `exclude:`, or added to `columns:`, by hand holds the table
too, and the person runs `mason add` to sync it.

**How a person confirms.** Running `mason add <table> --columns …` writes the entry against the columns as the
database names them now, so the run takes that entry afresh. With Mason running the run takes it at once. With Mason
stopped the command records the confirmation in `.mason/` (src/cli/confirmed.ts), and the next start takes it, as the
command's next step says. Removing the entry and adding it again does the same, because the record goes with the synced
data. In a writable project a hand edit of the file alone never confirms a column left out: the file cannot say who
wrote it (the run writes `exclude:` too), nor whether its author knew of a rename. The line a hold suggests keeps the
column out. The command it suggests names every column, because `mason add` writes the entry anew and would drop the
file's other excludes, and a plain `mason add` leaves secret-looking columns out again.

**A confirmation is of the table the add read** (the third re-check of PR 1078). An add made while Mason was stopped
confirmed whatever table its name meant at the next start. `a` and the left-out `c` swapped after the add, and the start
served the secret as `a`. So each confirmation carries the table's shape as the add read it: its oid, and each column's
number, name and type. The start, or the run after an add through it, takes the entry afresh only when the table's
shape is still that one. Otherwise the table is placed as the run took it before, held where it must be, and the log
says the add was no confirmation.

**A read-only project** (the re-check of PR 1078). There `mason add` is refused, and the committed file is how the
owner changes the project; the run never writes it. So the file confirms a column left out that did not move: the same
column, under the name it was last taken under. A column that moved stays held, and the hold names a way out that works
there: the entry taken out and put back, each started with.

**A table made again under its name** (the re-check of PR 1078). A table dropped and created again, or another renamed
into its place, has another oid. The shape begins with the oid, so the change is seen and the table's columns are read
again; before, its shape read as the same and every poll failed for ever. The record of another oid cannot tell its
columns apart by number, so they are decided by name, and a name the old table left out stays out: a file that syncs one
holds the table. Its synced data is another table's, so its watermark is forgotten and it is read again whole. Under
`sync: replication` such a table is not read again by itself: the stream no longer carries it.

**Tables that swap names** (issue 1080, the third re-check of PR 1078). The record was kept by the entry's name. Two
tables swapped names in one transaction, `t` leaving `c` out and `u` syncing every column. `u` then named `t`'s old
table, with an oid its own record did not have, so it was decided by name, and it served every old value of `c`. Two
schemas swapped did the same. So a table is placed against every record of its oid, whichever entry holds it, and a
column any of them left out stays out. Every record is read before any is written. A table can move between entries in
two steps, each found by its own read (one table's poll sees the swap before the other's). So the record a table leaves
behind when it is taken as another relation is kept by its oid (`_mason.column_identity_former`), as is the record a
table is held by when that record is not its own. A table taken as that oid makes it its own record. The entry that now
names the secret's table is held, and the hold names the entry that left the column out. The table that moved the other
way is read again whole, its own entry's columns left out as before. A read-only project's file confirms only a column
of its entry's own record, so a swap holds there too. Removing the held entry forgets the record that holds it, as a
removal forgets its own. The cost: two tables swapped back hold the entry that syncs every column, because the other
entry's record of its table left that column out, until the person confirms.

**A row read again from the database** (issue 1081). Before Postgres 18, the stream carries no generated column, so
Mason reads such a row again by key and by column name. The read checks its columns' identity after it, in its own
transaction, as the poll does. When a column moved, those rows are not written, and the table is caught up by one poll
once its columns are read again.

**Each read checks too.** The decision is made when the catalog is read, so a rename after it could still reach a read.
The poll and each chunk of a copy ask `pg_identify_object` for each column after their read, in the same transaction.
The read holds its lock until that transaction ends, so no rename can come between. `pg_attribute` cannot be asked
instead. Measured on Postgres 16: in a REPEATABLE READ transaction whose snapshot was taken before a swap of `a` and
`salary`, `SELECT a` read the salary, `pg_attribute` still said `a`, and `pg_identify_object` said `salary`.

**The stream checks each relation message.** pgoutput names a relation's columns but not their numbers, in the order
of their numbers. A name out of its place (a swap, a rename) refuses the table before a change of it is applied. Names
in their places prove nothing alone. "`a` dropped and `salary` renamed `a`" reads like "`salary` dropped". A drop, then
renames that shift every name back into place, then an add, reads like no change at all. A drop is for good, though, so
the catalog as it is now tells these apart. Each relation message that is not refused is checked once against it, on a
connection of its own, before a change of it is applied: each column the copy holds must still be that column. Postgres
sends a relation message before a table's first change in a stream, and again after its definition changes (an
autovacuum's statistics too), so the check is a short connection now and then, never one a change.

**What is left.** The first start of this release has no record, so a rename made before it is taken by name, as
before.

**Where.** `src/duck/column-identity.ts`, `src/cli/confirmed.ts`, `src/duck/sync.ts` (`placeColumns`, `readStillPlaced`, `relationOf`, `verifyStreamed`),
`src/duck/stream.ts` (`relationMoved`), `src/cdc/shape.ts` (`identitySql`); `tests/duck-column-identity.test.ts`,
`tests/integration/cli-column-identity.itest.ts`.

### A table renamed on the database (issue 1199, 2026-11-26)

**Decision.** Mason knows a table by its oid, and the sources file names it. A table whose name is no table on the
database now is held by its entry, by the same hold and the same look as any entry the run cannot take ("One entry's
problem holds its table alone"). It is not synced, its synced data serves as it was, and its line in `mason status`
says so with what to do. A replicated one is marked behind. Once its name is a table again, the look lets it go and it
is caught up by one poll, with every change made meanwhile. Mason never follows a table to a new name by itself: the
person decides, by renaming it back or by syncing it under its new name.

**Which tables that covers.** A table renamed, moved to another schema or dropped is held under polling and under
replication. Under polling its next poll sees it. Under replication the stream sees a renamed table's next change under
the other name, and the run looks at every replicated table's name on a schedule, which sees the rest ("A replicated
table dropped or made again", issue 1208). Before that look, a dropped table was held only once a pass ran, and in
replication mode a pass runs only when something asks for one.

**Why.** Found on Postgres 19.0, the same on 18.7, with synthetic tables. A table synced with `sync: replication` was
renamed, a row was inserted, and the table was renamed back. The row never reached the synced data, even after a
restart. Measured at main: pgoutput named the relation as the catalog did at the change (`public.activity`, the same
relid). The stream looked tables up by name, found none, and passed the insert over as a table it does not sync. Its
position was acknowledged, so the slot never sent it again. Nothing marked the table behind, so `mason status` said 0
bytes behind and `mason sync` said there was nothing to sync. With Mason's own publication, each pass's `SET TABLE`
named the table that no longer existed, so the pass failed and every replicated table showed the stream's failure. A
polled table renamed failed its poll every interval with the engine's Binder Error, and lost nothing. A table renamed
during its first sync failed its next chunk and backed off at least 5 minutes. Once the catalog was read again, the
table left the catalog, and `mason status` dropped it from its list of tables.

**Holding, not following.** Following the oid under its new name would need no person, but the sources file names
tables, a table keeps its database's name in the synced data (CLAUDE.md "Naming"), and a name can come back as another
table. Holding fits how a column renamed away is handled ("Which column is which"), and loses nothing.

**One hold.** The first version of this fix held such a table with a mechanism of its own: its own words, its own
recheck every 30 s. Issue 1074 then gave every entry the run cannot take a hold that is said on its line and looked at
again on the database. A name that is no table is such an entry, so the fix feeds it there instead: the table's catalog
is read again, as for a column change, and the run's read of the file holds the entry. The cost: the hold's words are
the entry's ("has no table public.events this user can read"), and where the table went is said in the log and its
event, not on its line.

**How it is found.** One catalog query reads, for each table, the shape at its name and where its oid is now
(`placesNow`, `placeSql`). It runs before every poll, after a whole read or a catch-up that failed, at a stream
relation message's check, and at each pass's replication check. The stream also knows each streamed table by its oid
(`StreamTarget.byOid`): a relation of that oid under another name refuses the table before anything past it is
acknowledged, and its name is checked at the next pass.

**The publication.** Postgres keeps a table in a publication by its oid, so a rename changes nothing there. Mason's own
publication is set with a renamed table's current name, so it is never dropped from it and added back. A transaction
open across that could reach neither the stream nor the catch-up's poll. A dropped table is in no publication. A named
publication is not checked for such a table, so no wrong `ALTER PUBLICATION … ADD TABLE` is suggested.

**Swaps.** Two tables that swap names in one transaction are each the table of the other name now. Each name is still
a table, so neither is held. Each table's shape at its name has another oid, so each is read again whole ("Which column
is which", "A table made again under its name").

**What is left.** A start reads the sources file against the catalog, so a start while a table is away is refused with
the file's error, and the slot keeps the WAL until it is fixed. A table renamed away and back while Mason is stopped is
caught up at the start, from the slot's changes under the other name.

**Where.** `src/duck/sync.ts` (`placesNow`, `nameGone`, `columnsChanged`, `prepareReplication`, `refuseStreamed`),
`src/duck/stream.ts` (`renamedFrom`), `src/cdc/shape.ts` (`placeSql`), `src/cli/run-server.ts` (`runState`);
`tests/integration/cli-table-rename.itest.ts`, `tests/integration/duck-table-rename.itest.ts`.

### A replicated table dropped or made again (issue 1208, 2026-11-26)

**Decision.** The run looks at every replicated table's name and oid on the database every 30 s, and whenever `mason
status`, `mason wait` or `mason sync` asks where the stream is. A name that is no table now is held by its entry, as a
renamed table is ("A table renamed on the database"). A name that is another table now is read again whole as that
table, as the catalog's read does for a polled one. Mason's own publication is set to carry the new table at the pass
that read kicks, and a named publication that does not carry it says so as its gap, with the line to run. From the
moment a look sees either, the table is marked behind, so nothing says it is current until it is synced again.

**Why.** Found by the review of PR 1202, on Postgres 18.7, with synthetic tables. Under `sync: replication` a table
was dropped and made again under its name, in one transaction or apart, with rows or empty. It stayed `synced` and
`streamed` for as long as it was watched, served the old table's rows, and a row inserted into the new table never
arrived. `mason status` said it was current. A table renamed away with no write, then another renamed into its name,
was the same. Measured at main: nothing was written to the log after the DROP, and Mason's own publication carried no
table, as Postgres drops a dropped table from a publication and the new table was never added. Three things together:
- A DROP or a CREATE sends the stream no change. In replication mode a pass runs only when something kicks it, so the
  name check #1202 put in a pass's replication check never ran.
- So Mason's own publication's `SET TABLE` never named the new table, and its writes never reached the slot.
- That check asked only whether a name was gone, never whether it was another table now.

**How often, and what it costs.** One catalog query for every replicated table (`placesNow`: the shape at each name
and where each oid is), on the connection that reads the database's position for `mason status` and the usage
sample. No row of a table is read and no lock is taken. Measured on Postgres 18.7: 0.1 ms on the server for 5 tables,
1.2 ms for 100 and 12 ms for 1,000, and 4 to 8 ms to connect. The usage sample already connects once a minute to read
the position, so the look adds about one connection a minute when nobody asks. 30 s is well inside the 120 s a
streamed table promises. A streamed table is current only as of the last look that answered, so a look that keeps
failing makes it behind after 120 s, rather than current for ever.

**No signal to wait for.** pgoutput sends nothing for DDL, and an event trigger would be an object on the source,
which Mason never creates. A look on a schedule is the only signal that needs nothing of the database.

**What is left.** Between the change and the next look, up to 30 s, the table is still said to be current. `mason
status`, `mason wait` and `mason sync` look first, at most every 5 s, so a person asking sees it at once. A table
made again under its name and listed by a named publication is a gap until its owner adds it. After `ALTER
PUBLICATION … ADD TABLE`, the table's first change kicks a pass, as for any gap.

**Where.** `src/duck/sync.ts` (`PLACE_LOOK_MS`, `lookAtPlaces`, `placeVerdict`, `placesMoved`, `armPlaceLook`,
`streamedSyncedAt`, `prepareReplication`), `src/cli/run-server.ts` (the stream read before the tables);
`tests/integration/cli-table-drop.itest.ts`.

### A table that joins a publication (issue 1212, 2026-11-30)

**Decision.** Every catch-up of a replicated table first reads which transactions hold a write lock on the table. It
counts as covering the table only once all of them have ended. This holds for a whole sync's catch-up before its swap
and for every later catch-up. The read is made once a catch-up mark, when its catch-up first begins. That is always
after the publication carries the table, however it came to: Mason's own publication set to carry it (`mason add …
--sync replication`, a switch to replication, a table made again under its name), a named publication its owner
changed, or a run before this one. While a catch-up waits, the table stays marked behind and its catch-up is not
queued. A whole sync is still swapped in, but stays behind. A pass checks again after a quarter of the time it has
waited, from 2 s to 30 s. The table's line says what it waits for, in `mason status`, its `--json` and on the web page.

**Why.** Found by the review of PR 1209, on Postgres 18.7, with synthetic tables. A transaction inserted a row, the
table joined Mason's own publication by `mason add o1 --sync replication`, and the transaction inserted another row,
updated one and committed. The second insert and the update arrived. The first never did, and `mason status` said the
table was synced and streamed. Measured on Postgres 18.7 with `pg_logical_slot_peek_binary_changes` and pgoutput:
pgoutput sends none of a transaction's changes written before the `ALTER PUBLICATION … SET TABLE`, and every one
after it. The catch-up poll ran while the transaction was open, so its snapshot could not see the first insert either.
A slot made anew does not have this gap, because its creation waits for every open transaction ("Logical
replication"). A join waited for nothing.

**Why at the catch-up, and not at the join.** A first version read the writers where the run joins the table to the
publication. The review of PR 1215 found joins no step of the run sees. The owner of a named publication added a table
while a transaction on it was open, and only then was its entry added: the row was lost on Postgres 19. A join whose
`ALTER PUBLICATION` committed before a later query of the same step failed was not seen again either, since the next
pass found the publication as it should be. A catch-up always follows a join, and nothing reaches the stream without
one, so the catch-up is the one place that cannot miss a join. Read later than the join, the set is larger, never
smaller: a transaction that wrote before the join and is still open still holds its lock. The cost is waiting for a
writer that began after the join, whose changes the stream does carry. The set is read once a mark, so a busy table's
later writers never hold its catch-up back.

**Why locks, and not the snapshot alone.** The first idea was to wait until the snapshot's `xmin` passed the `xmax` read
at the join. That is wrong on its own. A snapshot's `xmax` is the last completed transaction id plus one, not the next
id to be given. A transaction that took its id after every completed one and is still open is not in the snapshot's
list, and is at or past its `xmax`. Measured: with one transaction open and nothing completed after its id,
`pg_current_snapshot()` read `758:758:`, so `xmin >= xmax` held while that transaction was open. `pg_locks` names it.
A write takes `RowExclusiveLock` or a stronger lock on the table, or on the partition it writes, and holds it until the
transaction ends. A transaction that has written holds a lock on its own id. So one read of `pg_locks` names every
transaction that wrote the table and is still open. Each check after it asks only whether one of those ids is still
locked. `pg_locks` is read by any role. `pg_stat_activity` hides other roles' sessions, which is why a slot made anew
is not waited for that way ("Logical replication").

**What it costs.** No lock is taken on a table, and nothing waits on the database. The partitions are found in
`pg_inherits`. `pg_partition_tree` is not used, because it takes `AccessShareLock` on every partition, so a `TRUNCATE`
held open on one blocked the read (the review of PR 1215). Measured on Postgres 18.7 with a `TRUNCATE` held open on a
nested partition: the read named it and returned at once. A catch-up opens one short connection for the read, about
2 to 7 ms on an idle server, round trip included. A pass runs at each check while a table waits, so a transaction left
open for an hour costs a pass every 30 s for that hour. Only the transactions that wrote the table are waited for, so a
long transaction elsewhere does not hold a table back.

**What is left.**
- On a standby, `pg_locks` holds none of the primary's transactions. There the snapshot decides: every transaction
  running at the read must have ended. A transaction that took its id after every transaction completed by then is not
  covered. On a busy primary another transaction completes within milliseconds, so this needs an idle primary and a
  transaction open across the owner's `ADD TABLE`.
- A named publication whose owner drops a synced table from it and adds it back between two of Mason's checks is not
  seen to leave. Changes made while it was out are never published, and no catch-up runs. The `pg_publication_rel`
  row's oid changes at such a re-add, so it could be detected.

**Where.** `src/duck/publication.ts` (`WriterWait`, `writersSql`, `openSql`, `writersOver`, `writersRecheckMs`),
`src/duck/sync.ts` (`writersOverNow`, `writersOpenNow`, `checkWriters`, `writersPending`, `catchUp`, `catchUpSide`,
`swapCaughtUp`, `streamTable`); `tests/integration/cli-join-open.itest.ts`, `tests/integration/duck-writers-read.itest.ts`,
`tests/duck-publication.test.ts`.

### One entry's problem holds its table alone (issue 1074, 2026-11-16)

**Decision.** When the run reads the sources file again, each entry is checked against the catalog on its own
(`entryTables`). An entry that passes is taken as it is now. An entry that does not is held as the run took it before:
its table is not synced, it serves what it holds, and its line says what is wrong with the line to write. The sync holds
it as it holds a table for its columns (`unplaced`). An entry the run never took is not synced, and said among the
run's warnings. A problem of the whole file (it does not parse, its `url:` names another database, it goes silent on
`sync:` over a slot, or it sets a table to `replication` the run never checked the database for) still keeps every table
as the run took it.

**Why.** With `t3: { columns: [id, amount_total] }`, a rename of `amount_total` on the database made `entryProblems`
refuse the whole file at the run's re-read, because the name is close to a column the table has. The run kept every
table as it took it before, so a column added to another table was never synced, and a column renamed elsewhere made
that table's polls fail, until a restart. One entry's problem is that entry's.

**A problem across entries is decided by what the run syncs, never by the file's order** (the review of PR 1091). Two
entries whose tables are one in the synced data (a table's or a schema's name differs only in case) refuse every entry
after the first at a start. At the run's re-read that order let a new `Accents` written above a synced `accents` be
taken beside it, and the two shared one synced table, which neither served after: data lost. So in such a group the
one entry the run syncs is decided on its own, and every other entry is never taken, said with the clash. No entry of
a group the run syncs none of is taken.

**A `references:` problem is the entry's that names it** (issue 1143). It is said at that entry's key, so
that entry is held. But a reference into an entry the run does not take, because that entry has a problem of its own or
lost a clash, is passed over for the referencing entry's verdict. It is neither checked nor carried, as `mason add` and
the start's check already pass over a reference to a table that failed (`src/cli/source-check.ts`). Otherwise a column
renamed in `customers` would hold every table that references `customers`, which is the spread this decision removes.
Passed over, the reference only loses its numbered join keys until the entry is taken again. That costs speed, never an
answer.

**Fail closed.** A renamed column a `columns:` entry lists is never synced under its new name by a guess. The line the
hold gives (`renamedColumns`) is checked against `entryProblems`, but only the person writes it: `mason add` through the
run takes it at once, and a hand edit at the next time the run reads the file (a restart, an add or a remove, or a
table's columns changing). The run has no watch on the file: the README says a hand edit applies at the next start.

**A held table is still looked at on the database** (the reviews of PR 1091). A held table is not polled or caught up,
so at first nothing looked at it again. A rename put back on the database, or a unique index a `key:` needs restored,
left it held for good, serving stale rows. Main had kept polling the table and recovered. Now the run reads a held
table's catalog row again on the schedule its `sync:` would read it. It reads the sources file against that row when the
row differs from the one the file was last read against, in what an entry is checked by. Its size and statistics are
left out of that comparison, so a look that finds nothing new costs one catalog row and no more. The comparison is never
with the catalog's row just before the look. A whole read of the catalog, which `mason status` and the web page ask for
once the last one is a minute old, refreshes that row without reading the file. A look after it saw no change, and the
table stayed held for the rest of the run (the third review of PR 1091). A polled table is looked at at its poll interval, and a replicated one
every minute and at a stream's relation message. A table under `sync: off` is looked at when `mason sync` asks for it,
before the sync is refused, since that is the only time such a table is read. Once its entry passes, the table is let
go and caught up by one poll. A first version compared only the column shape of a polled or replicated table, so it
missed a key's restored index and every `sync: off` table.

**An entry the run never takes is no added table** (the same review). `mason status` and the web page counted a table
as added by its entry in the file alone, so `mason wait` waited for a first sync that never starts. The run's state now
reads an entry only for a table the run takes or holds.

**What is left.** A start still refuses the whole file on any entry's problem: the file is the person's to fix before
anything runs. `mason add` and `mason remove` still refuse while another entry fails against the database
(`othersHold`), so a held entry is fixed by its own `mason add`, or removed.

**Where.** `src/cli/sources.ts` (`entryTables`, `rereadSources`, `renamedColumns`, `refusedEntryText`), `src/cli/dev.ts`,
`src/duck/sync.ts` (`setTables`' `held`, `placeColumns`); `tests/cli-sources.test.ts`, `tests/duck-sync-added.test.ts`,
`tests/integration/cli-entry-hold.itest.ts`.

### Logical replication

**Decision.** A table whose `sync:` is `replication` is kept current from the change log (`src/duck/stream.ts`); the rules
are `.claude/rules/duck-sync.md` "Keeping a copy current". Why each is so:

| decision | why, with the number |
|---|---|
| a NAMED publication is read and verified (`checkPublication`), never created, altered or dropped | a read replica takes no CREATE PUBLICATION; on a production primary the slot is the one object Mason creates |
| a table the publication lacks (or narrows, or filters) is refused alone; insert, update and delete must be published | a filtered row's delete never arrives; one table's gap must not stop the rest |
| on a standby: a named publication, and Postgres 16+ | a standby decodes only from 16 |
| `REPLICA IDENTITY NOTHING` and a `key:` table are refused | publishing a table of `REPLICA IDENTITY NOTHING` fails the app's own UPDATEs and DELETEs; a `key:` table's changes carry no key to apply them by |
| a table joins once caught up by ONE poll; a new slot catches the copies up by one poll from their watermarks | a key's changes replayed in commit order end at its state, so nothing is copied again |
| a start that reads ANOTHER publication than the run before (Mason's own → named, named → own, named → named) drops the slot, verified gone, and the run makes it anew, catching each replicated table up by one poll (`staleReplication`, issue 893, 2026-11-12) | a slot resumed with a new publication decodes a transaction open across its creation through a catalog without it: Postgres 18.3's pgoutput skipped its insert, update and delete with only a WARNING ("The publication does not exist at this point in the WAL"), Postgres 16.15's failed the stream at every restart; a new slot's creation waits for every open transaction, so what it misses the poll reads. Waiting instead for the old slot to pass every older transaction was not chosen: proving none is open needs `pg_stat_activity` of every role, which Mason's read-only role may not see. The price is one full read of each replicated table on the database, said at the start. The catch-up marks are committed BEFORE the slot is made (the review of PR 897: written after it, a run killed between the two met, at its next start, a slot of the name its old record knew, and streamed it with no catch-up: the open transaction's changes lost for good, 3 of 3 `kill -9`s on Postgres 18); and no catch-up ends a mark while the slot is made, the in-memory marks set anew only once it exists (the second review: set before it, a catch-up queued behind a copy polled while `CREATE_REPLICATION_SLOT` waited on an open transaction and ended the mark, and that transaction's changes reached neither the poll nor the slot, 2 of 2 runs on Postgres 18) |
| a batch (500 ms or 10 k changes) commits with its position before it is acknowledged; idle, the server's position is acknowledged | a run that dies skips what it applied; an idle slot holds no WAL |
| a large transaction is applied in committed pieces of `PIECE_CHANGES` (10,000) | 607,000 changes in one transaction ran a sync out of a 96 MB heap folded whole; in pieces it ran in 48 MB |
| a change is written as the COPY's columns (`Sync.asCopied`, `projectTuple`) | a column removed from a 22 M-row table's entry and restored during its re-copy: held changes named a column the copy lacked (`Binder Error`) and the table stopped |
| a batch holds a table's changes of ONE stay in the stream, and only the stay it is in now is applied (`StreamedTable.stay`) | told apart by columns, two copies inside one 500 ms flush (a sources file edited and restored, 0.2 s each on CI) mixed two shapes in a batch and held the table 5 minutes; the same race dropped changes made after the catch-up's poll, and could replay an old change over a newer one |
| a table needing a copy or catch-up gets a pass at once or at its back-off's end (`followUp`, `wakeAt`) | a pass runs only when kicked: 7+ minutes with no copy on the test server |
| each join and leave is a log line with its position; `mason status` shows position, lag and counts | the first run printed one stream line in 35 minutes; commit → applied then measured 0.2–5.5 s. Measured under steady loads since: docs/MEASUREMENTS.md "How far behind Postgres" (issue 1207) |
| the database's position: a connection at most every 5 s, never the keepalive | a walsender's keepalive carries its READ position, wrong while it decodes a backlog |
| any failure but the source going away restarts the stream, back-off doubled, at most 5 minutes | each start decodes the slot's WAL again on the source |
| a table's key is checked before its first change after each relation message, from the message's replica identity when it shows the key, else by one catalog query; a key not held refuses that table alone until it holds again, then one poll catches it up (`keyShown`, `streamKeyHeld`, issue 1062, 2026-11-15) | every change is written by key, so with the primary key dropped a duplicate's INSERT replaced the synced row it shared a key with, under the default identity, `FULL`, `USING INDEX` and in the DDL's own transaction alike (the four cases of `duck-stream.itest.ts`, each lost at main). Postgres sends a relation message after any change of a table's definition, before its next change, and builds it from the catalog as of that change, so it is the moment to ask. The check is never per batch, and never a timer. A `FULL` identity flags every column and shows nothing, so its tables are asked of the catalog: a connection of its own, as the database's position is read, and the poll's own `keyHeldSql` (issue 1027: 0.5 ms on the database, no lock). The catch-up after a refusal holds the table's changes only once the stream has passed the database's position read just after the key was found back (`keyBackPassed`): the way out deletes the duplicate and restores the key in one transaction, and with the catch-up asking every second while the stream still decoded that transaction (100,000 rows of another table before it), its DELETE of the duplicate was held or streamed and removed the synced row sharing the key, three runs of three with the wait taken out. That position must be past every commit the key's read could see, so it is the INSERT position on a primary (`visibleLsn`; xact.c `RecordTransactionCommit` inserts the commit record, and only then `ProcArrayEndTransaction` makes it visible), never the WRITE position: an asynchronous commit is visible before its WAL is written, 40 of 40 on the review's server for 2 to 197 ms, and the review of PR 1068 lost the row in 2 of 7 aimed tries; the itest aims it 3 times through `onKeyBack`. An insert position just past a page header is taken back to the page's start, where a stream position can land (nothing ends inside a header). On a standby it is the RECEIVED position: a commit is visible once replayed, from WAL already received, and the replay position moves only after the record's replay. The default identity with no column flagged shows the primary key gone when the change was written, so an immediate primary key in the catalog now means it was restored since, and the table is refused (the review: the key dropped, a duplicate inserted, deleted under `FULL` and the key restored, all before the stream decoded them, lost the row at the head and at main). Not covered: the same sequence when the duplicate was written under `FULL` or an identity over other columns, or the key came back as a unique index, not a primary key. The catalog then holds the key, and nothing in the change log says it was gone. Closing it would mean a full read of the table at every `REINDEX CONCURRENTLY` of its key |

**Where.** `src/duck/stream.ts`, `src/duck/publication.ts`; `tests/integration/duck-stream.itest.ts`.

### Mason's own publication names each table whole

**Decision** (2026-11-14, issue 978, the owner's). The publication Mason makes when the sources file names none lists
each replicated table whole: `FOR TABLE t`, never `FOR TABLE t (a, b)`. This holds for every table, on every Postgres
version, and for an entry with `exclude:` or `columns:` too. The stream then carries every column of the table. Mason
drops the columns the synced table does not hold as they arrive (`projectTuple`, src/duck/stream.ts), in every message:
an insert, an update, an unchanged TOAST value, an update's old key and a delete. A publication an earlier Mason made
with column lists is named whole at its next pass, once (`ensurePublication`, src/duck/sync.ts). **Do not bring a
column list back to Mason's own publication without the owner's decision.**

**Why.** From Postgres 15, Mason listed the synced columns of each table whose replica identity is its primary key. The
idea was that the stream should carry only what the synced table keeps. It had two costs, found in issue 978 on
Postgres 16:
- Postgres refused the application's own `ALTER TABLE … DROP COLUMN` of a listed column on its production database,
  with "publication … depends on column". An ordinary migration failed because Mason was attached. Mason is meant to
  read the source and never get in the way of its DDL.
- Postgres never publishes a column added to the table later, so Mason could not pick a new column up from the stream.

**The trade-off accepted.** A column the sources file leaves out, a secret-looking one included (`api_token`), now
crosses the replication stream into Mason's process. Mason drops it on arrival. It is never stored, logged, written to
the request log or served. `tests/integration/duck-stream.itest.ts` holds this for every kind of message, searching every
text value in Mason's file and every log line for the excluded values.

**Why that is acceptable.** Mason already holds the source's URL with read access to the whole table. It offers only
tables on which its role holds SELECT on the whole table (`has_table_privilege` in `TABLES_SQL`, src/cli/preflight.ts),
so the excluded column was always readable by it. What Mason reads by SELECT is narrower, and stays so: the first sync
(`readChunks`), the poll (`poll`) and the stream's read of a row by its key (`sourceRows`) each SELECT the synced
columns only. The stream is the one path that carries the other columns, and it drops them before anything is written.

**Rejected.**
- A column list only for a table with excluded columns. The DROP COLUMN problem would stay for exactly the tables an
  application is most likely to change, and a new column would still never arrive.
- Keeping the list, and handling the drop for the user (taking the table out of the publication, dropping the column,
  putting it back). That is a write to the production database in the middle of the application's migration, which
  Mason cannot time, and Postgres would still refuse a migration run while Mason is down.

**A named publication** (`publication:`) is still the owner's. A column list on it that carries every synced column is
accepted, as before. Mason says once a run that the list blocks `DROP COLUMN`, with the statements that name the table
whole (`columnListText`, src/duck/publication.ts). When a named publication lacks something, the statements Mason gives
its owner name each synced table whole, never with a column list.

**Where.** `src/duck/sync.ts` (`ensurePublication`), `src/duck/publication.ts`, `src/duck/stream.ts` (`projectTuple`);
`tests/integration/duck-stream.itest.ts` ("Mason's own publication names each table whole", "a publication an earlier
Mason made with column lists").

### A lookup by key (issue 1148; 2026-11-18)

**The problem.** A synced table has no index. `WHERE id = $1` scans the key column, and only each row group's min and
max can skip a row group. On the cold benchmark at 100 M orders, one order by its uuid key took 13 s (Postgres 0.02 s).
Every uuid falls inside every row group's min and max, so DuckDB read 1.8 GB of keys from disk.

**The decision: a side table of keys and row ids, sorted by key, for a table whose key is scattered.**
`_mason."key_lookup:<schema>.<table>"` holds `(k, rid)`, sorted by `k`. Its own min and max cut a lookup to one row
group. The planner replaces `key = <constant>` or `key IN (<constants>)` with `rowid IN (<the side table's row ids>
UNION ALL <the rows written since it was built>)`. DuckDB pushes the few row ids into the table's scan, one row group
a row. `src/duck/key-lookup.ts` has the design in its header.

**Chosen by the table's own row groups, not by the key's type** (the owner's suggestion, measured). A sample of 256
keys, one a row-id step across the table, is held against each row group's min and max of the key column
(`pragma_storage_info`, metadata). A table is given a side table when a key falls in 8 or more row groups on average
(`LOOKUP_MIN_ROW_GROUPS`). Measured at 20 M rows on DuckDB 2.0.0, a fresh engine for each lookup, the table's blocks
it loaded:

| table (20 M rows) | row groups | a key in | plain lookup loads | with a side table | side table on disk |
|---|---|---|---|---|---|
| bigint key, appended in order | 163 | 1 | 0.3 MiB | 1.5 MiB | 0.75 MiB |
| bigint key, 1 % of rows updated | 165 | 3 | 1.3 MiB | 1.3 MiB | 59 MiB |
| bigint key, 30 % of rows updated | 223 | 61 | 24.5 MiB | 1.0 MiB | 61 MiB |
| uuid key (random) | 163 | 163 | 325.8 MiB | 1.8 MiB | 346 MiB |

An update is written as a delete and an insert at the table's end, so a heavily updated serial table's newest row
groups each hold keys from the whole range. Type alone ("uuid yes, integers no") would leave that table reading 25
times what it needs. It would also build a side table for an append-only uuid-v7 table, whose keys are in order. The
measured spread chooses right in both. Warm, a routed lookup costs about 1 ms where a plain one on an ordered key costs
0.3 ms, so a clustered table is left alone. A table without a side table is measured again at most hourly
(`LOOKUP_REMEASURE_MS`), as an update load can scatter it.

At 100 M uuid rows: the spread read took 1.2 s, the build 8.1 s (a sort of 100 M keys), and the side table 1.8 GiB
(about 19 bytes a row: a random uuid does not compress). A plain lookup loaded 1,628 MiB, a routed one 2.0 MiB. Warm,
lookups took 27–87 ms plain and 4–15 ms routed. The OS page cache was warm in these runs. The cold benchmark is the
measure of record.

**What it holds, and why no write path writes it.** The ledger `_mason.key_lookups` keeps `covered` for each table.
Every visible row whose row id is below `covered` has its entry, and no entry below `covered` names another key's row.
Rows at and past `covered` are read from the table itself, by row-id range (the tail). An insert appends past
`covered`. A deleted or updated row's old entry names a deleted row, which no read sees. So the side table needs no
write in a write's transaction. That is as well, since DuckDB gives a transaction's own rows row ids from `MAX_ROW_ID`
up until it commits. It is built again, sorted, once its tail passes 1 % of the table's rows (`LOOKUP_TAIL_SHARE`).
At 100 M rows that is a rebuild for each million rows written, about 9 s on the rebuilds' connection.

**A row id is given again** (measured on DuckDB 2.0.0, `max_vacuum_tasks` 0). Once the rows at a table's end are all
deleted and a checkpoint drops their row groups, the next insert takes the first row id past the rows left. That row
would fall below `covered` with no entry, and a lookup would miss it. So every transaction that may add rows to a
table with a side table first lowers `covered` to the rows' end (`lowerCovered`). That covers a poll's and a stream
batch's writes, and the stored JSON fills. An UPDATE that DuckDB writes as a delete and an insert (a list or struct
column, measured) goes through the same writes. It reads one row group's row ids: 0.6 ms at 20 M rows, 3 ms at 100 M.
A build takes its snapshot on the writer's turn, and keeps its end as `floor`. Every lowering lowers `floor` too, and
the swap sets `covered` to `floor`. A table replaced whole (a copy, a compaction) has new row ids. Its side table covers
nothing from that swap on (`coverNothing`, in the swap's transaction) until it is built again.

**A small write by key finds its rows through the side table too** (issue 1157; 2026-12-05). The poll and the stream
delete the rows a batch replaces before they insert its rows. That delete was a join against the whole key column. A
batch of at most 50 rows (`KEYED_DELETE_KEYS`; a batch holds each key once), on a table with a key of one column whose side table covers
something, now reads the row ids instead (`keyedRowids`). It writes the keys as constants in a SELECT of the side
table below `covered` and of the table past it. Then it deletes those row ids, written as constants. Every other batch
joins as before. The owner chose this narrow form from the measurement on issue 1157:

- At 100 M uuid rows, cold, a write of 1 to 50 keys took 80–265 ms through the side table where the join took 1.4–1.56
  s. It read 1–115 MiB where the join read 1.6 GiB. Warm at 10 M rows, where the whole key column is already in
  memory, a write of 10 keys was 18–20 ms slower than the join, and one of 50 keys 47–62 ms slower.
- Past 50 keys it was 1.2 to 3.3 times slower than the join. DuckDB pushes a join's keys into a scan as a list only
  up to `dynamic_or_filter_threshold` (50). Past it only a range and a bloom filter, and random keys cover the whole
  range, so the whole side table is read. That setting is GLOBAL, so it is left alone: it would change every query's
  plan.
- A busy table's batches are large, so this helps quiet tables and small polls. A large stream batch spends most of its
  time filling its VALUES, not in the delete.
- The two-step form keeps every write free of a join filter on a row id (issue 1161): each scan is filtered by a list of
  constants. DuckDB may plan such a list as a hash join of its constants, but it pushes no join filter into the
  table's scan. Its second step is the same at any DuckDB setting.

A constant is compared only where the engine holds it equal to a key the batch stages, both ways, by the join's own
equality. The review of the PR found why. A key is written as its text cast back to its type, and a timestamptz's text
is written in the session's zone, whose offset the engine writes in whole minutes. In Dublin in 1900 the offset was
-00:25:21, so each constant was another instant, 21 seconds off. The old rows were kept beside the new ones, and three
other rows were deleted. A BC value outside UTC is the same. So the read that finds the row ids also checks the
constants against the staged keys, and a batch that fails the check joins. A text that does not cast back is NULL
(`TRY_CAST`) and fails the check too.

Only a side table over the table's key now is searched. A table's key can move to another column without a whole sync
(a `key:` in the sources file, or the database's primary key moved, with the columns unchanged). The review found its
side table, over the old column, searched with the new column's values: the old rows were never deleted, or the cast
failed and nothing was written. So the ledger's `built_column` is set at the swap that puts a side table in place,
never at a build's beginning, and a write searches the side table only when that column is the key. Such a side table
still routes a lookup by its own column, and is due a build over the key at once.

The second review found the same in a store an earlier Mason wrote. That Mason wrote its `key_column` when a build
began, and nothing undid it when the build ended before its swap (a stop, a crash, a failed build). So after a key
moved, its ledger could name the new column while the side table held the old one. Opened by this code, 30 updates
left 30 old rows beside their new ones, and a lookup by the new key found no row. The record can't be told right from
wrong, so it is not read. The column is named `built_column` and only a swap writes it. The open drops `key_column`
unread, so such a side table names no column. No write and no lookup reads it, and it is due a build at once, which
names the key.

It raises the stake of the invariant. A missed `lowerCovered` no longer only makes a lookup miss a row. It leaves two
rows of one key, the old one never deleted, until the table is synced again whole. The PR's numbers, measured on its
own code, are in the description of the PR that closed issue 1157.

**Why the key's conjunct is replaced, not kept beside the route.** With `key = v` kept, DuckDB pushes it into the
table's scan and reads every row group's keys before the row-id filter. Replaced, it pushes `rowid = N` (one row
group). The invariant above makes the replacement exact.

**What is left out.** A lookup inside a join, or by a key of two columns, is not routed. A table whose key is a type
DuckDB keeps no min and max of is not given one.

**Where.** `src/duck/key-lookup.ts`, `src/duck/sync.ts` (`buildLookup`, `lookupDue`, `writeStaged`, `applyChanges`, `deleteKeys`),
`src/duck/plan.ts`; `tests/duck-key-lookup.test.ts`, `tests/integration/duck-key-lookup.itest.ts`.

## The statement path

### How a statement is answered: Postgres decides, DuckDB computes

**Decision.** A SELECT reading any relation outside `pg_catalog` / `information_schema` is DuckDB's (`duckTranslate`);
one reading only the catalog or no table is PGlite's own answer. DuckDB's goes through four steps (`src/duck/plan.ts`):

1. **Postgres analyses it**: the catalog Postgres (PGlite, the copied tables' definitions, no rows) parses it with
   `debug_print_parse`, typing every expression, and gives the result's names, OIDs and typmods. What it refuses is
   refused with its error.
2. **The tree is rewritten** (`src/duck/rewrite.ts`) wherever DuckDB's meaning differs: collation and case, LIKE and
   regex, json, `to_char`, date/time arithmetic, casts to text, `WITH TIES`, a column the GROUP BY's key decides
   (`any_value`), a date literal as the value Postgres parsed. **The clock is Postgres's**: `'now'` is the transaction's
   start as of the Parse, `now()` as of the execution, both hidden parameters (`DuckPlan.clock`), so a kept plan keeps
   no time and DuckDB's own clock is never read. Integer division is `SET integer_division = true`. Then every resolved
   piece must be in the allowlist.
3. **The tree is deparsed and read back**, node for node (`treeDifference`): what the deparser cannot spell is refused.
4. **DuckDB runs it**, each value written with step 1's OID and typmod; a numeric Postgres computes exactly is computed
   by `src/lib/pg-numeric.ts` from cells DuckDB selects beside it (`1 / 3.0` is `0.33333333333333333333`).

What SQL cannot fix is a JavaScript function (`src/duck/functions.ts`); what only Postgres can say (a text read as a
date or a number, jsonpath, a regex RE2 reads otherwise) is asked of a PGlite on a worker thread, a 2,048-row chunk's
distinct values at a time (`src/duck/pg-eval.ts`). **No DuckDB macro**: with the `postgres` extension loaded, a macro
with a lambda called with constants, or calling a macro, fails (DuckDB 2.0).

**Why.** The SQL as written: 745 of 2,838 oracle answers differed; analysed and rewritten: 6, one decided class.
DuckDB's types (`count_star()`, HUGEINT for `sum(int)`, DOUBLE for `avg(numeric)`) never reach a tool. A Postgres call:
~8 ms a chunk, 0.6 s for 200,000 distinct values, ~2 s once to start; a relative time read from a row is refused (the
worker's clock is not the transaction's). **Where.** `src/duck/plan.ts`, `rewrite.ts`, `types.ts`;
`tests/integration/duck-oracle.itest.ts`.

### A type the copy maps to another

Metabase's fingerprint failed on a `timetz` column: `information_schema` said `text`, the copy held DuckDB's TIMETZ, and
`SUBSTRING(col, 1, 1234)` failed in the engine's words. A review had found the same for `point`, sent as text with
`{'x': 1, 'y': 2}` inside. Reading every built-in type through the copy found the class was wider than either report: the
catalog said what the wire happened to send, and the wire what DuckDB's reader happened to make. Of 60 types, a `box`,
`circle`, `line`, `lseg`, `path`, `polygon` and most arrays of a type the reader did not know stopped the table's sync
altogether; `interval year to month` and every other type read as text; `pg_typeof` answered DuckDB's own names (`time`,
`struct(x double, y double)`); and a domain over an integer read as text.

The decision closes the class at its two ends. The catalog declares the source's type, always, so Postgres's analysis
decides every statement (a `GROUP BY point` is Postgres's own 42883, a `substring(point, …)` too). And the copy's holding
has a default that cannot be wrong: what `NATIVE` does not name is held as Postgres's text, so a type nobody thought of
reads right, and everything that needs its own value is refused by one rule rather than one rule per type. `timetz` is
NATIVE: DuckDB's order is by the instant and then by the offset, east first, which is `timetz_cmp`.

Three things were not obvious. The oracle runs with the allowlist off, so the refusal had to be explicit: `length(lseg)` is
a function Postgres has, and the rewrite answered the length of its text. A literal must be canonical to equal the column
(`'0800.2b01.0203'`), which Postgres's own input function does at the rewrite; but a money's text is the source's
lc_monetary's. And pgjdbc asks for `timetz`, `point` and `box` in binary once a statement has run five times, which a BI
tool's repeated query does: those three have their binary form, and any other is refused by name.

### A source's text form of a type (issue 1198, 2026-11-26)

A trial against Postgres 19.0 found that 19 writes a `pg_lsn`'s low half as 8 hex digits (`0/016B3748`, `1/00000000`),
where 18 writes `0/16B3748` and `1/0`. Its release notes don't say so. The copy holds the source's text of a held type,
and a literal is the catalog Postgres's text of it. The catalog is PGlite 18, so on a 19 source one value had two
spellings. `=` and `IN` found no rows, `<>` found every row, and a literal in a `VALUES` printed in 18's form. CI's
oracle met it in all three legs when it ran against `postgres:19`.

The class is a source whose text form for a type differs from the catalog Postgres's. The decision is to write a
literal or a parameter as the source writes it (`SourceForms`, src/duck/held-types.ts), from the version the start
reads. Each value then has one text in the copy and in the statement, so comparing the text compares the value. This
keeps every answer main gave on an 18 source, where nothing changes. Comparing by a key in the engine instead would
have needed the same rewrite at every reader (`=`, IN, a join, DISTINCT, GROUP BY, a set operation), and the output
would still need the source's form.

A statement of no table is the catalog's, which prints its own form. The first version sent every such statement that
named a `pg_lsn` to the synced data. Its review found that wrong in two ways. The synced data passes some constructs
through untranslated: beside the `pg_lsn`, an inet printed as a struct's text, a jsonb as written, and a NaN numeric
as text. And it refuses or fails on what the catalog answers: `version()`, `pg_catalog.length`, `char 'abc'`,
`FROM (SELECT)`, `pg_lsn + 1`, a binary parameter. Main answered all of those right for a value whose low half
already has 8 digits. The second version took the "case" route's guards: only a case mapping's types beside the
`pg_lsn`, nothing of the server or the session, and a run that succeeds. Its review found seven statements the synced
data still answered wrongly with no error: `greatest` and `least` of two `pg_lsn` and a row comparison, by their text;
`substr('abcdef', -1, 3)`; a reversed combining mark; a two-dimensional array; and with the allowlist off, CASE,
BETWEEN and `<` of `pg_lsn`. No guard of types can see those.

So the owner decided (2026-11-26) that a statement of no table is the catalog's, exactly as on main. The third version
then refused, on a source whose form differs, a statement of no table that would print a short `pg_lsn` constant in
the catalog's form. Its review found that it turned away about 25 statements the catalog answers right. Some print an
8-digit value, or never the short one (`greatest('0/1'::pg_lsn, 'A/B374D848')`, `max`). Some read the text in a way
its form does not change (`IS NOT NULL`, `length(…) > 0`). Some print nothing (`WHERE false`, `LIMIT 0`). Some meet
Postgres's own error first (`1 / 0`). A binary result was refused too, whose bytes are the same under both forms.

So the owner decided (2026-11-30) to drop the refusal. A statement of no table answers exactly as on main: the
catalog's, but for one that orders text under a collation other than C, which the synced data answers in the source's
form. On a 19 source a statement the catalog answers (of no table, or of pg_catalog's tables) prints a short `pg_lsn`
in 18's form, whether written, bound as a parameter or computed, and what reads its text (`::text = …`, length, md5)
reads 18's form too. That is the decided
difference `source-text-form` (src/duck/gaps.ts), held by `tests/duck-source-forms.test.ts`, since the oracle runs
against 18. The way out is to select the value beside a synced table. A value of every other built-in held type was
compared between 18 and 19, and only `pg_lsn` differs.

What it does not cover is a source upgraded in place from 18 to 19, under a project that was synced before.
- The forms are read at the start, so a run that stays up through the upgrade still writes literals in 18's form.
  A restart reads 19.
- pg_upgrade keeps every row's xmin, so the poll reads no unchanged row again. The same holds for `mason sync` of a
  `sync: off` table. A streamed table gets only the rows that change. So every row no change has touched since keeps
  18's text, beside 19's in the rows that changed.
- A generated table built from such rows keeps their text too.
- Mason does not detect any of this. `mason destroy` and then `mason start` syncs every table again from the start.

### The names Mason invents (issue 1024, 2026-11-16)

The rewrite writes names of its own into the SQL it sends the engine. Each was a fixed `__mason_…` name, and a source
column, an alias, a table or a WITH query of the same name took its place, or was taken for it:

- a table with a column `__mason_rid` answered NULLs for every one of its columns under a top N over a LEFT JOIN. The
  side limited first was `SELECT *, t.rowid AS __mason_rid`, whose `*` listed the table's column first, and the join
  read that as the row number;
- a jsonb column `__mason_v`, read bare by a native `->`, was the lambda's parameter inside the lambda, and answered
  NULLs or the engine's type error;
- a table `__mason_late` was read as the kept rows of a top N, and a table `__mason_ties_bound` as FETCH … WITH TIES's
  bound;
- a subquery with columns `"T"`, `t` and `t__mason_2` gave two columns one name when it renamed the twins apart, and
  the engine read the wrong one.

Three modules had already met the class and fixed their own case: the hidden cells (`cellPrefix`, issue 239), the
libc bounds (`fresh`, the review of PR 945) and the WITH queries renamed apart (`cteNamesApart`, the review of PR 1093).
Each picked its names its own way, and the rest picked none. So the decision is ONE prefix per statement, chosen once
(`ownPrefix`, src/duck/own-names.ts), that every invented name begins with. It is `__mason_` unless a string of the
statement's parse tree or of Postgres's analysis holds it, in any case, and then `__mason<n>_`. The analysis matters as
much as the text: its range table names every column of every table read, so a column the statement never writes, which
reaches the engine through a `*` or a whole row, counts.

The test is a substring of the trees' text, so a literal that holds `__mason_` moves the prefix too. That costs
nothing: the statement is answered alike, under other names. A statement with no such string is sent exactly as
before, so no plan changed. A role's filtered reads are written into the statement before it is analysed, and their
names (`__mason_barrier`, `__mason_parent<n>`) are left out of the test, so a filtered statement keeps `__mason_`.
Functions keep their names: a function is named in a namespace of its own.

### What is not supported, and how the list stays true

**Decision.** An allowlist, not a blocklist: DuckDB answers only a statement whose every function, operator, aggregate,
cast, type and construct (by resolved OID, `src/duck/resolved.ts`) is in `src/duck/verified.ts` — what the oracle answered
EXACTLY in all three phases, regenerated by `UPDATE_VERIFIED=1` or, from a CI run's oracle legs,
`node scripts/oracle-legs.ts --write <run-id>`; anything else is 0A000 naming the piece. Every refusal
names its registry entry (`Unrewritable` takes a `GapId`), and the oracle fails on an entry none of its statements meets.
[`docs/SQL-SUPPORT.md`](SQL-SUPPORT.md) is rendered from both.

**Why.** Every corpus run met SQL no oracle statement had used: the allowlist refused it by name (a rerun: 44 pieces
refused, none answered wrongly). Where the allowlist was blind, the answers were wrong (next entry). **Where.**
`src/duck/gaps.ts`; `tests/duck-gaps.test.ts`, `tests/integration/oracle/gap-cases.ts`.

### What the oracle's closed world missed

**Decision.** A finding from outside the oracle becomes an oracle statement and a class of input in the type matrix,
its fix shown to fail without it (`scripts/fails-without.ts`); every statement is asked again in six shapes (a
subquery, a CTE, a UNION ALL, `$n` parameters, implicit names, its ORDER BY outside: `oracle/shapes.ts`).

**Why.** A corpus of 5,749 statements recorded from real BI use (173 schemas, synthetic rows) answered 87.4 % (79.4 % exactly) and **four
silently wrong**: a `citext` compared case-sensitively (copied as `text`, so the allowlist saw `texteq`); an `inet` as its
`::text`; `SELECT s.* FROM (…) s ORDER BY s.x` by bytes (172 statements; wrapped statements were compared as sets);
`round(x::float8)::numeric::text` keeping `.0`. The shape multiplier's first run found 271 differences of 16,908. Reruns
found inputs no synthetic set wrote: names alike but for case; zone abbreviations (DuckDB read `CST` as Chicago's, `IST`
as India's, `UTC+3` east — all silently; now refused); `0.3 / 0.1` and `2.1 / 0.7` as two values (now Postgres's
quotient, `__mason_numeric_div`); a correlated `generate_series` of times answering no rows once one series was empty
(DuckDB 2.0.0's); an aggregate's arguments evaluated before its FILTER (22012 where Postgres answers; now a CASE of the
filter). The latest rerun answered 94.4 % of the corpus, 96.2 % of BIRD, 100 % of TPC-DS; the harness stays outside the
repo.

### The BI tools' findings

**Decision.** The recorded corpus (`tests/duck-corpus.test.ts`: 217 statements psql, pgjdbc, node-postgres, Metabase,
Grafana, DBeaver and Superset sent) is answered whole, and a tool-driven finding is fixed with a test and held by the
oracle. Those that changed a design:

| found | decision |
|---|---|
| text under glibc `en_US.utf8` sorted as ICU (Hangul after Latin, `$` after `@`) | glibc's order MEASURED from the database at the first start (~14 s; 13 s one query sorting 159,865 code points), kept in the copy (`src/duck/libc-order.ts`); its four levels read since issue 128, see "A libc order, read level by level"; what cannot be read refused (`libc-uncovered`) |
| a foreign key to a UNIQUE index not listed (BIRD's 57 of 87): no join drawn | the catalog creates the source's unique indexes, enums, NOT NULL, defaults and views (`src/duck/views.ts`) |
| `sum(CASE WHEN … THEN a ELSE 0.0 END)` read 5.0 for 5 (Metabase's "sum where") | a sum's scale is the most decimals a value summed has |
| a preview (`ORDER BY id LIMIT 2000`, a computed list) 466 ms over 60 k rows: DuckDB computes the list below its Top N | the list computed outside the sorted, limited subquery (`src/duck/late.ts`): 15 ms (Postgres through its index 2 ms) |
| Postico's `SELECT * … ORDER BY "id" LIMIT 1000` sorted every wide jsonb column of 23 M rows (late fetch stops at 50) | `late_materialization_max_rows` 10,000: 2.3 s → 36 ms |

### The review

**Decision.** DuckDB runs only a `PlannedSql` made in `src/duck/plan.ts` after the read-back; nothing runs a statement's
text (`tests/conventions.test.ts`).

**Why.** An adversarial review, each finding demonstrated against a disposable Postgres. The critical one: `EXPLAIN
ANALYZE <write>` ran on DuckDB as written — it deleted and updated copied rows, created tables, and could read any source
table (and the source password) through the attachment. Others, each fixed with a test that fails without it:

| finding | decision |
|---|---|
| a changed column list failed the one-transaction poll for EVERY table, forever | a copy's columns compared at each pass, a changed table copied again |
| a source unreachable at a pass turned tables `failed` and re-copied them whole | a copied table keeps serving, its error said |
| a numeric parameter was a double (`300` for `300.0000`) | its bound text is a cell of the program |
| a catalog portal closed by another session's Sync (every six-card Metabase dashboard) | a catalog statement's portal runs whole at its Bind |
| one node placed in two arms of a CASE, the second left unqualified | a node is placed once (`nodesPlacedTwice`, held to none) |

### How work is reviewed (Tom, 2026-11-06)

**Decision (Tom, 2026-11-06).** The work runs as CLAUDE.md "How work is done here" says: a coordinator, an implementer
and a fresh reviewer per piece, a short list of what blocks, one re-check of a fix, and the coordinator merges. Findings
that do not block are notes in the review, never issues.

**Why.** From 2026-10-28 the loop grew a scripted harness: a prompt renderer for every stage, Review records and their
statistics, design reviews and class rounds, the evidence each path owed, and a filed issue for every finding that did
not block. In ten days it reached about 17,000 lines with its tests, 39 of 185 merged PRs were about it, and 523 issues
were filed, 380 of them open. Most were rare shapes no BI tool sends, and about 60 were bugs of the harness itself. The
work it found was real, but it cost more than it was worth, and it grew every time it was used. The harness, its
history and its measurements are in git before this change: `git show 9e20f15:docs/DESIGN.md`, "The independent
review", and `git show 9e20f15:.claude/workflows/pr-loop-slim.js`.

**Kept.** The fresh reviewer that runs what changed instead of reading it; the oracle as the arbiter of a wrong answer;
a test seen failing without its fix; the coordinator alone merging, pinned to the head read; and acting only on words
from the repository's people, since anyone can open an issue here.

### When a numeric is right (the owner, 2026-11-14)

**Decision (the owner, 2026-11-14).** A `numeric` Mason returns is right when:
1. its whole-number digits (left of the decimal point) match Postgres's exactly; and
2. the value matches Postgres's to 15 significant digits: the two are equal when both are rounded to 15 significant
   digits.

So trailing zeros may differ: "2.5 vs 2.50 … that's a rendering difference, not a value difference." Digits past the
15th significant digit may differ too, as long as no whole-number digit does. A whole-number digit that changes only
because that rounding carries (0.99999999999999999 rounds to 1) is within the rule. Values that differ only there may compare
equal in Mason, and be merged by a UNION or a DISTINCT, or matched by an IN or a join, where Postgres keeps them apart.
Such a difference is a `differs` entry in `src/duck/gaps.ts`, so a user can read it. It never blocks a
merge. Anything outside the rule is a wrong answer, which blocks, or is listed by name in `src/duck/gaps.ts`.

**Why.** The engine holds a numeric as a DECIMAL of at most 38 digits, and Postgres's numeric has no such limit. Two
choices brought this up:
- In PR 943, a whole number beside a wide decimal (a `numeric(38,30)`, say) in a UNION, an IN or a CASE overflowed the
  38 digits. Mason failed with 22003 where Postgres answered. The owner chose to round the decimal side, and answer,
  rather than fail.
- In issue 946, a column declared `numeric` with no precision prints every value at the column's largest scale (12.50
  for 12.5), and `min` / `max` print at that one scale too. The owner accepted it as a rendering difference.

**Refined the same day.** The owner first said "as long as mason matches postgres to 18 decimal places, that's
acceptable". That was replaced by the two parts above. 15 significant digits alone would let a large integer's last
digits be wrong (an id of 19 digits off in its last four), so part 1 holds every whole-number digit exact.

**The known edge.** With 14 or more whole-number digits, part 2 lets the decimals past the 15th significant digit
differ: the cents on a total in the tens of trillions. Mason still computes an exact sum exactly. The rule only says what is
acceptable.

**The listed exceptions.** These entries go through a double, and each stays a named exception: `numeric-parameter`,
`numeric-array`, `nested-exact-numeric`, `numeric-over-38-digits`, `numeric-stddev` and `numeric-quotient-compare`.
Where they are within the rule:
- A value stored or passed as a double is within it below 10^15 when it has a fraction, and below 2^53 (about
  9 × 10^15) when it is whole. Values near a 15th-digit rounding boundary are the exception: the double's own error
  can round them the other way. Past 10^15 a fraction breaks part 1: the double of 1000000000000000.99 prints as
  1000000000000001, where Postgres's rounds to 1000000000000000.
- A result computed in doubles (a stddev, arithmetic on a constant past 38 digits, a stddev of a subquery's quotient)
  is not promised at any size. Subtracting nearly equal doubles loses digits. `stddev_samp` of 1.00000000000000001
  and 1.00000000000000003 as numeric(20,17) is 0.0 in the engine, where Postgres answers 1.41421356237310e-17. A
  stddev of 1000000.000000001, 1000000.000000002 and 1000000.000000004 is wrong in its second digit. `float-last-digit` is
about float8, not numeric, and differs only in the 16th–17th digit.

**The oracle judges by the rule (issue 997).** At first the oracle still compared a numeric's text, so each such
difference needed a hand-written `KNOWN` entry. Now a column both sides send as `numeric` is compared by the rule,
exactly, with `src/lib/pg-numeric.ts` (`numericWithinRule`, tests/integration/oracle/compare.ts). A difference within it
is none, and one outside it is a wrong value. The carry is read narrowly: only a value rounded at a decimal (fewer than
15 whole-number digits) may carry into a whole-number digit, so a 17-digit id never passes by rounding. A numeric read
as text (`x::text`, a JSON, an array) is a string to the client, and its difference is still a listed decision. So is
a difference in the rows, or in a boolean, where the rule let two values merge or match (a UNION, a DISTINCT, an IN or a
join): it needs a `KNOWN` entry under its gap.

### How CLAUDE.md is laid out (2026-11-13, issue 891)

**Decision.** CLAUDE.md leads every rule with the rule, in one short sentence. Rules are grouped by when a session needs
them: the words a user reads, security, the source database, how work is done, local gates, commands, conventions for
code, and gotchas. Each role's mechanics are in its own skill (`.claude/skills/coordinate/`, `implement/`, `review/`),
which only that role loads. CLAUDE.md keeps a short summary of each role and every hard limit: what blocks a merge, who
merges, and what never happens. The story behind a rule moves here.

**Why.** On 2026-11-12 CLAUDE.md was 400 lines and about 5,300 words, and sessions missed rules in it. A session wrote
"Mason copies the tables" in an issue, though the file said "never copy". The causes:
- Rules were buried mid-sentence. "Sync, never copy" was a clause inside a bullet that defined six other terms.
- One topic was spread across sections. The rules for the words a user reads were in four places.
- Rules carried their reasons and history inline, in parentheses, issue numbers and dates.
- Every session read every role's mechanics: the coordinator's process, the implementer's gates and the reviewer's
  checks.

### The implementer sweeps, and runs no full check before a push (2026-11-13, issue 933)

**Decision (the owner, 2026-11-13).** For a diff to `src/duck/` or `src/api/`, the implementer runs the query shapes
its change touches, and their variants, through `scripts/duck-repro.ts` against a real Postgres, at the head and at
main. It fixes any query that the head answers differently from main before it marks the PR ready. The reviewer still
runs its own sweep. And the implementer no longer runs the full `npm run check` before its first push. It runs
`npm run typecheck` and the test files nearest the change, and CI runs the rest.

**Why.** In the day before this decision, about half the PRs needed a fix round, and each round took about 1.5 hours
of wall clock. In PR 922 the first blocking finding was a wrong answer. A reviewer found it in minutes, by putting the
change's shape in a UNION, an IN and a CASE beside a decimal column. The implementer could have found it the same way.
The full check took over an hour on PR 932, on a shared 4-core machine under load, and some tests timed out only
because of the load. CI runs the same check in about 16 minutes.

### Issue labels and a bug's Severity (Tom, 2026-11-01)

**Decision.** Every open issue carries the label `bug` or `enhancement`. Every bug is on the Mason work board with its
`Severity` field set to Critical, High, Medium or Low (CLAUDE.md "What a session finds"). A session sets it with
`scripts/board.ts severity <n> <level>`, which adds the issue to the board if it is not there.

**Why a field, not a label.** The triage first recorded severity as four `severity:` labels, and the owner moved it to
the board the same day. A single-select field holds exactly one value, where labels allow none or two. Its options are
ordered most severe first, so a view sorts the bugs by it. The four labels were deleted.

**Why.** On 2026-11-01, 3 of the 100 open issues carried either label. Nearly all had been filed by sessions under "What
a session finds, it acts on", each one well written, but none said how much it mattered. A silent wrong answer
sat in the list beside a test's fixed sleep and a harness prompt's wording, and only reading all of them told them
apart. The blocking rule above already sorts a review's findings by severity. The backlog had no such order, and
it is where the deferred findings now go.

**How the lines were drawn.**
- **An over-refusal of a shape never answered is a feature, a regression a bug.** The same split the blocking rule
  makes (`over-refusal` against `regression`): a refusal is safe, and what the base answered is a promise.
- **Harness and tooling defects are bugs.** A harness that drops a finding, misreads its origin or prints DIFFER for a
  statement with no ORDER BY lets a wrong answer through, or wastes a run, as surely as a test that hangs.
- **Data staler than Mason reports is high.** Two issues measured on real deployments made the case:
  - a table frozen for hours while `mason status` called it ready;
  - tables written `poll 15m` polled about hourly.

  No row is wrong, but the reader cannot tell the data is old. That is the same harm as a silent wrong answer, in time.
- **A loud failure is medium, whatever its cause.** A wrong SQLSTATE, the engine's error, or a refusal where Postgres
  answers is a failure the reader sees and can route around. A silent one is never below high.

**COMMON takes evidence.** The first pass rated severity by judgement, and one issue was rated critical: a numeric
quotient that leaves the engine as a double in several readers, judged common because numeric division is everyday BI.
The second pass asked for evidence and moved it to high. The BI shapes the oracle ranks already hold a quotient exact
under DISTINCT, beside a numeric arm in a UNION ALL, and as a cast to text. The readers still wrong (an integer arm,
USING, `length()` of the text, a cast subquery) are in neither the corpus nor the BI shapes, and no deployment met
them. "Common" was the one judgement the two passes disagreed on, so it now names its source:
- the recorded corpus or the ranked BI shapes;
- a named tool, ORM or agent that writes the shape by default;
- a real deployment.

The source is a shape, not a condition. One issue's statements, `initcap` and a text percentile, are among the BI
shapes, but they differ only on a source under an ICU collation. No source records how common that is, so that issue
stayed high, and that call was reported to the owner.

**The triage's result.** It closed three duplicates and closed nothing as fixed. Two candidates were checked against
main and each kept a done criterion still unmet. After the second pass, of 100 open issues: 71 bugs (35 High, 34
Medium, 2 Low, none Critical) and 29 features.

**Detector.** The board's view "Bugs by severity" (`is:open label:bug`, sorted by Severity), where a bug with no
Severity shows at the bottom. An issue with neither label is seen only by reading the list. There is no automatic
check. A script that lists an open issue with neither label, or a bug with no Severity, would be one; it is not built.

**Where a filed issue goes (Tom, 2026-11-03, issue 667).** "Only critical ones should go straight to up next": a run's
File stage labels each new issue and judges a bug's Severity, and pr-loop-slim.js alone decides its column (a Critical
bug to Up next, every other new issue to Backlog) and renders the `board` stage's commands; the column a run reports is
read from what that stage says it ran, so a move that failed is said with the command to run, never assumed done.

### The plan fixture (2026-10-28)

**Decision.** The plans DuckDB runs for the shapes BI tools send are a golden fixture, like `docs/SQL-SUPPORT.md`:
80 statements (27 of PR #13's shapes, their controls, a count by a column and a table's previews, each in the tool's
spelling; 36 of `oracle/bi-shapes.ts`, one of each structure; 17 of a jsonb sorted, grouped, made DISTINCT and
compared, below) explained through the
listener over the shop with a million orders in nine row groups, each reduced to a coarse skeleton — the operators in
tree order, a top N's count of sort keys, each scan's table and whether a top-N dynamic filter or a zone-map filter is
attached (and whether that filter compares a bare column with a constant), the Mason functions called, the time functions the SQL sent calls,
what it sorts or compares by beyond a value (ICU's key, a stored column: `keys`, printed only where there is one), a
delimiter join, a full sort; no cost, estimate or row count, so a DuckDB upgrade that keeps the plan keeps the
fixture. Five invariants are measured with DuckDB's EXPLAIN ANALYZE, where a skeleton cannot show the gain: a 100-row
page by a column reads at most 6 of the 9 row groups in each scan (1–3 measured; loose, since the count is how many
threads claimed a row group before the top N's bound reached the scan), a LEFT lateral preview of json rows under a
LIMIT at most a tenth of the base's rows. Four more are counted by the executor's function counter, in the ROWS each
call is handed (`functionRows`; the calls are DuckDB's chunks, whose number its partitioning decides: a count's 128 was
its radix partitions, 2^7): a count over a LEFT lateral of `jsonb_each` and of `json_each` hands the function each
distinct document once (240,001 rows measured: the 240,000 documents and the NULL, never the million), and the lateral
sorted by a table column under a LIMIT, plainly and in the nulls idiom, at most two row groups' rows (16,960 measured).

**Why.** The oracle holds every answer to Postgres's and is blind to the plan. On 2026-10-28 three regressions of the
rewrite were found only by a BI tool's slow statements on the test server, each with every answer right: a LEFT JOIN
LATERAL of json rows planned as a delimiter join under a LIMIT (37.9 s for a 100-row page), an expression sort key that
stopped DuckDB's top N pruning the scan (6.4 s and 91 s), date_trunc of a timestamptz through ICU's calendar (7.9 s over
197 M rows). Rewritten in PR #13, nothing held their plans: a change turning the streaming UNNEST back into a delimiter
join, or the bare key back into an expression, passed every test. With `src/` at 3ad6493 (main before PR #13) the
fixture fails 12 statements by name — the three LEFT lateral previews, the three nulls-idiom pages, two BI shapes with
a LEFT lateral, three date_trunc histograms and the BI shape whose window orders by date_trunc (the SQL sent called
`date_trunc` alone, where now it is the instant's arithmetic under a CASE on the zone; a day in a zone of its own is
DuckDB's truncation of a local time before and after) — and the invariants measure what the plans cost: the idiom's
page read 9 of 9 row groups (1,000,000 rows) in its top N's scan, against 1 of 9 (16,960 rows) by created_at and 3 of 9 (262,720) by shipped_at with the
rewrite; the lateral preview read all 1,000,000 rows of its base, against 18,432 on a laptop's nine threads (a
2,048-row vector each; 2,048 on one thread).

**What it found, and what it cannot see.** DuckDB 2.0 plans a delimiter join without the name: the outer rows as a
CTE named `__duckdb_delim_<n>`, the lateral over a HASH_GROUP_BY of the CTE's scan (their distinct values), joined
back, no operator named DELIM — so a plan checked for `DELIM` alone passes the very plan that read all 1,000,000 rows;
the skeleton names that form a delimiter join too (`delimiterJoin`), and its tree is the guard either way.
A NULL in every row group defeats the top N's pruning even with one key (a timestamp NULL every ninth row, DESC NULLS
LAST: 9 of 9 row groups; the same column NULL only for its latest rows: 1–3, whatever the threads), and a text column
whose values spread over every row group is never pruned (9 of 9 either way): both are DuckDB's, and a page sorted by
such a column gains only the fetch of the winners' columns. DuckDB's EXPLAIN names a projection by its alias, so the
cost of an expression — ICU's date_trunc against the instant's arithmetic — is not in the operators (at 3ad6493 the
histogram's are the same); the skeleton reads it from the SQL sent, the time functions it calls, which is what
`truncInstant` changes.

**A jsonb's plans (2026-10-29).** Nothing held the plans of PRs #12 and #14 (jsonb's order, and that order stored),
and a BI tool's page by a jsonb took 17 s over 22 M rows computing the key per row. 17 statements now do — a page by a
jsonb DESC and ASC, the nulls idiom over one, a count per document, a DISTINCT, an equality with a document — each with
the key computed (over the shop) and with it stored, over two smaller copies (the orders alone, 245,760 rows in two row
groups: nothing these entries hold depends on the size, and they regenerated byte-identical from the million): one
whose keeper stored `meta`'s order key under C, one under a libc order (its page with the key computed, its page with
it stored, and its three equalities, which read the C key, computed per row whether or not the order key is stored: a
stored C key changes those three). A top N now says how many keys it sorts by (`TOP_N (1 key)`): a jsonb's key is
never a top N's filter, so the nulls idiom folded or not (nullsKeyFolded, which folds alike trees of any type) differs
by that count alone. With `src/` at b71bc3c (main before PR #12) all 17 fail by name, the computed ones on Mason's
refusal to order a jsonb, the stored ones on the keeper storing no order key; at cd74a4f (main before PR #14) the 10
that read a stored key fail and the 7 that compute it pass, PR #12's plans unchanged since; with the fold turned off,
the two jsonb idiom entries fail on `TOP_N (2 keys)`. Eight invariants count what the plans cost (the function counter
came with this fixture, so they prove nothing against those commits): the page by a jsonb with its key not stored
hands `__mason_jsonb_key` every row once and the 100 winners again (245,860 of 245,760 rows; 1,000,100 over the
million) — a NULL document's call included, the winners' where the late-materialized page sorts them — and each
statement over a stored key hands no function a row (an equality its constant's key, once), its top N's scan reading
the stored column and never the documents. What storing the key does not buy: DuckDB 2.0 pushes no top N's filter into
a scan of the BLOB column through the exact read's CASE (the mark's check; the entries hold it), nor — measured once on
DuckDB 2.0 on 2026-10-29, held by no test — with the bare column sorted (9 of 9 row groups, 1,000,000 rows); and in this
shop a jsonb's order is spread over the row groups like a text column's (`meta` cycles with the id), so no zone map
would skip one anyway, where a table whose documents follow insertion time could. The gain is the calls ("The key
stored" below: 19.2–26.1 s by the function against 0.13–0.31 s from the stored key, 20 M rows under C).

**A count of distinct keys (2026-10-29).** Eleven statements (`KEY_COUNTS`, over the shop, its customers' email
declared UNIQUE, and a composite-keyed `order_tags` beside it): `count(DISTINCT id)` of the orders alone, grouped by a
dimension LEFT or INNER joined on its primary key, with a FILTER — each sent as `count(id)` and planned with one
aggregate (none for the ungrouped count, answered from DuckDB's statistics) — and the contrasts that keep their
DISTINCT and their two aggregates: a join on a non-key, a LATERAL `jsonb_each` beside it, a column that is no key, a
derived table, a composite key's column, and a UNIQUE column that is not the primary key, counted and joined on. An invariant holds
both the SQL sent and the number of aggregates for each, so a rewrite that drops a DISTINCT too far fails as surely as
one that loses it ("A count of distinct keys" below).
**Where.** `tests/duck-plans.test.ts`, `tests/fixtures/duck-plans.json`.

### EXPLAIN

**Decision.** Postgres's shape, DuckDB's plan inside. An EXPLAIN is the statement it explains: options read in Postgres's
words, then the statement planned and refused as it would be alone (`EXPLAIN ANALYZE DELETE` is the DELETE's 25006). A
`QUERY PLAN` text column or Postgres's JSON; a first line says which copy answered, what DuckDB was sent and what Mason
computed after. ANALYZE runs the statement as any statement runs, DuckDB's profiler timing each operator. Operators keep
DuckDB's names (`Table Scan`, not `Seq Scan`, which sends a reader looking for an index); time is `thread time=`
(`Engine Thread Time` in JSON), never `actual time=`; FORMAT XML / YAML and GENERIC_PLAN are refused (`explain-option`).

**Why.** EXPLAIN was the review's critical finding, so it is built over plans. DuckDB's operator time is THREAD time
summed over threads: a parallel scan's exceeds the Execution Time, which a reader of `actual time` takes for elapsed.
The profile is the statement's because it is checked to be (2026-10-28): DuckDB's profiler writes one file, the last
profiled statement's on the connection, and Mason turned it on before the settle's probe of the schemas. A count(*) of a
whole table writes no profile (DuckDB answers it from the table's row count while planning, a lone `COLUMN_DATA_SCAN`),
so on a real deployment `EXPLAIN (ANALYZE) SELECT count(*)` of a 197 M-row copy answered the probe's plan, "reading none
of its copies", while a GROUP BY over the same copy answered its own. Now the profiler is on for the statement alone, the
profile must name it (`query.sql`), and a statement with none is said so, its plan DuckDB's EXPLAIN with the rows it
answered and no times. How each copy is kept current is the sync's one fact (`KeptCurrent`, `Sync.state`), the one
`mason status` reads (2026-10-29): EXPLAIN read the poll's ledger (`_mason.poll_state`) instead, and on a deployment
streaming by logical replication since 2026-10-27 its first line said "kept current by polling, last poll" two days
old, the poll before the switch, while status said streamed. Now the listener hands the sync's state to the EXPLAIN, and
a table no sync knows is said unknown, never guessed.
**Where.** `src/api/postgres/explain.ts`, `src/duck/explain.ts` (`keptText`), `src/duck/sync.ts` (`keptOf`);
`tests/duck-explain-options.test.ts`, `tests/duck-wire.test.ts`, `tests/duck-sync-added.test.ts`.

### jsonb's order

**Decision.** A jsonb is compared through a byte key (`src/duck/jsonb-order.ts`) that encodes Postgres's
`compareJsonbContainers`: the type first (null < string < number < boolean < array < object), an array or object by its
count then its members, an object's pairs in jsonb's storage order (shorter key first), a number by value with its scale
dropped, a string by the collation's key of it. A top-level scalar is a one-element array marked raw, so `[] < 1 < [1]`
and every scalar sorts before every object. Equality is the same key, so `'1.0' = '1.00'`; GROUP BY and DISTINCT write
one group as one of its values (`jsonb-equal-text`). `json` has no order in Postgres (42883), and Mason answers it so.

**Why.** A BI tool sorts by any column it shows (Trevor.io: `ORDER BY j IS NULL, j DESC LIMIT 100` over a jsonb), and
the refusal broke a table view. The canonical text alone is not the order (`10 < 9` as text, objects by size first) nor
the equality (`1.0` and `1.00` are one value), so the key is its own function, held to PGlite and to the oracle under
each collation kind. Keying ORDER BY found that the allowlist never saw a sort's or a group's operator: IS DISTINCT
FROM, NULLIF, CASE x WHEN, PARTITION BY, = ANY, INTERSECT, ROLLUP, BETWEEN and JOIN USING over jsonb had been answered
by DuckDB's text equality. Each is now keyed or refused.

**Where.** `src/duck/jsonb-order.ts`, `jsonbKey` in `src/duck/rewrite.ts`; `tests/duck-jsonb-order.test.ts`, the oracle's
`jorder` (tests/integration/oracle/type-matrix.ts).

#### The key stored (2026-10-28)

**Decision.** The key is a stored read of the keeper ("Stored JSON paths"): a BLOB hidden column per jsonb column and
collation, recorded, weighed, filled and kept current exactly as a path is, and read by the rewrite once ready.

**Why.** Measured on a laptop (10 cores, NVMe, the file in the page cache) over 20 M synthetic rows of mixed shapes
(objects of four keys with a nested array, arrays of strings, raw numbers and strings, nested arrays, NULLs), the
Trevor.io shape `SELECT e.id … ORDER BY e.j IS NULL, e.j DESC LIMIT 100` through the listener:

| | C | libc (en_US.utf8) |
|---|---|---|
| by the key's function, per row | 19.2–26.1 s wall, 20–27 s CPU | 83–126 s wall, 90–132 s CPU |
| filling the stored key (the keeper's chunks) | 20.8 s | 93.1 s |
| from the stored key | 0.13–0.31 s wall, ~1 s CPU | 0.13–0.14 s wall, ~1.2 s CPU |
| `GROUP BY j` from the stored key | 0.40–0.68 s | 0.62–1.21 s |

A sort by the function is a call per row, and a call per row holds the executor worker for the whole statement
("The executor worker"); a fill costs what one or four such sorts cost, and every later one is free. A key is its
collation's (a string's key is ICU's or the measured libc order's), so it is stored under the collation's id and
dropped when the source's collation, or its glibc's measured order, changes — and with the key's encoding
(`KEY_VERSION`) and the DuckDB whose ICU made its strings' keys (`DUCKDB_VERSION`) in the id, an upgrade that changes
either stores it again rather than reading another release's bytes. The fill model (`FILL_US_PER_ROW`, made for
paths) prices a key's fill at 13 µs a row where it measured 1.0 (C) to 4.7 (libc): a large table's key waits longer
for its evidence than it must, the safe side, until the rate of a key's fill of that column is measured (a path's
fill is another function's, and its rate is never read for a key's).

**Equality under libc is the C key.** The `GROUP BY j` row above is C's and ICU's: under a libc collation an
equality (GROUP BY, DISTINCT, =, PARTITION BY) reads the C key (stored as a column of its own since 2026-10-29,
below), because the order's stored key is the libc order's, which refuses a string holding a character the measured
order does not cover where equality needs no order at all (the review found the first form keying equality by the
collation, and refusing).

**A mark written after the count (the review, 2026-10-28).** The stream and the poll write a libc-uncovered document
(an NFD `café`, e + U+0301) at any time, and its key is the mark; the plans read the key alone until the detector
counts the marks (a minute), so the mark sorted first as a key. Rather than every write path counting its marks before
it commits, the exact read raises at a mark from the column alone (one comparison a row, no document read): the
statement is refused by the gap's name, as the statement's own key refuses it, until the reads turn to the CASE.

**What it does not cover.** A statement that lists a copy's columns without naming them (`SELECT * … ORDER BY j`)
reads no stored column at all (`hideKept`), so its sort is the function's: 23.2 s (C) and 84.3 s (libc) on the same
rows.

#### Under libc, the C key stored for equality (2026-10-29)

**Decision.** Under a libc collation the C key is a second stored read beside the order's (`EQUAL_STEPS`,
src/duck/kept-route.ts), stored as `equal:` and the C order's id (`equalId`: `KEY_VERSION` and `DUCKDB_VERSION`, never
the libc order, which the C key does not read). GROUP BY, DISTINCT, count(DISTINCT), PARTITION BY, =, IN and a join on
`=` record it (`equalKey`), and it is weighed, filled, swept, marked, dropped and read exactly as the order's key. It
marks no libc-uncovered string (the C key covers every string), so its mark is a Mason bug, never the gap. Under C and
ICU the order's key equates, so an equality read is the order's (`own`) and a C key is dropped at `orderBy`: one column
serves both there, never two.

**Why.** Measured on a laptop (10 cores, NVMe, the file in the page cache, the machine shared with other work: load
average 9–18, so the wall times are high and the CPU times the steadier figure) over 20 M synthetic rows of four shapes
(objects of three keys with an array, arrays of four members, numbers, strings; 500 values each, 2,000 distinct, and a
sixth NULL), under en_US.utf8 (the libc container), through the rewrite's plan and the keeper:

| | by the C key's function, per row | from the stored C key |
|---|---|---|
| `SELECT j, count(*), min(id) … GROUP BY j ORDER BY 3 LIMIT 10` | 34–77 s wall, 32–45 s CPU | 0.15–0.23 s wall, ~1.1 s CPU |
| `SELECT DISTINCT j` | 26–53 s wall, 27–39 s CPU | 0.14–0.19 s wall, ~1.0 s CPU |
| `SELECT count(DISTINCT j)` | 21–22 s wall, 23–24 s CPU | 0.09–0.11 s wall, ~0.6 s CPU |

(Two runs each, of two processes; the very first computed GROUP BY after the build took 188 s wall for the same 45 s
of CPU, the machine's other work, and is left out.) The fill (the keeper's chunks of 50,000 rows) took 29 s, 1.4 µs a
row: about one computed GROUP BY, once. Each answer from the stored key equalled the computed one.

A source whose collation turns from libc to C drops the C key at `orderBy` and fills the order's key, whose bytes are
the same C key's: one fill wasted, once, at a change that is rare; accepted rather than a rename of the column.

**Rolling back past it (the review, 2026-10-29).** The release before this one does not know a `equal:…` row, and
`mason destroy` (then a copy again under that release) is the only way back to it: its `mason status` and `mason wait`
throw parsing the row's steps as a JSON path (`pathText`), even once `MASON_STORE_JSON_PATHS=off` has marked the row
dropped, and its review stores the request log's `equal` reads as a path whose every write raises. So, as the class
fix, a kind a Mason does not know is inert from this release on (`knownSteps`, src/duck/kept-route.ts): its request
log reads are not counted (`readOfKey`), its ledger row is dropped at the start with its column (`open`), and
`mason status` says it raw (`pathText`) — a later release's new kind is never fatal to this one.

### What DuckDB is sent: the form it computes fastest, where that is Postgres's answer

Three shapes BI tools send on every chart and preview were each the slow path of DuckDB's, and two of them were also
not Postgres's answer. Each is now written in the form DuckDB computes natively, held to Postgres by the oracle (the
new statements in `oracle/type-matrix.ts`, in five session zones) and by `tests/duck-wire.test.ts`. A fourth, a
count of distinct keys, came later (below).

#### date_trunc of a timestamptz

**Decision.** `date_trunc(part, timestamptz)` in the session's zone, and `date_trunc(part, timestamptz, zone)`, are the
instant's own arithmetic where that is Postgres's `timestamptz_trunc_internal` (`truncInstant`, `src/duck/rewrite.ts`):
the instant's microseconds (`epoch_us`) floored and made an instant again (`make_timestamptz`), never ICU's calendar.
Postgres truncates the wall clock in the zone and, from a day up, reads the truncated wall clock back in it (`redotz`);
below a day it keeps the instant's own offset. So: milliseconds and seconds floored in every zone (offsets are whole
seconds); minutes and hours floored in UTC, elsewhere the instant less the wall clock's remainder (one zone conversion);
day and week (Monday's) floored in UTC, month and up the naive calendar of the UTC wall clock (`make_timestamp`); a day
and up in another zone stays DuckDB's own `date_trunc` in the session's zone (the three-argument form's wall clock
there, read back), whose zone lookup no form here makes cheaper. ±infinity is itself, NULL NULL. The session's zone is
the one the statement EXECUTES in, read by `current_setting('TimeZone')` under a CASE on UTC's names (`UTC_NAMES`,
`src/lib/timezone.ts`), never the zone it was planned in: a prepared statement is planned at its Parse and run after any
later `SET TimeZone`, so a plan that baked in the Parse's zone truncated by UTC's days in Berlin. DuckDB folds the
CASE to one branch when it plans what it runs (the histogram's times below are unchanged by it). The three-argument
form is strict and reads its zone first: a zone that is not a constant name (a row's, a NULL) is read by `__mason_zone`
under `CASE WHEN zone IS NULL THEN NULL`, whatever the part, since a second or less never names the zone in its
arithmetic (a review finding: a NULL zone answered the instant, a row's unknown zone no error).

**Why.** On the test server a BI tool's monthly histogram (`DATE_TRUNC('month', t.ts) … GROUP BY 1 ORDER BY 1
DESC LIMIT 100`) over 197 M rows took 7.9 s, every core busy and the disk idle: the Projection holding `date_trunc` took
41.8 s of thread time against the scan's 13.1 (~150 ns a row a thread), and 799 statements of its request log carried a
DATE_TRUNC (median 2.5 s). DuckDB's `date_trunc` of a TIMESTAMPTZ is the ICU extension's calendar for every row, in UTC
too. And it was not Postgres's: below a day ICU re-reads the truncated wall clock, so 02:30 CEST on 2026-10-25 (the first
of the repeated hour) was truncated to 02:00 **+01**, an hour after the instant, where Postgres answers 02:00 +02 (New
York's 2026-11-01 alike); the three-argument form's centuries began in a year 0 (2000-01-01 for 2001-01-01). The oracle's
new statements met both on main (9 of them, in each of the three phases) and none now.

Measured on a laptop, DuckDB alone, 20 M timestamptz rows over two years, one thread, `sum(epoch_us(<form>))` (best of
five, ns a row; the bare column ~1.4):

| form | hour | day | week | month | year |
|---|---|---|---|---|---|
| (a) `date_trunc(p, ts)`, TimeZone UTC (ICU) | 42 | 43 | 64 | 46 | 48 |
| (b) `date_trunc(p, ts::TIMESTAMP)::TIMESTAMPTZ` (UTC only) | 85 | 87 | — | 93 | — |
| (c) `timezone(z, date_trunc(p, timezone(z, ts)))`, UTC | 72 | 73 | 97 | 79 | 80 |
| (d) `time_bucket(INTERVAL '1 p', ts)` | 22 | 244 | — | 976 | — |
| **the instant's arithmetic, UTC** (with the infinity CASE) | **8.0** | **8.5** | **8.2** | **12.6** | **10.7** |
| (a) in Europe/Berlin | 67 | 78 | 77 | 74 | 77 |
| (c) in Europe/Berlin | 99 | 99 | 101 | 103 | 112 |
| **the offset kept, Europe/Berlin** (one `timezone(z, ts)`) | **56** | — | — | — | — |

A cast between TIMESTAMP and TIMESTAMPTZ is itself ICU's (~40 ns: `timezone(z, ts)` costs that in UTC too), which is why
(b) and (c) are slower than (a); `time_bucket` with a zone argument was slower still (272–414 ns). Through Mason (the
listener and a client, the laptop's 10 cores, the histogram above over 50 M rows of a 3.8 GiB copy, best of three, ms):

| part | UTC, main | UTC, now | Europe/Berlin, main | Europe/Berlin, now |
|---|---|---|---|---|
| month | 528 | 156 | 743 | 659 (DuckDB's own) |
| day | 455 | 104 | 686 | 630 (DuckDB's own) |
| hour | 439 | 94 | 672 | 500 (the offset kept) |
| week | 513 | 92 | 762 | 686 (DuckDB's own) |
| year | 475 | 108 | 666 | 615 (DuckDB's own) |

The laptop's ICU call is ~45 ns where the test server's was ~150, so the test server's 7.9 s histogram should fall about
as far; not measured there yet.

#### A LEFT lateral of a list

**Decision.** `FROM base LEFT JOIN <the rows of a list> ON TRUE` — `json_each`, `jsonb_each`, their `_text`,
`json(b)_array_elements(_text)`, `json(b)_object_keys`, and `unnest` of an array (a column, or any expression computed
once: "An unnest of an expression, an argument of two columns" below) — WHERE ITS ROWS' ORDER DECIDES
THE ANSWER is an INNER lateral over a list that is never empty: the rows, or one NULL where there are none
(`leftLateral`; the functions' `orNull` argument, `src/duck/functions.ts`). The join must be LEFT, ON a literal TRUE, one
such function on its right, no ORDINALITY; and it must be bounded (`markBounds`, `limitBounds`):
- a LIMIT or an OFFSET keeps the first of its rows: the SELECT that holds the join has one, or a SELECT reading it as a
  derived table, a CTE or an arm of its UNION ALL does, with no aggregate, GROUP BY, DISTINCT, window or other set
  operation between. Under an ORDER BY only a LIMIT of its own bounds (an OFFSET alone does not; WITH TIES never, Mason
  ranks every row for it), and only when its first key, the nulls idiom folded, is a column of a table sorted bare — not
  a text under a collation, a citext, a char(n) or a jsonb, each sorted by an expression no top N filter reaches the
  scan by. An OFFSET alone with no ORDER BY is bounded for the answer's sake (Postgres's rows after it) and streams
  every row it does not skip; a CTE read twice or MATERIALIZED is computed whole, a call a row;
- or an aggregate that reads its rows in order (`string_agg`, `array_agg`, `json_agg`, `json_object_agg` …) has no
  ORDER BY of its own, or a window function that reads its frame in order (`row_number`, `lag`, `first_value` …) has a
  window with no ORDER BY: Postgres hands each base row's members to it in their order.

Everywhere else — a count, a GROUP BY, a DISTINCT, a window, a whole result, a sort by the lateral's own column —
DuckDB's own plan stays, as do an INNER lateral, a condition and another function. The bound is decided in a pre-pass
over the whole statement before the walk: libpg-query writes a SELECT's keys in its struct's order (its FROM before its
WITH, a UNION's arms last), so the walk meets a CTE before the SELECT that reads it. (2026-10-29; until then every such
join was rewritten, whatever stood above it.) A copied column's keys call no function, so they are rewritten
everywhere ("A copied column's keys", 2026-11-14).

**Why.** On the test server a BI tool's "expand the JSON" preview (`SELECT q.*, d.key, d.value FROM (SELECT …) q LEFT
JOIN json_each(CASE … END) d ON TRUE LIMIT 100 OFFSET 0`) over 22 M rows took 37.9 s, its `count(*)` cut off at 16 s.
DuckDB plans a LEFT lateral as a delimiter join — the whole base grouped by the function's argument (a Hash Group By of
22 M rows), the function called for each, a hash join back — under a LIMIT that applies after all of it; an INNER lateral
of an unnested list is its UNNEST operator, streaming, in the base's order, the members in theirs. The delimiter join
also handed its rows back in an order of its own, so the LIMIT kept OTHER rows than Postgres, which walks the base and
each row's members in order: the oracle's new limited statements differed on main (11 of them: `"key": "nested" where Postgres has
"event"`) and agree now. A `LIMIT n + m` pushed into the base instead would have kept the
delimiter join over those rows and its order, so still not Postgres's rows. A row the LIMIT leaves out is still read in
its chunk (2,048 rows): a document there Postgres would never reach and the function refuses raises here, as it did.

DuckDB 2.0's own `json_each` / `json_tree` (table functions) keep a document's key order and a key held twice, but are no
stand-in yet: a value is DuckDB's re-serialisation (`1.50` is `1.5`, `[1, 2]` is `[1,2]`, where Postgres's json keeps
the text and jsonb prints its own), an array is read as members by index (Postgres refuses it), and jsonb's key order
(by length, then bytes) is not theirs. Standing in would take the native read for keys and string, boolean and null
values (as `->>` is), the function for the rest, a per-row order for jsonb and Postgres's refusal of a non-object: a
second change, held by the oracle on every shape in the registry. And it is not what is slow: DuckDB's own `json_each`
in a LEFT lateral is the same delimiter join (10.9 s for the 100-row preview below), and its INNER count took 17.7 s
against Mason's 16.9.

Measured through Mason on the laptop (10 cores), 5 M rows of ~150-byte JSON documents (a NULL every 13th, an array
every 17th), best of three:

| statement | main | now |
|---|---|---|
| the preview, `LEFT JOIN json_each(CASE …) d ON TRUE LIMIT 100 OFFSET 0` | 16.6 s | 84 ms |
| the same, `LIMIT 100 OFFSET 1000` | 17.0 s | 71 ms |
| the same `ORDER BY d.key, q.id LIMIT 100` (every row's members sorted) | 18.0 s | 16.7 s |
| its `count(*)` (every row's members counted) | 17.9 s | 16.9 s |
| an INNER lateral, `LIMIT 100` (already DuckDB's UNNEST) | 62 ms | 71–112 ms |

What reads every row still calls the two functions for every document (~3.4 µs a row), and stays slow: that is the
executor worker's cost ("The executor worker"), and the stored JSON paths' remedy does not reach a document's members.

**Why only under a LIMIT (2026-10-29).** The measurement above had nearly every document distinct, where the delimiter
join saves nothing: it calls the function once per DISTINCT argument, the UNNEST once per row. On the test server the
same preview's row count — `SELECT count(*) FROM (SELECT … FROM base LEFT JOIN LATERAL json_each(base.doc) d ON TRUE)
sub`, a 22 M-row table whose json column holds a few thousand distinct documents — went from 79 s to over 200 s
(cut off) with the rewrite: `Ungrouped Aggregate > Projection > Unnest > Table Scan (22,405,332 rows)`, two JavaScript
calls per base row. The streaming plan wins only where a LIMIT stops it early, which is also the only place its order
(Postgres's) changes an answer; under an aggregate, a GROUP BY, a DISTINCT or a window every row is read either way,
and each hands back an order of its own. An ORDER BY … LIMIT reads every row too unless its first key is a column of
a table: DuckDB's top N then pushes its bound into that table's scan as a filter, and the rows reaching the UNNEST are
few — measured below, the streamed plan's worst case there is seconds where the delimiter join's is a hundred.
Bounding too much costs time, never an answer (the streamed lateral is Postgres's rows in Postgres's order);
bounding too little keeps the delimiter join under a LIMIT, whose rows are not Postgres's, so a LIMIT passes down
through a derived table, a CTE and a UNION ALL's arms. The same holds where no LIMIT does: an aggregate or a window
that reads its rows in order with no ORDER BY of its own (`string_agg(d.key, ',')`, `row_number() OVER ()`) took the
delimiter join's order on the first version of this change, and differed from Postgres in the oracle, so it is
bounded too.

Measured through Mason's listener on the laptop (10 cores), two 20 M-row tables, a `json` column of five-key objects:
one with 2,000 distinct documents, one with every document distinct; `json_each(q.doc)` in a `LEFT JOIN LATERAL … ON
TRUE`; each statement once (the fast ones best of three), *streamed* the rewrite everywhere (main), *joined* DuckDB's
delimiter join everywhere (before PR #13), *now* the gate:

| statement | 2,000 docs: streamed | joined | now | all distinct: streamed | joined | now |
|---|---|---|---|---|---|---|
| `count(*)` over the lateral | 62.5 s | 2.2 s | 2.7 s | 88.0 s | 117.6 s | 123.4 s |
| `GROUP BY d.key` | 137.0 s | 0.26 s | 0.58 s | 85.4 s | 92.9 s | 75.5 s |
| `ORDER BY d.key, q.id LIMIT 100` (the lateral's column) | 62.9 s | 0.85 s | 0.73 s | 76.2 s | 89.9 s | 79.1 s |
| the preview, `LIMIT 100` | 0.06 s | 1.68 s | 0.10 s | 0.06 s | 164.6 s | 0.52 s |
| the preview in a derived table, `LIMIT 100` outside | 0.08 s | 1.24 s | 0.12 s | 0.12 s | 93.0 s | 0.18 s |
| `ORDER BY q.id DESC LIMIT 100` (in heap order) | 0.18 s | 0.66 s | 0.29 s | 0.11 s | 105.8 s | 0.34 s |
| the same over a derived table `(SELECT t.id, t.doc FROM …) q` | 0.19 s | 0.41 s | 0.37 s | 0.21 s | 85.4 s | 0.23 s |
| `ORDER BY q.v DESC LIMIT 100` (a column of 1,000 values in every row group) | 3.6 s | 0.51 s | 6.3 s | 4.7 s | 91.9 s | 5.6 s |

The gate takes the faster plan in every row but two: a count (or any full read) over nearly distinct documents, where
the streamed plan is about a third faster (88 s against 118–123 s) — against 28 times slower over few distinct ones —
and an ORDER BY a table's column whose zone maps prune nothing, over few distinct documents (3.6–6.3 s streamed, 0.5 s
joined) — against 92 s joined over distinct ones. Which way a table's documents lean is not known when the statement is
planned, so each side takes the plan whose worst case is the smaller loss: a full read joined is at most about 1.4
times the streamed one and up to 500 times faster; a page sorted by a table's column streamed is seconds at worst,
where joined it is minutes. (The repeated rows vary run to run by
about 2×; a `now` column against its `streamed` or `joined` twin is the same plan.)

**A row count on the wire (2026-10-29).** A row limit set on the wire — the extended protocol's Execute with a row
count, as a JDBC driver's `setMaxRows` or fetch size, DBeaver or a native question sends it — with no LIMIT in the SQL
is a bound the plan made at Parse cannot see: until then such a statement kept the delimiter join, every row computed
before the first was sent and the first rows DuckDB's order (`row-limit-on-the-wire`, registered by PR #19). Now the
rewrite says, on the plan, where a LEFT lateral of a list was left DuckDB's join that such a bound would stream
(`PlannedSql.unboundedLateral`: the bounds computed twice in the pre-pass, the second time with the outermost SELECT
bounded as a SELECT read by a LIMIT is — `markBounds(root, wire)`, the same `limitBounds`), and the listener's first
Execute with a row count of a portal over such a plan plans the statement again with the bound asserted
(`Session.boundOnWire`, `planDuck`'s `wireBound`), under the search_path and TimeZone of its Parse. That plan is kept
on the prepared statement and in the plans by text (its key holds the bound), so a repeated Execute plans nothing. A
portal's result is begun once, by its first Execute, from whichever plan that Execute picked; an Execute after a
PortalSuspended reads on from the same result, never runs it again, and an Execute with no row count streams the rest.

What is not planned again: a statement whose SQL bounds the lateral already (a LIMIT, an OFFSET, an order-sensitive
aggregate), and one where every row is read whatever the client reads — an aggregate, a GROUP BY, a DISTINCT, a window,
a set operation other than UNION ALL — and an ORDER BY: a row count on the wire is no LIMIT DuckDB sees, so no top N
pushes it into the scan and DuckDB sorts every row first whichever plan it is given (where the delimiter join is the
cheaper). A plan made again over a schema moved since the Parse whose parameters or result columns are not the Parse's
is not run (the Parse's is: the client was told that result; the log says so), and so is one Postgres or the rewrite
refuses (the Parse answered; a row count must not fail it). A plan is made over the catalog of the schema it is kept
under wherever it is made — the catalog is replaced in `Server.duckPlan`, not only at a statement's classify: a
re-plan at an Execute that was the first statement after the copied tables moved analysed against the old catalog and
was kept under the new schema, for every session to read (a review finding). Planning again is the statement's own
time: a CancelRequest or the statement_timeout landing meanwhile is answered 57014 as for any statement (until the
review it was lost there: the controller was not yet the session's `running`). EXPLAIN explains the statement's own plan, the one an
Execute with no row count runs. (`tests/duck-wire.test.ts` "an Execute's row count over a LEFT lateral"; the oracle has
no portal shape: it sends every statement whole, so a row count on the wire is held there alone.)

The cost, not measured: a client that reads a WHOLE result through repeated Executes with a row count (JDBC's fetch
size with autocommit off, a node cursor, an export) now takes the streamed plan, which calls the function once per row
where the delimiter join calls it once per distinct document — the trade the measurements above make against a full
read (2.2 s joined against 62.5 s streamed for a count over 20 M rows of 2,000 documents). The row count says the
client may stop early, never that it will; a page's first rows being Postgres's, and sent as soon as they are read, is
what the bound buys, as a LIMIT's does. Measure a fetch-size export over few distinct documents before tuning this.

What DuckDB does on its own: it plans the streamed `CROSS JOIN LATERAL (SELECT unnest(…))` as a delimiter join again
when a filter sits above it that it does not push down to the base — a WHERE on the lateral's own column, one holding a
bound parameter in a SELECT around the join, one in a SELECT that reads the join through a CTE — and the LIMIT then
keeps its rows, not Postgres's (`limit-lateral-filter`, a decided difference, each form held by the oracle; a filter on
the base in the join's own SELECT, or a literal one through a derived table, stays the UNNEST). And a window function
over PARTITION BY with no ORDER BY numbers a partition's rows in DuckDB's partitioning's order, streamed or not
(`window-partition-order`). Main sent the same SQL for each of these.

**An unnest of an expression, an argument of two columns (2026-10-29).** Until then only an unnest of an array COLUMN
was streamed: its never-empty form names the list twice (`CASE WHEN len(l) > 0 THEN l ELSE [NULL] END`), which costs a
column nothing, and an expression there was left DuckDB's delimiter join — under a LIMIT or a row count on the wire,
rows in an order of its own and no registry entry: `SELECT o.id, x FROM orders o LEFT JOIN LATERAL unnest(ARRAY[o.id,
o.id*10]) x ON true LIMIT 1` answered `(1,10)` where Postgres answers `(1,1)` (a review of PR #27, on a real listener;
on main, sixteen of the oracle's new statements differ, measured by fails-without: fourteen unregistered, two of
them json rows, and two that stay registered below). Now an unnest of any expression streams, the expression
computed ONCE: by a step of its own before the lateral, `CROSS JOIN LATERAL (SELECT e AS __mason_arg<n>) AS __mason_arg<n>`, which
DuckDB plans as a projection under the same UNNEST, the CASE naming the step's column twice at no cost but the
expression's; or, where the step is no form (below), inside the lateral as the one element of a list whose lambda names
it twice, `list_transform(list_value(e), l -> CASE … l … END)[1]`, a copy of the list a row more. Named twice, Mason's
string_to_array (a JavaScript function) would be handed every row twice — the plan fixture holds it at the million
rows once, in both forms.

Making it stream showed what decides DuckDB 2.0's plan of the streamed lateral: the columns of the row its list reads.
One column, or any array column among them, is its UNNEST; two or more and no array is its delimiter join again, in
every spelling — so a json function's argument of two columns (`jsonb_each(CASE WHEN q.id > 0 AND jsonb_typeof(q.jb) =
'object' THEN q.jb END)`) had kept DuckDB's order on main too, unregistered. Such an argument, of any of the list
functions, is computed by the same step now, the lateral reading its one column. The step is no form for every
argument: DuckDB plans it as a delimiter join once it reads an array column (`array_append(tags, …)`, `tags[2:]`, even
`[len(tags)]`), where the lateral without it streams; a `*` of the SELECT that holds the join, or a join's own name,
reads its column; and an argument holding a subquery is a delimiter join in every form (a correlated `FROM (SELECT e AS
l)`, a CTE and VALUES too). The last two are registered (`limit-lateral-argument`). Which forms DuckDB 2.0 streams, by what the list reads (EXPLAIN
over 10,000 rows):

| the argument reads | the lateral as it is | a step of its own before it |
|---|---|---|
| one column (`[a, a * 10]`, `[s, upper(s)]`, a json column's path) | streamed | streamed |
| two or more columns (`[a, b]`, a json path and a column, a struct's field and a column) | delimiter join | streamed |
| an array column, alone or with others (`list_append(l1, a)`, `[len(l1), len(l2)]`) | streamed | delimiter join |
| a subquery (`ARRAY(SELECT …)`, a scalar subquery) | delimiter join | delimiter join |

Measured on the laptop (10 cores), DuckDB alone over 1 M rows (a NULL list every 7th, an empty one every 7th, else 3
integers), every row streamed (an OFFSET past the end), best of three:

| list | bare (INNER, no padding) | the CASE, named twice | `list_transform`, named once | a step of its own |
|---|---|---|---|---|
| the column `t.arr` (main's form: the CASE) | 7 ms | 9 ms | 25 ms | 85 ms, a delimiter join |
| `string_to_array(t.s, ',')`, the same lists | 32 ms | 59 ms | 55 ms | 37 ms |
| `ARRAY[t.id, t.id * 10]` | 7 ms | 12 ms | 19 ms | 8 ms |
| `list_reverse(t.arr)` | 16 ms | 28 ms | 33 ms | 77 ms, a delimiter join |

So the step costs nothing but the expression where DuckDB streams it (37 ms against string_to_array's own 32, 8 against
7), the list_transform a copy of the list a row over the bare expression (12–23 ms a million rows here, more for longer
lists: 24 elements cost 88 ms), and the CASE named twice the expression's own time again; a column keeps the CASE.

The review of PR #28 found three things the first round missed. An argument reading an enum beside another column got
no step (the count of columns refused every user type but citext, where only a user type's ARRAY is a list to DuckDB):
a scalar enum, a domain, citext is now a column like any other. An argument that raises in a row the LIMIT leaves out
(`(CASE WHEN id = 10 THEN 'x' END)::int`, jsonb_each of an array document) raises in Mason: DuckDB computes the
argument a vector of rows at a time, where Postgres stops at the LIMIT — registered under `limit-errors`, as the
select list's case was. And ARRAY(SELECT …), which the oracle's statements had verified as a whole, answers as
Postgres's only for a scalar element: a numeric is DuckDB's double where Postgres's numeric[] is exact; an array
element is a list of lists where Postgres accumulates a multi-dimensional array (and raises 2202E on an empty element,
22004 on a NULL one); a row is a struct where Postgres's is a record[]; and `x = ANY (ARRAY(SELECT …))` was DuckDB's
binder error (42804). Each is refused by name (`array-subquery-element`), decided by the element's type in the
analysis (an array's subscript, which has no offset of its own, by the array's), and a type the analysis does not say
is refused too.

#### A copied column's keys (issue 461, 2026-11-14)

**Decision.** `json(b)_object_keys` of a table's column of the function's own type is DuckDB's own `json_keys`, read
once a row (`objectKeys`, `keysNative`). Every jsonb a table holds is Postgres's canonical text, so its keys are already
in jsonb's order (length first, then bytes), each held once. A json column is its text, and Postgres reads its keys in
that order, a key held twice included, as `json_keys` does. The function stays for the rows it must answer: a non-object
(Postgres's 22023), and a json document whose text holds a `\u` escape (Postgres refuses `\u0000` and a lone surrogate,
where DuckDB reads them). A cast, a `->` and a jsonb the statement computes stay the function's. Such a LEFT lateral is
the never-empty INNER one bounded or not (`leftLateral`), since a row costs no call.

**A generated table stores its jsonb as Postgres does (the owner's decision, 2026-11-14).** A generated table's build
held the engine's text of what its SELECT computed: `jsonb_build_object('bb', 1, 'a', id, 'bb', 2, 'c', 3)` kept both
`bb`s in the order written, where Postgres's jsonb is `{"a": 1, "c": 3, "bb": 2}`. Read natively, its keys were
`bb, a, bb, c`, and main had read its `->` and `@>` by the first `bb` since issue 130. Three rounds decided per relation
whether its jsonb was canonical: by any relation, then by the run's live list of what each table is, then by the build
of the catalog. Each was open in a window: a removal took a table off the list before the catalog dropped it, an entry
added under a generated table's name called it synced before the catalog was rebuilt, a rebuild during a plan reused
relids, and a prepared statement kept a plan made before its table became generated. So the decision was removed:
the build writes every jsonb it stores as jsonb_out writes it (src/duck/generated.ts `canonicalJsonb`, through
src/duck/jsonb.ts `jsonbText` once a row), and every table's jsonb is canonical. A column that is a table's jsonb read
as it is (src/duck/pgtree.ts `tableColumnThrough`) is that text already and is kept. A table an earlier Mason built is
rewritten in place when the store opens, before the catalog serves it (`jsonb_layout` on its ledger row).

Over 1 M documents of about 340 bytes, on a 4-core machine at load 7 to 14, the canonical write took 27–42 s where a
build that does not canonicalise took 0.7–2.8 s, and the rewrite in place of an old build took 29–45 s. A generated
table that passes a jsonb column through pays nothing. A faster reader (V8's JSON.parse, each number a double would not
keep handed over as a marked string) was tried and removed on the owner's word: it turned a text that is no JSON into
a document in three ways (a number in a key's place; an invalid value a later duplicate key replaced; a string a stray
backslash left open). `jsonbText` is the exact parser, and `tests/duck-jsonb-text.test.ts` holds those inputs refused.

**Why.** On 2026-11-12, Metabase's `SELECT jsonb_object_keys(payload) AS key, count(*) … GROUP BY 1 ORDER BY 2 DESC, 1`
over 3 M rows took 172–264 s against Postgres's 4.4–8.4 s, and timed out above about 5 M rows. The profile here: the
keys alone (`SELECT count(*) FROM (SELECT jsonb_object_keys(payload) …) s`) took 56–62 s over 1 M rows of ~340-byte
documents, the grouped form 58–68 s. So the time was the function, 56–62 µs a row, a hop to the executor worker a
vector (it also built every member's value text, which nothing read). The libc key in the ORDER BY was not the cost:
DuckDB computes it over the grouped output, 27 keys, and the plan fixture holds that. The LEFT lateral was DuckDB's
delimiter join, a hash group of every document: 63–71 s and 4.4 GiB over 1 M rows.

The keys are read once through a lambda (`bound`): a `json_type` beside `json_keys` parsed each document twice, about
twice the time in DuckDB alone (1 M documents, under load: 1.1–1.8 s against 0.6–1.0 s).

Measured through Mason against Postgres 16 (en_US.UTF-8, libc), on a shared 4-core machine, over a synthetic table
of ~340-byte jsonb documents, an 8 GB engine limit. Each statement was run twice, Postgres and Mason alternately under
the same load, so the ratio to Postgres is the number to read (Mason's time over Postgres's, the range of the runs):

| statement | 1 M rows, main | 1 M rows, now | 3 M rows, main | 3 M rows, now |
|---|---|---|---|---|
| the keys alone, counted | ×58–109 | ×0.62–0.92 | ×46–58 (197–212 s) | ×0.78–0.82 (3.0–3.4 s) |
| grouped, `ORDER BY 2 DESC, 1` (Metabase's) | ×43–46 | ×0.68–0.82 | ×48–50 (188–228 s) | ×0.64–0.95 (3.1–4.6 s) |
| `SELECT DISTINCT` | ×36–43 | ×0.83–0.84 | ×36–69 (194–200 s) | ×0.74–0.79 (3.0–3.6 s) |
| a LEFT lateral, grouped | ×40–68 | ×0.53–0.75 | ×16–19 (69–72 s) | ×0.67–0.77 (2.6–2.7 s) |

Mason's peak RSS was 0.75–1.3 GiB on main (4.4 GiB for the LEFT lateral at 1 M rows, 5.1 GiB at 3 M), and 0.7–1.6 GiB
now. A small `count(*)` in another session took 0.004–0.017 s alone; beside main's statements it took up to 4–8 s, and
beside these up to 0.34 s.

#### Nulls placed by a key of their own

**Decision.** A pair of consecutive sort keys `<e> IS [NOT] NULL` then the same `<e>` (the same tree: parentheses are no
node of it) is ONE key on `<e>` with the second key's direction and the nulls where the first put them: `IS NULL ASC`
and `IS NOT NULL DESC` last, `IS NULL DESC` and `IS NOT NULL ASC` first (`nullsKeyFolded`, a canonicalisation of
equivalent order keys). Every other key stays in place; never under a DISTINCT ON, and never a window's ORDER BY.
The two keys must also be READ alike (`bareKeyIsInput`): Postgres reads a bare ORDER BY key by the SQL92 rule
(findTargetlistEntrySQL92), an integer as an output position and a one-part name as an output column's name, where the
same tree inside `IS NULL` is the constant or the input column. So `ORDER BY 2 IS NULL, 2` is never folded, nor `SELECT
coalesce(x, 0) AS x … ORDER BY x IS NULL, x` (sorted by the input's test, then the output's value: a review finding);
`SELECT x … ORDER BY x IS NULL, x` and `SELECT * …` are. An output column's name is Postgres's FigureColname, which
names a CASE by its ELSE where that name is strong (`CASE … ELSE x END` is `x`, Mason once named it `case`).

**Why.** It is how nulls-last is written in MySQL-compatible SQL, which has no NULLS LAST, so several tools emit it for
every sort of a nullable column: `ORDER BY (e.col) IS NULL ASC, e.col DESC`. With an expression as its first key,
DuckDB's top N cannot push its threshold (the current n-th value) into the scan, so it reads and heaps every row: on the
test server a 100-row page of a 197 M-row copy by a timestamp took 6.4 s, and by a nullable text id 91 s, until the tool
gave up. One plain key with its NULLS placed is pruned by the zone maps. Late materialisation (the top N over the key
and the row id, then the winners' columns) applies to both forms already: Mason sets `late_materialization_max_rows` to
10,000 (`INSTANCE_SETTINGS`; DuckDB's default is 50), so a page of 100 or 1,000 rows reads only the key column for the
sort and the page's rows for the rest; a page past 10,000 rows sorts every column, as before.

Measured on the laptop through Mason, a 40 M-row copy of 3.6 GiB (a nullable random text id, a nullable timestamp in
heap order, two ~330-byte JSON documents, 3 more columns) under a 1 GB memory limit, the file in the page cache, best
of three, ms; DuckDB's EXPLAIN ANALYZE of the statement sent:

| ORDER BY … LIMIT | main (the idiom as written) | now (one key) | row groups the key's scan read, main → now |
|---|---|---|---|
| `(w.ts) IS NULL ASC, w.ts DESC` LIMIT 100 | 61 | 5 | 326 → 8 of 326 |
| `(w.tid) IS NULL ASC, w.tid DESC` LIMIT 100 | 169 | 48 | 326 → 100 of 326 |
| the timestamp, LIMIT 1000 | 67 | 16 | 326 → 10 |
| the text id, LIMIT 1000 | 310 | 349 (noise: the folded key read every row group too) | 326 → 326 |

Without the LIMIT the plan is the same but for its sort key (`#7 ASC, tid DESC` against `tid DESC`). On a plain
DuckDB connection (late materialisation at its default 50) the text id's LIMIT 1000 took 2.8–3.0 s in either form: the
top N over every column. The test server's 91 s is that table read from its disk at ~125 MB/s: one key column (the late
fetch) and the row groups its threshold cannot skip are what remain, so a random text id gains what its zone maps
prune (a third here), a time column nearly everything; not measured there yet.

#### A count of distinct keys (2026-10-29)

**Decision.** `count(DISTINCT x)` is sent to DuckDB as `count(x)` (its FILTER kept) where no two of the rows it counts
can hold one value of x (`src/duck/distinct-key.ts`, applied in `funcCall`): x is a plain column that is, alone, its
table's PRIMARY KEY in the catalog Postgres — the source's primary key, the key the copy is written by (a table copied
by a sources file's `key:` declares none: a key Mason was told and only verified to hold a unique index's columns is
never trusted for this) — under the equality and collation the DISTINCT compares by (the key's btree family); and the
FROM repeats no row of x's table: it is that table, or a join tree whose every join on the way down to it joins ONE
base table (INNER, LEFT, RIGHT or FULL) on a conjunction holding an equality of the other table's PRIMARY KEY with a
bare column of x's side. Never a UNIQUE index that is not the primary key, in either role, though the catalog declares
those too (next paragraph). Each row of x's side then meets at most one row of the other, so it is in
at most one row of the join whatever the join's kind (one unmatched row is one row; a NULL-extended one counts no
value), and every other conjunct only filters. A comma join, a derived table, a CTE, a function (a LATERAL
`jsonb_each`), a join of joins on the other side, an OR at the condition's top, an expression on either side of the key
equality, a COLLATE other than the index's, an outer query's aggregate inside a subquery: the DISTINCT stays.
Postgres decides: every piece is read from the ANALYSED tree (each Var's range-table entry, the join's resolved
equality operator, the aggregate's DISTINCT operator) and from the catalog Postgres's own pg_index, asked only for a
statement holding a count(DISTINCT …), never matched by a column's name. An ORDER BY repeating the count in its own
SELECT is analysed as that target (no node of its own) and drops it with its twin, never with a twin in another SELECT.
Only count: `sum`, `avg`, `array_agg` and `string_agg` keep their DISTINCT (array_agg's also sorts).

**Why.** A BI tool's default "count of entities" measure is `count(DISTINCT t.id)` of the primary key. On a real
deployment a 197 M-row table LEFT JOINed to a 780-row dimension on the dimension's key and grouped by a dimension column
took 120 s: DuckDB 2.0 computes a count(DISTINCT) as an aggregate of its own over the groups and the value (a hash
group by of every id under the one that counts — two levels), which spilled 1.5 GB; the same statement with `count(t.id)`
took 9 s cold, about 2 s warm, with Postgres's answer identical. The plan fixture holds the shapes (two
`HASH_GROUP_BY`s for a count(DISTINCT), one for the count, none at all for an ungrouped count of a column with no NULL,
which DuckDB answers from its statistics while planning). Measured on a laptop (10 cores) on DuckDB 2.0 with Mason's
instance settings, the same file and data, one change per run: 20 M rows in heap order with a random uuid key, LEFT
JOIN a 780-row dimension on its key, GROUP BY the dimension's name, best of five:

| memory limit | `count(DISTINCT t.id)` | `count(t.id)` |
|---|---|---|
| 16 GiB (half the laptop, Mason's default) | 0.18 s | 0.05 s |
| 768 MiB (the real server's memory per row, scaled to 20 M rows) | 0.40 s | 0.06 s |

The gap widens as the distinct values outgrow the memory, which the server's 197 M uuids on a 15 GiB machine did by
far (the 1.5 GB spill); a laptop whose page cache holds the table never shows the server's 120 s.

**Why the primary key alone (the review of PR #25).** The first version trusted any single-column unique index the
catalog declares, and three things made that a wrong answer waiting to happen:
- the catalog's keys and indexes are the source's as of `mason start` and `mason add` / `remove` ONLY: `Sync.setTables`
  carries them into the catalog's schema, and nothing else calls it — the run's catalog read when a command or the page
  asks (`sourceCatalog`, src/cli/source-catalog.ts; a 10-second timer until issue 890) refreshes the commands' facts, not
  the sync's tables. A migration that replaces
  `UNIQUE (code)` with `UNIQUE (tenant_id, code)`, then two tenants inserting `'a'`, made `count(DISTINCT code)` count
  N+1 for N, and a join on `code` count a row twice. (Feeding the refreshed facts to `setTables` was left out: it would
  also hand the sync every column change of every table, which re-copies a table, and a change of its key mid-run —
  a change of what a run does, not of this rewrite.)
- an INVALID unique index (a `CREATE UNIQUE INDEX CONCURRENTLY` that failed leaves one, the duplicates that failed it
  still in the table) was read as unique by preflight and declared VALID in the empty catalog; preflight now reads only
  valid indexes (`TABLES_SQL`, which `key:`'s check reads too: an invalid index is no key Mason accepts either);
- a column the copy is NOT written by can hold one value twice for a moment no source snapshot shows: a large
  transaction applied in pieces (a stream batch over its piece size, a poll over its piece rows), or a row refetched as
  it is now. The copy's OWN key cannot: a write by key deletes before it inserts, a batch is folded per key, pieces are
  disjoint, and the swap checks as many distinct keys as rows.
The primary key closes the last two and the common form of the first (a unique constraint dropped or replaced). What it
costs: a unique column that is not the key (a product's sku beside its id, an email) keeps its DISTINCT; the measured
shape — a fact table's primary key counted over a dimension joined on ITS primary key — is unchanged.

**What it rests on, and the case left open.** The copy is the source's rows under the key it is written by (the swap's
check; the oracle holds every copy to its source), and the catalog's primary key is the source's as of the start or the
last `mason add` / `remove`. A source that DROPS its primary key mid-run is the case left open: the catalog still
declares it and the copy is still written by it, so two staged rows of one id would both be inserted and counted; under
logical replication that migration also breaks the source's own UPDATE and DELETE on the published table. The source
index's opclass and collation are not read either (`catalogDdl` declares the type's default), which for a scalar
column is the same equality.
**Where.** `src/duck/distinct-key.ts`, `src/duck/rewrite.ts` (`keyCounts`, `repeatedKeyCounts`), `src/duck/plan.ts`
(`distinctKeys`); `tests/duck-distinct-key.test.ts`, `tests/duck-plans.test.ts` (`KEY_COUNTS`), the oracle's
`count of distinct keys` BI shapes and the type matrix's `keyed`, `pairs` and `vkeys`; `tests/cli-sources.test.ts`
(an invalid index).

#### mode() of a text under a libc order (2026-11-15, issue 464)

**The measurement.** The shop of `tests/duck-plans.test.ts` (a million orders) on a local Postgres 16 whose database is
glibc's `en_US.utf8`. `SELECT o.tenant_id, mode() WITHIN GROUP (ORDER BY o.status) FROM orders o GROUP BY 1` took
2.2 s against Postgres's 0.36 s. The same over the 50,000 values of `notes` took 3.0 s against 1.9 s, and a status by
each of 20,000 customers 2.4 s against 0.5 s. Under C the three took 0.03 to 0.12 s. The engine's mode() with an ORDER BY
counts each (group, value) pair and keeps the least sort key of each, so it computed the ORDER BY's libc key for every
row: a JavaScript call a row, through the turn.

**The decision.** The key is a function of the value alone, so it is written as a scalar subquery of the value,
`(SELECT __mason_libc_key_or_null(x, collate))`. The engine plans a correlated subquery as a join of the distinct
values it reads: the key is computed once a distinct value and hashed back to the rows. The order still decides only a
tie among the most frequent values, and the value's bytes stay the second key, so the answer is the one the key a row
gave. After it, the three took 0.07, 0.38 and 0.23 s. The join has a cost of its own where the values are many: over
20 M rows of 500,000 values in the engine alone, with `md5` standing in for the key, the subquery took 4.9 s where a
native key a row took 2.9 s (a file, an 8 GiB limit; in memory under 2 GiB, 14.7 s against 9.2 s). The libc key is no
native key, though: a JavaScript call of about 2 µs a row is 40 s over those rows.

**The key refuses only where it decides (the review of PR 1089).** The first form keyed with `__mason_libc_key`, which
refuses a value holding a character the order does not cover (`libc-uncovered`, under a locale other than English).
The join keys every distinct value of the aggregate's whole input, read from a materialised CTE before the engine
applies a HAVING or an outer query's WHERE on the group. The key a row came after the engine had pushed that filter
down. So a value in a group the query drops refused the statement where main answered. Three ways were weighed:
- key only the groups that reach the output: the engine places the CTE, and does not push a filter into it;
- keep the key a row wherever the output is filtered on its group: the filters an outer query can push (a WHERE, a
  join, an IN, a LIMIT's top N, a view) are many, and each wrapper a BI tool adds would be slow again;
- key lazily: chosen. Such a value's key is NULL in the join (`__mason_libc_key_or_null`), and it sorts FIRST among
  values of equal count. So where it ties for the most frequent, mode() picks it. The value picked is keyed again, once
  a group, by `__mason_libc_checked`, which raises the same refusal, or answers the value. A group it never ties in
  answers, since its key decided nothing there. This refuses less than the key a row, which raised for any such value
  of a group it kept: over five groups of which three hold `€`, `HAVING g IN ('1', '4')` answers where main refused,
  since `€` is not among group 4's most frequent. A join to the grouped query, an IN and a top N over it are refused at
  main and at the head alike, where `€` leads a group the engine still aggregates.
A FILTER takes the same path: the join keys every value lazily, and a row the filter drops is never counted, so its
value is never picked.

**The CTE's memory.** The engine materialises the aggregate's input (its groups and the value) once for the join, and
holds it while the query runs. Measured over 20 M rows in a file, an 8 GiB limit, nothing spilled, with `md5` as the
key: the process's peak was 788 MiB for six statuses by three tenants, against 152 MiB with a key a row, and 2,685 MiB
for 500,000 notes, against 2,007 MiB. So about 32 bytes a row of the input, beside the aggregate's own hash table. Over
a limit the engine spills it to disk.

**What was tried first.** The engine's `histogram(x)` per group, with the key computed only for each group's tied
leaders: 0.02 s for six values, but 5.6 s for 50,000 values in a group, since the histogram's map grows with the values.

**What stays the key a row.** A type other than text and varchar (a char(n) orders without its padding, a citext by
its lower case, a name), an order by an operator (USING), a value calling a volatile function (read twice, it would be
two values), and a value that reads a subquery or a column of an outer query (the subquery would nest in another's
correlation).
**Where.** `src/duck/rewrite.ts` (`modeKeyedOnce`); `tests/duck-wire.test.ts` "issue 464: mode()",
`tests/duck-plans.test.ts` (`text under libc: mode()`), the oracle's `collation: mode()` and `issue 464: mode()`.

### A query cannot take the run down

**Decision.** Results stream (the next chunk read once the socket drained), an Execute's row limit pages, a cancel aborts
between chunks, DuckDB's limit is half the RAM with spilling (53200 fails the statement alone), and a statement's limit is
the shorter of `statement_timeout` and `MASON_STATEMENT_TIMEOUT` (5 min). **Why.** `SELECT *` of a 23.4 M-row table
through Postico ran V8 out of heap — the answer built whole three times before its first row — and every session died.

## The executor worker

**Decision.** DuckDB lives on a worker thread: the instance, every connection and the `__mason_*` functions, registered
from it so every call lands there. The main thread keeps the listener, catalog, plans, the sync's logic and the command
server, and never runs a function call. One instance per file in the process (`DuckStore.open` refuses a second).

**Why.** A JavaScript scalar function runs on the thread that REGISTERED it, one 2,048-row vector a call, ~4.5 µs a row
on the test server: a JSON read over 22 M rows took 98 s, and for 98 s every session, the stream, the copy, `/api/ping`
and a departed client's cancel waited — Node's threadsafe-function loop runs up to a thousand calls before anything else
(a parallel scan of 6 M rows held the main thread's timers 1.3 s at a time). A second instance of a file is NOT refused
in-process (DuckDB's lock is per process): one instance's 1,000 committed, checkpointed rows were gone after the other
checkpointed.

| measured | main thread | worker |
|---|---|---|
| `SELECT *` of 1 M rows (74 MB), four runs | 7.3, 5.5, 5.8, 5.0 s | 6.4, 5.3, 5.7, 5.8 s |
| `SELECT *` of 10 M rows (770 MB) | 63.0, 61.6, 65.2, 51.8 s | 57.8, 53.5, 53.1, 58.8 s |
| a login and `SELECT 1` during a 9 s calling statement | 4.6 s | 2 ms (`/api/ping` 3 ms) |
| a leaving client's statement released | not within 2 s | 20 ms |

**Cancellation**:

| decision | why, with the number |
|---|---|
| a cancel is a cell of a `SharedArrayBuffer` table the listener writes at once (`src/duck/cancel.ts`) | the worker is busy for seconds with calls; a message would wait behind them |
| whether a statement calls a function is its PLAN's (`PlannedSql.functions`), never its text's | `__mason_visible` matched a text test: a self-join ran 82 s past a 300 ms timeout and answered "ok"; after, 57014 at 319 ms |
| a cancel asked is answered 57014, however the statement ends | a scalar subquery's early calls let a cancelled statement finish "ok" |
| a statement's unfinished result is interrupted, read on off the worker's thread until DuckDB ended it, proved ended, and closed (`SessionRunner.cleanUp`; "The watch" says why, 2026-10-30) | under load the suite sat at 0 % CPU for good: the result's close (`Executor::CancelTasks`) waiting for a task waiting for the worker. Until issue 58 the guard was 50 ms with no call, which was no proof |
| nothing is closed under a pending call; a statement in flight at a stop gets 57P01 | a stop during a drain aborted the process (exit 134, `Napi::Error`) |
| a worker silent `SILENT_MS` (60 s) is given up on (57P02, the run exits for its supervisor); `close` settles in `CLOSE_GRACE_MS` (5 s) | a thread blocked in native code survives `worker.terminate()` and `process.exit`. This row once said one join (`a.id > b.id AND a.id - b.id = -7`, 1 M rows) takes ~10 s to honour an interrupt; measured again in 2026-10, its close took 91 ms |
| a worker given up on is asked to shut down and terminated only once it answered, referenced until then; an answer's close is a request (2026-10-28) | a test file under four suites' load aborted at exit (`libc++abi: terminating due to uncaught exception of type Napi::Error`): the after-hook's close outlasted 5 s and the executor terminated the worker under a Mason function call. A close with a 1 ms grace under a calling statement: 6 aborts in 6 before, 0 in 4 after; a script ending while a closed answer drained: 4 in 4 before, 0 in 4 after. Twenty CPU burners beside the file alone did not reproduce it (3 runs). A terminate under a call-free statement still aborts (2 in 12): nothing terminates a worker with a statement in flight |
| the engine's thread ends by itself once its shutdown answered, never by a terminate; after a crash the run closes the synced data before it exits, and ends its log last, waited for (2026-11-14, issue 913) | after a fatal error in the synced data the run aborted (exit 134, `terminate called after throwing an instance of 'Napi::Error'`) in 1 test of 40 on Node 26.13.1, the shutdown answered and the executor's terminate the last step logged, and its cause could miss the log: the crash path ended the log's stream without waiting and never closed the synced data. A terminate stops the thread's JavaScript wherever it is, and a DuckDB completion that runs then settles its promise in a dying environment and throws where nothing catches: a worker terminated while it ran connect and `SELECT 1` in a loop aborted every time, a closed and idle one never did (200 in 200). The straggler of the real case was not caught (a tracker of the node API's promises saw none in flight at the shutdown's answer, in the runs that did not abort). DuckDB calls held running on the thread after its shutdown answered: 20 aborts in 20 before, none after (tests/duck-executor-end.test.ts) |
| a statement closed while it starts is released once DuckDB hands the start back; a session's close closes an answer opened while it waits (2026-10-28) | Linux CI then failed the new grace test (`FATAL ERROR: Error::Error napi_define_properties`, the worker's loop still turning): the shutdown answered with a result still open. In a Linux container (node 24, arm64) the test's "grace" child aborted 6 in 30, 7 in 30, 3 in 20 (0 in 30 on the Mac, where a start takes 1–8 ms); traced with synchronous writes, the abort's run met the statement with no answer yet (`stream()` pending), released it at once, and the start was handed back 1 ms later to nobody. After: 0 in 40, twice, and the test file 3 of 3. A start is short (a calling count: 1–8 ms start, 1.7–4.7 s first fetch), so the test makes it late on purpose: a worker whose `stream()` hands DuckDB's start back only once the close's interrupt landed. It first held the start 300 ms after saying "starting" BEFORE DuckDB's own start, and under load the close's interrupt landed inside that start, which DuckDB failed (`INTERRUPT Error: Interrupted!`): told 57014 and released after its failure, correct, but not the case the test names (CI once, two local full checks; 3 – 4 runs in 24 of the child alone, 12 at once). The start is now whole before the close and the close an event, never a timer: 0 in 96 |

### The watch

**What happened** (issue 58, 2026-10-30). A test failed with 57P02 "stuck inside the engine" on a healthy machine, and
looking found three separate things behind that one message:

| | what | the worker | was the message true? |
|---|---|---|---|
| A | the main thread blocked or frozen past 60 s | idle, healthy | no |
| B | one calling statement holds the worker's loop for a whole 999-call turn | running, on CPU | no |
| C | a close on the worker's thread waits for a task that waits for that thread | deadlocked at 0 % CPU, for good | yes |

A: the watch compared the clock with the last message, so a block counted as silence, and after one the tick ran before
the answer waiting in the port was read: `SELECT 41 + 1` refused in 0 ms, no load, and a 66 s SIGSTOP refused a healthy
statement at its resume. B: the pong needs a loop turn, and a turn lasts 999 × a call's CPU (6.8 ms at ~54 bytes, 103 ms at
5 kB, 322 ms at 20 kB), so a read of 5 kB documents fires on any machine; with the watchdog disarmed a 20 kB statement
answered after 1,232 s with a longest silence of 1,151 s. A read of such documents took the whole server down.

C was the 50 ms: a task doing native work before its call makes no call for as long as that takes, and a cancel before
the first call read the previous statement's time as quiet. Cancels hung 1 in 3,329 over small documents and 5 in 1,303
over 20 kB ones, and by construction (a vector with `md5(repeat(j, K))` in the call's argument) every time at K = 20000.

**Decision.** The watch counts unanswered pings on the main thread's own ticks, and every Mason function call and row
adds to a shared beat. Nothing on the worker's thread waits for DuckDB's tasks.

**What does the wait, read from DuckDB 2.0's source and held by experiment.** The prototype of this fix read on, then ran
`SELECT 1` "to wait"; which of the two waited was not known. `ClientContext::EndQueryInternal` runs
`Executor::CancelTasks` on the calling thread, and every end of a query passes through it. An interrupted result's next
fetch fails in `BufferedData::Participate` before it computes anything, and `HandleFetchFailure` ends the query on the
fetching thread, libuv's. A statement cannot do it: `InitialCleanup` refuses one while a result holds the connection
(`connection has an open result`, measured: refused while open, interrupted or not, and run after the fetch failed). So the
FETCH is the wait, and `SELECT 1` is the proof it happened. It is kept for that, as a probe: the contract answers one.

**What it costs: less.** From the abort, median of 30 on a loaded laptop (macOS, Node 24, 3 M rows):

| | client told, before → after | session free, before → after |
|---|---:|---:|
| calling, cancel between two chunks | 8.3 → 3.3 ms | 81.5 → 7.0 ms |
| calling, cancel inside a fetch | 4.0 → 1.5 ms | 62.0 → 3.5 ms |
| call-free, cancel between two chunks | 0.9 → 0.3 ms | 3.4 → 2.4 ms |
| call-free, cancel inside a fetch | 0.9 → 0.6 ms | 4.6 → 2.3 ms |

The call-free close was its own false alarm in waiting, which is why it takes the same path: DuckDB checks nothing inside
a vector, so a close held the thread for the rest of one. With another session's `SELECT 41 + 1` as the measure, a
vector of `md5(repeat(j, K))` over 1 M rows, before → after: 748 → 3 ms, and 17,872 → 5 ms. The session that closed still
waits for its vector (15.8 s there), and nobody else does. The join this page once said took ~10 s closed in 91 ms.

**What the message means now.** It fires on a thread that neither turned its loop nor ran a row of a Mason function for 60 s
of the main thread's time: inside the engine, or spinning. Both are Mason bugs, so a statement that holds the worker
for minutes no longer fires, and a real deadlock still does. **Where.** `src/duck/executor.ts` (the watch),
`src/duck/cancel.ts` (the beat), `src/duck/store.ts` `cleanUp`, `src/duck/executor-worker.ts` `conn.close`;
`tests/duck-executor.test.ts`.

**Still true.** A calling statement starves the worker for its run, and every other request to the copy (another
session's statement: 8.2 s beside an 8.7 s calling one); the listener, logins, catalog, commands and cancels do not
wait. The way out is fewer calls ("Stored JSON paths"), not more threads. **Where.** `src/duck/executor.ts`,
`executor-worker.ts`; `tests/duck-executor.test.ts`, `tests/duck-runner-signal.test.ts`.

## Stored JSON paths

JSON reads are DuckDB's own where its answer is Postgres's, a hidden column for a path read again, else `__mason_json_get`.

### A `->>` is DuckDB's own read

**Decision.** A `->>` / `#>>` of a column (a chain folded by `jsonChain`) is `json_extract_string` for a string, NULL for
a missing path or JSON null, and the function — as a CASE's ELSE, evaluated only on those rows — for a number (DuckDB
writes `7.00` as `7.0`), an object, an array, an index step, a document that may hold a key twice, and `->`.

**Why.** 5 M rows, a second session asking `SELECT 1` every 100 ms:

| statement | time | calls | other session's longest wait |
|---|---|---|---|
| `count(DISTINCT payload ->> 'customer_id')` | 0.21 s | 0 | 7 ms |
| the same as `(payload -> 'customer_id')::text` (the function) | 8.80 s | 2,442 | 180 ms |
| `payload ->> 'amount'` (a number: the function) | 6.50 s | 2,442 | 3,592 ms |

**Where.** `src/duck/rewrite.ts` (`jsonGet`); `tests/duck-wire.test.ts` "a ->> of a column is DuckDB's own read".

**A path has one route however it is spelled** (issue 130). Only a literal `'{k}'` reached the route above; `array['k']`,
which BI tools send, was a `to_json` of a list, so no native read, no stored path and one path counted as none. The
constant is now read from the analysed tree (the Const's array bytes, an ARRAY's Consts), so `array_in` decides what a
literal says. `GROUP BY` over 20 M rows of a 190-byte jsonb, wall time of a laptop shared with other work, nothing
stored, then the path stored:

| statement | before | after | stored |
|---|---|---|---|
| `meta ->> 'k'` | 3.2-6.7 s | 1.3-2.1 s | 0.13-0.16 s |
| `meta #>> array['k']` | 58-89 s | 1.2-1.3 s | 0.17-0.19 s |
| `meta #>> array['k']::text[]` | 45-70 s | 1.2 s | |
| `meta #>> array['order','status']` | 44-55 s | 1.3-1.4 s | |
| `jsonb_extract_path_text(meta, VARIADIC array[…])` | 54-60 s | 1.4-1.6 s | |
| `count(meta #> array['k'])` | | | 0.05-0.07 s |

**A path bound as a parameter is the same route** (issues 465, 466). Metabase binds the path of every JSON field it
unfolds (`col #>> array[?]::text[]`), which the Parse cannot see, so each such read was the function's. The plan says
which parameters it reads as a path (`PlannedSql.pathParams`), and an Execute plans the statement again with their
values as Postgres read them (`Session.pathsBound`). The plan is kept by those values and each folded read is
guarded by them: `CASE WHEN $1::varchar = 'k' THEN <the native read> ELSE <the read as at the Parse> END`, so a value
it was not planned for is read by the function. The guard first raised (DuckDB's `error()`), which DuckDB holds
volatile, so a window keyed by the read was refused (PR 917's review). The guard also keeps every parameter in the
SQL, since DuckDB numbers its parameters by the ones the text names (`SELECT $2` has one, and binding two fails). A
folded read is not read from a stored column and does not count toward storing one: a stored path read under a late
select list or a keyed GROUP BY names its column where it is not (issue 919), and Metabase's shapes would have met it
once the policy stored their paths. 1 M rows of
two jsonb columns of 270-290 B, a 4-vCPU machine at a load of about 24 (other agents' work), each against Postgres
run alternately, three runs (2026-11-13):

| statement | main | bound, read as its value | the path written |
|---|---|---|---|
| a grouped field, `#>> array[$1]::text[]` | 10.8-18.2 s, ×10.8 | 1.4-2.1 s, ×2.2 | 1.7-3.7 s, ×2.1-2.2 |
| a grouped nested field, `array[$1, $2]` | 11.5-13.5 s, ×16 | 1.2-1.8 s, ×2.7 | |
| a nested fingerprint, 49 fields, 68 parameters, LIMIT 10000 | 7.1-9.3 s, ×28 | 4.2-5.2 s, ×20 | 4.3-6.4 s, ×15-20 |

The fingerprint stays ×15-20 written or bound: its numbers and booleans are the function's and their casts' (#464).

`#>`, like `->`, stays the function until the path is stored: it answers a value's JSON text, which DuckDB's writer
would respell. `(meta #> array['k'])::text` and `(meta -> 'k')::text` took 48-82 s and up to 168 s by the function
(both the same route, the spread the machine's), and 7-14 s stored, where the rest is the cast's own function.

### What a stored path is

**Decision.** A hidden VARCHAR column of the copy (`__mason_json_` + 12 hex digits of a SHA-256 of table and path)
holding the function's `->` answer per row: the JSON text, `KEPT_NULL` (a NUL), or `KEPT_RECOMPUTE` where it raised. ONE
column per path (`canonicalRead`): `#> '{a,b}'` and `-> 'a' -> 'b'` share it, `->>` derived from `->`, never the other
way (`->>` reads "5" and 5 alike). A READY path with no marked row reads the column ALONE; a marked row, through a CASE.
A `*`, `t.*` or NATURAL JOIN reads a view of the visible columns (`__mason_visible`).

A column of a copy is a stored path's, or a plain numeric's scale, only where the copy's record (`copy_state.columns`,
or a side table's `copy_progress.columns`) does not name it (`src/duck/hidden-columns.ts`). The name's pattern says only
which kind of hidden column it is. Until issue 998, the start dropped every column named `__mason_json_…` that no
stored path recorded. A source column of such a name lost its values, its table's poll failed, and in replication the
stream stopped for every table. A copy an older Mason left without such a column is read again once (`MISSING_LAYOUT`).

**Why.** 1 M rows of ~2 KB documents, `count(DISTINCT …)` of one path: the function 12.6 – 14.8 s; the CASE naming the
document 0.33 – 0.49 s; the `->` column alone 5 – 8 ms; `->>` derived 8 – 9 ms (a second `->>` column, 5 – 7 ms, would
cost a whole-table backfill). On the test server a whole-table read of big documents: 192.6 s by the function, 41.6 s by
the CASE (it reads the document for every row), 8.5 s for a small column. ~300 B of JSON a row:

| | 1 M rows | 3 M rows |
|---|---|---|
| `GROUP BY payload ->> 'status'`: function → stored | 2,495 – 2,611 → 13 ms | 7,632 – 8,062 → 39 – 41 ms |
| `WHERE payload ->> 'customer_id' = 'c42'`: function → stored | 2,701 – 2,734 → 12 – 13 ms | 7,767 – 8,055 → 38 – 40 ms |
| the backfill of one path / the event loop's longest wait | 2.8 – 3.4 s / 148 ms | 8.3 – 12.2 s / 190 ms |
| a 10,000-row stream batch: 0 → 3 stored paths | 371 – 445 → 439 – 524 ms | 357 – 482 → 403 – 461 ms |

A path costs about one function read, once, then every read ~200× less.

### 1. Which paths: the review weighs the reads against the fill

**Decision.** Every `REVIEW_MS` (10 s) the keeper counts the request log's JSON reads by path and stores at most one.
Under `SMALL_FILL_SECONDS` (60) of estimated fill, a path is stored after `KEEP_AFTER_STATEMENTS` (3) statements or one
of `KEEP_AFTER_MS` (1 s); otherwise once 3 statements' reads took `KEEP_FILL_SHARE` (a tenth) of the estimate. A path
held back is a `waiting` row with its estimate. A review never waits for a fill; a path decided meanwhile is `queued`.

**Why.** On the test server one 3.5 s read of a 7-day window started a fill of 196.5 M rows — 1 h 34 min, disk-bound at
~2.5 KB read a row — and the waiting rows stayed an hour stale behind it. Three: a dashboard reads its paths a few times;
a tenth: reads at that rate over the week pay the fill back within weeks. **The estimate** (`fillEstimate`) is the rate
the column's last fill measured (`MEASURED_MIN_ROWS` 10,000 rows, the table at most `MEASURED_SPAN` 10× bigger), else 13
µs a row plus a µs per 120 bytes of the column ON DISK a row (`pragma_storage_info`). Text bytes alone priced the server's
196.6 M-row fill at 16 min 48 s; it took 60 and 94 min (5.6× low). A laptop's 30 M rows (~329 B a row on disk) took 558 s,
18.6 µs a row, the function's parse the cost; the server's 18.35 µs a row read ~2.5 KB of disk. The model: laptop 472 s
(0.85×), server 2,980 – 6,650 s, each within 2×. Every estimate says its `basis` in `mason status`.

### 2. Where the work runs: in the background, on the writer's turns, with no default

**Decision.** The column is added on the writer's turn with NO default, filled `BACKFILL_ROWS` (50,000) at a time by
`rowid`, each chunk its own transaction on the writer's turn, then swept by its NULL; never while its table is rebuilt.

**Why.** DuckDB writes a non-NULL default into every row in the ALTER and its COMMIT: with `chr(0)` the test server's
196.5 M rows held the writer ~28 s (~3.5 min beside a whole-table read; the WAL grew 1.4 GB); a laptop's 30 M rows 0.7 –
1.0 s against 0.1 s with none. Even with none, the ALTER (100 – 330 ms over 30 M rows) builds the column in memory for
every row (135 MB, ~4.5 B a row), which the next checkpoint writes (64 MB, 60 – 180 ms) — the same on its own connection,
as `JSON` or with `IF NOT EXISTS`. The test server's 196.6 M rows held the writer 8 – 17 s; the gap from the laptop's
scaled 1 – 2 s is not reproduced.

### 3. Every write computes it; 4. the route; 5. the lifecycle

**Decision.** The poll's `writeStaged`, the stream's `writeByKey` and `updateCarried`, the copy's side table
(`fillSide`) and the backfill compute the stored columns in the write. The DETECTOR, every `CHECK_EVERY` (6) reviews and
every swap, fills unset READY rows and turns a path with marked rows back to the CASE, said as a Mason bug. The rewrite
reads a column only when READY (`keptRead`); a state change moves the keeper's generation and kept plans are remade. A
path goes with its JSON column; `MASON_STORE_JSON_PATHS=off` drops all. Not stored: a path by a parameter, a subquery's
column. **Known**: an unread column is never dropped, its disk not reported; an empty request log stores nothing.
**Where.** `src/duck/kept.ts`, `kept-route.ts`; `tests/duck-json-columns.test.ts`, `duck-json-paths.itest.ts`.

## Generated tables

Issue 124's first stage (2026-10-31): `kind: scheduled` by a whole re-run, one file per table in `mason/generated_tables/`.
The issue's own claims were checked against the code before building and corrected on the issue, comment by comment.

**Why a plan, and not a stored text.** A definition is planned as a statement is, by the listener's catalog, because that
is what makes its answer Postgres's: the rewrite, the allowlist and the text order are the statement path's, not a second
reading of the SQL. A plan is not stored because it depends on what the catalog and the stored JSON paths say at that
moment. The cost is a plan per run, in milliseconds, against a run of seconds.

**The planner has no session.** Generated tables are built in UTC under `public`, with no role, and what would read a
session is refused rather than given a default: a daily table bucketed in the wrong zone is wrong with no error. Reads of a
session are found in what Postgres resolved, since Postgres's own volatility marks are the fact: `pg_proc.provolatile`.
Two marks needed a word: `age(timestamptz, timestamptz)` is immutable yet splits both instants in the session's zone, and
`to_char(timestamp, text)` is stable yet reads no session here because a timestamp has no zone.

**One snapshot, one set of marks.** DuckDB takes a transaction's snapshot at its first read of a table, not at `BEGIN` or
at `SELECT 1` (measured), so a run reads the ledger on a writer's turn and takes the marks in that same turn. A commit
before the turn is in the snapshot; one after it marks the next run. Marks are in memory because a mark inside a batch's
transaction would add a write to every batch for a fact a restart can rebuild: at a start, a base synced after a table was
built counts as changed since then. That costs at most one re-run.

**The side table's commit and the swap are two transactions**, as a copy's are, so a long run holds no writer's turn. The
ledger row moves with the swap, so the table and its row never disagree. `open` drops what a crash left beside them.

**Stored types are a list, not a default.** A `numeric` is held out of this stage because its digits are worked out after
the engine answers (`src/lib/pg-numeric.ts`), and a plain write would store DuckDB's double. A type joins `STORED_TYPES`
when a statement over it is held to Postgres.

**Chains (stage 2a).** A child built in the same run as its parent reads the parent's side table, never the served one:
the child's plan names the parent, and the served parent is the OLD one until the swap, so the plan's tree is changed
after the rewrite to read the side table under the parent's name (src/duck/plan.ts `swapRelations`, held by the same
read-back as any plan). The whole chain is one transaction on the run's connection, so parent and child are one
snapshot, and one swap transaction on one writer's turn. A parent's new definition swaps in alone: its children's plans
need the catalog to say its columns first.

**Lag across a chain (stage 2b)** is the oldest base change anywhere below a table not yet in its rows: a parent's
pending change is not in its child either, so the child's lag is the minimum of its own mark and its parents', taken
recursively. A parent swapped in without its child marks the child at the oldest base change the swap brought, not at
the swap, so lag stays measured against the base. Nothing new is stored: a restart's marks come back from the ledger's
`basesSynced` as before, and the chain's from its parents'. A child's `target_lag` shorter than a parent's is refused
(the issue: it could be no fresher than its parent). `mason wait <table>` reads `behindSince`, the oldest such change's
time, and is done when it is null or after the wait began.

**Not yet**, by stage: numeric and user types, `latest`, `live`, by-group recomputes. The issue has the order.

## The Postgres API

The catalog a tool reads is a Postgres (PGlite with the source's definitions): `.claude/rules/postgres-api.md`.

### The listener off this machine

**Decision.** One reader of the listener's settings (`pgListenerSettings`): `MASON_PG_HOST`; the project's own port,
recorded at its first start and refused rather than moved when held (a tool's saved connection outlives a restart);
`MASON_PG_TLS_CERT` / `_KEY`. Off loopback without a certificate the start refuses before the run spawns (the way out: the
two variables, `MASON_PG_PLAIN=1`, or `--self-signed-tls`, a DER certificate from `node:crypto`, no dependency). A direct
TLS start (a ClientHello first, ALPN `postgresql`) is taken beside SSLRequest; `SHOW ssl` answers from the session.

**Why.** A hosted BI tool had to reach the test server's run, which bound 127.0.0.1 with no TLS whatever the shell said,
so a TLS proxy had been written beside it. Postgres 17's `sslnegotiation=direct` sends a ClientHello first. `SHOW ssl`
had answered `off` over TLS. **Where.** `src/api/postgres/listener.ts`, `src/cli/pg-tls.ts`; `tests/pg-tls.test.ts`,
`tests/postgres-api/tls.test.ts`.

### mason share (2026-10-30, GitHub issue 62)

**Decision.** A second socket of the one listener, TLS required, opened by the run for a tunnel's client: the plain
listener is untouched, so no session drops and a local tool notices nothing. Restarting under `--self-signed-tls` was
rejected (fifteen seconds, every session dropped, TLS asked of every local tool), and offering TLS on the plain socket
too (a tunnel's connection and a local psql are the same to it, so a tool configured without SSL would send its
password through the relay in clear, and Mason would never know).

The owner's decisions on the issue: a free tunnel's end ends the share, because a new tunnel is a new address to copy
anyway; a paid token keeps the address, so it reconnects. The login lasts for one run of the command. No throttle: every
tunnelled connection is from 127.0.0.1, so a throttle cannot tell a scanner from the BI tool, and a port scanner would
lock the tool out. The promise is "a relay that forwards bytes cannot read them", never more.

Decided in the building:

- **The command makes the password; the run gets its SHA-256.** A run that holds a hash cannot log, answer or dump a
  password, whatever a later change prints, where a test for its absence holds only the paths it thought of. A fast hash
  is right because the password is 192 random bits.
- **The connection is the share**: an answer left open, so the end of the process is the end of the share with no
  signal, heartbeat or state file. A tunnel client would outlive a `kill -9` of its parent, so the run stops it, by its
  pid and only while that process names the share's port.
- **Oldest out, not newest refused**: with a cap that refuses, `limit` idle connections hold the socket for as long as
  their deadline; with eviction, a flood must outrun a real login. A flood through a relay still can, and nothing here
  stops it: no source is known.
- **`ssh` config over `-o`** keeps the token off the command line, and `-F` keeps the developer's `~/.ssh/config`
  (a `ProxyCommand`, a `ControlMaster`) out of it. A machine that needs a proxy to reach the internet is the price.
- **A second `mason share` meets the same socket with its own login**, so the issue's "a second call answers the same
  port" holds under a credential per run.
- **Measured once on the real free route (2026-10-30, the demo's synthetic data, a laptop on IPv6).** The client says
  "expire in 60 minutes" and it does: the service closed the session 3,601 s after it opened ("Time exceeded"), `ssh`
  exited 255, and a probe every 10 s saw the address answer until then and refuse after, so the end of `ssh` is the end
  of the address and `mason share` needs no timer of its own. A second tunnel minutes after the first got another port
  and another host, so a free tunnel keeps neither, and its host name held the laptop's public IPv6 address. Between
  the two, `sslmode=require` logged in, a plain client got `28000`, and `openssl` read the share's own fingerprint
  through the relay. The paid route has not been run.
- **A probe of the printed address**, because the address is read from output Mason does not own: the contract answers a
  probe (CLAUDE.md "Fix the class").
- **A public socket says nothing before a login**, which the independent review found it did twice: the certificate
  named the project (any TLS client reads it with no password), and `3D000` before the password let a scanner confirm a
  guessed name. So every self-signed certificate is `CN=mason`, one already in `.mason/` that names a project is made
  again, said, because its fingerprint moves; and a public socket refuses a wrong database after the password. The plain
  socket keeps its early hint: it is a developer's, on this machine.
- **Ten refused logins a minute are rows, and the rest are counted**: a row per refusal let a stranger set the request
  log's growth, each carrying up to a 10,000-byte startup packet, for `MASON_HISTORY_DAYS`. A person who mistypes a
  password still finds it in the log, and names are cut to Postgres's 63 bytes. A once-a-minute aggregate row was the
  alternative; it would hide the mistyped login inside a scan.
- **The tunnel client's pid can be lost in one small gap**: a `kill -9` between `ssh` starting and the run hearing its
  pid (a request to loopback) leaves the client running. Closing it means starting `ssh` through a shell that waits to
  be told, which loses `ENOENT`, the way a missing `ssh` is said. What is left running forwards to a socket already
  closed, with no login valid, so the gap is left open.

### The database name a tool connects with (2026-10-30)

**Decision.** The name is `mason`, unless the sources file says another with `database:`. It was the project's name
(`mason init --name`, the folder, `MASON_NAME`), which also named the replication slot and publication; the two are now
apart. `src/lib/database-name.ts` is the one rule, `connectDatabase`: the run derives it once and records it in its
URL, every command reads that URL, and a command with Mason stopped asks `projectDatabase`.

**Why `mason`.** It shows in every connection string, and a project's folder name was never something a tool should
carry: a tool's saved connection said `my-app-2` because of where someone ran `mason init`.

**Why the fixed name is not the project's name.** The obvious change, defaulting the project's name to `mason`, would
give every project on one source the slot `mason_dev_mason_<source>`, so two projects (a laptop and a staging server,
say) would share one slot and each read away the other's changes, silently. So the slot keeps the project's name
(`deploymentOf` is unchanged) and the name a tool sees is a separate fact. `tests/cli-dev.test.ts` holds two projects
answering as `mason` with two slots.

**Why `database:` is the sources file's.** The point of drop-in is a tool keeping what it has, and which name a tool
uses is a fact about the deployment that should be committed beside the tables it reads, not set per machine. So the
key takes what Postgres takes: capitals, dashes, dots and spaces are real databases' names, and `postgres` and
`template1` work (`databaseNameSql` moves PGlite's own aside). Refused: nothing, past 63 bytes (`datname` would cut it
and a tool's would stop matching), a control character, `.` and `..` (a URL reads them as path steps, even escaped),
and `${NAME}`, because the name is the same on every machine.

**`MASON_NAME` stays the project's name.** It still names the slot, and renaming it over the same synced data is still
refused. What it no longer does is name the database, and a platform that writes the sources file to its volume (Fly,
Railway) has no file a person edits, so `MASON_PG_DATABASE` sets the name there. The setting is `mason serve`'s alone: the
sources file's name comes first, the two are refused on the settings' one report when they disagree (a second place
for one fact is only safe if it cannot differ), and `mason start` refuses it rather than ignore it. Beside
`MASON_PG_PLAIN`, not `MASON_DATABASE`, which reads as `MASON_DATABASE_URL`.

**What a stopped project says.** `mason user add` reads the one key, not the whole file: it needs neither the URL nor
the tables right, but a file that cannot say the key is refused, because a guessed `mason` would hand a tool a name the
next run may not answer to. The name is read once at the start, so `mason status` warns while the file disagrees with
the run. The `3D000` hint never names the sources file's path: a client reads it before any password, and that file is
named for the source's own database.

**Several sources are not built.** When they are, a second source with no `database:` would clash on `mason`, and is
refused with the exact line to add.

### Users

**Decision.** `mason user add <name>` prints a password once: `mason_<id>_<mac>`, 16 random hex digits then 32 of an
HMAC-SHA256 over the NAME and id keyed by the API key, so the startup packet's user name must be the user's (28P01
otherwise) and every statement is attributed. The list is `.mason/users.json` (no secret), changed under a lock file;
the listener stats it before every statement of a user's session, so a removal ends a held session at its next
statement (28000), no restart; an unreadable file refuses every user (57P03); rotating the API key removes them all.

**Why.** A BI tool stores ONE password; the day-long token killed its connection the next day. A file, because `mason
user` runs beside the process holding DuckDB's lock. Named as Postgres names it (`CREATE USER … WITH PASSWORD`).
**Where.** `src/duck/users.ts`, `src/cli/user.ts`; `tests/duck-users.test.ts`, `tests/duck-users-wire.test.ts`.

### Roles: tables and columns per user (2026-10-29, GitHub issue 30, stage 1a)

**Decision.** A roles file beside the sources file (`mason/roles.yml`, `src/cli/roles.ts`) names what each role may
read: tables, and `columns:` or `exclude:` of each, in the sources file's own words; `mason user add <name> --role
<role>` puts a role on a user (`role` in `.mason/users.json`). A role is enforced in `src/duck/plan.ts` on the tree
Postgres analysed, after the views are expanded and before the rewrite (`src/duck/grants.ts`): every
`RTEPERMISSIONINFO` of a copied table, its `selectedCols` mapped through `pg_attribute` (bit − 7 = attnum; bit 7 the
whole row; a lower bit a system column, which needs the whole table; none, a `count(*)`, any column). The refusal is
Postgres's: `42501 permission denied for table <name>` — measured on Postgres 18, which never names the column under
column grants — with the role and the column in the DETAIL and what the role reads in the HINT. The catalog Postgres
holds one role per Mason role with the same GRANTs and runs a role's session's catalog statements under `SET ROLE …
RESET ROLE` in one request, so `information_schema`, `has_*_privilege` and `mason mcp` answer for the role;
`pg_catalog` is left unfiltered (Postgres filters it no more than Mason does). Fail closed everywhere: a role the
file lost refuses its users by name, a file that cannot be read refuses 57P03 and keeps the last good grants for the
catalog. The role travels with the user's token, re-read before every statement, and a plan carries its reads so an
Execute is held to the role of that moment; the plan cache is keyed by role.

**Why on the tree.** A text match misses a CTE, a `USING` join, a lateral's argument and a `*`; Postgres has already
resolved every one of them by the time the planner sees the tree, and its own permission check reads the same node.
**Why the catalog has real roles.** `information_schema` is a view over `has_*_privilege`: filtering it by hand would
be a second implementation of Postgres's rules; a real role makes PGlite answer as Postgres does, for every
introspection a tool sends. Views are granted to every role (the grant rides in the view's own statement, since the
view must exist first) and checked on their base tables: stricter than Postgres, said in the docs.
**Not in this stage.** `pg_catalog` filtered by role; row filters (stage 2); limits (stage 3).
**Where.** `src/duck/grants.ts`, `src/cli/roles.ts`, `src/api/postgres/catalog.ts` (`catalogRoles`, `asRole`),
`src/api/postgres/server.ts` (`Session.grants`, `heldToRole`, `catalogAs`); `tests/duck-roles-wire.test.ts`,
`tests/postgres-api/catalog.test.ts`, the oracle's `roleCases`.

### Roles: the file decides the default (2026-10-29, GitHub issue 30, stage 1b)

**What stage 1a left in the code.** A user with no role read every copied table, and so did a token: a grant nobody had
written down, decided by `Session.grants()` returning "no role, nothing to hold". Beside a roles file that narrowed
every other user, the one line of access no reviewer could read in a commit was the widest.

**Decision (the owner, 2026-10-29): the FILE says it.** Three states, each said where a person and an agent look (`mason
start`'s roles line, `mason user add` / `list`, `mason status`, the web page, `--json`'s `roleFrom` / `readsNothing`):
no `mason/roles.yml` — every user reads every copied table, as before roles existed; `default: <role>` at the top of
the file — a user added without `--role` reads as that role (its refusals, its catalog under `SET ROLE`, its request
log rows); a file with no `default:` — such a user reads nothing, each statement that reads a copied table refused
42501 with the two ways out as exact lines, `SELECT 1` still answered. Its catalog requests run as a grant-less role,
`__mason_no_role` — named outside the file's namespace (a role name never starts with `_`) — so `information_schema`
and the privilege functions answer as Postgres's do for a login with no grant (the review of #44: run as the catalog's
superuser they listed every table and said `has_table_privilege` true while every read was refused). The session asks the roles at
every statement (`LiveRoles` re-reads the file when its stat moves), so an edit of `default:` applies at the next one;
`Session.roleName` is the effective role, the one name `catalogAs`, the plan cache and the request log read. A file
that cannot be read refuses a roleless user too (57P03): its default cannot be known, and fail closed is the rule. A
token is no user and keeps reading everything: it is minted from the API key, which is the operator's.

**`tables: all`, Postgres's own word.** "Every table" is `GRANT SELECT ON ALL TABLES IN SCHEMA` in Postgres, so the
file says `tables: all` rather than a word of Mason's; it is resolved against the tables copied at every read
(`resolveRoles` writes a whole-table grant per copied table), so a table the sources file adds is the role's once its
copy is served, and the catalog grants it per table at its rebuild — never `ON ALL TABLES`, which would be true only
of the tables there at the GRANT. A table key `all` is refused with both meanings (`public.all` for a table so named).
The oracle holds a Mason role of `tables: all` to a Postgres role granted `ALL TABLES IN SCHEMA public`.

**`mason init` writes the file** (`newRolesText`, beside the sources file's `newSourceText`): one role, `everything`,
`tables: all`, and `default: everything`, with a narrower role as a comment to copy. A new project starts with today's
access, but visible in a committed file: narrowing it is an edit a reviewer sees, and deleting the `default:` line is
the one-line way to make every roleless user read nothing. A file already there (a clone) is kept byte for byte.

### Roles: rows per user (2026-10-30, GitHub issue 30, stage 2)

**Decision (the owner, 2026-10-30): one PR carrying `where:` and `through:`, scalars and lists, and a user missing a
value refused loudly.** A role declares `attributes:` (`[tenant]`, or `{ tenant: scalar, regions: list }`); a table of
it takes `where: "<SQL reading :name>"` or `through: <a table of the role>` (`through: { orders: order_id }` naming the
column); a user carries its values (`mason user add … --set tenant=42`, a list by repeating `--set`; `attributes` in
`.mason/users.json`). Answering a user that lacks a value with no rows would look like an empty tenant — a silent wrong
answer — so every statement of such a user is refused 42501 with the attribute, the `where:` and the exact commands,
and `mason start` and `mason user list` name such users.

**One grammar.** `:name` is found by one lexer (`whereParts`, src/duck/row-filter.ts) that skips strings, quoted
identifiers, dollar quotes, comments and `::` casts. The `where:` is analysed by the catalog Postgres at the file's read
as `SELECT 1 FROM <table> WHERE <$n>`, which types each attribute as Postgres infers it there (`tenant_id = :tenant`:
integer; `region = ANY(:regions)`: uuid[]); a list used as a scalar or the reverse is Postgres's own error at the key,
told again with declared types so the message is the one a developer would meet. Bound, a scalar is `CAST('42' AS
integer)` and a list `CAST(ARRAY['12', '41'] AS integer[])` — literals the catalog reads, never a value pasted into a
statement's text. In the statement, each read of a filtered table (a `RangeVar` resolved by `to_regclass` under the
session's search_path, every read the analysis found accounted for, as views are) is replaced by `(SELECT * FROM t WHERE
<filter>) AS t`, a `through:` by an `EXISTS` over the parent's own filtered read, recursively; the result is analysed
again and goes through the same grants, rewrite and allowlist as any statement. So a view, a CTE, a subquery, a join's
side and a prepared statement's every Execute meet the filter because there is no read without it. The plan cache is
keyed by the role AND the bound filters, and an Execute whose filters moved (the file edited) is planned again.

**Postgres row security is the reference, twice.** The catalog holds the filters as real policies (`ENABLE ROW LEVEL
SECURITY`, `CREATE POLICY … FOR SELECT TO <role> USING (… current_setting('mason.attr.tenant')::integer …)`), the
attributes sent with each catalog request as the session's settings and unsettable by the session; and the oracle
mirrors each Mason user with a Postgres login under the same policies (`ALTER ROLE … SET mason.attr.…`, a list read by
`string_to_array(…)::int[]`), asking thirty shapes as six users and as an unfiltered one (tests/integration/oracle/row-filters.ts).
**An empty list is not expressible**: `--set regions=` is refused and an empty list in the users file counts as a missing
value, since a user reading no row of its role is a user of another role, and an empty array would be the silent zero rows
this design refuses.

**The security barrier (the review of PR 51).** A Postgres policy is a barrier: a statement's condition runs below it only
if it is leakproof. The first form of this feature had none. The filtered read was a plain subquery, DuckDB flattened it,
and the statement's WHERE went below a `through:`'s or a list's SEMI join, onto every row of the table, so
`WHERE 1/(CASE WHEN qty = 99 THEN 0 ELSE 1 END) > 0` answered "does a hidden row satisfy P?" for any P, as 22012 or a
count. The tests had hidden it: DuckDB's dynamic join filter prunes hidden rows by itself below 50 build keys or over a
narrow key range, so **a test of this needs more than 50 visible keys over a wide range**, and the oracle's and the wire
test's do. Now the outermost filtered read ends `LIMIT 9223372036854775807` (`BARRIER`, src/duck/row-filter.ts): the filter
pushdown does not cross a LIMIT, which would change what it keeps. **The limit need not reach the plan**: statistics
propagation runs after the pushdown and drops a limit above the table's row count, so most plans hold no limit node, and
the statement's expression stays above the role's filter all the same; that is also why the barrier costs so little. So
the detector reads where the expression runs, never whether a Limit is there (`tests/duck-roles-barrier-wire.test.ts`).
With the `try` wall off (`wallSwitch`, below), removing it fails that file's limit test and, per user, the shapes counted
below; with `try` on, nothing fails, which is why the limit has a test of its own.

Measured on DuckDB 2.0, ten cores, a file of 30 M orders and 60 M items, a user keeping half the rows, min of five (three
for the last three rows), ms. One thing changed per column:

| Statement over the filtered read | No barrier | `LIMIT` max | `OFFSET 0` |
|---|---:|---:|---:|
| `count(*)` | 6 | 5 | 26 |
| `sum`, `avg` over every row | 12 | 10 | 48 |
| GROUP BY with a WHERE of its own | 18 | 23 | 85 |
| the same, the filter a 50-value list | 16 | 23 | 83 |
| a WHERE a zone map would prune (`id BETWEEN`) | 0 | 15 | 60 |
| `through:`, an aggregate | 539 | 541 | 492 |
| `through:`, a WHERE a zone map would prune | 98 | 505 | 514 |
| a join of two filtered tables | 28 | 26 | 133 |
| that join, a selective WHERE | 8 | 8 | 64 |
| ORDER BY … LIMIT 10 | 19 | 18 | 83 |
| 15 M rows returned | 130 | 72 | 160 |
| a window, a WHERE of its own | 21 | 34 | 74 |
| `count(*)` of a DISTINCT | 60 | 63 | 255 |

`OFFSET 0`, Postgres's own idiom, is a barrier too, but statistics cannot drop it and it runs a serial operator under the
default `preserve_insertion_order`: three to five times the cost, for nothing. **`WITH … AS MATERIALIZED` is no barrier**:
the same reproduction raised 22012 through it, read once or twice, and it costs more (`sum` 165 ms, a `through:` aggregate
1,319). **What the barrier costs is the
statement's own pruning**: every shape is within noise but those whose WHERE a zone map would have pruned, the worst five
times over on a `through:`, 400 ms on 60 M rows.

**A table's statistics (the second review of PR 51).** The review found EXPLAIN telling a filtered user what the engine
knew of the whole table: `Empty Result` and the first line's `answered reading no synced table` for `WHERE secret > N`
above the column's maximum, a binary search on a hidden row, and `rows=` and `actual rows=` beside it. Then a probe with no
EXPLAIN in it did the same: `WHERE 1/(id - id) > 0 AND secret > N` raised 22012 below the hidden maximum and answered 0
above it, because the engine proved the condition false from the column's statistics and took the Filter away, the
division with it. The limit stops a filter, not a fact: statistics pass up through it, through a UNION ALL's arms, `[x][1]`,
struct and unnest, `any_value`, `try_cast`, `list_concat`, `flatten`, `struct_pack` and `row()`. So hiding EXPLAIN was not
enough, and turning off the engine's `statistics_propagation` is not open: `disabled_optimizers` is global, visible from
another connection, so a per-statement setting would race every other session.

**Two things hold it.** The filtered read ends in `SELECT try(COLUMNS(*)) AS "\0" FROM (… LIMIT max)` (`wallStatistics`):
`try(col)` is opaque to the propagation (the plan was identical either side of N), and it keeps every column's name, type
and text, 34 types and 16 odd names held by `tests/duck-roles-try-types.test.ts`. Postgres has no `COLUMNS(*)`, so
`filteredSql` writes `*`, Postgres analyses that, and the list is replaced after the rewrite, where the read-back check
holds the text. **The wall's select is found by a name chosen after reading the statement**, the first of
`__mason_barrier`, `__mason_barrier_1`, … that no string of it holds, with the count of reads Mason wrote: a fixed name
counted a user's own subquery as Mason's, and a mismatch is refused by the gap `roles`. `COLUMNS` is printed the same way,
from calls marked in the tree under a name the text holds nowhere else, never by replacing characters a literal could
spell. And an EXPLAIN of a statement that reads
a filtered table never shows the statement to the engine: the tables are `plan.reads`, the first line constant, `Plan` a
constant node so a viewer and `mason mcp` keep reading `Mason.Tables`, and ANALYZE is refused by the gap `roles`, since a
profile is a count of what the engine read and there is nothing left to run it for. A session with no filter is untouched.

**What guarantees what.** The LIMIT's guarantee is the engine's semantics: a filter pushed through a LIMIT would change
what it keeps. `try` stopping the pushdown and `try` stopping statistics are both observations of this engine, not
guarantees: a later version could carry a minimum and a maximum through it. So each has its own detector. With `try` on, the
pushdown stops at `try` and a test cannot tell whether the LIMIT holds anything (`BARRIER` empty passed every test of the
two wire files), so `tests/duck-roles-barrier-wire.test.ts` runs every shape with the `try` wall off by a test-only switch
(`wallSwitch`), where the LIMIT stands alone. `tests/duck-roles-rows-wire.test.ts`'s statistics test is `try`'s detector, on the
wire because Postgres itself raises 22012 by written order on that statement, so the oracle cannot hold it. Both stay.

The oracle's data had to change with this. At a sixth of the invoices visible (`tenant`) or a third (`list2`), the join's own
filter pruned the hidden rows and the barrier shapes passed with the barrier removed. At about half visible, removing both
walls fails 7 shapes of `tenant` and of `list1`, 14 of `list2` and 15 of `regions`. The rest of a scalar's shapes cannot fail:
one value is a table filter in the scan, which runs before the statement's Filter with no barrier at all.

Measured on the same file, the same run, DuckDB 2.0, min of five (three for the last three rows), ms. **The machine was
loaded** (load average about 40), so compare across a row and never with the table above, whose rows are a quiet machine's:

| Statement over the filtered read | No barrier | `LIMIT` max | `LIMIT` and `try` |
|---|---:|---:|---:|
| `count(*)` | 7 | 7 | 8 |
| `sum`, `avg` over every row | 14 | 38 | 29 |
| GROUP BY with a WHERE of its own | 64 | 53 | 72 |
| the same, the filter a 50-value list | 43 | 103 | 146 |
| a WHERE a zone map would prune (`id BETWEEN`) | 1 | 14 | 22 |
| `through:`, an aggregate | 2,210 | 2,366 | 2,008 |
| `through:`, a WHERE a zone map would prune | 334 | 2,070 | 2,109 |
| a join of two filtered tables | 84 | 65 | 62 |
| that join, a selective WHERE | 11 | 32 | 32 |
| ORDER BY … LIMIT 10 | 46 | 30 | 54 |
| 15 M rows returned | 375 | 136 | 463 |
| a window, a WHERE of its own | 25 | 69 | 167 |
| `count(*)` of a DISTINCT | 342 | 211 | 406 |

`try` costs per row read (each column is evaluated through it), so it shows where a statement returns or sorts many rows,
up to about twice the limit's, and nothing where the time is the join's. A point lookup of a wide column costs 26 ms
against 0.9 ms on 150,000 visible 2 KB rows, and that is the LIMIT's, not `try`'s: the statement's own pruning, as above.

**A `where:` the rewrite cannot send is the file's problem.** `checkRoles` ran Postgres's analysis only, so a predicate
Postgres read and Mason cannot answer (a value of a type not verified) reached each user as 0A000, statement by statement.
It now plans the filter's own read too, every attribute NULL, the one value of every type (`filterProbe`).

**A value its type refuses is the attribute's problem.** `filterProbe` cannot see a value: `--set tenant=abc` on an integer
passed, and every statement of the filtered table answered `22P02` naming no attribute. A data exception on a filtered
statement now re-reads the bound values of the filters that statement reads (`attributeRefused`), and one the type refuses is 42501 with the attribute, the user
and the `mason user add` line; a statement's own bad literal stays Postgres's. `mason user add` does not refuse it at the
door: the type is the catalog's inference, a run's, and the command also works with Mason stopped.

**A GROUP BY of a filtered table's key.** A table turned into a subquery has no primary key, so `SELECT o.id, o.status … GROUP
BY o.id`, which Postgres accepts under row security, failed the filtered text's analysis with 42803. Each column the select
reads outside an aggregate now joins the GROUP BY (`carryKeyDependency`), gated on the key being grouped whole: a group is
then one row of the table and no added column can split it. The gate is the key and never Postgres's acceptance, because
`GROUP BY lower(status)` reads a column ungrouped too. What the carrying does not reach (a grouping set, a `json` column) is
a 42803 only the wrap can cause, so it is refused by the gap `roles`, with the way out.

**`SHOW ALL`** lists no `mason.attr.*`, and that is Postgres's answer: a placeholder is `GUC_NO_SHOW_ALL`, and the oracle
holds it, for a `SET myapp.x` and for an attribute `ALTER ROLE` set.

**No leakproof gate.** Postgres omits the barrier for a leakproof condition, and the "No barrier" column is the most a
gate could win back. It was not built: a gate must judge what reaches the engine, not what the user wrote, and Mason's
rewrite turns a comparison into its own functions (a collation's key, an exact numeric), so `pg_proc.proleakproof` on the
analysed tree says nothing about them. A safe gate needs an audit of every rewrite of every operator it admits, kept true
as the rewrite changes, and it must read the whole tree, since a derived table's expression becomes the outer condition
once substituted. A mistake there is the leak this section closes; its gain is the two pruned rows above. Timing is out of
scope either way: how long a statement runs depends on rows it cannot read, on Postgres too.

**Where.** `src/duck/row-filter.ts`, `src/cli/roles.ts` (`attributesOf`, `rowsOf`, `throughColumns`),
`src/api/postgres/server.ts` (`withRows`, `checkRoles`), `src/api/postgres/catalog.ts` (`catalogPolicies`),
`src/cli/user.ts` (`attributesToAdd`); `tests/duck-roles-rows-wire.test.ts`, `tests/cli-roles.test.ts`,
`tests/duck-row-filter.test.ts`, the oracle's `rowFilterCases`.

### A password checked for a sign-in page: `mason user check` (2026-11-17, issue 1115)

**Decision.** `mason user check <name>` reads a password from stdin and answers `ok`, `wrong`, `disabled` or `removed`
with the user's id (`--json` `{ user, answer, id }`), an exit code an answer (0, 3, 4, 5: `CommandSpec.answers`, which
the spec as data lists beside 0, 1 and 2). It is for an operator's own sign-in page in front of Mason (the MCP endpoint
over HTTPS, issue 1115, signs a hosted agent in through the operator's authorization server, whose page asks Mason
whether a person's Mason password is right). It judges the password as the listener does — the MAC over the name and
the id, compared in constant time (`checkPassword`, src/duck/users.ts) — and never the address: the page's browser is
not the client a user's ranges are about. `removed` is the password of a user of that name that was removed, so an old
password of a name removed and added again says `removed` with the OLD id, never `wrong`, and never the new user's id.

- **The user's id is its stable identity**, and already was: the 16 hex digits `mason user add` makes and
  `.mason/users.json` keeps (`id`, required of every entry since users began, so no user exists without one: nothing to
  migrate), shown by `mason user list` and its `--json`. Disable and enable keep it; remove and add make a new one. So a
  page or a token that carries the id tells a re-added user from the one it was issued for.
- **Nothing secret on a line**: the password is stdin's (a hidden prompt at a terminal, src/cli/secret-input.ts), never an
  argument; a word on the line with a password's shape is refused without being repeated; nothing prints or logs it.
- **Its line is untrusted** (review of PR 1124): the name is what a person typed into a sign-in page, so `check` reads its
  line itself, before the spec's parser — `--json`, `--` and one word — and any other option is a wrong line (exit 2):
  `--help`'s exit 0 would have been `ok` to a page that signs in on exit 0. No word of the line is repeated unless it is
  exactly a user's name of the file: a password typed on the line, near its shape (`\r` after it, inside a URL, cut
  short, after `--role`), was printed back in full by the generic refusals. A word that is no user's is answered `wrong`
  with `user` null, after the same work. The reader takes EVERY line whose verb is `check`, wherever options or `--`
  put it (`verbAt`, src/cli/command.ts, finds the verb as the spec's parser does): its re-check found
  `mason user --json check <name>` falling through to `add`, making the page's word a user and exiting 0; `add`
  is now reached by its own verb alone.
- **The page must limit attempts**: `check` answers `wrong` as often as it is asked, so a page that lets anyone ask makes
  it a free oracle. The docs say to count failures by the browser's address, the replica and the user name.

**Where.** src/cli/user.ts (`checkCommand`, `checkSecret`, `CHECK_EXIT`), src/duck/users.ts (`checkPassword`),
src/cli/command.ts (`CommandSpec.answers`); tests/duck-users.test.ts, tests/cli-commands.test.ts, tests/cli-help.test.ts.

### An MCP server (2026-10-29)

**Decision.** `mason mcp` is an MCP server on stdio — newline-delimited JSON-RPC, stdout the protocol's alone — that is
a client of the Postgres API like any tool, connected as a `mason user` by the URL `mason user add` printed
(`MASON_URL`, or `--url`, where `ps` shows it), with `application_name` `mason-mcp/<client>`. It takes no `--json`
(`CommandSpec.stdout: "protocol"`): a failure to start is the failure shape on stderr, the MCP client's log. Its tools are named in Mason's words: `tables` (each copy's
rows and how it is kept current), `describe` (columns, Postgres types, key, foreign keys), `query` (one statement through
the extended protocol, `max_rows` the Execute's row count so the server stops there and says so, `timeout_ms` a
`SET LOCAL statement_timeout` in a read-only transaction around the statement) and `explain`; the agent's guide and `mason help mcp` are its resources. The rows and the kept
line come from `EXPLAIN (FORMAT JSON)`'s `Mason.Tables` over the wire, never the run's command server: a remote
`mason serve` answers as a local run does, and the words are the sync's own, as `mason status` prints them. One
EXPLAIN a table, a few at once: a union of them all failed whole for one table it could not plan, and left a refusal
in the request log the agent never sent. A table is named as a statement writes it (`public."Clients"`, the formatter
EXPLAIN's text uses), and `describe` reads a name as Postgres does (quoting, folding) in mcp itself, never by
`to_regclass`, whose refusal of a name it cannot read would be a row of the request log too. A column's type is named
by the catalog's `pg_catalog.format_type` of the RowDescription's OID: the OID the wire sends for a type the source
made (an enum, a citext) is the catalog's own, which its pg_type names ("One OID for a type the source made").
A request the client cancels (`notifications/cancelled`) is a CancelRequest for its statement, and is answered no
further. With no URL it refuses and names `mason user add claude`; it never makes a user: a password is the person's
to hand out. The protocol is written by hand (initialize, ping, tools/list, tools/call, resources/list, resources/read)
rather than taken from `@modelcontextprotocol/sdk`, whose seventeen runtime dependencies (an HTTP server, an OAuth
library, two schema validators) are for the transports this command does not serve; `src/cdc/pg-wire.ts` is its
Postgres client, as it is the change reader's.

**Why.** Chat agents reach tools over MCP. A generic Postgres MCP server already works against Mason — it speaks the
wire protocol and reads a real catalog — but it hands the model a bare "run SQL" tool: the model guesses which tables
exist and how current each copy is, and when Mason refuses a statement it sees an error string. Mason knows all three,
and each refusal's way out (the gap's HINT, `src/duck/gaps.ts`), and the CLI was already built for agents (`--json`,
exit codes, `mason help agent`). A tool error carrying the SQLSTATE and HINT is what lets a model rewrite the statement
instead of giving up; a `kept` line is what stops it presenting a copy over the poll's row limit as current. And every
statement lands in the request log under the agent's name.

**Over HTTPS, inside `mason serve`**: "An MCP server over HTTPS", below — the same session code, another transport and
another login.

**Where.** `src/cli/mcp.ts`, `src/cdc/pg-wire.ts` (`extended`, `cancel`); `tests/cli-mcp.test.ts`, `tests/pg-wire.test.ts`.

### An MCP server over HTTPS (2026-11-17, issue 1115)

**Decision.** `mason serve` serves `mason mcp`'s tools over MCP's Streamable HTTP transport, for a hosted agent
(claude.ai, ChatGPT, a team's agent platform) that cannot start a process, with Mason as an OAuth 2.1 resource server
(MCP's authorization profile). Off unless configured: `MASON_MCP_URL`, `MASON_MCP_ISSUER` and `MASON_MCP_JWKS_URL`
together, or the start is refused naming what is missing. The owner's spec (2026-11-17) decided each point below.

- **Where: `/mcp` on the port `mason serve` already listens on** (MASON_HEALTH_PORT, beside `/healthz`), so a relay in
  front forwards one port. `POST /mcp` takes one JSON-RPC message and answers it as JSON, `DELETE /mcp` ends a session,
  `GET` is 405 (Mason sends nothing of its own). The protected resource's metadata (RFC 9728) is at
  `/.well-known/oauth-protected-resource` and at RFC 9728's insertion of the public path
  (`/.well-known/oauth-protected-resource/mcp`), on that port.
- **Two eras, chosen as 2026-07-28 says a server of both chooses** ("Versioning and Compatibility": "A dual-era server
  selects its behavior from how the client opens"; built to the published text, the second review of PR 1125,
  2026-11-17). **An `initialize` is the legacy era**: 2025-11-25 (claude.ai's documentation still points at it;
  2025-06-18 and 2025-03-26 are answered too), where it opens a session (`Mcp-Session-Id`); one asking for 2026-07-28,
  which has no `initialize`, or for a version Mason does not know, is answered with 2025-11-25. **A request carrying
  2026-07-28's per-request `_meta`, or the `MCP-Protocol-Version` header 2026-07-28, is that revision's**, and is
  answered as its text says:
  - no session ("Streamable HTTP": an `Mcp-Session-Id` is ignored, none minted) and no `initialize`: each request's
    `_meta` carries `io.modelcontextprotocol/protocolVersion` and `…/clientCapabilities`, or it is `-32602`, 400 ("Base
    protocol": "_meta");
  - a version other than 2026-07-28 in `_meta`, or a header no revision of Mason's has, is `UnsupportedProtocolVersion`
    (`-32022`, 400) listing what Mason speaks ("Versioning": "Protocol version negotiation");
  - the `MCP-Protocol-Version`, `Mcp-Method` and, for `tools/call` and `resources/read`, `Mcp-Name` headers (its
    `=?base64?…?=` form decoded) must be present and equal to the body, or `HeaderMismatch` (`-32020`, 400) ("Streamable
    HTTP": "Request metadata", "Server validation");
  - `server/discover` (a server MUST: "Discovery") says the versions, the capabilities and the instructions; `tools/list`,
    `tools/call`, `resources/list`, `resources/templates/list` and `resources/read` are answered as in 2025-11-25, a
    resource not found `-32602` ("Resources": "Error handling");
  - every result carries `resultType: "complete"` and `_meta["io.modelcontextprotocol/serverInfo"]` ("Base protocol":
    "ResultType", "Per-response protocol fields"); `server/discover`, the lists and `resources/read` carry `ttlMs`
    (300,000) and `cacheScope: "public"`, since they change only with a release and are the same for every user
    ("Caching");
  - **a cancel is the client closing its request's connection** ("Streamable HTTP": "Cancellation"; "Cancellation":
    "Transport-specific cancellation"): the statement is cancelled where it runs and nothing more is written. A
    `notifications/cancelled` POST, which 2026-07-28 no longer expects on HTTP, still reaches the user's requests;
  - the client is named by `_meta`'s `io.modelcontextprotocol/clientInfo`, so `application_name` is
    `mason-mcp/<its name>`; only a request that carries none falls back to its User-Agent's first word (the first
    implementation's own choice, kept as the last fallback);
  - **not answered, 404 `-32601`** ("Streamable HTTP": "a server that does not implement the requested RPC method MUST
    respond with 404"): `ping` and `logging/setLevel` (removed by 2026-07-28); `subscriptions/listen`, since Mason's
    tools and resources never change while it runs (it declares no `listChanged` and no `subscribe`, so no notification
    would ever flow); prompts and completion (Mason declares neither). Mason sends no `notifications/message`, so a
    request's `io.modelcontextprotocol/logLevel` changes nothing, and it asks no input of the client (MRTR), so it
    requires no client capability. Answers are JSON, never an SSE stream, which the text allows ("the server MUST
    return either application/json or text/event-stream").
- **The public address is a setting, never what Mason sees.** Replicas sit behind a relay, so the address a client
  reaches is not the listen address, the Host header or X-Forwarded-*. `MASON_MCP_URL` (https, or http to this machine
  for a test) is the resource the metadata publishes, the audience every token must name EXACTLY (a string, or a list
  of it alone: a token for this and another resource is one the other could replay here), and the base of the 401's
  `WWW-Authenticate: Bearer resource_metadata="…"`. A token whose audience is the address Mason sees is refused.
- **The token**: a JWT whose `iss` is `MASON_MCP_ISSUER` exactly, signed by a key of the JWK set at `MASON_MCP_JWKS_URL`
  (configured, never discovered: one URL the operator names, at most 100 keys). An asymmetric `alg` alone (RS*, PS*, ES*, EdDSA; never `none` nor HS*, which a public key
  could forge), the `kid` a key published for signatures, of the alg's own type, `crit` refused, `exp` required, `nbf` /
  `iat` within 60 s of skew. Node's `crypto` verifies (no dependency). **Fail closed**: keys that cannot be fetched or
  read (no answer, a redirect — never followed —, too large, not JSON) refuse every token with 503. Mason issues no
  token and runs no sign-in page.
- **The keys' cache, and what a fetch costs the issuer** (the review of PR 1125, 2026-11-17). Keys are used for at most
  **5 minutes** (`KEYS_TTL_MS`), less when the JWKS answer's `Cache-Control: max-age` says less (`no-store` / `no-cache`
  read as 0), never more, and never under a minute: **a key the issuer removes is refused within 5 minutes**. Past their
  life they are never used again — **no grace period**: a fetch that fails then refuses every token (503) until one
  succeeds, as fail closed asks (a grace would let a key the issuer revoked during an outage keep signing). Fetches are
  **single-flight and at most one a minute** (`REFRESH_MIN_MS`), whatever asks — keys past their life, a `kid` they lack
  — so a burst of tokens, valid or not, costs the issuer one request a minute; **while fetches fail the wait doubles**,
  1, 2, 4, 8 minutes, **bounded at 10** (`BACKOFF_MAX_MS`), and every token meanwhile is 503 without a fetch. Before,
  a key was trusted for an hour after its removal, and 53 requests against a failing JWKS made 28 fetches.
  **An issuer outage longer than the keys' life stops the endpoint, by design**: every token is 503 ("the token could not
  be checked") until a fetch succeeds, and mason serve's log names the JWKS URL and why. The operator's step is to make
  that URL reachable from the replica; nothing in Mason extends the keys' life.
  **The keys' life, the wait between fetches and the back-off are timed on a monotonic clock** (`performance.now()`),
  never the wall clock (the second review of PR 1125, 2026-11-17): with the wall clock stepped back an hour, a key the
  issuer removed was accepted for that whole hour, and a back-off would have held every token at 503 until the clock
  caught up. A token's `exp`, `nbf` and `iat` are wall-clock times, and are read on the wall clock.
- **The user, looked up at every request.** One claim names the `mason user` (`MASON_MCP_USER_CLAIM`, default
  `mason_user`), another holds its id (`MASON_MCP_USER_ID_CLAIM`, default `mason_user_id`): the 16 hex digits `mason user
  add` made and `mason user list` shows (`mason user check` answers it too, for the operator's sign-in page). The users
  file is read for every request, never cached for the token's life (`LiveUsers.vouched`), and again by the listener
  before every statement: a user removed or disabled is refused at once, and a user removed and added again — a new id —
  refuses the old token (`user_removed`), each 403 with the command that fixes it. The client holds a valid token of the
  operator's issuer, so it is told which; the Postgres API keeps a missing user and a limited one alike for a stranger.
- **Addresses still apply, judged on the real client.** `MASON_MCP_PROXY_FROM` names the relay's addresses, read by
  `MASON_PG_PROXY_FROM`'s own reader (never every address). From a peer it names, the client is the **last entry of
  `X-Forwarded-For`** — the one that peer appended; every entry before it came to the relay from the client, which can
  write anything there. From any other peer the header is ignored and the peer is judged. A named relay's request without
  the header, or with a last entry that is not one address, is refused (400): it could not tell. **The entry is read in
  the forms relays write** (`forwardedAddress`, the review of PR 1125): a port beside it (`203.0.113.7:51234`,
  `[2001:db8::1]:443`) is dropped, and a v4-mapped address (`::ffff:203.0.113.7`, nginx on a dual-stack `[::]` listener)
  is the IPv4 client, as the relay's own peer address is when the setting is matched (`shownAddress`); a bare IPv6 address
  is read whole, never as one with a port, and anything else that is not one address (a CIDR, a name, `unknown`, a zone,
  a leading zero) is still 400. `X-Forwarded-For` rather
  than `Forwarded` (RFC 7239): it is what relays and load balancers append by default (nginx, HAProxy, cloud load
  balancers), where `Forwarded` is rarely sent, and the rule — the trusted peer's own entry, the last — is the same for
  both. A user's "connects from" ranges are judged on that address by the endpoint and, through the PROXY header the
  door's connection carries, by the listener at login and before every statement; the request log names it. No setting
  bypasses the check (an earlier draft's `MASON_MCP_FROM=token` is gone), and nothing here changes the Postgres API's.
- **Presets for a hosted agent's addresses**: the Users page's Connects from offers, under "A hosted agent's servers",
  "claude.ai" (named "Claude (Anthropic)" until issue 1155, when a person using Claude Code chose it and was refused), the outbound
  ranges Anthropic publishes for MCP tool calls (https://platform.claude.com/docs/en/api/ip-addresses, "Outbound IP
  addresses"), and "ChatGPT on the web", the file OpenAI's page of IP egress ranges
  (https://developers.openai.com/api/docs/guides/ip-addresses, "Outbound IP addresses": "ChatGPT integrations —
  Plugins, connectors, GPT Actions, and agentic commerce") names for them, https://openai.com/chatgpt-connectors.json
  (289 ranges, its `creationTime` 2026-11-06; `chatgpt-actions.json` beside it is GPT Actions' alone and not used), so a
  user held to them connects through this endpoint from that agent alone (`src/cli/address-presets.ts`, `/api/state`
  `addressPresets`). The ranges are written as a user's ranges are kept (one address without its `/32`), so a user given a
  company's list is shown as that company's ("from ChatGPT's servers (289 ranges)"), the choice names the
  company (`preset:<id>`), never a wall of CIDRs in the box, and a user takes up to 1,000 ranges (`MAX_RANGES`, 100
  before, which OpenAI's list did not fit). **They ship with the release; Mason never fetches them at run time** (a vendor's page
  changing under a run would change who connects without anyone deciding it). **How they stay up to date**:
  `scripts/connector-ranges.ts` reads each source again — a page's CIDRs under its heading, or a JSON file's
  `prefixes` (`ipv4Prefix` and `ipv6Prefix`) — and says what drifted (exit 1; 3 when a source could not be read or holds
  what is not a range: never "no drift"), and `--write` updates the module, so a change is a reviewed pull request and a release note. The
  proposal is a weekly scheduled CI job running it, which opens an issue on drift (not added: a process change is the
  owner's).
- **The same session code**: an MCP session is `mason mcp`'s `McpServer` (src/cli/mcp.ts), its messages handed to it
  whole; only how it reaches the Postgres API differs (`McpLink`). Its connections go to the run's own listener through a
  door of their own (`openLocal`, src/api/postgres/server.ts): on loopback, every connection beginning with a PROXY v2
  header naming the client, its password a secret this process alone holds with the user's id — never a user's password,
  so no other process on the machine logs in there, whatever header it sends. A cancellation is a CancelRequest for its
  statement, as over stdio.
- **Nothing off loopback in clear**: the health port is plain HTTP, so with `MASON_HEALTH_HOST` off loopback (its default
  is 0.0.0.0) the endpoint is refused unless `MASON_MCP_PLAIN=1` says TLS is terminated in front (a relay, a proxy), as
  `MASON_PG_PLAIN` says it of the Postgres API. A token never reaches a log line, an error or an answer.
- **Bounds**: a message at most 1 MiB, a token 16 KiB, a session ended after an hour unused, and a session bound to its
  user and id (another's token naming it is told it does not exist).
- **Sessions: one user never ends another's** (the review of PR 1125). At most **32 sessions a user**
  (`MAX_USER_SESSIONS`): past it the user's own least recently used session that runs nothing makes way, or, each of
  them running a request, the new one is refused 429. At most **1,000 in all** (`MAX_SESSIONS`): past it a session
  **unused for 10 minutes** (`EVICTABLE_IDLE_MS`) and running nothing makes way, whoever's — abandoned in all but name;
  its client meets a 404 and initializes again — else the new session is refused **503 with Retry-After**, never made
  by ending a session in use. Before, the oldest session made way whatever it was doing, so one user opening sessions
  ended everyone else's.
- **The health port's limits**, now that it answers whoever reaches /mcp (`HEALTH_LIMITS`, src/cli/serve.ts; not
  settings): a request's headers within **10 s**, its body within **30 s**, an idle keep-alive connection closed after
  **5 s**, at most **1,024 connections** (one past it is closed at once), and at most **256 JSON-RPC requests running**
  on /mcp (`MAX_REQUESTS`: past it 503 with Retry-After; a cancellation and a DELETE are never held to it, or a client at
  the bound could not stop what holds it there), **each request of a JSON-RPC batch counted**: a batch is admitted whole
  or refused whole (503), never in part. A body is at most 1 MiB (`MAX_BODY`). Node's `requestTimeout` times the request alone, never the answer, and
  an answer is written once its query ends, so **a tool call that runs for minutes is answered whole** (the test runs one
  twice the request timeout). **/healthz under the cap**: /mcp's running requests alone stay far under the connection
  cap, so a platform's health check is answered beside them; connections that send nothing are closed within 10 s, so
  only a flood that keeps opening connections faster than that can hold the cap, and while it does a health check can be
  refused — that is not guaranteed against, and a platform that health-checks the port should allow for a retry.

- **A JSON-RPC batch, by the revision** (the second review of PR 1125, 2026-11-17: a batch counted as one request,
  so with the bound at 4 a batch of 40 queries ran all 40 at once, and one of 8,000 grew the process by about 0.7 GB).
  The revisions disagree: **2025-03-26** says a server "MUST support receiving JSON-RPC batches"; **2025-06-18** removed
  batching ("the body of the POST request MUST be a single JSON-RPC request, notification, or response"), and
  **2025-11-25** and **2026-07-28** say the same. So a batch is taken under **2025-03-26 alone** (`BATCH_VERSION`: the
  session's agreed revision, else the `MCP-Protocol-Version` header), of at most **32 messages** (`MAX_BATCH`, and
  never more requests than `MAX_REQUESTS`), each request in it counted against `MAX_REQUESTS`; under any other revision
  it is refused **400** with JSON-RPC's `-32600` (Invalid Request), as those revisions forbid it. Refusing batches
  everywhere would have broken a revision Mason says it speaks; counting them everywhere would accept what three of the
  four forbid. A batch of notifications alone (cancellations) is never held to the bound.

- **`Origin` is validated, as MCP Streamable HTTP's MUST says** (the owner's decision, 2026-11-17, the third review of
  PR 1125). The bearer token already makes DNS rebinding harmless here — no cookie or ambient credential exists, and a
  cross-origin preflight is 401 with no CORS headers — but the MUST is cheap to meet. A request carrying `Origin` is a
  browser's and is answered only when `MASON_MCP_ORIGINS` names that origin exactly (default: none), else 403
  `origin_not_allowed` naming the setting; `Origin: null` (a sandboxed page, a file) is present and never named, so
  refused. It is judged first, before the token is read, under every revision, so a page elsewhere learns nothing of
  the token check. A request with no `Origin` is not judged: hosted agents call from their servers and desktop apps from
  their own process, and neither sends one (Node's `fetch` sends none; checked). Each entry is held at the start to the
  form a browser sends (`entry === new URL(entry).origin`, http or https, no `*`), since an entry written otherwise would
  never match; a bad entry refuses the start, said as its origin alone or not at all, never a path or a user.
- **A client never writes a line of the log** (the third review of PR 1125: a cancellation's `reason`, `bye\n[mcp]
  refused a request from …`, logged a second, forged line to `mason serve`'s stdout, the platform's log; a method held
  NEL and CSI). Every value that came from the network — a JSON-RPC method, id or reason, a header, a client's name, a
  token's claim, an error another server's answer made — reaches a log line through ONE function, `untrustedText`
  (src/lib/one-line.ts): `oneLine`'s rule, the one `serviceText` applies to a hosted service's text (every C0 and C1
  control, newline, CR, DEL, U+2028 / U+2029, the directional marks and bidi overrides as `?`), and a length cap. The
  endpoint's own `log` makes every line one line too, so a site that missed the function still cannot start a line (a
  stack is then said on one line).

**Left out.** No server-sent events: every answer is JSON. No CORS headers: an origin `MASON_MCP_ORIGINS` names is let
through, and a page that needs CORS to read the answer is not served yet. Opaque (non-JWT) tokens and token introspection are not read; no scope is required.

**Where.** `src/cli/mcp-http.ts` (the endpoint, `clientOf`), `src/cli/mcp-oauth.ts` (the settings, the token),
`src/cli/mcp.ts` (`McpServer`, `McpLink`), `src/cli/address-presets.ts`, `scripts/connector-ranges.ts`,
`src/api/postgres/server.ts` (`openLocal`), `src/api/postgres/proxy.ts` (`proxyHeaderFor`), `src/duck/users.ts`
(`LiveUsers.vouched`), `src/cli/serve.ts`; `tests/cli-mcp-http.test.ts`, `tests/cli-security.test.ts`,
`tests/serve.test.ts`, `tests/web-page.test.ts`.

### One OID for a type the source made: the catalog's (2026-11-12, issue 861)

**What.** The wire sent a column of a type the source made (an enum, a citext, a composite, a table's whole row) with
the SOURCE's OID, while the catalog Postgres (PGlite) that answers every lookup holds that type at an OID of its own.
Both count from 16384, so the catalog's pg_type could hold the source's number as another type. In a run seen,
pg_type's 16511 was the catalog's row type of a table while the wire sent 16511 for a column of the enum `other.level`.
A client that names a column by looking its RowDescription OID up in pg_type read the wrong type: pgjdbc's
`getColumnTypeName` (so Metabase, DBeaver and Tableau's JDBC path), npgsql and asyncpg all do. A Parse naming that OID
as a parameter's type was read as the other type too. Two readers had patched around the two numbers with maps of their
own: `mason_wire_type` with an override of `format_type` in the catalog's `public`, and a field's `catalogOid` beside
its wire OID for a generated table (issue 858).

**Decision (the owner's, 2026-11-12): Mason sends the CATALOG's own OID for every type, a made one included.** Mason
says a type's OID in the RowDescription, the ParameterDescription and any OID a statement answers (`::regtype`,
`pg_typeof`, `pg_attribute.atttypid`). Each of these is the analysis's, so a client's pg_type lookup always names the
right type and a Parse naming an OID Mason sent binds. The plan sends the analysis's OID as it is. `mason_wire_type`,
the `format_type` override and `catalogOid` are gone, and `mason mcp` names a column with Postgres's own `format_type`.
The source's OIDs still name the source's row types for the rewrite (`userTypes`, by name), and are never sent.

Why not the other way, the catalog holding each made type at the source's OID: a first version did that, moving the
catalog's rows (`pg_type`, `pg_attribute`, `pg_proc`, `pg_operator`, `pg_opclass` …) after its DDL. Its review found
the two places it cannot reach. A `pg_node_tree` (`pg_proc.prosqlbody`) keeps the old OID: citext's 14 functions with
a SQL body (`strpos`, `replace`, `split_part`, `translate`, `regexp_match` …) then answered `XX000 cache lookup failed
for type`. And Postgres never clears its operator-class cache in a backend (`LookupOpclassInfo`): an index on a citext
column fails every later plan over its table. Nothing in the catalog's system tables is rewritten.

**What it costs a client.** A physical read replica shares its primary's OIDs, and Mason sent the primary's: an
application that learned a made type's OID on its primary and decodes Mason's rows by it must now look the type up on
Mason, as on any other Postgres database. And Mason's OIDs for made types can move when the synced tables change: the
catalog is built again from the new schema (a table with a new enum added, say), and its types are numbered afresh.
The review measured it: a client connected across such a change keeps the names it cached for the old numbers until it
reconnects, while a new connection is always right. Built-in types never move.

**The oracle** compares a made type's OID by what each server's own pg_type names it, schema-qualified
(tests/integration/oracle/made-types.ts). A built-in type's OID, below 16384, stays held to exact equality.

**`pg_typeof`** of a made type is the catalog's `regtype` under the session's search_path (src/duck/plan.ts
`typeNames`), as Postgres names it: `other.level` where the schema is not on the path, `mood[]`, never pg_type's
`level` or `_mood`.

**Where.** `src/duck/plan.ts`, `src/duck/rewrite.ts` (`pg_typeof`), `src/api/postgres/catalog.ts`, `src/cli/mcp.ts`;
`tests/duck-type-oids.test.ts` (the collision forced on a source by `lo_create`), the oracle's `made types by their
OIDs` and `tests/integration/oracle/made-types.ts`.

### A session's settings are transactional (2026-10-30, issue 47)

`SET LOCAL` was a SET and a ROLLBACK undid none: the classifier read `is_local` and nothing used it. The issue asked for
a block's two ends; probing Postgres 18 message by message, before any code, found three things it had not:

- **A failed block reverts at the error, not at its ROLLBACK.** AbortTransaction runs AtEOXact_GUC when the error is
  raised; the block only stays open as a state. So the ParameterStatus comes with the error's ReadyForQuery (`E`), and
  the ROLLBACK reports nothing. A revert at ROLLBACK passes a test that reads `SHOW` after it and tells a driver late.
- **An implicit transaction is a transaction.** `SET a; SELECT 1/0` in one Query undoes the SET, and `SET a; ROLLBACK`
  does too, with its warning; a `BEGIN` after a SET takes the SET into the block. #46's comment and test said a request
  that failed half-way reports what its earlier statements moved: Postgres reports nothing, the value was undone.
- **A batch of Executes is a block once one completed**, on Postgres 18: the second `SET LOCAL` of a pipeline warns of
  nothing, `DISCARD ALL` after a SELECT is "cannot run inside a transaction block", not the pipeline's own message
  xact.c also holds, and a portal suspended at a row count counts as completed (the first version of this change said
  otherwise, and asserted it: the independent review measured it). Read from the wire, not the source.
- **A failed block's rule is per message, and Mason's was per statement kind.** The 25P02 check sat after a statement's
  classification, and a catalog statement never reached it in the extended protocol: it runs whole at its Bind, its rows
  kept for an Execute that returned them first, so `SELECT 1` answered inside a failed block where Postgres refuses the
  Parse. Issue 47's class, found by the same review: a state a driver reads, held at one of its entrances.

**Decision.** `vars` stays the one store every reader reads, so no reader can miss a transaction: the transaction keeps
two whole copies, what ROLLBACK restores and what COMMIT leaves, and a plain SET writes its one name through to the
second. That is Postgres's per-GUC stack (GUC_SET, GUC_LOCAL, GUC_SET_LOCAL) at one level, a value's whole history being
two strings; with savepoints it would be a list of these. An overlay of LOCAL values was the other shape, and every
reader would have had to read it. A placeholder's definition is no value (Postgres keeps it defined, `''`), so it is
written into both copies when a statement names it. `set_config(…, true)` needed one word in the classifier.

Each of the four sites that failed a transaction would have had to undo the settings, so they became one
(`abortTransaction`), held by `tests/conventions.test.ts`. The oracle's setting scripts hold each step's whole reply:
`ask` sees rows, and nothing here but SHOW is a row. On main 80 of the 95 scripts differed.

**Where.** `src/api/postgres/server.ts` (`settingsTx`, `applySetting`, `endTransaction`, `abortTransaction`,
`implicitBlock`), `translate.ts`; `tests/duck-wire.test.ts`, `tests/integration/oracle/setting-scripts.ts`.

## Observability (2026-10-27 – 2026-10-30)

**Decision.** Every run keeps its history in its own file — the request log (below), the sync's events, a usage
sample a minute and each copy's size every 10 minutes — and the commands (`mason status`, `mason logs`, `mason usage`)
and `mason start`'s web page (`mason ui`) render the same JSON. The plan, the endpoints and the access options are
docs/OBSERVABILITY.md; the page's rules are .claude/rules/web-ui.md; the numbers of its architecture review are
docs/OBSERVABILITY.md "Architecture review".

**The page's look, as it was decided.** A first palette of black bands and a dark orange read as dated, and its hard
stepped shadows as heavy: the owner kept the type (Geist Mono, Geist Sans, Zilla Slab) and asked for other colours,
so the page is a stone white with one patina accent and a hairline-and-soft-shadow step. A copy's bar was first a
course of bricks; the owner found it read as noise, and it is a plain line with its % at the end. A first chart set
its title into its frame, where "Statements an hour" overflowed the card; the title is the card's now. The owner's
rule for clicks — "clicking buttons in a table should not shift it around" — is why every question, form and answer
is a popover, every changing label keeps the room of its longest, and the Tables and Users lists have fixed columns
(a disabled user's "Disabled <when>" once widened Users' Status column).

**The ranges.** The views share one time range. Now (the last 15 minutes, read every few seconds) was the default,
and every other range was read once and held still, with when it was read and Refresh: a person comparing a past
hour would want it to stay put. On 2026-11-13 the owner asked why every range could not be live: each ends now, and
one held still read as stale. Every range is live since, and Now is "Last 15 mins". A longer range's reads scan more
of the logs and move less in a few seconds, so 24 hours is read every 30 s and a week or more every minute. The Overview's links carry the range of what their card counts (24 hours; the sync's
failures 7 days): with Now the default, a card of 12 failed statements once landed on an empty 15 minutes.

**Measured.** A copy's size from `pragma_storage_info`: 61–72 ms cold on 30 M rows × 14 columns, metadata only but
growing with rows × columns, so it is sampled every 10 minutes, never per request; `duckdb_memory()` under 1 ms. A
`count(*)` after a stream batch that wrote by key was a scan, 12 ms on 20 M rows, so a copy's rows are kept by the
batch's own inserts less its deletes. A copy with no persistent block yet (its rows still in the write-ahead log) was
measured "0.0 KiB" for 5,000 rows, so it is not measured until it has one — and since Mason never checkpointed, a small
copy may not have one for the life of a run (issue 815); the sampler never checkpoints to give it one (the owner,
2026-11-11: "Measurements", "A small table's size"), and the page and `mason usage` say why it has no size; and the
file's block size read without
`current_database()` was the in-memory catalog's 0, which made every copy 0 B. The synced data's file is the file and
its write-ahead log (src/duck/file-bytes.ts, the one reader): the file alone read 12 KiB beside a log of 1.3 MB.

**`/metrics`: numbers only, no auth (2026-10-30).** Of the three ways docs/OBSERVABILITY.md "Access" costed to give a
DevOps team more than `/healthz`, the owner chose to build C first: `GET /metrics` on `mason serve`'s health port, in
Prometheus's text format, because a team that runs Prometheus scrapes it with three lines of config and alerts with
the rules it already writes, and it costs a day where A and B cost two and four. It takes NO credential, as `/healthz`
takes none: the health port is reached by the platform's probes and scrapers, which carry no secret, and asking for
one would make it A. That is safe only because it serves numbers alone — counts, lag, ages, sizes — and never a name
(no table, column, user, client or host, not even as a label) nor a statement's text: a real database's structure is
confidential, and a label is a value too. Per-table and per-user detail, and the statements, wait for A or B behind a
secret. Every number is one `/api/state` or a usage sample already computes (`metricsFacts`: `usageFacts`, the
sampler's counter beside its interval's, fed by the one `record` path, and its last p50 / p95), so a scrape and
`mason status` cannot disagree; the statements are a counter kept in the process, never counted from the request log
at each scrape, so it never goes down between two scrapes — it counts every statement the listener answered, so after
the request log lost rows it could not write (said in the log, `lost` streaks) it exceeds what `mason status` and
`mason usage` count by those rows. A number not known is absent, never 0 (a stream's lag where nothing streams) and
never NaN (which no alert compares true): a family is whole or absent. A SCRAPE NEVER REACHES THE SOURCE (the
review's blocker: the first cut read the stream's position as `mason status` does, a connection and a SELECT on the
production database per scrape at most every 5 s, from a GET anyone on the health port may loop): the position and
the slot are read as the sampler last cached them (`streamStatus({ refresh: false })`), and a number cached longer
ago than two samples, or a p50 / p95 of a sample that could not be taken, is absent rather than stale. While Mason starts or stops it answers 200 with
`mason_ready 0`: whether it is up is the probe's question, and a scrape that errored during every deploy's first
seconds would page someone for nothing.

**Where.** `src/duck/{requests,events,usage,history}.ts`, `src/cli/{run-server,usage,commands,metrics}.ts`, `src/web/`;
`tests/duck-{requests,events,usage,history}.test.ts`, `tests/cli-run-server.test.ts`, `tests/cli-metrics.test.ts`, `tests/web-page.test.ts`.

## The request log

**Decision.** Every statement DuckDB answered and every refusal or failure (a Parse, a Bind, a syntax error, a refused
catalog read, a bad password) is a row of `_mason.requests` in `.mason/duck.db`; an answered catalog read, SET, SHOW or
BEGIN is chatter and is not. Its columns: `request_id`, `seq`, `started_at`, `duration_ms`, `session`,
`application_name`, `token_name` (a NAME, never the token), `user_name`, `method`, `sqlstate`, `message`, `detail`,
`hint`, `rows`, `query` (cut at 64 KiB, `query_truncated`) and `json_reads` ("Stored JSON paths" 1.). Written in batches
(a second or 1,000 rows) on a connection of its own, never the writer's turn; a failed write is said and fails no
statement; kept `MASON_HISTORY_DAYS` (7) days; read only through the command server; ordered by `started_at`, `seq`.

**Why.** A BI tool met an error on the test server and nothing could be found afterwards: the run threw the rows away
(`record: () => undefined`). A swap or a stream batch may hold the writer for seconds. With a random uuid and a
millisecond clock, a refused login and the statement before it read back in either order until `seq`. **Where.**
`src/duck/requests.ts`, `src/api/postgres/server.ts` (`recordRequest`); `tests/duck-requests.test.ts`.

## The CLI and the project

`.claude/rules/cli.md` has the rules. The decisions with a measurement or an incident behind them:

- **One sources file** (`src/cli/sources.ts`): `mason/sources/<name>.yml`, `url: ${DATABASE_URL}` (the URL stays in
  `.env`) and `tables`. Types are read from the database at every start, never written: a type in the file would be a
  second account of the source, wrong the day a migration runs. `mason add` / `remove` splice one entry, comments kept,
  and check a `--key` against the database first (a `key:` with duplicates had failed the copy, retried for ever).
- **A supervisor** (`src/cli/supervise.ts`) restarts a run that dies once ready: same port, waits of 1, 2, 5, 15 and 30 s,
  given up after 5 in 10 minutes; it records its pid so `mason stop` between restarts reaches it (stop had said "not
  running" and the run came back seconds later). DuckDB recovers from its WAL, so a restart is seconds, no fresh copy.

### The demo database (2026-10-27)

**Decision.** `mason init demo` makes an ordinary project whose database Mason hosts itself: PGlite (Postgres 18 in
WebAssembly, already a dependency for the catalog) persisted in `.mason/demo/`, seeded with a small shop schema at its
first open, served by the `mason start` process on a loopback port over the Postgres wire protocol, and changed every
`MASON_DEMO_CHANGE_MS` (5 s) by a writer in the run. The project's files are the usual ones — `url: ${DATABASE_URL}`,
three of the four tables added, the demo's URL in `.env` — with `demo: true` in its config. The fourth, `order_items`,
is left out of the sources file (2026-10-28, `DEMO_TABLE_TO_ADD` in `src/demo/seed.ts`): the first thing a person does
after `mason start` is a real `mason add` (or the web page's Add), and they see a copy begin; its foreign keys' targets
are among the three, so it joins cleanly when it lands, and the writer keeps inserting into it in the database meanwhile. The port is chosen free at init and kept
in that URL alone; the run reads it back from the resolved URL (`src/cli/demo.ts` `demoPort`). It is read by polling
only: a table whose `sync:` is `replication` in a demo project's sources file is refused before anything starts.

**Why.** A first try should need nothing installed: no Docker, no Postgres, no database of one's own to point at.
PGlite is a real Postgres (its catalog, its types, its `xmin`) already in the package, where a fixture of rows would be a
second account of what a source is. It is reached over the wire, not through PGlite's own API, because the demo must run
the read path production runs — `checkSource`, the chunked copy, the poll, the catalog read when asked — or it would show
a Mason no one deploys. Polling only, because PGlite has no WAL sender: there is no change log to stream. The port lives in
one place because two records of it (the URL and a config field) would disagree the day a person edits `.env`; an edited
URL is refused by the run with the way out. `mason destroy` removes `.mason/demo/` with the copy and keeps `demo: true`,
so the next start seeds it again. **Where.** `src/cli/demo.ts`, `src/demo/source.ts`, `src/cli/init.ts`, `src/cli/dev.ts`;
`tests/cli-demo.test.ts`, `tests/cli-project.test.ts`.

## Operating it

### Facts said as facts (2026-11-12, issue 888)

**Decision (the owner).** A database on another machine is no longer a stop that wants `--remote` (gone, with the
config's `remote`): `mason init` and `mason start` carry on and say it as one line of information (`REMOTE_NOTE`). That
it is the main database, not a read replica, is information too, said by `mason init` and by `mason start` until a first
sync is done (`sourceNotes`, `PRIMARY_NOTE`, src/cli/preflight.ts; `Sync.copiedSources`, the ledger as read at open).
`mason status` warns of neither, and its Database line says which it is, as the page's facts card does from
`source.standby`, never from a warning's words (#898's `saidAsFact` filter is gone). PUBLIC's default CREATE on schema
public before Postgres 15 is a line of information in `mason doctor`, never a warning: the role its way out makes would
hold it too. A password in `mason init`'s URL is a `Tip:`. **Why.** Each made a normal fact read as a risk, or repeated
it at every run, and people were scared off for no reason. The synced data's folder is made 0700, so "no access control
beyond this machine's" overstated it.

### The catalog read when asked (2026-11-12, issue 890)

**Decision (the owner).** A run reads the database's catalog again only when something asks — `/api/state` (the
commands and the page), a table's columns or Sync choice, an add or a remove — never on a timer (`sourceCatalog`,
src/cli/source-catalog.ts). What shows it reuses a read under a minute old and waits at most 2 s for a new one; what
acts on it reads it after it asked, waits for that read at most 20 s, and says when the read failed (and why) or still
runs, never answering from the read before; the read waits on a lock at most 2 s (`lock_timeout`), and on nothing else
short, since a catalog of 10,000 tables takes 76 s to read (the review and re-check of PR 900: a read queued behind a
migration's lock left `/api/state` answering nothing, an add was refused a table made a moment before or answered from
the read before, and a 20 s statement limit left a 6,500-table catalog never read again). The second re-check: an
add's two steps each began a read, so a 44 s catalog was never added to; an actor was handed a read begun before it
asked; eleven reads ran on the source at once; and a silent connection held every add for 15 minutes. So a read is
given only to actors that asked before it began, one runs at a time (the next shared by all who ask meanwhile), an
act carries its read's number across its requests (one read for a whole `mason add`), and a read is told slow from
silent by its progress (`stallWatch`): while bytes arrive on its connection nothing is asked; after 15 s of none the
database is asked about the read's session, within 10 s, on a connection of its own — working on it is slow, idle or
gone or waiting to send results that never arrive (`ClientWrite`) is silent; and when the database cannot be asked
either (a source that stopped answering altogether: a check made by the database's word alone was "couldn't tell" for
the whole 15 minutes, the third re-check), a minute with neither bytes nor the database's word is silent. A silent read
ends, said as such; the actor runs it again and the next read begins. The review at 0d5a63fc: behind a pooler (PgBouncer,
Supavisor, Neon's proxy), BackendKeyData carries the pooler's id, not the backend's, so the check asked
`pg_stat_activity` about a process that does not exist, judged the session gone, and ended every read of a large
catalog after 15 s, its query left running on the source; and "fresh" counted from when a read began, so a read over a
minute was stale as it ended and one `mason add` read the catalog twice. So the read's session is found by what it runs:
each statement begins with a comment of the read's own (a random id and the statement's number), which `pg_stat_activity`
shows whatever the pooler; a read given up on is cancelled on the database, by a CancelRequest sent the way its
connection came (a pooler maps its own key, as for any client), before its connection closes; a read is fresh for a
minute after it ENDS; and an add's or a remove's answer carries the read it acted on, never a second.
`tests/integration/cli-catalog-pooler.itest.ts` reads through a proxy that rewrites the id. The re-check at 6d60906b:
the read's session `SET lock_timeout` stayed on the server connection, and a pooler in transaction mode (PgBouncer's
`pool_mode = transaction`, Supabase's default pooler URL) resets nothing between clients, so an application's next
connections were given a 2 s lock limit for up to an hour, and its query failed on another session's lock. So the read
is one `BEGIN READ ONLY` transaction with `SET LOCAL lock_timeout`, which ends with it whatever the pooler: COMMIT when
it succeeds, ROLLBACK after a failure while the connection answers, else its close (Postgres rolls back a transaction
whose client is gone, and a pooler closes a server connection left in one). A run never changes a setting of a session
it does not own to its end. `tests/integration/cli-catalog-txpool.itest.ts`. **Why.** The 10-second timer connected about 8,640 times
a day whatever each table's sync, so a serverless compute (Neon, Aurora Serverless) never suspended with every table
`sync: off`. A failed read keeps the last one and is said in the log, and is not tried again within the minute.
`tests/integration/cli-catalog-read.itest.ts` counts the run's connections over an idle window.

### A server's web page: `mason ui --ssh` (2026-10-31, issue 107)

**Decision.** The tunnel is ssh's stdio to a bridge beside the run (`mason ui --bridge`, `src/cli/ui-ssh.ts`), not `ssh -L`.
Why: Docker publishes to a container's network address, never its loopback, so `-L` needed the page off loopback, and
what keeps the page safe without TLS or a login is that it never is. A bridge inside the container makes a host and a
container one route, with nothing published. Frames multiplex every browser connection over one ssh connection, as
one per socket would be six hardware-token touches for a page. **The run's token never leaves the server**: the laptop
gets a one-use ticket, as the URL a browser opens is on a command line, and a tunnel is what adds a Host to the guard,
by its port, for as long as its connection lasts (`PageTunnel`), never a wider rule. Under `mason serve` a sources file
that cannot be written takes Add and Remove off the page (`sourcesReadOnly`), since a control that can only fail must
be absent. Run with real OpenSSH and sshd on one machine, host and container; a real network and SSM, IAP and Bastion are unverified (docs/WEB-UI.md).

### On a server: `mason serve` and the image

**Decision.** `mason serve` is `mason start --attach`'s run configured by the environment alone (`DATABASE_URL`,
`MASON_API_KEY`, `MASON_PROJECT`, `MASON_DATA`, `MASON_NAME`, `MASON_PG_*`), every bad setting on one
report, the log on stdout, SIGTERM its stop (tini PID 1). `GET /healthz` (`MASON_HEALTH_PORT`, 4140) is 503 until the run
answers, counts only (it takes no credential). The image (`docker/mason-data.Dockerfile`) is node:26-slim, CI's Node ("The Node CI runs on"), with
the copy's extensions installed at build as the npm CLI has them ("The copy's extensions ship with Mason"; closed egress
still copies); one replica, stop-then-start deploys;
`deploy/mason-data/compose.yml` the quickstart. `version()` is `PostgreSQL 18.6 (mason-data <version>) …`, Postgres first
since tools parse it. Item 1 of the server's plan was a login that does not expire: `mason user` ("Users").

**Why.** A first start is 503 for ~15 s idle (14 s on the host, 15.7 s in the image), 13 s of it ONE query sorting every
code point under the collation (kept in the copy: a restart is healthy in 0.5 s); at load 31 it took ~2.5 minutes, so
the HEALTHCHECK start period is 2 minutes plus three checks 15 s apart. One replica: DuckDB's file lock admits no reader
process beside the writer. Not built: Let's Encrypt, an SSH tunnel, readers over shared
storage, measuring where the catalog's ~820 MB goes. **Where.** `src/cli/serve.ts`; `tests/serve.test.ts`,
`tests/integration/duck-serve.itest.ts`.

### The copy's extensions ship with Mason (2026-10-29)

**Decision.** DuckDB bundles neither extension Mason needs — `postgres` (the copy reads the source through it) nor
`inet` (a text cast to inet, `s::inet`, reaches DuckDB's CAST and autoloads it) — and by default downloads each from
its repository at the first statement that needs it: a laptop offline at its first copy could not copy, and a server
fetched code at run time. Both now ship as ONE npm PACKAGE PER PLATFORM, `@mason-data/extensions-<platform>`
(darwin-arm64, darwin-x64, linux-arm64, linux-x64, win32-x64), optional dependencies of `@mason-data/cli` with
`os` / `cpu` / `libc`, as DuckDB's node bindings ship their binary (`src/duck/extensions.ts`). With the package found,
the instance's `extension_directory` is the package's folder and autoinstall is off: `LOAD postgres` and the inet
autoload read it, nothing is installed or downloaded, and the folder may be read-only. Without it (`--omit=optional`,
musl, Windows on arm64, a checkout) DuckDB's own install runs, said with the reason; `mason doctor` probes which.

**Why these choices.** `extension_directory` over `LOAD '<path>'`: a LOAD by path loads that file, and the inet cast's
autoload still looked in `~/.duckdb` (measured: the cast then tried to download). The official extensions are signed,
and DuckDB checks the signature at every LOAD with `allow_unsigned_extensions` off (measured, DuckDB 2.0: both load
from a read-only folder with no `.info` file). The files are pinned by sha256 and size in `cli/extensions.json` (DuckDB
publishes no checksum list: the pin is what was fetched once and read, and `node cli/extensions.ts --pin` makes the next
for a new engine), and `@duckdb/node-api` is pinned exactly, since a range could install an engine the packages hold no
files for. The image uses the same package rather than an INSTALL at build: one way for both, every file held to its
pin, `inet` too (the INSTALL had only `postgres`), and found by path, never under `$HOME`, which a container run as
another uid does not have. `cli/` has no lock of its own: `npm ci` there refuses a lock without the platform packages,
and they are published in the same release run as the CLI.

**Measured, DuckDB v2.0.0** (each package holds both files; a user downloads one):

| platform | postgres | inet | packed | installed |
|---|---|---|---|---|
| darwin-arm64 | 45.9 MB | 11.3 MB | 17.0 MiB | 54.6 MiB |
| darwin-x64 | 47.6 MB | 11.3 MB | 17.6 MiB | 56.3 MiB |
| linux-arm64 | 56.5 MB | 14.6 MB | 21.1 MiB | 67.8 MiB |
| linux-x64 | 59.2 MB | 14.9 MB | 22.4 MiB | 70.7 MiB |
| win32-x64 | 52.1 MB | 46.4 MB | 31.0 MiB | 93.9 MiB |

A machine's first copy downloaded the postgres extension anyway, so what an install adds is the inet extension (and
the download moves from the first copy to `npm install`).

### Memory and the machine

DuckDB's limit is half the RAM (its own 80 % let the system kill the run), in one process with V8 and two PGlites; a
wide JSON column is disk-bound past RAM (the test server, a 28 GB table: `payload->>'key' IS NOT NULL` over 22 M rows
93.5 s, against 15 s on a ClickHouse beside it): `.claude/rules/duck-memory.md` "Memory and the machine". **What a copy costs
the queries beside it is page-cache eviction, not CPU** (the test server, five runs of a weekly chart over 22 M rows, Q1,
and a 7-day count over 196 M rows, Q2):

| beside the queries | Q1 | Q2 |
|---|---|---|
| nothing | 1.0 – 1.25 s | 0.19 – 0.36 s |
| CPU load only (an in-memory DuckDB) / the same at nice 19 in its own autogroup | 1.85 – 2.15 s (+85 %) / 1.35 – 1.9 s | |
| the disk saturated by O_DIRECT writes | no change | no change |
| BUFFERED writes evicting the page cache (9 → 2 GiB) | up to 8.0 s | up to 9.9 s |
| a real re-copy of the 22 M-row table | 4.1 – 4.5 s | |

So a copy's writes in flight are bounded (a chunk per reader). It does not yield between chunks: nothing counts the
statements in flight, and DuckDB 2.0 has no per-connection thread or priority control (`SET SESSION threads` is refused).

### Memory: the room outside the engine's limit (2026-11-02, issue 301)

**Decision.** DuckDB's default limit is half the memory, or what leaves `OUTSIDE_RESERVE_BYTES` (2.5 GiB) beside it
when that is less, never under `MIN_SHARE_BYTES` (128 MiB) (`src/duck/store.ts` `defaultMemoryLimit`; every text that
states the default reads `DEFAULT_MEMORY_RULE` or the constants). With `MASON_DUCKDB_MEMORY` unset, a start under
`MEMORY_FLOOR_BYTES` (3 GiB) goes on and WARNS, never refuses (Tom, on PR 382, 2026-11-02: the branch first refused
it): `memoryWarning` is the one text, said in the run's log at its start, in `mason status` and its `--json`
`warnings` while it runs, and in mason doctor's memory line, a warning and never a failure. Only a value that is not an
amount is refused (`memoryProblems`), as on main. Set, the variable is the operator's word at any size. From 5 GiB up
the default is half, as before.

**Why.** The limit counts DuckDB's buffers only. Beside them, in one process: V8's heaps, the catalog's PGlite (started
at the run's start, ~0.26 GiB of WebAssembly memory an instance in this run), the pg-eval PGlite (started by the
first `__mason_pg_*` call, never stopped, and WebAssembly memory never shrinks), and DuckDB's own memory its buffer
manager does not count. Under half, the kernel killed the whole run (exit 137, `OOMKilled` true) at every size tried.

**The measurement** (synthetic only; the mason-data image on node:24-slim, Node 24.22.1, built from main at 7367201 and
from the branch; `docker run --memory=<n> --memory-swap=<n> --cpus 4` beside a postgres:18 with `wal_level=logical` on
a docker network; a laptop under other sessions' load). The source: `public.events`, 1.5 M rows with a ~1.5 kB jsonb
of 40 keys (3.0 GB in Postgres), `sync: replication`. The path: the first sync; the issue's two generated tables
(`requests` grouping by `tenant_id, coalesce(request_key, id)` with `latest(… ORDER BY started_at, id)`, and
`daily_durations` with `percentile_cont(0.95)` over it) built with 4 idle psql sessions open; 2 minutes of `UPDATE … SET
status = 'failed', payload = payload || '{"retried": true}'` of 6, 60 and 1000 rows in turn, committed one by one, the
stream applying them; beside them and after them, through the listener: a tool's `pg_class` introspection, a group by
tenant, a group by `payload->>'h07'`, the latest 100 rows with the payload, the generated table's days, and `count(DISTINCT
substr(started_at::text, 1, 10)::date)`, which reaches the pg-eval worker. Every 2 s: the cgroup's `memory.current`,
`memory.peak` and `memory.stat` anon and file, and each thread's `process.memoryUsage()` (a preload); the engine's own
count from the usage samples (`duckdb_memory()`, a minute apart).

| container | image | limit | verdict | where | peak anon / process RSS |
|---|---|---|---|---|---|
| 1 GiB | main | 512MiB (half) | killed | the start (the first sync) | 934 MiB / 1107 MiB |
| 1.5 GiB | main | 768MiB | killed | the group by a JSON key, beside the writes | 1469 / 1572 |
| 2 GiB | main | 1024MiB | killed | the pg-eval statement beside the writes | 1820 / 2020 |
| 3 GiB, twice | main | 1536MiB | killed, both | the pg-eval statement beside the writes | 3042 / 3095 |
| 3 GiB | main, `MASON_DUCKDB_MEMORY=256MiB` | 256MiB | the whole path | (one statement 53200 at that limit) | 2294 / 2588 |
| 2 GiB, 2.5 GiB | the branch's first head | — | refused, exit 1, nothing killed | before anything was written | — |
| 2 GiB | the warning's head, 3 runs at once | 256MiB | the whole path (one 53200: the group by a JSON key) | | 1737 / 1865 |
| 2 GiB | the same, `MASON_DUCKDB_MEMORY=512MiB` (the old quarter) | 512MiB | killed | beside the writes | 2022 / 2069 |
| 2 GiB | the same, `=128MiB`, alone | 128MiB | the whole path (the same one 53200) | | 1603 / 1705 |
| 1.5 GiB | the same, 3 runs at once | 256MiB | killed | the generated tables' build | 1506 / 1510 |
| 1.5 GiB | the same, alone | 256MiB | killed | beside the writes | 1500 / 1533 |
| 1.5 GiB | the same, `=128MiB`, alone | 128MiB | killed, after every statement was answered (the same one 53200) | the statements after the writes | 1509 / 1509 |
| 3 GiB (the floor) | the merged head on **Node 26.13.0** | 512MiB | the whole path, every statement answered | | 2385 / 2472 |
| 2 GiB | the same, Node 26 | 128MiB | the whole path (the same one 53200) | | 1773 / 1975 |
| 2 GiB | the same, Node 26, host load ~60 | 128MiB | not killed; the first sync past its 20 min bound, both generated tables refused when the catalog's start timed out (issue 409) | the first sync | 1749 (peak) |
| 1.5 GiB | the same, Node 26 | 128MiB | killed | beside the writes | 1434 / 1503 |
| 3 GiB (the floor) | branch | 512MiB | the whole path, every statement answered | | 1994 / 2131 |
| 4 GiB | branch | 1536MiB | the whole path, every statement answered | | 3089 / 3279 |

**What lies outside the limit**, by difference: with the limit at 256MiB the process reached 2.59 GiB at the pg-eval
statement, so 2.3 GiB was outside the limit. At that moment the pg-eval worker's `external` was 509 MB, the catalog's
259 MB, a third worker's 144 MB, the main thread's heap 157-203 MB and the executor's 71 MB; about 1 GiB is native memory
nobody counts (DuckDB's allocations outside its buffer manager, the allocator's arenas across the engine's and libuv's
threads, V8's code). The main thread's heap reached 621 MB during a build, not explained. The catalog cannot be "never
started" on this path: the run starts it at its start (0 tables) and replaces it as tables appear. `OUTSIDE_RESERVE_BYTES`
is the 2.3 GiB with ~10 % margin; at the floor and at 4 GiB the room used outside was 1.6-1.7 GiB, under it.

**The share under the floor** is what let the run last longest: at 2 GiB the whole path ran with 128MiB and with
256MiB, and the old quarter (512MiB) was killed; at 1.5 GiB every share was killed, 128MiB last, after every statement
was answered, 256MiB in the writes. Both shares answered the same statements (the group by a JSON key failed alone,
53200, at each). So `MIN_SHARE_BYTES` is 128MiB. Nothing under 128MiB was measured, and nothing under 1.5 GiB ran the
whole path: under the floor the warning stays true at every share. One run each, on a laptop under load.

**On Node 26** (the image's Node since PR 368; the runs above were Node 24.22.1), the merged head held all three
constants: at the floor the whole path ran with every statement answered, the room used outside the limit about
1.96 GiB (2472 MiB RSS less 512MiB), under the reserve; at 2 GiB the 128MiB share ran the whole path; 1.5 GiB was
killed, under the floor where the warning says it may be. The pg-eval and catalog WebAssembly memory read lower on
Node 26 (external ~0.25 GB against ~0.72 GB) and native memory higher, so the sum moved less than its parts.

**Not known, and filed:** stopping the pg-eval worker when idle (issue 374), where the ~1 GiB of native memory goes
(issue 375), a CI job that runs the image under a memory limit (issue 376). Issue 96 (a first sync's 53200 on large
out-of-line values) is a different failure, not folded in. Detector: the unit tests hold the rule, the floor and the one
warning (`tests/cli-doctor.test.ts`, `tests/serve.test.ts`, `tests/cli-state-matrix.test.ts`: a start under the floor
STARTS, and says the warning once in the log, in `mason status` and in mason doctor); nothing in CI runs a
container under a limit (issue 376), so a change that grows the memory outside the limit measures the constants again.

### What stands between this and production

1. A self-signed certificate only encrypts; a verifying client needs a CA's (`MASON_PG_TLS_CERT` / `_KEY`).
2. Every login reads every copied table: no per-user or per-tenant scope.
3. The poll scans every polled table every poll, so only tables under 1,000,000 rows are polled ("The poll").
4. A numeric of more than 38 digits, or holding NaN / Infinity, is a double (15 digits).
5. No copy has an index ("Heap order, no index").
6. A statement can fail on DuckDB where Postgres's plan filtered the failing rows out first (fixed for FILTER only).
7. The gaps ([`docs/SQL-SUPPORT.md`](SQL-SUPPORT.md)).
8. A wide JSON column is disk-bound past RAM; stored paths help only a path read again ("Memory and the machine").
9. On a laptop a large copy and a BI query share half the RAM; what cannot spill fails with 53200, the run goes on.
10. A table being caught up holds its decoded changes in Node's heap (`held`): unbounded for a migration meanwhile.
11. A copy's catch-up is ONE poll, neither chunked nor resumable (a transaction held open on the source moves the rows
    since into it; a copy resumed days later catches up days), and a copy neither pauses for a smaller table nor yields.

### The Node CI runs on (2026-10-30)

**Incident.** From 2026-10-29 CI's `checks` job failed one test file after every test in it had passed, at the file's
exit: `# Check failed: jit_page_->allocations_.erase(addr) == 1.` in `ThreadIsolation::UnregisterWasmAllocation`, on
Node 24.22.1. Five runs in two days on five unrelated branches (about one `checks` run in thirteen), always a file that
loads WebAssembly: `tests/duck-json-columns.test.ts` three times, `tests/postgres-api/catalog.test.ts` twice. It is a
V8 bug, nodejs/node#66366: V8 13.6 (Node 24) keeps the wasm-to-JS import wrappers in ONE cache for every isolate of a
process, and a wrapper the wasm code GC is freeing can be looked up by another thread and freed a second time; fixed in
V8 by 9b8ca54d5a ("Fix lookup of wrappers marked is_dying"), in Node 26's V8 and absent from Node 22's (whose wrappers
are per isolate), and in no Node 24 release yet (backport nodejs/node#66376, open). Mason meets it by design: PGlite on
the catalog's worker and the function worker, libpg-query on the parser's, each its own isolate in one process, and a
worker terminated whenever a catalog stops, is replaced or idles out, or the process ends.

**Decision.** Every workflow runs Node 26 (`ci.yml`, `release.yml`), held by `tests/conventions.test.ts` ("no workflow
runs Node 24"). Closing every instance before the exit was not it: both files already stop every catalog they start
and close every PGlite they open (`finally`), and stop the parser in `after`, and the death of an instance is what
feeds the code GC that races: closing earlier moves the race, it does not remove it.
`--no-wasm-code-gc` does make the double free unreachable on Node 24 (V8 13.6 frees a wrapper only through the code
GC's `DecRefOnDeadCode`, which the flag never triggers), but it reaches only the processes `node --test` starts: Node
refuses it in `NODE_OPTIONS`, so the `mason` children the CLI tests spawn and the integration jobs' `mason serve` would
still run with the bug. Node 26 removes the code that races, in every process CI starts.

**Measured**, on CI's runner (ubuntu x64, 4 cores), the two files it hit run as three processes at once
(`duck-json-columns` twice, `catalog` once) beside one CPU-bound process, in a loop for 15 minutes, 15 jobs an arm:

| arm | file processes | the CHECK | jobs it failed |
|---|---|---|---|
| Node 24.22.1 | 537 | 9 (5 `duck-json-columns`, 4 `catalog`), the CI frames to the address | 7 of 15 |
| Node 26.13 | 621 | 0 | 0 of 15 |
| Node 24.22.1, `--no-wasm-code-gc` | 522 | 0 | 0 of 15 (one timing flake) |

At Node 24's 1.7 %, none in 621 is a chance of about 3 in 100,000. A full suite does not show it on demand: none in 20
full suites on each of the three arms (the suite is green on 26), none in 120 runs of `duck-json-columns` in an arm64
container under 1 and 2 CPUs on Node 24 and 26, none in 20 runs of a PGlite and libpg-query worker churn under
`--stress-wasm-code-gc` there. Upstream's reporter: 0 in 191 processes with the two V8 commits on Node 24, 8 in 149
without, and none on Node 26.10.

**Still true.** A user's own Node 24 still carries the bug, and a run terminates a catalog worker at every idle stop:
there it is a rare abort that `mason start`'s supervisor restarts (cli/README.md "Requirements" says so). Lift the
guard when a Node 24 release carries nodejs/node#66376.

**The image (2026-11-02, issue 67).** The image ran `node:24-slim` after CI had left it, so the crash CI no longer saw
was still the image's, where `mason serve` stops the catalog's worker at every idle stop and the platform restarts what
aborts. Tom chose the first of the issue's two options: the image runs CI's Node, `node:26-slim` (Debian 13), never
`--no-wasm-code-gc` on Node 24, which covers the one known fault only. `tests/conventions.test.ts` ("the image runs the
Node CI runs") holds the major of every `FROM node:…` in the Dockerfile EQUAL to `ciFacts(ci.yml).nodeMajor`
(scripts/gate.ts), so the two cannot drift either way, and a tag that names no major is refused; ci.yml's `image` job
loads the engine's native bindings, PGlite and libpg-query inside the built image and has each answer a statement,
which `mason --version` never did. **Measured** on an arm64 Mac at load 6 to 11, the same smoke start on each image: a
throwaway postgres:18 with a synthetic 5,000-row table synced by the stream, four aggregates and an
`information_schema.columns` read equal to Postgres's, an insert seen after `mason wait`, `docker stop` in 2.4 s (Node
26.13.0) and 2.6 s (Node 24.22.1), healthy after 81.8 s and 84.0 s (the first start's read of the database's collation),
no `Check failed` in either log. `Check failed: end > addr`, seen once on Node 24 on an arm64 Mac at load ~114, was not
met again and is not explained: it is not claimed to be this bug, nor fixed.

**Match CI's tools before testing (2026-11-07).** A local run on another Node is a guess at CI. On Node 22,
`tests/cli-ui-ssh.test.ts` cancels most of its tests, so PRs 725 and 728 could only be read there. So a session first
installs what CI runs and the machine lacks (Node 26 from nodejs.org, its `SHASUMS256.txt` checked, first on `PATH`;
`psql`; a Postgres for the integration tests).

### The turn (2026-10-31, issue 127)

**Measured** on a synthetic 17 M-row table, 10 cores: while `to_char` ran, a probe on the executor's thread saw 999 function
calls between two turns of its loop, each turn 2.2 to 3.3 s, 9 turns in the statement's 8,301 calls; CPU equal to wall
time. A `select 1 from small limit 1` needs about eight turns, and took 22 s (31 s beside `@>`, up to 17 s beside a
numeric bin; a real deployment saw 37 to 57 s). The binding (`duckdb_thread_callback.h`, v2.0.0-r.1) gives each scalar
function one thread-safe function and blocks the calling thread until the synchronous JavaScript returns; Node's
dispatch stops at an empty queue or 1,000 calls, and with two callers the queue is never empty.

**The decision:** a thread leaves the running queue between two calls, so the queue can empty. `__mason_turn` is a second
thread-safe function, called before each vector; a thread that finished a call waits there, and that queue is served only
after the running one returned to the loop. A turn is then one call per DuckDB thread, 999 becomes about 10, and a small
statement's wait is about eight turns of N × a vector's time, whatever the statements running.

| Small statement beside it (median / worst) | Before | After |
|---|---|---|
| `to_char`, 17 M rows | 22 s | 283 ms / 533 ms (843 ms / 1.8 s at load 38) |
| jsonb `@>`, 17 M rows | 31 s | 473 ms / 1.4 s |
| numeric bin, 17 M rows | up to 17 s | 194 ms / 319 ms |
| `to_char`, 3 M rows, two at once | | 693 ms / 1.2 s |

The heavy statement's own CPU did not move past the noise of a shared machine (`to_char` 30 s and 21 to 41 s of wall time
alone, 5.6 and 5.4 s of CPU over 3 M rows). The body is O(1): the session handed on as a constant vector.

**Rejected, measured:**
- DuckDB `threads = 1`, the same emptied queue by another road: 20 ms beside one heavy statement, 7.4 s beside two, and
  every native statement of the instance on one thread.
- More threads for the functions: a scalar function runs on the thread that registered it, and a connection is a Node
  object of the thread that made it, so a second thread cannot register on the instance. A compute pool behind the
  call does not help: the call still waits, synchronously, on the loop's thread.
- A priority for short statements: nothing in DuckDB or Node's dispatch to set one on; the queue is first in, first out.
- JavaScript that yields inside a call: the binding has no asynchronous return, and Node has no way to turn a loop from
  inside one.

**Native expressions are not rejected, they are the next step** (issue 130): `strftime` took 436 ms where `to_char` took
23 s, a decimal division 339 ms where the bin took 15 s. Each must be proved exact shape by shape first, and any function
left in JavaScript needs the turn all the same.

**What remains:** a very wide document's vector still takes as long as it takes: a turn is N of them.

### The pool (2026-10-31, issue 88)

**Measured:** a statement in flight holds a libuv thread, so at Node's four a fifth waits for one: five `to_char` at once
left a small statement a worst case of 28.6 s, 1.6 s with `UV_THREADPOOL_SIZE=16` and nothing else changed. A small
statement beside N heavy `to_char`, on the real listener and store, with the machine's other work at a load of 12 to 22:

| | N | pool 4: p50, worst | pool 64: p50, worst |
|---|---|---|---|
| 10 cores, 3 M rows | 2 | 250 ms, 0.9 s | 238 ms, 1.0 s |
| | 5 | 259 ms, 16.1 s | 295 ms, 0.8 s |
| | 8 | 239 ms, 39.2 s | 368 ms, 1.0 s |
| 2 vCPU (`--cpus=2`), 1.5 M rows, three runs | 2 | 69-113 ms, 2.2-4.8 s | 56-321 ms, 1.2-7.9 s |
| | 5 | 82-128 ms, 10.9-14.9 s | 134-801 ms, 0.4-2.1 s |
| | 8 | 73-430 ms, 25.6-52.9 s | 294-405 ms, 0.8-2.1 s |

The heavy statements' own time did not get worse, and at 2 vCPU it varied more with the machine's other work than with
the pool. The small p50 rises because more statements really do run at once. The worst at two heavy is the same either
way: it is not the pool.

**Memory is not the limit.** The bench's process idles at 216 MB with 4 threads, 219 MB with 64 and 222 MB with 256: a
parked thread touches a few kilobytes of its stack. The real image at 2 vCPU, 64 beside 4: 292 MB and 292 MB, then 298 MB
and 269 MB after a restart, 621 MB and 563 MB after a first start. So a few tens of MB at most, within the noise of one
sample. Peak RSS under load showed no pattern (687 to 912 MB at either size). Threads, read from the process: 81 at
2 vCPU where a pool of 4 has 21, exactly the 60 more; 121 at 10 CPUs.

**Why 32, a number and not derived.** The size was to sit above Mason's limit on running statements, and there is no
such limit: one statement runs per session, and `CANCEL_SLOTS` allows 4,096 sessions, past libuv's maximum of 1,024.
Past the pool's size, libuv's queue is the admission, first in, first out. 1,024 was tried and refused: libuv starts
every thread at the pool's first task and aborts with no message if one cannot be made, so `--pids-limit=300` ended the
process with exit 133. 64 was the first choice and the table's; the review chose 32, because nothing was measured past
eight statements, 16 already fixed five, and the old queue was the only limit on how much memory statements take at
once. So 32 covers the same data with half the thread exposure (at 2 vCPU, eight heavy, one run: p50 321 ms, worst 1.5 s, 32 s of wall time). An admission
limit would be the one fact to derive this from; it would be new behaviour, so it was not added here. Heavy statements
later got one, and light ones none ("Heavy statements take a turn"), so the pool still sizes the light ones.

**A thread limit is read, because its failure is silent.** A platform restarting a process that aborts with no message
is a loop nobody can read. `src/cli/pool-size.cjs` reads `pids.max` (both cgroup versions) and `Max processes` first, and
a run is taken to need its size plus 20 plus five a CPU, more than the threads real runs were read to have (about 40 plus
five a CPU at 32: 49 at 2 and 89 at 10, each 32 below the 81 and 121 read at 64). Below that the default is lowered to
fit, never under 4, and said once, by the commands that start a run; a size of the operator's own that does not fit
refuses the start. So does one that is not a number from 1 to 1024: `abc` would run one thread and `-1` 1,024.

**Windows:** `process.env` never reaches libuv's getenv there, so the size set here does nothing and the pool stays at
four unless the shell sets it. A re-exec would cure it and was refused; the docs say so instead.

**Early enough:** `process.env` at the top of an ES entry was measured on Node 22.13, 24 and 26, on a pool counted by
parking its threads on FIFOs. On 22.13 the pool had started with four threads before the first line ran, even with no
static import, because the ES loader reads its files through it; on 24 and 26 it had not, and a first import is enough.
A CommonJS entry got its size on all three, so `src/cli/mason.cjs` is the `bin`, the image's `mason` and the run's
command, and `main.ts` imports `pool-size.cjs` first for `node src/cli/main.ts` in a checkout, which needs 23.6 or later.

### Heavy statements take a turn (2026-11-17, issue 1132)

**Measured on the published machine** (4 CPUs, the engine at 4 GiB, Mason 0.23.0, docs/MEASUREMENTS.md): ten clients
each sent a join of 100 M orders to 5 M customers on a UUID key at once, and it took 659 to 669 s against 17.9 s for one.
Each join's hash table was about 170 MiB. Past about six at once the engine switched to a partitioned join and spilled:
48.7 GB written to its temporary file, most of it read back, at the disk's 130 MB/s. The same ten against the engine
alone with at most N at once: N=1 50.8 s, N=4 40.7 s with nothing spilled, about 6 41.2 s with 0.5 GB, about 8 519 s
with 38 GB. 5.5 GiB did not stop the spill. `UV_THREADPOOL_SIZE=4` took the cell to 37.6 s, but that is "The pool"'s
failure: small statements behind big ones.

**Measured here** (a laptop, 10 cores, the engine's threads set to 4; synthetic, 50 M orders and 2.5 M customers on UUID
keys, warm), the same join through the listener, ten clients at once, runs alternating main and the change:

| | engine memory | ten joins, wall | peak spilled | a lookup by key sent during them (alone: about 30 ms) |
|---|---|---|---|---|
| main | 2 GiB | 16.3, 7.8, 13.6, 22.3, 21.1 s | 7.3, 1.8, 6.2, 9.1, 10.6 GB | 13.9, 5.8, 10.8, 19.3, 17.5 s |
| two turns (derived) | 2 GiB | 7.4, 7.9, 6.8, 7.4, 7.5 s | 0 | 128, 188, 65, 137, 149 ms |
| main | 4 GiB | 5.9, 10.1 s | 0, 0.7 GB | 4.1, 8.1 s |
| four turns | 4 GiB | 6.1, 6.2 s | 0 | 0.7, 1.1 s |

One join alone took 0.8 to 1.2 s either way. Sixty-four of the joins at once, at 2 GiB with a pool of 64, took 44 s
with nothing spilled and none failed, the lookup beside them 46 to 130 ms. Ten "count by status" at once took 1.1 s either way, never counted heavy.
The lookup waited on main because the engine's threads run tasks first come, first served, and ten joins' tasks were
ahead of its own: no turn is involved, it is light. With four joins running it still shares the four threads, which is
the 0.7 to 1.1 s.

**Which statement is heavy is the engine's plan**, read before the statement runs with a plain EXPLAIN on its own
connection (`SessionRunner.weigh`): the rows a join's build side, a group by's groups, a sort, a window and a
materialized CTE keep, summed (`keptRows`). An aggregate that holds every value (a median, `string_agg`, `array_agg`)
keeps its input. Measured with the engine at 4 threads, the peak of `duckdb_memory()` beside one statement: a build side
of 2 M rows of a UUID and a timestamp 110 MB (55 B a row), a sort of 20 M rows 1,016 MB (53 B a row), a group by into
2 M groups over 20 M rows 805 MB (400 B a group, a partial table on each thread), a group by month 5 MB. So
`KEPT_ROW_BYTES` is 64, the low end. A statement is heavy when its rows times that pass its share of the memory with the
32 statements all running, the pool's default size (`heavyRowsFor`, `LIGHT_AT_ONCE`): at 4 GiB, about 2.1 M rows. That
many light ones can then run at once and fit. It is not read from `UV_THREADPOOL_SIZE`: statements are not held to the
pool (at a pool of 1, ten joins still ran together and spilled 0.5 GB), and a small pool must not make every join
light.
- The engine estimates a group by of an expression (`date_trunc('month', x)`, `payload ->> 'source'`) at half its
  input, having no statistics for it, so such a group by over a large table is counted heavy though it keeps a few
  groups. It waits only while every turn is taken, and it is a full scan that would share the threads anyway. A group by
  of a column (`status`) is estimated from the column's distinct count, and is light.
- A statement whose tree has no join, no FROM of several items, no subquery expression, no WITH, no set operation, no
  GROUP BY, DISTINCT, ORDER BY or window, and no aggregate that is DISTINCT, ordered or holds every value keeps nothing
  (`mayKeepRows`, `PlannedSql.keepsNone`), and is not weighed: the EXPLAIN cost 0.5 ms on a small statement (p50
  0.76 ms on main, 1.27 ms weighed, 0.77 ms not weighed). A statement that may keep rows pays it.
- The top N over every column is a semi join of the table to its own top rows on the row id, estimated at every row: a
  join on `rowid = rowid` gives at most its build side's rows, so it is light.

**How many turns is one a GiB of `store.memoryLimitBytes`, at most one a thread of the engine** (`heavyTurns`): 4 GiB
gives the four that were fastest on the published machine. A heavy statement uses every thread, so a fifth at once on
4 CPUs only splits them. The threads are the engine's own `threads` setting, which reads a container's CPU limit. Not a
budget of estimated bytes: the engine's group-by estimate (above) would have run the 100 M join alone, and one at a time
was slower (50.8 s) than four. `MASON_HEAVY_QUERIES` sets it.

**Where it waits: the listener's thread, in `RemoteRunner.admit`.** The executor holds one `Admission` for the instance
whose memory it guards. The statement's signal is there, so its cancel and its statement_timeout end the wait as they
end a run (57014, the timeout's words). The listener's dispatch would have had the signal too, but not the engine, and
the worker has the engine but hears a cancel only once its loop turns. A waiting statement holds nothing on the worker
and no libuv thread, so "The pool" still serves the light ones. The listener asks for the turn before `run` (and an
EXPLAIN ANALYZE's `explain`), and holds it until the answer's first rows (`heldUntilFirstRows`), its wait on its row (`waited_ms`).
PR 1136's review found the first version held the turn until the answer ended. A client that stopped reading kept it: a
named portal suspended by an Execute's row limit and left idle past its COMMIT, or an unnamed one suspended before a Sync
(Execute and Flush, as a streaming cursor reads). Another session's heavy statement then waited without end, or until its
statement_timeout. So the turn is now released at the first rows. What a heavy statement keeps is built before them: a
join's build side, a group by's groups, a sort's rows each end a pipeline the rows come out of only once it is done. What
is left is a scan and a probe at the client's pace. A portal left suspended still holds its memory (its hash table), as it
does in Postgres, but no turn.

### Local gates (2026-10-30)

**Measured**, over 117 agent transcripts: local test gates were 48 % of active time, and a third of that (13.5 of 39.7
hours) was contention from gates running at once. Load reached 153 on 10 cores. `npm run check` took about 174 s with
nothing else heavy running and about 1,012 s beside three or so others, and parallel gates made load-sensitive tests
fail, which caused more runs. Eighteen check reruns on an unchanged tree cost 2.2 hours. `scripts/fails-without.ts` was
200 runs and 9.0 hours, with about 4 % of verdicts anything but `PROVED`; swapping `src/` in place cost one session 1.45
hours of its 3.1, the tree blocked. Of 47 local full-suite failures across 194 runs, about 4 or 5 were real catches in
another file, all of them fast convention or matrix tests. Recent changes reach 86–91 % of unit test lines by imports,
so no list of affected tests can be computed. One agent ran the full integration suite 27 times on one PR. A flake's
fix cost about 1.75 hours plus a review.

After a PR opens, 31 % of the time follows a merge of main, with 46 full gates re-run across 34 merges, most of them
without a conflict. Gates that directly follow a merge total only 1.47 hours; the rest is entangled with a review's fix
edits, so the rule against merging main is not credited with more.

**What CI tests.** A `pull_request` run checks out `refs/pull/<n>/merge` (run 41099689116: `Merge a62e4f5 into 785b7af`,
the head into main at that push), so a merge is tested without a local merge, as of that push and no later. `main` has
no branch protection and no ruleset (`gh api`, 2026-10-30, before the owner added one that evening: `CLAUDE.md`), and `ci.yml` has no `merge_group:` trigger, so nothing
stops a red merge and nothing tests the merge as it lands: the 25 most recent merged PRs were all green because whoever
merged read them, and the `push` run on main is what sees a skew.

**The slot's default.** Parallel check-equivalents (`tsc`, then the unit tests) at once, each in a copy of the tree, on
the 10-core laptop on Node 24.18, while other sessions ran their own gates: the machine was never idle (load 18 to 51 before a
round, 38 to 47 on average during it), so these compare arms under the same disorder and do not repeat the 174 s.

| at once | wall of the round | gates per hour | failed or cancelled tests per run |
|---|---|---|---|
| 1 | 885 s, 559 s | 4.1, 6.4 | 1 |
| 2 | 1,026 s, 805 s | 7.0, 9.0 | 3 to 5 |
| 3 | 1,012 s | 10.7 | 8 or 9 |

The count leaves out two tests that failed only because the copies shared one index, which is this measurement's fault.
No run was green: one timing test failed in six of the nine runs, both of those alone among them. From 2 up, the demo's
and the executor's tests hit their timeouts, and a failed gate is a gate to read and run again, so its hour is not a gate. Four at once was stopped, the brief's 1,012 s being that case. The default is 2:
the most that still adds gates per hour without the failures taking them back, on a machine that is rarely idle. On an
idle one 1 may do better (174 s is about 21 gates an hour); `MASON_GATE_SLOTS` changes it. Once sessions queue, a gate
meets less load than these did, so this deserves measuring again.

**Decisions.** The queue is a folder of tickets, a bakery, so that it needs no lock of its own and a stale ticket can be
removed by a name no live run can hold (`scripts/gate-slot.ts`). The folder is `/tmp`, not `$TMPDIR`, which is per
session in a sandbox. `fails-without` copies into a linked `git worktree`, because `tests/conventions.test.ts` reads
`git ls-files` and a plain copy would fail it on both sides. A killed run's test runner reports failures by name, which
read as a proof, so an interrupted run now has no verdict.

**A wait with no limit (2026-10-31).** An agent ended its turn on a background unit suite and waited for the
notification; one test had deadlocked, so the job never exited and nothing came. It sat for 2h07 with 0.43 s of CPU,
shown as completed. Across that day's agents, about 31 of 115 agent-hours were idle until a notification or message
arrived and about 11 went on sleep loops, against about 4 running the oracle.

**The bound on a test (2026-11-02, issue 139).** Measured on Node 26.13.0 over a test that never settles and holds an interval:
`--test-timeout` alone names it (`test timed out after 2000ms`) but its file's process never exits, so the run does
not end (alarm-killed at 20 s; on Node 24 still alive at 73 s); with `--test-force-exit` beside it the run exits 1 in
about 3 s, the test listed under `✖ failing tests:`. The 2h07 hang above held a handle (0.43 s of CPU, never exiting,
where a deadlock with no handle ends by itself with `Promise resolution is still pending`), so the timeout alone would
not have ended it: the bound is the pair, before the files (after them both are dropped silently, as is a
`--test-name-pattern`; `--test-timeout=0` is no bound; a test's own `{ timeout }` overrides the default; the bound is
per test, hook and suite, never per file). The value is read from CI, not guessed: across the 15 unit-shard logs of
main's five latest green runs the slowest test took 150.0 s (the state matrix), then 143.3 s and 128.0 s, and one test
varied 1.9x between runs (58.8 to 111.5 s), so the default is twice the slowest, 300 s (`TEST_TIMEOUT_MS`,
`scripts/gate.ts`), and CI's unit shards carry it. The trade: `--test-force-exit` turns a handle leaked after a file's
last test from a hang into a pass, and that hang never named anything (only CI's 30-minute job timeout ended it).

**A gate an agent waits on (issue 504).** Two implementers ended their turn on a gate they had started in the
background, and nothing woke them: an agent run by the Agent tool, or resumed by SendMessage, is not woken by its own
background job once its turn has ended. So an agent that must wait on a heavy gate runs it through `scripts/done-file.ts`
and waits with bounded `scripts/wait-file.ts` calls in the same turn.

**A turn ended with nothing to wake it (2026-11-01).** Two issue leads, each running one Opus agent at a time, were
read from their transcripts over seven hours: an agent worked 34% and 21% of the wall clock. Of the rest, about 3.5 h
per lead was two gaps in which nothing woke the coordinator. At 02:07 it queued a PR to auto-merge and ended its turn;
the PR merged at 02:12, and nothing ran until the owner's next message at 04:22. At 06:55 it ended a turn, both leads
reported within three minutes, and their reports reached it only with the owner's next message at 08:08. Waits for
the coordinator's own reviews took about 35 and 47 min per lead, and a red oracle over a clock change about an hour.
Inside the agents the largest single cost was test runs: a 100 s test file run whole, and `fails-without` over it twice
per proof, 36 min of one issue's agents in three proofs (2, 13 and 20 min, each of which built a
copy of the tree as well); 43 min of commands ran past their own foreground limit and were moved to the background.

The same day the waits that replaced those gaps were found late twice over. They slept 120 s between looks, and the
one on a PR sent back for a fix watched only for its branch's next head, so its CI's red oracle was seen only when the
next push woke it. And two PRs queued to auto-merge at a reviewed head were found still queued at a later, unread
head: GitHub keeps a queued auto-merge across a push by someone with write access, and `--match-head-commit` is checked
only when the merge is queued. The first replacement, `gh pr checks --watch --fail-fast` bounded by a perl alarm, was
wrong twice more: `--watch` exits at once, as a failure, on a PR whose checks have not registered yet (just after a
push), and the alarm, `exec`'d into `gh`, is caught and ignored by Go's runtime, so the bound bounded nothing (a 3 s
alarm still running at 67 s). The waits became a loop of `gh pr checks` with a deadline, reading its exit code (0
passed, 8 pending, 1 failed or no checks yet), and a PR sent back has its merge withdrawn.

"No checks yet" was a wait that could not end. On 2026-11-01 PRs 231 and 233 went into conflict with main after PRs
202, 245 and 250 merged, and their CI waits sat to the deadline, then reported a timeout that did not name the cause:
GitHub runs no `pull_request` workflow on a PR with a merge conflict, so its new head never gets a check (issue 255).
Each pass of a wait now reads `gh pr view --json mergeable,mergeStateStatus` before the checks, and CONFLICTING is its
own verdict, even over a finished run (233 kept its old head's run), while UNKNOWN, which GitHub computes lazily, is a
wait. Two other doubts were checked against GitHub's docs: a draft PR gets CI (`opened` has no exception for drafts,
and ci.yml has no draft condition), and a workflow skipped by a `paths:` or `branches:` filter would leave its required
checks pending, but ci.yml has neither. Auto-merge lists no conflict among what switches it off, so a merge wait reads
`mergeable` too.

A brief names the shapes its tests must hold because on each of the three PRs of 2026-10-28 the first fix round was for
a shape its brief had left out, and the tests its runs use because one issue's agents spent 36 min proving a whole slow
file twice.

### The oracle's legs and their runners (2026-11-02, issue 326)

**Decision: accept the runners' spread, and hold the legs' balance in one machine's seconds.** PR 321 split the oracle's
statements by measured cost, and its legs still finished minutes apart. The gap is the runners, not the split: hosted
runners drew for one run differ by up to 1.6x in speed, and the setup, the same work in every leg, measures by how much.
Each leg's statements and stages, scaled by the legs' mean setup over its own (`legScales` in `scripts/oracle-legs.ts`,
the one scale `--weights` reads too), were within 36 s of each other in three runs, where as run they were up to 171 s
apart:

| run | setup, leg 1 / 2 | statements + stages as run | scaled | job wall, leg 1 / 2 | slowest job |
|---|---|---|---|---|---|
| 41393151088 | 55.2 / 68.3 s | 520 / 673 s (152 apart) | 582 / 608 s (26) | 612 / 783 s | unit (2), 1067 s |
| 41396664763 | 69.2 / 53.9 s | 649 / 496 s (153) | 577 / 566 s (11) | 759 / 594 s | unit (2), 1110 s |
| 41396965861 | 68.7 / 63.1 s | 711 / 687 s (24) | 682 / 717 s (36) | 825 / 796 s | rest shard 2, 845 s |
| 41400764545 (this PR) | 68.3 / 53.8 s | 711 / 487 s (225) | 636 / 552 s (84) | 825 / 585 s | unit (2), 1069 s |
| 41402798966 (this PR, new weights) | 68.3 / 42.5 s | 731 / 403 s (328) | 593 / 526 s (67) | 850 / 484 s | unit (2), 1090 s |
| 41389723050 | 68.3 / 42.3 s | (1000 ms weights) | | | |
| 41391539636 | | (1000 ms weights) | 116 s apart | leg 1 858 s | oracle leg 1, 19 s over rest shard 2 |

Nor does the gap set CI's wall time: in five runs of six (with 41393819569, unit (2) 1090 s, and 41393681888, unit (2)
1032 s) another job was slower than both legs, so a perfect balance would have saved 0 s in five and 19 s in one.

**The detector and its response.** The folder check `node scripts/oracle-legs.ts <folder>`, the `integration (oracle)`
job's last step, prints after its coverage verdict one line a leg (its setup, its statements and stages as run and
scaled, its runner's CPU, which a leg's report now carries in `times.cpu`) and one line of the gap, as run and scaled.
Past `LEGS_APART_MS` (60 s, scaled) it prints one GitHub warning, never an order to rebalance from that run (below,
issue 347): on legs whose CPUs differ or are not reported (`alikeRunners` false: unknown is never alike) it names each
leg's CPU and no command; on matching CPUs it names `node scripts/oracle-legs.ts --weights <run-id>` for when earlier
runs on matching CPUs were past the target too. It never moves the exit code: balance is a cost, never coverage, and a red required check on runner noise would be a
flake. When it cannot tell (a report without times, a setup missing or 0, a leg missing) it says "not measured", never
a gap of 0. The CPU is never in `measured`, which `--write` holds equal across the legs: two legs on different CPUs
would refuse to write.

The PR's own run is the first to name its runners: leg 1 on an AMD EPYC 7763, leg 2 on an AMD EPYC 9V74, 4 vCPUs each.
The setups were 1.27x apart and the statements and stages 1.46x, so the setup under-corrected the faster CPU, and the
scaled gap (84 s) passed the target: the warning fired, and the weights were rewritten from that run as it says. The
next run, on those weights, drew an EPYC 7763 and an EPYC 9V45: setups 1.61x apart, statements and stages 1.81x, scaled
67 s apart, warned again. In both, the leg on the newer CPU ran its statements faster than its setup says, so the scaled
gap is at least partly that leg looking light, not the split: the setup is a weaker proxy for the statements' speed across
CPU generations than across draws of one. Rewriting the weights again from each such run would chase the draw. Not known:
how often the legs draw different generations, and a better proxy (a fixed piece of the statements' own work, timed in
each leg); the CPU in each leg's report lets the next runs say.

**The warning reads the CPUs itself (2026-11-02, issue 347).** Until then the warning was to be read beside the two
CPUs, and still told the reader to rebalance from the run it read: acting on it rewrote the weights from noise. So it
branches on one fact, `alikeRunners` of the measured balance (every leg's `times.cpu` reported and the same string).
Not alike: it names each leg's CPU, says the setup can under-read a newer CPU so the gap may be the draw rather than the
split, and to rebalance only when the gap persists across runs whose legs ran on matching CPUs; it names no command.
Alike: one run is still not enough, and it names `--weights` only for when earlier runs on matching CPUs were past the
target too. The target, the scale and the exit code are unchanged (no better proxy and no wider target, the owner's
decision in the issue); the script reads one run, so whether a gap persisted is the reader's judgement across warnings,
not a history the check keeps. `scripts/ci-shards.ts`'s unit-shard warning still names `weights <run-id>` from one run,
and was not decided here.

**Rejected.** A shared queue, each leg taking the next statement as it frees: two hosted jobs share no state but
artifacts, read only after a job ends, so it needs a coordinator they do not have; and one job running both halves on a
4-vCPU runner is one runner doing both legs' work. A third leg: each leg pays about 35 s of job overhead and 78 s of
setup, first sync and changes, so three legs are about 560 s on a mean runner and 700 s on a slow one, under rest shard
2 and unit (2) either way: no wall-time gain while those are the critical path, for one more runner. Larger runners cost
money, and are the owner's call.

**Revisited (2026-11-08, issue 757): a shard more in every group, unit 4, oracle 3, rest 3.** The third leg was rejected
above only while other jobs were slower; the owner asked for one more shard in each group at once. A run took 20.1 min to
its last required check on main (42472233683: unit (1) 19.7 min), and 13.05 min on PR 769's (42477046051, at 214c0a7),
where unit (4) was the slowest job (12.7 min) and the oracle's three legs were balanced, 23 s apart in one machine's
seconds (11.6 to 12.3 min). The
rest shards' hand table was rewritten from measured seconds at the same time: it had estimated 163 s for a shard that ran
847 s, and four of the heaviest files were not listed in it.

### The unit shards split by measured time (2026-11-02, issue 337)

**Decision: the unit shards are weighed by each file's time as a CI run measured it, through the oracle legs'
mechanism.** A unit shard's `node --test` reports twice: spec on stdout, as before, and `scripts/test-times.ts`, which
keeps the runner's own event for each FILE (one `test:complete` at nesting 0, line 1, column 1, named for the file: its
whole wall time, load and top-level awaits included, sent too for a file that fails to load), never a sum of its tests.
The shard's record (`ran-unit-<n>.json`) carries those times, its wall time and its CPU;
`node scripts/ci-shards.ts weights <run-id>` writes `tests/fixtures/unit-weights.json` from a finished run of the
commit checked out, every file by path and any other at the median. `partition` and `APART` are unchanged; the hand
table had gone stale (every unlisted file weighed 3 s, `tests/duck-generated.test.ts` among them). The rest shards keep
their hand table (#345).

**The detector and its response.** `verify unit`, the `checks` job's last step, prints after its coverage verdict each
shard's wall time and CPU and the gap, and past `UNIT_APART_MS` (60 s, as run: nothing is alike across unit shards to
scale by) a GitHub warning. It names `weights <run-id>` when a split can close the gap, and the file when it cannot:
when the slowest shard's longest file alone took more than the target past the fastest shard, since no shard runs
faster than its longest file. Never the exit code.

**Measured: one file is the floor.** PR 346's runs, the first on the hand table in ms (the base's split), the second on
weights from the first:

| run | unit (1) / (2) / (3), job | the shard holding duck-generated | that file | oracle legs 1 / 2 | rest 1 / 2 |
|---|---|---|---|---|---|
| 41409999918 (hand weights) | 229 / 808 / 197 s | (2): 791 s, 36 files, EPYC 9V74 | 744 s | 849 / 873 s | 418 / 693 s |
| 41411857532 (measured) | 369 / 392 / 874 s | (3): 860 s, 23 files, EPYC 9V74 | 853 s | 756 / 860 s | 409 / 838 s |

The measured split took every other weight off the shard holding `tests/duck-generated.test.ts` (936 s of file time
there, against 1357 s before) and brought the other two within 25 s of each other (352 and 376 s, on Xeon 8573C and
8370C runners), but that file alone is more than a shard's mean of file time (about 826 s), so its shard is as slow as
it is: 744 s on one draw of a runner and 853 s on another of the same CPU model. The unit jobs are not within a minute
of each other, and the slowest is at the slower oracle leg (874 s against 860 s), not below it. Making that file faster
or splitting it is #338's; until then the warning names it.

**#338: the floor split, and the concurrency measured (2026-11-02).** `tests/duck-generated.test.ts` became eleven
files, each a section of it in its order and each test moved byte for byte (a parse of the base's file and the
pieces, every `test(…)` call and top-level declaration compared by name), with what several read in
`tests/duck-generated-ledger.ts`. The first cut (nine pieces) ran its rounds 5-6 piece at 201 s and its rounds 11-14
piece at 213 s (run 41424964045), past the slowest `APART` file, so round 5, round 6 and round 12 became files of
their own; round 12 is one test, 79-188 s on CI, the floor no file split goes under (a test is never edited). The
PR's runs, unit (1) / (2) / (3) as run, and the slowest unit job:

| run | weights | concurrency | wall as run | files' summed time | slowest unit job |
|---|---|---|---|---|---|
| 41417362676 (main, 7367201, the base) | 41409999918's | default (3) | | | 938 s |
| 41424964045 (nine pieces) | the base's | default (3) | 422 / 389 / 258 s | 1253 / 1145 / 648 s | 434 s |
| 41427067956 (eleven) | the base's | default (3) | 492 / 497 / 204 s | 1415 / 1464 / 588 s | 510 s |
| 41429359348 | 41427067956's | default (3) | 314 / 262 / 343 s | 939 / 772 / 977 s | 355 s |
| 41430352161 | 41427067956's | 4 | 379 / 302 / 434 s | 1460 / 1168 / 1579 s | 450 s, failed |

Split, the generated tests cost more CPU than they did one at a time (the eleven pieces summed 1144-1173 s of file
time in 41424964045 and 41427067956, where the one file took 744-913 s), since each world's catalog Postgres competes
with its neighbours; the wall is what fell. **Four side by side was refused**: its run failed two tests that pass under
the default (a chain's `until` past 20 s with `public.top` still building, and round 14's per-depth bound), and the
slowest shard ran 90 s slower as run, its files' summed time about half as much again. `shardCommand` passes no `--test-concurrency` for a
unit shard, so Node's default (`os.availableParallelism() - 1`, 3 on 4 vCPUs) stays. The gap between the shards
(81 s in 41429359348) is the runners' (an EPYC 9V45 beside two 9V74s), not a file's: no one-file warning fires.

**A test near its bound runs by itself (#338, the review's CI round).** With main merged in, run 41440605532 cancelled
round 12 at the per-test bound (`test timed out after 300000ms`, unit (3), an EPYC 7763). Round 12 is CPU-bound: it took
79-125 s in the base's one file, beside light files, and 151 to 300 s over this PR's runs in a file of its own beside
other generated-world files (round 7-8, the core piece, round 6), slower still on a 7763. The split had moved the test
next to its heaviest neighbours; `partition` balances summed file time, which says nothing of what runs at once. The
class is a test pushed toward its bound by what its shard runs beside it, and the decision is that a file whose longest
test has run past half the bound (`NEAR_BOUND_MS`, 150 s) is `ALONE`: its shard runs it after its other files with
`--test-concurrency=1`, so nothing runs beside it, and `partition` counts it `SIDE_BY_SIDE` (3) times over, the wall it
takes, placing it before the rest. Round 12, round 6 (157 s in 41431771794) and round 7-8 (round 7 158 s in
41440605532) are listed; nothing else of the twenty slowest has crossed 150 s (`every command, in every state` 143 s
and the slow vector's 145 s are the nearest). The timing reporter now records each file's longest top-level test, and
`verify unit` warns of a file past `NEAR_BOUND_MS` not listed, or of one listed that crossed it even alone: the
detector, a warning in every run's `checks`. The bound is never loosened, and no test is edited.

The result, by each run's `unit tests` step (start to end), unit (1) / (2) / (3), and round 12's test, run alone:

| run (commit) | weights | unit tests steps | round 12, alone | runners |
|---|---|---|---|---|
| 41417362676 (main, 7367201, the base) | 41409999918's | 374 / 284 / 921 s | (in the one file: 125 s) | |
| 41440605532 (a7359c3, no ALONE) | 41431771794's | | cancelled at 300 s | unit (3) an EPYC 7763 |
| 41444899410 (33bff1b, ALONE) | 41431771794's | 498 / 654 / 364 s | 143.0 s | three EPYC 7763s |
| 41447115368 (5c8f53c) | 41444899410's | 562 / 472 / 296 s | 89.8 s | 7763, 7763, 9V45 |

Round 12 now runs at half its bound or less on the slowest runner drawn (143 s of 300 s on a 7763, 90 s on a 9V45),
round 6 at 100-102 s and round 7 at 95-96 s, each alone. That costs wall: an ALONE file's minutes are its shard's, so
the slowest unit step is 562-654 s in these two runs, against 423-436 s before ALONE (41434452511, 41431771794) and
921 s on main; the gain over main is kept, part of the split's is given up for a test that no longer meets its bound.
The detector's first warning came in 41447115368: `every command, in every state` (tests/cli-state-matrix.test.ts),
81.6 s in PR 346's run, took 151.5 s on a 7763, past `NEAR_BOUND_MS`; listing it is the next change, made from a run
that measures it.


**Revisit** once unit (2) and rest shard 2 both finish faster than the slower leg: then the legs are CI's critical path,
and their spread is worth a third leg or a queue.

### A docs-only path in CI (2026-11-02, issue 339)

**Decision: a pull request that changes nothing but docs runs a `docs` job in place of build, the unit shards, the
oracle legs and the rest shards**, worth about 34 runner-minutes a day by issue 78's count, and every required check
still reports by name. A `changes` job decides it from git on the merge CI checked out (`HEAD^1..HEAD`, `--no-renames`),
never the GitHub API's paged file list nor a third-party filter; a doc is an `.md` file at the root or under `docs/`,
`deploy/` or `release-notes/`, never a CLAUDE.md, an allowlist so a new folder is code until decided otherwise
(`docsPath`, `scripts/ci-shards.ts`). A workflow-level `paths-ignore` was rejected: a required check that never
reports blocks the pull request for ever. Whatever `changes` cannot tell (a push to main, a HEAD that is not a merge, a
git failure, no path) is a full run, and each gate reads the mode from its own `needs`, so a failed `changes` fails
every gate rather than passing over skipped shards; `image` runs short of a cancel and builds unless the run is
docs-only, since a job skipped for a failed need reports success on a required check. The `docs` job runs the unit
tests that read a doc (`DOCS_TESTS`), and `tests/ci-shards.test.ts` holds that list to every unit test whose code reads
one, simulates the workflow's jobs and gates in each mode, and runs `changes` over real merges.

### The merge queue (the owner, 2026-11-15)

**Decision: a PR merges through GitHub's merge queue once the owner turns it on**, so CI runs on main as it will be once
the PR lands, not on main as it stood at the PR's last push. The owner turns the queue on in the `main` ruleset. Until
then, a PR merges directly. The merge calls and the wait work both ways.

- **CI on a merge group is always a full run.** A queue waits for the required checks on the `merge_group` event, so
  `ci.yml` runs on it. Every job runs there as on a PR, since no `if` reads the event. The four required checks report
  on the group's commit by the same names. The docs path is never taken on a merge group. A group's `base_sha` is "the
  SHA of the merge group's parent commit" (the `merge_group` webhook schema). With more than one PR in the queue, that
  parent is the head of the group ahead of it, never main. So `base_sha..head_sha` holds only this PR's own change. A
  docs-only PR queued behind a code PR would then have skipped the code's tests, and with "Only merge non-failing pull
  requests" off, the code PR could land on that docs-only check. A fresh review found this on a public repository's
  live queue, whose group branches are `gh-readonly-queue/main/pr-<n>-<the parent's SHA>`, each on the one ahead.
- **Merging over REST, queue off or on.** A cloud session reaches GitHub's REST API but not its GraphQL API. So
  `gh pr merge` (GraphQL) and the queue's GraphQL mutation are out of reach. `PUT /pulls/{n}/merge` "does not support
  ... merging with a merge queue". `PUT /pulls/{n}/merge-async` does both. Its `merge_action` is `direct_merge`,
  `merge_queue`, or `default` ("uses a merge queue if one is configured for the target branch, or merges directly
  otherwise"). Its `sha` pins the request to the reviewed head: "if the PR is pushed in between the merge being
  requested and being executed, the merge will be cancelled". Its `merge_method` is "only supported for direct merges",
  and the docs do not say whether a queued request ignores it or refuses it. So no one call is documented to squash
  with no queue and be accepted with one. The coordinator reads the branch's rules first
  (`GET /rules/branches/main`, where a queue is a rule of type `merge_queue`), then sends `direct_merge` with
  `merge_method=squash`, or `merge_queue` with no method. The result, `GET /pulls/{n}/merge-async/{uuid}`, is `merged`,
  or `enqueued` once the PR is in the queue, which "does not mean the pull request has merged". No REST endpoint enables
  auto-merge. Sources:
  [Merge a pull request asynchronously](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request-asynchronously),
  [Merge a pull request](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request),
  [Get rules for a branch](https://docs.github.com/en/rest/repos/rules#get-rules-for-a-branch) and
  [Managing a merge queue](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue).
- **The hook.** `scripts/hooks/merge-head.ts` reads a REST merge however its path is written (a full URL, a query, a
  trailing slash). It requires the full 40-character `sha`, since the docs do not say what a short one does. It refuses
  auto-merge (the cloud session's `ccr/auto_merge`), because with a queue on it queues the PR at whatever head it has
  then. It refuses `bypass_rules=true`, because the ruleset lets the Admin role bypass it always.
- **What the docs do not say, and how the wait copes.** They do not say that a push to a PR already in the queue takes
  it out. So `ci-wait.ts --queued <sha>` reads the PR's head on every pass, and says `moved` when it is not `<sha>`. REST
  has no "in the queue" field, and no REST endpoint takes a PR out of the queue (that is done on the PR's page). The
  wait reads a PR's live group from its branch (`GET /git/matching-refs/heads/gh-readonly-queue/<base>/pr-<n>`). A red
  check at the live group's commit is `failed`. When a PR ahead fails, GitHub destroys this PR's group. The old group's
  run keeps going, and its red checks are at a commit no live branch points at, so they never read `failed`. With no
  live branch and a red newest run, the wait says `unknown`. A PR removed on its page, or by the queue's check timeout,
  reads 8 for ever, so the wait's last line says when to look and tell the owner.

### Release lines: patch the previous line, breaking changes on a new line (the owner, 2026-11-14)

**Why.** A host that runs Mason for others pins each project to a release line. Before 1.0 a line is `0.<minor>.x`,
and Mason runs only a project pinned to its own line (`src/lib/project-version.ts`). The host cannot move a project to
a new line for its owner, because moving the pin is the owner's step ("Before you upgrade"). So a fix released only on
a new line never reaches the projects still on the old one. A security fix must reach every line in use.

**Decision.**
- A release on the current line is a patch (`0.20.1`), unless it holds a breaking change. A host applies a patch with a
  restart.
- A breaking change is anything that reads a project differently. It waits for the next line (`0.21.0`), which is
  occasional.
- A security fix is released on the previous line as well as the current one (`0.19.x` and `0.20.x`).
- A release from `main` carries all of `main`, so once a breaking change merges there, `main`'s next release is the
  next line. The release of that line cuts the previous line's branch (`release/0.20`), from that line's newest tag
  (the owner, 2026-11-14, issue 1020). Its patches are released from there.

**The branch is cut by the release, never by hand** (issue 1020). PR 999 had the coordinator cut the current line's
branch from `main` just before the first breaking change merged. Spotting that moment took judgment, and creating the
branch took a person. Now `release.yml`'s `tag` job, on a release from `main` whose line is newer than every other
tag's, first creates `release/<major>.<minor>` for the newest line below it, at that line's newest tag, through the
REST API (`POST /git/refs`, which refuses a ref that exists, so a branch is never moved). It does this before it tags.
A failure fails the run, before anything is tagged or published. So a patch of the old line starts from exactly what
its users run, not from `main` just before a breaking change, which could hold unreleased fixes. The rule that goes
with it: once a line has its branch, its versions are released from that branch only. `decide` reads the remote's
`release/*` branches with its tags, and on `main` refuses a version of a line that has its branch (unless that version
is tagged already), before anything is tagged. Otherwise a `0.20.1` from `main` would be missing from `release/0.20`,
and the branch's next patch would lack its fixes (the review of PR 1023). Between the first breaking merge and the new
line's release, `main` releases no patch of the current line. `scripts/release-line.ts --cut`
decides it, and `tests/release-line.test.ts` holds it.

A line released before this change has no branch. The owner wants no release step that needs a person, so such a
line's branch is cut by running `release-line-branch.yml` (a `workflow_dispatch` with the line), never by hand. It
cuts `release/<major>.<minor>` at the line's newest tag (`scripts/release-line.ts --cut-line`), and refuses a line with
no tag. It may cut the newest line too. From then on that line's patches are released from its branch, and the next
line's release finds the branch and leaves it. Anyone with Actions access can run it, a coordinator session included.

Both workflows create a branch through one composite action, `.github/actions/line-branch`. It never moves a branch,
and checks the commit afterwards. A refusal fails the run, creates nothing, and prints GitHub's answer word for word,
so the run names the rule. Whether the `release` ruleset lets the workflow's `GITHUB_TOKEN` create a branch could not
be settled from the docs. The token is the GitHub Actions app's, and GitHub offers no such entry in the ruleset's bypass
list (the owner checked, 2026-11-14). The docs say required status checks apply to a branch's creation unless "Do not
require status checks on creation" is set, and say nothing of the pull request rule on creation. So the first run, for
`0.20` right after the change merges, finds out. If it is refused, the fallback is a deploy key with write access,
added once to the ruleset's bypass list and saved as the secret `RELEASE_BRANCH_DEPLOY_KEY`. With the secret set, the
action pushes over SSH with `--force-with-lease=<ref>:`, which is refused if the ref exists at all. The key bypasses
the ruleset, and a push to `release/*` publishes. A repository secret can be read by any workflow on any branch a writer
pushes, so the key is an environment secret of `release-branches`, whose deployment branches are `main` and
`release/*` alone, and only the jobs that create a branch name that environment (`release-notes/README.md` "The ruleset
on `release/*`"). If the ruleset lets `GITHUB_TOKEN` create a `release/*` branch instead, any writer's workflow could
create one too.

`release-notes/README.md` "Release lines" defines a breaking change from the code, says how to tell a patch from
`next.md`, and has the steps for a patch on the previous line. That patch is a merge to the line's branch,
`release/0.<minor>`, cut from its newest tag. `release.yml` runs on those branches too, and a branch releases its own
line only. Only the newest release takes npm's `latest`, the image's `latest` and GitHub's Latest. An older line's
patch is published under npm's `latest-0.<minor>`. The image's line tag (`0.<minor>`) moves only forward.
`scripts/release-line.ts` decides all of this, and `tests/release-line.test.ts` holds it. Release-notes PRs had been
opened from branches named `release/v<version>`, which `release/*` and its ruleset also match. They are now
`notes/v<version>`, and a push to a branch under `release/` not named for a line is skipped quietly, with a green run.

**No branch's release run is cancelled by another's, and `latest` never moves back** (the re-check of PR 999). A
concurrency group holds one running and one pending run, and a third run replaces the pending one, whatever
`cancel-in-progress` says. With one group for every branch, a push to `main` could cancel a pending release on
`release/0.19`, and the security fix would not ship. So the group is per branch. On one branch, a third push still
replaces the waiting run. If that push brought no notes, the newer run releases the waiting version, but tags the later
commit. If it brought newer notes, the waiting version is never tagged or published, and its fixes ship in the newer
release. Two branches' runs may overlap, and `decide`'s "newest" can be stale. Each job that moves a "newest" name
re-reads the remote's tags just before: npm's dist-tag right before `npm publish`, and the image's `latest` and
GitHub's Latest in the last job. A run pushes its tag minutes before it publishes, so an older release's re-check sees
a newer one's tag. The re-check fails closed: a list without the release's own tag refuses the job. A newer release
that is tagged but never finishes keeps `latest` from an older line's patch until it is finished. A branch's release
notes are never copied to `main`, whose release run checks its newest notes against `cli/package.json`.

## A libc order, read level by level

Issue 128: under en_US.utf8 one value holding U+FE0F (`❤️`) or a Thai vowel refused a whole column's sort, group and
dropdown, and the refusal quoted the row. The order until then was glibc's first and last levels, read from the source,
with ICU's accent and case levels between them over the letters, and anything those could not say was refused.

A real `strcoll` was not an option: the source's costs a round trip per value (and sends it a row), and the process has
no libc call, nor this table: its glibc, if it runs on one, is another version. So the levels are read too.
`iso14651_t1_common` and `strcoll_l` were read to learn what to read, never shipped: a simulator of them written from
that table matched Postgres 18 / glibc 2.41 on every one of 20,000 random strings of Latin and marks, once it had the
two things no document says. `<SPECIAL>` (digits, symbols, punctuation, marks) is `backward` at the second level, and
`get_next_seq` decrements `backw` twice, so a run of two or more closed by a forward element skips the element before
its last: that is why `1-X < 1x`, which the registry had called a difference (`libc-symbol-punctuation`, gone). And a
code point the table does not list is one element per byte of its UTF-8 (`findidx` takes the lead byte), so `U+0378`,
`U+E000` and `U+F0000` differ at the last level by their length.

What the source is asked, by comparisons alone, so another table answers for itself, is in the header of
`src/duck/libc-order.ts`. A spelling is proposed by Unicode's data and kept only when the source says so; a character
whose neighbours or whose random pairs the key orders otherwise than the source may go uncovered, by the verdict below.
Under `en_*` nothing is refused, on any C library (the second review: Tom's rule, 2026-10-31).

The verdict of that holding (`holdLibcOrder`) is a branch, on two rounds of pairs (random, ASCII alone, Latin alone,
neighbours of a class and of the Latin letters: 35,800 in all), every pair counted, ASCII included. The review of PR 135
found the first form of it only uncovered characters, skipped a pair that differs in ASCII, and sampled 6,000 pairs, so
tr_TR answered silently wrong on 493 of 20,000 ASCII pairs (`'W' < ')W'`). Now:

- **`en_*` is never refused** (`isPlainTable`, by name: every glibc `en_XX` is `copy "iso14651_t1"`, en_CA's capitals first
  being asked of the source like any other case). Not a letter, a mark, a digit or a symbol, not `€` or `㏩` or a private-use
  code point, not on a C library this read cannot follow: one seeded pair could otherwise refuse a column, and another
  glibc gives other pairs, so an OS upgrade could break a customer. What differs stays as it was read and is recorded in
  both rounds' counts, told into rare and common: the log and mason status's `Text order` line. Those are the decided
  differences `libc-rare-letter` and `libc-mark-run-form`. What no level was read of falls to the first level and the bytes.
- **Any other locale** has a rare character (at or above U+0250) that differs uncovered; a pair that differs in ASCII or
  Latin alone leaves nothing to uncover, and the table is not followed: `libc-locale-unread`, every text ordered under it
  refused with the way out `COLLATE "C"` or an ICU collation, the copy serving everything else, and no exit at the start.
  A locale is not told plain by its name beyond English's, so de_DE or fr_FR, the same table, are held by measurement.
- **A byte-ordering strcoll** (musl's, macOS's) is that, read first from eighteen code points: the collation is `bytes`.
  A strcoll with no level of glibc's (no punctuation ignored) is not followed.

Measured on Postgres 18 / glibc 2.41, each read's verdict:

| locale | verdict | 40,000 random ASCII and Latin pairs after it |
|---|---|---|
| en_US, en_GB | followed, nothing refused, what differs recorded | 0 differ |
| de_DE, fr_FR, th_TH | followed, 102, 102, 97 rare characters uncovered | 0 differ |
| tr_TR, sv_SE, cs_CZ | not followed (802, 41, 26 pairs, of ASCII or Latin) | refused |

Measured against that Postgres, 60,000 pairs of random strings a script, a pair mostly one edit apart, read through
`libcKey`: Latin and marks, emoji with their selectors, skin tones and joiners, Thai, Lao, Arabic with its marks,
unassigned and private use: no difference. Ligatures and compatibility forms in mixtures no column holds: 12. Greek
with Cyrillic: 1. Indic scripts in one string with Kana and Hangul: 4. Reading it costs what it did and a little (the
one sort, 45–55 s on the loaded test laptop, 13 s on the server; the other 190 queries, 3 s). A row costs one JavaScript
call where it cost two and ICU's key (1.9 µs against 2.6 µs of JavaScript alone, a value of 20 characters; the key is 16 %
longer, its accent and case levels counted so plain letters cost one token), so issue 127's hop count fell with it.

One difference is left in those scripts, about one pair in 20,000 of random text, decided and listed
(`libc-mark-run-form`): a mark skipped in a run (mark, punctuation, then a letter) moves the third levels one along, so a
letter of a form of its own (`ß`, `ð`, `æ`, COMPAT in the table) meets a digit's MIN. Case is read within a letter, and
across letters has no measure. glibc's one scale could be read, a reference letter's variants and every other letter
placed among them by the same binary search, but through a shifted string for each letter, a new query shape over all
159,865 characters, for this one shape: the review's remedy of a decided difference was taken.

ICU had the same class in another place: U+FE0F is ignorable there, so `x` and `x` + U+FE0F tied, and a tie is two
strings Postgres orders by their bytes. A sort under ICU now ends in the bytes, and `<`, GREATEST, min and max compare ICU's key and the bytes.

### The libc key for the candidates alone (2026-11-03, issue 666)

The key above is one JavaScript call a row, on the executor's one thread: `min(s), max(s)` of a text under en_US.utf8
took 13.7 s over 0.9 M rows of a real database where Postgres took 0.33 s, and a table preview (`ORDER BY s LIMIT 50`)
over 93 M rows hit the 300 s timeout. A top N and a min or max need the key for a few rows, so each row first gets two
native bounds of its key, `lo(s)` and `hi(s)`, texts the engine compares by their bytes, and the key is computed only for
the rows the bounds cannot rule out (Postgres's abbreviated keys, made exact by bounds). How they are built from the
order read from the source, why `hi(a) < lo(b)` orders `a` before `b`, and which statements are bounded, is the header
of `src/duck/libc-bound.ts`; the property is held over the engine's own expressions, on a hand order with contractions,
expansions and ignorables (`tests/duck-libc-order.test.ts`) and on the real en_US.utf8 order read from Postgres 18
(`tests/integration/duck-libc-read.itest.ts`).

The decisions, each measured or tested:
- **The bounds are native and cheap, or nothing is gained.** The first form wrote each weight by `translate` and matched
  the run with a counted regular expression: 1 µs a row, and min/max over 5 M rows took 18.5 s, slower than main's 11.9.
  `left`, one plain `regexp_extract`, `lower` and one `regexp_replace` cost 0.05 µs a row (271 ms over 5 M, against
  `translate`'s 4,785 ms). That needs the order's folded characters' bytes to order as their weights do, which en_US's
  printable ASCII does (`$` < digits < letters, `A` = `a`); an order whose do not gets no bounds (`boundOf` is null), and
  its statements run as written.
- **The run is 48 characters** (`BOUND_CHARS`). Shorter than the prefix a column's values share, it tells no row apart:
  over 5 M URLs of one 25-character prefix (`https://example.com/item/<n>`), a run of 16 or 24 left all 5 M rows
  candidates of `min` and of a `LIMIT 50`, and 32, 48 or 96 left 1 and 50. The bounds' time hardly moves with it (both
  bounds over the 5 M rows: 1.9 to 2.5 s at every length, measured beside other gates at a load of 60 on ten cores, so
  within noise); 48 leaves room for a longer shared prefix.
- **The threshold reads the statement's own rows**: its FROM item and WHERE cloned, a role's walled read included and
  counted as one more wall (tests/duck-roles-barrier-wire.test.ts), and only where reading them twice reads the same
  rows (nothing volatile, no window or set-returning select list, no LIMIT or sample inside). Everything else, a join,
  a set operation, GROUP BY, DISTINCT, WITH TIES, a grouped or FILTER'd min, runs as written and as fast as before.
  (A top N over joined tables that src/duck/late.ts writes as a SELECT of one FROM item is bounded there: the
  preserved side limited first, or the row numbers chosen.)
- **NULL rows are never candidates** unless the sort puts them first: a sentinel in the threshold's `count(*) >= n`
  case and the row's `coalesce` keep them out (61,490 NULL rows were keyed for a `LIMIT 50` before it).

Measured on a laptop, Postgres 18 in a container, a table of `(id bigint, s text, u text)` where `s` is two words and a
number (`Kilo apple, 4711`, a NULL in a thousand) and `u` a URL of one shared prefix; Mason's time is the best of three
over the wire, the source's beside it:

| statement | 5 M rows, main | 5 M rows, this change | 5 M, Postgres |
|---|---|---|---|
| `min(s), max(s)` | 11.9 s | 1.16 s | 0.16 s |
| `* ORDER BY s LIMIT 50` | 11.7 s | 0.60 s | 0.11 s |
| Metabase's preview, `ORDER BY s ASC LIMIT 2000` | 10.2 s | 0.62 s | 0.18 s |
| the same, `DESC` | 10.4 s | 0.66 s | 0.17 s |
| `ORDER BY s, id LIMIT 50 OFFSET 1000` | 10.2 s | 0.63 s | 0.17 s |
| `min(u), max(u)`, the shared prefix | 15.1 s | 1.86 s | 0.65 s |
| `* ORDER BY u LIMIT 50` | 13.9 s | 0.88 s | 0.39 s |
| `ORDER BY u DESC LIMIT 2000` | 13.7 s | 0.97 s | 1.91 s |

Over 20 M rows of the same shape, with the laptop shared by other sessions' gates (load 7 at the start of the head's
run and 35 at its end; main's ran at 90 and 10 to 30):

| statement | 20 M rows, main | 20 M rows, this change | 20 M, Postgres |
|---|---|---|---|
| `min(s), max(s)` | past the 300 s timeout | 5.2 s | 0.54 s |
| `id, s ORDER BY s LIMIT 50` | 153 s (past 300 s at load 90) | 2.4 s | 0.57 s |
| Metabase's preview, `ASC LIMIT 2000` | past the 300 s timeout | 2.7 s | 0.61 s |
| the same, `DESC` | 115 s | 2.3 s | 0.44 s |
| `* ORDER BY u LIMIT 50` | 124 s | 5.3 s | 1.80 s |
| `min(u), max(u)` | not run | 7.2 s | 2.90 s |

93 M rows were not measured. Extrapolated linearly from 20 M, the change's statements take 10 to 34 s there, under the
300 s timeout that main's met. What is left is the bounds, one native pass over every row: the key itself is computed
for 1 to 81,920 rows of 1 M (tests/duck-plans.test.ts), never for every row. A `DESC` sort whose NULLs come first keys
every NULL row, as they are all candidates.

### The key once a distinct value (2026-11-14, issue 666)

On a real deployment the bounds did not reproduce the laptop's numbers: over varchar columns of names and codes, and
columns where one value covers 97–98 % of the rows, a min / max and a top N were still 10 to 50 times Postgres's time.
Profiled with EXPLAIN ANALYZE over synthetic data of those shapes (a Postgres 16 `en_US.UTF-8` database, 0.9 M and
4.5 M names, a 16,900-value code and a status 98 % one value over 4.5 M rows, 650,000 codes over 12 M), one shape at a
time, the time went three ways:
- **The bounds themselves.** One bound over 4.5 M rows took 6 s of the engine's thread time (1.3 µs a row: three
  regular expressions, a `lower` and a `left`, not the 0.05 µs measured before), and a min / max computed it three
  times a row (two thresholds and the CASE). A min / max of the code column keyed 502 rows and still took 4 to 9 s.
- **The key where the bounds rule nothing out.** A page of the status column left the 4.4 M rows of its one value
  candidates, each keyed in JavaScript (about 3 µs a row of `libcKey`, and as much again for the crossing): 19 s.
- **A first letter that is not ASCII.** Such a value had no run, so it was always a candidate: 7 % of the synthetic
  names (636,939 rows keyed for a min / max over 4.5 M), and a third of a 30 M-row column of international names.

The key and the bounds are functions of the value, so the decision (`Values`, src/duck/libc-bound.ts) computes them
once a DISTINCT value: the statement's distinct values (a native hash aggregate, 0.07 s over the 4.5 M codes, 0.3 s
over 1.2 M distinct names) are a MATERIALIZED WITH query with each value's weights, and the threshold, the bounds'
filter and the key read it. A min / max is the least key of the values the bounds keep; a top N joins its rows to the
keys of the values the bounds keep and sorts by the joined key. A SELECT that may read an outer query (inside a
subquery expression or a LATERAL item) keeps the row-by-row form: a WITH query of its own could not read it. And a
letter of Latin whose first level is an ASCII letter's is folded into the run (`folds`): É by the engine's
`strip_accents` (its decomposition, which tests/duck-libc-order.test.ts holds to `stripped` over every character it may
fold), and a letter of no decomposition by a `replace` of its own (on glibc's en_US: Ø, ł, ð, Đ, Ħ, ŀ, ſ, ª and ¹ ² ³),
each read from the source's order, never a table by hand. The names the change writes are none the statement holds
(a column of its own named `__mason_v` was an ambiguous reference beside the keys', the review of PR 945). Folding every
value doubled a unique 192-character column's min / max (3 s to 6 s), so a head of ASCII alone is read unfolded.

Measured over the wire, main and the change in turn under the same load (a shared 4-core machine, load 5 to 10), the
source Postgres's time beside each. Main ran three rounds and the change two; a time is the best of its round, and the
ratio is Mason's best over Postgres's best of the same round:

| statement | rows | main | this change | Postgres | ratio, main | ratio, this change |
|---|---|---|---|---|---|---|
| `min(name), max(name)` | 0.9 M | 1.85, 2.57, 3.12 s | 0.44, 0.36 s | 0.09–0.19 s | ×14–29 | ×3.4–3.6 |
| `* ORDER BY name, id LIMIT 50` | 0.9 M | 1.54, 1.67, 2.07 s | 0.41, 0.47 s | 0.07–0.16 s | ×16–21 | ×3.6–6.1 |
| `min(name), max(name)` | 4.5 M | 13.9, 11.6, 13.6 s | 1.39, 1.43 s | 0.43–1.02 s | ×19–27 | ×2.6–2.9 |
| `id, name ORDER BY name DESC, id LIMIT 50` | 4.5 M | 4.29, 5.46, 7.47 s | 1.39, 1.84 s | 0.38–0.85 s | ×8.8–12 | ×2.5–3.7 |
| `* ORDER BY status, id LIMIT 50`, 98 % one value | 4.5 M | 18.5, 21.8, 21.8 s | 0.64, 0.86 s | 0.20–0.45 s | ×62–74 | ×1.7–2.5 |
| Metabase's preview of a code, `ASC LIMIT 2000` | 4.5 M | 3.00, 2.77, 1.89 s | 0.26, 0.39 s | 0.33–0.64 s | ×4.8–5.8 | ×0.6–0.9 |
| the same, `DESC` | 4.5 M | 3.42, 3.15, 1.84 s | 0.26, 0.33 s | 0.37–0.77 s | ×5.0–7.9 | ×0.6–0.9 |
| `min(code), max(code)`, 16,900 values | 4.5 M | 4.14, 3.96, 3.47 s | 0.16, 0.15 s | 0.39–0.59 s | ×8.8–10 | ×0.3–0.4 |
| `min(code), max(code)`, 650,000 values | 12 M | 7.76, 10.4, 6.37 s | 0.65, 1.04 s | 1.07–1.77 s | ×5.4–9.7 | ×0.6–1.0 |
| `id, kind ORDER BY kind, id LIMIT 50`, 97 % one value | 12 M | 7.42, 6.15, 3.70 s | 0.44, 0.57 s | 0.61–0.91 s | ×5.9–9.2 | ×0.7 |
| `min(note), max(note)`, every value its own, 192 characters | 4.5 M | 13.1, 9.38, 5.77 s | 3.03, 4.12 s | 0.39–0.83 s | ×13–18 | ×5.8–11 |
| `id ORDER BY note LIMIT 50`, the same | 4.5 M | 5.68, 3.82, 3.24 s | 2.92, 3.83 s | 0.44–0.85 s | ×7.3–7.9 | ×5.1–6.8 |

Over 30 M rows of names, a third of them beginning with É, Á, Ø or Ł and nearly every one its own (main once, the
change twice):

| statement | main | this change | Postgres | ratio, main | ratio, this change |
|---|---|---|---|---|---|
| `min(name), max(name)` | 273 s | 16.5, 23.0 s | 1.9–4.6 s | ×59 | ×7.5–8.6 |
| `* ORDER BY name, id LIMIT 50` | 120 s | 18.7, 14.1 s | 1.2–2.3 s | ×55 | ×8.1–12 |
| Metabase's preview, `DESC LIMIT 2000` | 133 s | 13.3, 13.1 s | 1.8–2.1 s | ×63 | ×7.4 |
| `* ORDER BY status, id LIMIT 50`, 97 % one value | 13.5 s | 0.80, 2.36 s | 1.1–1.6 s | ×9.3 | ×0.7–1.7 |

What is left: a column whose every value is its own pays the hash aggregate of its values, about what the bounds'
passes saved (the unique 192-character column's top N is within the noise of main's, and the 30 M names' are the
aggregate and the bounds over 30 M distinct values). A first letter of no decomposition and no ASCII letter's weight
(Hangul, Cyrillic) still has no run. A list of distinct values, a grouped min / max and `FETCH FIRST … WITH TIES` still
key every row (over the 4.5 M sales, `SELECT DISTINCT code … ORDER BY code` 15.4 s at main and 14.0 s here, Postgres
0.37–0.85 s; a grouped min / max 16.3 and 12.9 s, 0.42–1.13 s; `FETCH FIRST 5 ROWS WITH TIES` 47 and 30 s, 3.7–6.4 s):
they are written elsewhere in the rewrite, and are issue 666's next step (the next section answers the first two).

### Grouped and listed: each group's candidates (2026-11-16, issue 666)

After the second round, a grouped min / max and a list of distinct values still keyed every row: over the synthetic
data below, 5 to 32 s against Postgres's 0.1 to 0.5 s. A grouped min / max wrote the key a row inside `arg_min`, and
`SELECT DISTINCT x … ORDER BY x` computed the ORDER BY's key for every row before the DISTINCT.

**A grouped min / max keys each group's candidates, where its groups are few** (`pickGrouped`, src/duck/libc-bound.ts).
The bounds work for a group as they work for a statement. A first pass over the SELECT's rows gives each group its
thresholds (its least hi and greatest lo) and its least and greatest value by their bytes, which are one where the
group holds one value: that value is its answer, with no key. A second pass gives each group of more than one value its
DISTINCT candidates, each keyed once. Each group's least and greatest candidate by the key is a row of a WITH query,
LEFT JOINed to the SELECT's rows, and the engine's `arg_min` / `arg_max` stays as written, its rows narrowed to those
holding that value. Few is a probe's: `approx_count_distinct` of the GROUP BY's keys at most a sixteenth of the rows
(a HyperLogLog of a few kilobytes, one more scan). Otherwise the WITH queries read no row, and the key a row answers as
written. These forms came first:
- **The key once a distinct value, joined back** (#1089's form for `mode()`): the codes by region went from 12 s to
  0.7 s, but 0.9 M names in 20 groups went from 5.4 s to 11.5 s. Every distinct name is keyed (0.84 M of them), and each
  of min and max planned its own join.
- **The DISTINCT (group, value) pairs, materialised, each weighed once a distinct value** (the PR's first form): the
  names by region in 2.1 s, the codes in 0.5 s. Over the first data below, the pairs' DISTINCT read 3,886,072 (region,
  name) pairs of 832,632 distinct names (its EXPLAIN ANALYZE, and `count(DISTINCT name)`). The review of PR 1104 ran
  the names by region 16 and 64 at once: some refused with 53400, past the spill ceiling, where the key a row answered
  every one.
- **Two passes, each pick a lookup of its group** (the second form): a row a group, and 64 at once answered. But with
  as many groups as rows the thresholds, the candidates, the picks and four lookups beside the aggregate held more than
  the key a row did. The second review grouped 4.5 M rows by 3.9 M names: 1.5 times main's spill alone, and 2 or 3 at
  once refused with 53400 (and once a raw XX000 of the same ceiling) where main answered. Hence the probe, and the
  pick narrowed in place of the lookups: no aggregate is added beside the one written.
- **The check of a value the order cannot key.** Inside a lookup, it was computed for every group the rows hold,
  before a HAVING or an outer query's WHERE dropped one. So it refused a statement main answered (the test's
  `WHERE q.g = '1'` over a grouped derived table). Now the engine's own `error()` raises the order's refusal on a row
  holding its group's pick where that pick is marked unkeyed: a row the statement reads, as the key a row raised it.
**One value under two orders is two WITH queries.** The first review also found them cached by the value alone, so
`SELECT g, min(n), min(n COLLATE zh) … GROUP BY g` answered the database's least for both (`中` sorts first under
zh_CN, `a` under en_US). Every WITH query this module writes is keyed by the value and its order. The keys of the
GROUP BY must be computed again over the same rows (`groupKeys`): a grouping set, a `*` in the list, a key that calls a
function of Mason's (a jsonb's or a numeric's key) or reads a subquery, and a bare name an output gives another meaning
stay as written.

**A SELECT DISTINCT sorted by a libc key sorts its distinct rows** (`distinctSorted`). It becomes a SELECT of its
outputs over the DISTINCT as a derived table, each key written over those columns. Under a LIMIT, that is a top N of
one FROM item, which the second round keys for its candidates alone.

**Measured** over the wire on a shared 4-core machine (load 1 to 6), main and the change in turn, three rounds each, a
4 GiB engine limit, with the source Postgres 16 (`en_US.utf8`) beside them. A time is the best of three. The data: 4.5 M
sales with a status 97 % one value, 16,900 codes, 3.9 M distinct names (4.47 M distinct (region, name) pairs) and 20
regions.

| statement | main | this change | Postgres |
|---|---|---|---|
| `region, min(code), max(code) … GROUP BY region` | 13.0 s | 1.24 s | 0.33 s |
| `region, min(name), max(name) … GROUP BY region` | 31.0 s | 3.17 s | 0.36 s |
| `status, min(name), max(name) … GROUP BY status` | 30.9 s | 3.27 s | 0.38 s |
| the same by `id % 100000` (100,000 groups), `LIMIT 5` | 35.7 s | 5.56 s | 0.72 s |
| `name, min(status), max(code), count(*)` by name (3.9 M groups: many), `LIMIT 5` | 57.1 s | 58.3 s | 4.77 s |
| `SELECT DISTINCT code … ORDER BY code` | 12.1 s | 0.14 s | 0.35 s |
| `SELECT DISTINCT name … ORDER BY name LIMIT 100` | 34.1 s | 1.99 s | 4.90 s |
| `SELECT DISTINCT status … ORDER BY status` | 17.2 s | 0.05 s | 0.18 s |
| `* ORDER BY code FETCH FIRST 10 ROWS WITH TIES` | 14.7 s | 15.6 s | 2.01 s |

The ungrouped min / max and the top N were unchanged. Grouped by the names themselves, the groups are many, and most
of the time is the ORDER BY's key of each of the 3.9 M groups, which this change does not touch.

**Many at once**, each statement started at once, the server's peak resident memory and the peak size of its spill
directory across the run, main and the change in turn under the same load (a 1 GiB engine limit beside a 3 GB spill
ceiling, or 4 GiB beside the default, half the free disk, 4.5 GB here). The names by region (few groups):

| at once | limit | main | this change |
|---|---|---|---|
| 16 | 1 GiB, 3 GB | 16 answered in 585 s, peak 721 MiB, no spill | 16 answered in 61 s, peak 779 MiB, no spill |
| 64 | 4 GiB, default | 64 answered in 2,232 s, peak 1,388 MiB, no spill | 64 answered in 226 s, peak 958 MiB, no spill |

The names by name (`name, min(status), max(code), count(*) … GROUP BY name ORDER BY name LIMIT 5`: many groups, so the
key a row). The spill varies from run to run by up to a factor of two at 8 at once, so every run is listed:

| at once | limit | main: peak spill (each run) | this change: peak spill (each run) | answered |
|---|---|---|---|---|
| 1 | 1 GiB, 3 GB | 625, 553 MiB | 621, 685, 603 MiB | all, both |
| 2 | 1 GiB, 3 GB | 1,597, 1,490, 1,704, 1,655 MiB | 1,702, 1,568, 1,660, 1,421 MiB | all, both |
| 3 | 1 GiB, 3 GB | 2,318, 2,529 MiB | 2,362, 2,443 MiB | all, both |
| 8 | 4 GiB, default | 715, 1,725 MiB | 881, 730 MiB | all, both |

Peak resident memory ranged alike: 1.6–2.1 GiB for both from 1 to 3 at once, 4.4 GiB for both at 8. The times were
within 10 % of each other. The PR's earlier rounds measured "many at once" under the server's default engine limit:
the harness never handed the engine the limit it named, so those numbers are not repeated here.

**What is left.** A grouped min / max over many groups keys every row, as before. `FETCH FIRST … WITH TIES` still keys
every row (15 s against 2.0 s); its first n rows plus their ties
are the rows a top N's threshold keeps, so the second round's filter would serve it. A grouped top N, a window's ORDER
BY, a FILTER'd or grouping-set min / max, and a SELECT DISTINCT with no LIMIT over values each their own (every value
keyed once) are as before or close to it.
**Where.** `src/duck/libc-bound.ts` (`pickGrouped`, `groupedQueries`, `groupKeys`, `distinctSorted`);
`tests/duck-wire.test.ts` "libc grouped", `tests/duck-plans.test.ts` (the `text under libc:` entries and the rows
test), the oracle's `text keyed once a group:`, `collation: a grouped min and max …` and `issue 666:` statements.

## Measurements

### The stored fold, larger than memory (issue 124 stage 5, 2026-11-02)

**The question.** Issue 124's live table would keep a generated table current by folding each stream batch into its stored rows ("How a table stays current", steps 1-7, with the time bound). Does that cost an acceptable writer time per batch, and keep dashboard statements under 3 s at 4 users, when the data does not fit in memory and statements run beside it? `scripts/bench-fold.ts` drives the steps by hand on the real engine. The recompute's SQL comes from the planner over a swapped relation, on one connection set up by `SessionSetup`, in one transaction per batch. The thresholds were set before the run (`THRESHOLDS`).

**The setup.** One `mason-data` container: 4 GiB, no swap, 4 CPUs. The engine's limit was Mason's default, 2.0 GiB. Its data sat on a named volume whose device was throttled to an EBS gp3's 125 MB/s and 3,000 IOPS; the cold read rate measured 123 MB/s. The data, synthetic: 26.1 M events over 90 days in heap order. A ~1.5 kB high-entropy JSON column made the file 20.0 GiB (5.0x the container's memory): the key columns the fold reads take 0.55 GiB, the JSON 19.5 GiB. The generated tables are `requests` (9.39 M rows, ~0.2 GiB) and `daily_durations` (45,000 rows) over it. The clients ran S1-S7 for the largest tenant (8 % of the rows) and the median tenant: S1-S5 over the generated tables, S6 (a JSON key) and S7 (the fold at read time) over the base.

**What it measured.**
- **A whole re-run of both tables took 15.5 s** (0.34 GiB read from the disk). This is the relevance check, T4: under 60 s, so a scheduled table with `target_lag: 1m` keeps these dashboards within a minute without the fold.
- **The writer alone** (40 batches each, back to back, p95):

  | batch | base write only | with the fold |
  |---|---|---|
  | 6 rows | 9 ms | 289 ms |
  | 60 rows | 15 ms | 249 ms |
  | 1,000 rows | 234 ms | 1.44 s |

  The cascade into daily_durations (step 7, which reads the touched days' `requests` rows) is most of the fold: 125-176 ms at p95. Step 1 with the JSON column added to its list read 31 ms at p95 against 6 ms. An unbounded recompute (the touched groups' whole history) took 1.19 s at p95 against the bounded 21 ms, with the same rows in all 20 compared batches.
- **Beside 4 users the disk was the bottleneck, for both writers.** The throttled disk read 40.4 GiB over the together phase, mostly S6 and S7 reading the wide column over the base. These statements alone already had a set p95 of 3.69 s (7 days) and 57 s (30 days). Results:
  - The fold's batch p95 was 43.9 s at 6 rows every 0.5 s and 41.0 s at 60 rows every 5 s. Every batch was late, and the lag grew to 4-5 minutes.
  - Today's base write alone, under the same load, had a p95 of 6.76 s at 6 rows every 0.5 s. Its lag grew to 2.7 minutes.
  - The 7-day statements over the generated tables (S1-S5) had a p95 of 58 ms alone, 272 ms beside the base write and 1.29 s beside the fold.
- **Correctness**: after every phase, both stored tables equal their definitions run whole (`EXCEPT ALL` both ways). The bounded recomputes equal the unbounded ones.

**The thresholds.**

| threshold | result |
|---|---|
| T1 (writer p95 at most half the interval) | fails: 43.9 s against 250 ms, and 41.0 s against 2.5 s |
| T2 (fold's added p95 per 60-row batch at most 1 s) | fails: 40.9 s |
| T3 (S1-S5 p95 at most 3 s, rise at most 25 %) | fails on the rise (58 ms to 1.29 s), although the p95 itself stays under 3 s |
| T4 (a whole re-run at least 60 s) | 15.5 s: live buys little at this size |

**The decision it informs** (Tom's, issue 124). The numbers argue against stages 6-11 at this size. The fold is cheap alone, but beside statements that read a wide column from a disk of a gp3's rate, it stalls the stream for tens of seconds. It also triples what the stored tables' statements cost. Meanwhile a whole re-run of the same tables takes 15 s. Two caveats are part of the result, not reasons to discount it:
- Today's writer also falls behind under this load (6.8 s at p95). Part of the failure is the disk shared with S6 and S7's wide reads, not the fold itself.
- At 6 rows the fold misses T1 even alone (289 ms against 250 ms).

Detector: the report `scripts/bench-fold.ts` writes, re-run with the same command when the shape changes. A wider base, a table whose re-run takes minutes, or a faster disk would each change the answer.

### A top N over joined tables (issue 105, 2026-10-31)

A table preview over three tables (`a` 17 k rows, `b` 1.4 M, `c` 2.8 M with 4 kB of JSON, 4 M joined rows, synthetic, on a
laptop with DuckDB's limit at 2 GB) sent DuckDB carries every selected column through the join and the top N: its plan is
two hash joins under the Top N, every row group of `c` read. DuckDB's late materialization stops at a join. Its pushed
filters did not help: the LEFT JOIN is planned RIGHT, `a` on the build side, so the top N's filter arrives after the build.

| Selected, same join, LIMIT 100 | before | by row number |
|---|---|---|
| `a.*, b.*, c.*`, sorted by `a` | 12.9 s, 8.6 GiB spilled, 2.2 GiB RSS | 0.19 s, none, 0.5 GiB |
| the same, winners scattered through `c` | 18.5 s, 8.6 GiB spilled | 0.25 s, none, 0.7 GiB |
| LIMIT 10,000 | 53200 after 1.0 s | 2.9 s, none |
| LIMIT 200,000 | 53200 after 2.4 s | 3.8 s, none |
| LIMIT 100 OFFSET 2,000,000 | 53200 after 2.9 s | 0.38 s, none |
| the three ids alone | 0.06 s | 0.04 s |

Each row is one run of a warm page cache, the engine's statements only. Through the real listener, the first row as the
tool spells it: 14.06 s, 8.54 GiB spilled, 2.59 GiB RSS before; 1.19 s, none, 1.38 GiB after, a first statement's cold catalog included. The fetch by `rowid`
is cheap because the join's filter on `rowid` skips row groups. No limit on N is needed, and no width test: the narrow
statement costs nothing. Spill's ceiling, measured on a 1.4 GB volume: DuckDB's `90% of available disk space` is read when
it first spills (778.8 MiB of 865 free), stays that number, and failing against it is an `Out of Memory` error naming the
setting; with 600 MiB taken from the disk afterwards the next sort ended in `IO Error: Could not write file …`. Lowering
the setting under what is spilled at that moment is refused, and the statement goes on. A failed statement's files are gone at once.
The ceiling given at the instance's creation is SHOWN and not enforced (issue 850, DuckDB 2.0.0: `current_setting` read
50.0 MiB while a sort spilled 374 MiB; the same sort after a `SET GLOBAL` of the same value failed at 49.9 MiB), so the
open sets it by `SET GLOBAL` and reads every setting it gives back (`instanceSettingsProblem`); each other one was
measured in force (the memory limit, `temp_directory`, ZSTD, the late materialization, the lambda syntax).
Once in force, Mason's own compaction in its pieces (an eighth of a 32MB limit) spilled ~1.5 MiB and completed under a
16 MiB ceiling; under 1 MiB, or as one piece of a 40 MiB table under 16 MiB, it failed 53400 alone, the table served
and the database valid, and the sync backs off as from any failed compaction.

**The same preview with no ORDER BY** (a real deployment: `LIMIT 100 OFFSET 0`, no sort, tens of GiB spilled, a last table of
about 100 M rows). It streams, and stops at the LIMIT, only where the wide table is probed; where the rows before it are
the more numerous (below, 8 M narrow rows before a 3 M-row table of 4 kB JSON) the wide table is the hash join's build side,
and every wide column is held before the first row comes out. Each cell one run, the engine's statements, a 2 GB limit:

| `LIMIT 100`, no ORDER BY | before | by row number, sorted by them |
|---|---|---|
| outer rows one-to-many | 9.02 s, 4.21 GiB spilled | 0.27 s, none |
| the same, `OFFSET 2,000,000` | 8.23 s, 4.12 GiB spilled | 0.37 s, none |
| outer rows many-to-one | 6.19 s, 3.91 GiB spilled | 0.04 s, none |
| the same, `OFFSET 2,000,000` | 6.89 s, 4.06 GiB spilled | 0.58 s, none |
| an empty table between | 7.73 s, 3.97 GiB spilled | 2.16 s, none |
| the same, `OFFSET 2,000,000` | 8.04 s, 4.05 GiB spilled | 3.89 s, none |
| a small outer table, the wide one probed (no spill before) | 0.05 s | row numbers alone: 0.03 s against 0.07 s streamed |

Why the row numbers were sorted (superseded by issue 824, below: they are sorted nowhere now), when any 100 rows of the join are a right answer: **pages**. Without a sort, DuckDB's
parallel hash join gives the same statement's rows in another order each run, so `LIMIT n OFFSET m` over them is no page of
one list. Paging joins of 0.7–1 M rows to their end, with a plain statement, in pages of 100,000: 222,912 to 366,176 rows came back twice and as many
never, most pages differed when asked twice, and at `LIMIT 100` over the first 3,000 rows one of four joins already repeated
152; one thread: none; sorted by row number, the same five joins paged: none repeated, none missed, every page alike when asked twice. Postgres promises nothing here either, but a fixed plan gives it in practice, and a tool's preview
pages. The numbered form (`row_number() OVER ()` over the chosen rows, kept outside) cost 0.04 to 0.08 s where the sort costs
0.04 to 0.58 s and kept that overlap.

**The sort has a price, accepted for stable pages** (until issue 824, below). A top N over row numbers is a full join where a streaming LIMIT stops
early, so its cost grows with the join, and a narrow join that used to stop early pays it with nothing spilled to save. An
unsorted row-number inner query costs about what the old plan did, at the price of overlapping pages. Over a 50 M-row table,
min of 3 warm runs:

| Narrow join, no ORDER BY | old plan | sorted by row number |
|---|---|---|
| `big JOIN dim LIMIT 100` | 4 ms | 4 ms |
| `big JOIN big2 LIMIT 100` | 502 ms | 519 ms |
| `big JOIN dim LIMIT 100 OFFSET 2000000` | 4 ms | 324 ms |
| `big JOIN big2 LIMIT 100 OFFSET 2000000` | 465 ms | 1286 ms |
| `dim LEFT JOIN big LIMIT 100` | 1 ms | 134 ms |
| `dim LEFT JOIN big LIMIT 100 OFFSET 2000000` | 10 ms | 1332 ms |

`LIMIT -1` is refused 42804 where Postgres says 2201W, with or without a join: not this path's.

**The sort only where the join is proved bounded (issue 134, 2026-10-31; no sort at all since issue 824, below).** That price was measured on joins that do not
multiply. Where a join multiplies, the top N over row numbers runs the entire join, and a statement that used to stop in
milliseconds runs for minutes. So the row numbers were sorted only where `fanOutBounded` (src/duck/distinct-key.ts, removed with issue 824) proved
the join's rows linear in its tables: every join equates a whole primary key of a table its side holds at most once, from
the analysis and the catalog's `pg_index`. Elsewhere they were not sorted at all, inside or out. An EXPLAIN's estimate
would cost about 8 ms and can be wrong; the proof cost one catalog read, only for such a statement, and could not.

The key must be unique in its SIDE, not only in its table: `a JOIN b ON a.id = b.a_id JOIN c ON a.id = c.a_id` equates a's
key twice, yet an `a` of a thousand `b`s and a thousand `c`s is a million rows, because the first join repeats `a`. A join
therefore passes on as held once only the tables of a side whose every row it matches at most once.

A million-row table and a 500,000-row one of 3.2 kB text (which compresses well), ten values of the join column, 2 GB
limit, through the listener. After: minimum of 3 warm runs. Before: minimum of 3 warm runs on a machine under load 15 to
50, so read the orders of magnitude.

| `LIMIT 100`, no ORDER BY | before (sorted row numbers) | after (row numbers, no sort) | plain join |
|---|---|---|---|
| many-to-many, 100 billion joined rows, two ids | 72.1 s | 16 ms | not measured |
| the same, reading a text column | 66.9 s | 16 ms | 14 ms |
| many-to-many over the wide table, 50 billion rows, reading it | 37.6 s | 10 ms | 135 ms |
| proved many-to-one, wide on the build side: unchanged, sorted | 37 ms | 37 ms | not measured |

The unsorted form holds the issue's measurement: it costs what the plain join does, and it still leaves wide columns out of
the join, where reading them through it was slower.

**What is given up** (superseded by issue 824, below: every unsorted LIMIT over joined tables can overlap its pages now,
and no proof is made). A join the proof does not bound can overlap its pages again, as before PR 118: `LIMIT n OFFSET m` over
a many-to-many join, a cross join, a key in part, a table with no primary key, or a key equated with an expression can
show a row twice and miss another. A tool paging such a join to its end sees that. Each answer is still rows of the join,
each as often as the join holds it, so the proof decides cost and pages, never an answer, and the safe side of a failed
proof is no sort. A sources file's `key:` is allowed only on a table with no primary key, and the catalog then declares
none, so such a copy goes unsorted too. The comma form is proved on the WHERE's conjuncts; a join's condition moved to the
WHERE over a `CROSS JOIN` is not.


**No sort at all (issue 824, decided by the owner on 2026-11-10).** A BI tool's preview of a join on a hosted replica
(2 vCPU, 8 GiB, a gp3 volume at 125 MB/s), `SELECT a.*, b.* FROM small a LEFT JOIN big b ON a.id = b.small_id LIMIT 100
OFFSET 0` over 25 k × 153 M rows with two wide jsonb columns in `big`, took 19.8 s, and 46.6 s on a later run. `a.id` is a
primary key, so the join was proved bounded and its row numbers were sorted: a hash join of about 153 M rows into `Top N
100`. On a cold disk most of that time is spent reading `big`'s join column, about 2.4 GB of uuids. The streaming form
(`FROM (SELECT * FROM small LIMIT 100) a LEFT JOIN big b …`) took 26 ms and read 193 rows of `big`.

The exact rewrite that keeps stable pages was measured before it was built. Every row of a LEFT JOIN's preserved side
yields a row, so only that side's first OFFSET + LIMIT rows by row number can be in the page: limit it first, then
join and sort. It answers the same rows, but it is not cheap. The sort still needs every `big` row that matches those
100 rows, and nothing indexes `b.small_id`, so `big`'s whole join column is still read. At 153 M rows on a cold disk
that is about 19 s again. The owner's decision: **never sort by row number for an unsorted LIMIT over joined tables.**
The rows are chosen by row number with no sort, so the wide columns stay out of the join and the statement stops
early. Pages of such a statement may overlap, as SQL and Postgres allow. The rows of each answer are still rows of
the join, each as often as the join holds it. Stable pages could come back if issue 824's second part measures an
index or clustering on the join column and the owner accepts its cost. With the sort gone, `fanOutBounded` decided
nothing and was removed, and a preview of a join no longer reads the catalog's primary keys.

A synthetic copy of the issue's shape: `small` has 25 k rows and a uuid key. `big` has 30 M rows (what this machine's
disk held), with a uuid foreign key spread over `small` by hash, two JSON columns of about 100 bytes, and 1.4 GB in the
file. `mid` has 300 k rows and an integer key. Each cell is the engine's SQL as Mason sends it, warm, 2 threads, the
minimum of 3 runs, on a 4-core machine at load 5. "Rows of `big` read" is EXPLAIN ANALYZE's `rows_scanned` of the join's
scan of `big`, without the fetch of the 100 rows chosen:

| `LIMIT 100`, no ORDER BY | sorted by row number (before) | no sort (after) | rows of `big` read, before / after |
|---|---|---|---|
| `small LEFT JOIN big` (the issue's) | 588 ms | 7 ms | 30,000,000 / 4,096 |
| the same, `OFFSET 2,000,000` | 6,125 ms | 55 ms | 30,000,000 / 2,004,096 |
| `big JOIN small` (inner) | 15 ms | 7 ms | 245,760 / 4,096 |
| the same, `OFFSET 2,000,000` | 1,540 ms | 59 ms | 30,000,000 / 2,004,096 |
| `small LEFT JOIN big WHERE small.n >= 20000` | 303 ms | 5 ms | 30,000,000 / 4,096 |
| `small LEFT JOIN big WHERE big.cat = 7` (1 row in 1,000) | 146 ms | 125 ms | 30,000,000 / 30,000,000 |
| `small LEFT JOIN big LEFT JOIN mid` | 1,167 ms | 28 ms | 30,000,000 / 4,096 |
| the exact form, `small` limited first, then joined and sorted (not built) | 116–149 ms | | 30,000,000 |
| the issue's hand form, `(SELECT * FROM small LIMIT 100) a LEFT JOIN big b` | | 4 ms | 26,624 |

A WHERE on the big side that keeps few rows still reads the table until it has its rows, sorted or not. The cold
numbers, on a machine whose page cache is smaller than the table, are issue 824's second part.

**With an ORDER BY: the preserved side first (issue 824, part 2, 2026-11-11).** `… LEFT JOIN big … ORDER BY <key> LIMIT
100` joined every row of `big` and sorted them all to keep 100. Where every sort key and the WHERE read the side the outer
joins preserve, that side is limited to its first OFFSET + LIMIT rows by the same keys before the join, and the join,
the sort and the limit run as written over those rows (`preservedFirst`, src/duck/late.ts, whose comment is the proof:
each row of the preserved side yields at least one joined row and every key is its row's, so the page is the page of
those rows' join). An INNER, FULL or comma join, a WHERE or a key reading another side, a merged `USING` column, a
volatile key or WHERE and a LIMIT that is a parameter stay as they were.

The same synthetic copy, now with a timestamp on each side (`small.created`, `big.seen`): `small` 25 k rows, `big` 30 M
(1.58 GB, in memory: the disk held 0.5 GB free). Engine SQL as Mason sends it, warm, 2 threads, minimum of 3 runs:

| `LIMIT 100` | today (sorted after the whole join) | preserved side first |
|---|---|---|
| `small a LEFT JOIN big b ORDER BY a.id` | 918 ms | 180 ms |
| `… ORDER BY a.created DESC, a.id` | 941 ms | 217 ms |
| `… ORDER BY a.id LIMIT 100 OFFSET 5000` | 1,069 ms | 491 ms |
| `big b LEFT JOIN small a ORDER BY b.seen DESC, b.id` | 353 ms | 54 ms |
| `… ORDER BY date_trunc('day', b.seen) DESC, b.id` (no top-N filter reaches the scan) | 467 ms | 138 ms |
| `small a LEFT JOIN big b ORDER BY b.seen DESC, b.id` (a key of the joined side: unchanged) | 757 ms | |
| `small a JOIN big b ORDER BY a.id` (INNER: unchanged) | 439 ms | |
| `SELECT count(*) FROM small a LEFT JOIN big b` (the join column read, no sort) | 767 ms | |

`small` limited first still reads `big`'s whole join column: every match of the 100 rows chosen must be found, and
nothing indexes `big.small_id`. That column is 16.4 bytes a row (random uuids, stored uncompressed: 1,965 blocks of
256 KiB at 30 M rows). Cold, on this machine's local disk (drop_caches, a 4 M-row copy, so its throughput is not a gp3
volume's): 549 ms today against 229 ms first, the join counted 200 ms. ESTIMATE for the replica: at 153 M rows the join
column is about 2.5 GB, about 20 s at 125 MB/s, whichever form, so cold the rewrite saves the CPU of the join and the
sort but not the read. A key of the joined side (`ORDER BY b.seen DESC`) reads the join column and the key's (6.1 bytes a
row here, about 0.9 GB at 153 M): about 27 s cold, ESTIMATED. Its NULLs come first under DESC (the rows of `small` that
match nothing), so no side's rows can be limited first.

What would remove the read, measured warm at 10 M rows (`big` 1,982 blocks), and not built (the owner's decision):
- **The synced data clustered by the join key** (`big` rewritten in `small_id` order): 8.7 s to rewrite at 10 M, as many
  blocks again while both copies exist. `ORDER BY a.id` (the 100 ids next to each other) then reads one row group: 7 ms
  against 58 ms. 100 ids from anywhere (`ORDER BY a.created`) read 80 of 81 row groups through the LEFT JOIN (28 ms: the
  engine pushes no filter into a LEFT JOIN's other side), but an INNER join of the same ids read only theirs (7.8 ms),
  so the LEFT JOIN would need writing as a join of the side filtered by the chosen ids first. At 153 M rows a page's 100
  ids hold about 6,100 rows each, contiguous, about 100 of 1,245 row groups. But the sync writes changes in the order
  they arrive (the copy, the poll, the stream), so the order decays and the table must be rewritten again, a sort of
  the whole table that spills to disk.
- **An index on the join column** (DuckDB's ART): 2.8 s to build at 10 M, 837 blocks (21 bytes a row, about 3.2 GB at
  153 M), an insert of 100 k rows 443 ms against 166 ms without it, an update of 10 k rows 182 against 158 ms. DuckDB used
  it for one constant id only (2 ms, 395 rows): neither the join, nor a constant `IN` list of the 100 ids (220 ms, every
  row read), nor a UNION ALL of 100 point lookups (61 ms, no faster than the scan). The rows of one id are scattered
  through the table, so even its lookups read most of the column's blocks.

**With no ORDER BY, a plain side's list for the kept rows alone (issue 463, 2026-11-14).** Metabase's preview of a join
to a table whose JSON fields it unfolds is `… LEFT JOIN (SELECT id, (j #>> array[$1]::text[])::text AS f, … FROM t) AS
d … LIMIT 2000`, no sort. `joinRows` chose its rows by row number, then fetched the side by a hash join on its row
number. The engine filtered the side's scan by the kept rows' numbers, so it computed the list for the kept rows only.
But the scan handed the list each vector it met, with a row or two in each, and every vector is one call of each
Mason function on the executor worker. Measured on a shared 4-vCPU machine, Postgres 16 beside it, alternately, over a
synthetic 3 M-row table with two jsonb columns of about 310 B joined from a 4.5 M-row one, 15 fields: the 2,000-row
LEFT preview took 5.0–5.3 s against Postgres's 0.03–0.06 s (×94–171), with 4,420 calls of `__mason_json_get`. The fetch
now reads `WHERE t.rowid IN (SELECT __mason_r<i> FROM __mason_late)`, a SEMI join that gathers the rows into full
vectors: 20 calls, 0.60–0.76 s (×14–22). The inner join is 0.65–0.74 s (×20–29) against 5.0–6.5 s. The 20-row preview
moved less, 0.22–0.30 s to 0.16–0.19 s, against Postgres's 1–3 ms: what is left there is the inner join's hash table
over the side's whole join column. The kept rows are read twice, so they are a WITH query `AS MATERIALIZED`, since an
unordered LIMIT may keep other rows each time it runs. A sorted statement was left as it was: issue 463 asked for the
unordered preview.

**With no ORDER BY, the preserved table first where it is the biggest (issue 463, the 20-row preview, 2026-11-14).**
After the change above, the 20-row preview's inner join still built a hash table of the JSON side's whole join column,
3 M ids, to keep 20 rows. Limiting the preserved table first removes that, but issue 824 measured its other side: a
small preserved table beside a big one streams the big table and stops early, and limited first its few rows wait for
their matches across the big table's whole join column (116–146 ms against 5 ms at 30 M rows). The engine builds its
hash table of the smaller side, so the two cases are told apart by size. Where the preserved table holds at least as
many rows as every other FROM item, the engine read each other item's whole join column into a hash table before, and
limited first it reads that column at most once and builds no hash table of it. So that is the only case limited
first. The sizes are the sync's count of each copy (`CopyState.rows`), which the plan already has; anything it cannot
size stays as it was. Measured as above (load 10–25 from other sessions, so the ranges are wide), the inner join of the
20-row preview went from about 0.15 s to 3 ms under EXPLAIN ANALYZE. The whole preview went from 0.54–1.45 s
(×40–592) to 0.13–0.46 s (×14–239) against Postgres's 1–14 ms. What is left there is the fetch's Mason function calls
for the 20 rows' casts. Issue 824's `small LEFT JOIN big LIMIT 100` (25 k × 8 M rows) keeps its plan: 12–21 ms here
against 17–44 ms at main, the same form. `big LEFT JOIN small LIMIT 100` is limited first: 8–14 ms against 12–20 ms.

**A join's FROM items (issue 134, step 2, 2026-10-31).** `joinRows` stopped at a table, so a view, a WITH query, a tool's
wrapper and a derived side each carried every wide column through the join again. The issue's comment measured the shapes
by hand; the real rewrite, through the listener, over 8 M facts, 3 M rows of about 3 kB and a 2 GB limit (minimum of three
warm runs, a busy laptop, so compare orders of magnitude; a spill is the temp folder's peak):

| Shape | Before | After |
|---|---|---|
| View over the join, `LIMIT 100` | 5.0 s, 7.0 GiB | 0.13 s, none |
| View over the join, sorted | 12.2 s, 7.5 GiB | 0.15 s, none |
| WITH over the join, sorted | 13.3 s, 7.6 GiB | 0.18 s, none |
| Tool's wrapper, `LIMIT 100` | 10.0 s, 7.4 GiB | 0.12 s, none |
| View as a joined side, sorted | 13.7 s, 7.6 GiB | 0.16 s, none |
| Derived side, unsorted / sorted | 3.4 / 5.7 s, 3 GiB | 0.07 / 0.10 s, none |
| Aggregated side beside a wide table | 1.3 s | 13 ms |
| Narrow derived side, `LIMIT 100` | 12 ms | 12 ms |
| Narrow derived side, `OFFSET 2,000,000` | 21 ms | 45 ms |

Decided: a wrapper folds by substitution, as Postgres pulls a subquery up, because a nested form could not list a `*` of
two columns of one name by position; the substitution is sound because nothing folded is volatile and nothing reads
from outside it. A fetch keeps a nullable side's derived form, and DuckDB moved a computed list above the join in every
plan measured, so a raising value on a row left out stayed unread (`limit-errors`, held by the oracle). A plain read
counted for `fanOutBounded` (until issue 824), its bare outputs as its table's columns; what is carried has no row number and goes unsorted
even where the proof holds. A statement with a role's filtered read kept its form until step 4 reviewed the barrier.

Decided (2026-11-01, issue 134 step 4): a role's filtered read takes the late fetch too, its rows chosen inside the
barrier and fetched through the same filtered read. Three fetches were measured on issue 134 and cost the same: the base
table 177 ms, the statistics wall 190 ms, the whole filtered read 145 ms. The filtered read was chosen because it adds
no new argument: the fetch never hands a list expression the table-wide statistics the wall hides, nor a row the filter
drops, so what the barrier and the wall already proved holds for the fetch unchanged.

**Key-first grouping (issue 134, step 6), decided 2026-11-01.** `GROUP BY` a table's primary key with its wide columns
in the list and a LIMIT carried every wide value through the hash aggregate (the rewrite's `any_value` of each) for every
group, before the limit kept a hundred: on issue 134's dataset it failed with 53400 after 120 s and 29 GiB of spill,
where the hand rewrite took 0.76 s with none. So `keyFirst` (src/duck/late.ts) groups on the whole primary key with
`any_value(rowid)`, applies the HAVING, sort and LIMIT, then fetches the kept groups' rows by row number. It reads
`any_value(rowid)` rather than grouping by `rowid` too, because the copy can briefly hold a key twice, and a group split
by row number would answer two rows where the source answers one. That moment is the reason `distinct-key.ts` trusts no
UNIQUE index that is not the key, since a column the copy is not written by may hold one value twice; the primary key it
does trust because the copy is written by it, and the swap checks as many distinct keys as rows.

**A DISTINCT ON with a LIMIT, by row number (issue 134, task E), decided 2026-11-01.** `SELECT DISTINCT ON (…) … ORDER BY
… LIMIT` with wide columns in the list carried every row's wide values through DuckDB's DISTINCT ON (a window and a
filter) and the top N: on issue 134's dataset it failed with 53400 after 1230 s and 25 GiB of spill, where the hand form
took 0.21 s and Postgres 0.7 s. It is NOT key-first grouping: a DISTINCT ON keeps one whole row of the FROM per group,
the first by the sort, where a GROUP BY's group may hold many rows of a table. So `any_value(rowid)` would be wrong (it
answers an arbitrary row of the group for another table's columns, where DuckDB's DISTINCT ON answers the first), and the
primary-key proof decides nothing: the kept row's row numbers identify it exactly whatever the ON expressions, a key, a
non-key, a computed or a jsonb one, and a key the copy holds twice for a moment is still one row, kept by the DISTINCT ON
itself. It is `joinRows`'s form with the DISTINCT ON inside, one table included, because DuckDB's own late
materialization does not reach through the window and filter its DISTINCT ON is. What is given up is `limit-errors`: a
raising list value in a row that is not its group's first now answers. The task's brief wrote two of its "legal odd
forms" with a sort key between the ON expressions (`DISTINCT ON (a, b) … ORDER BY a, c`), which Postgres refuses with
42P10; the legal form is a sort that is a prefix of them (`ORDER BY a`), Postgres appending the rest. The review of
PR 207 found that the engine was sent the sort as written, not Postgres's with the rest appended, so a LIMIT kept other
groups in another order (at the base too, in the form sent as written): the rewrite now appends them to the statement's
sort before any key is built (`distinctOnSorted`), so every form sent sorts as Postgres's Unique does. It found too that
a jsonb ON named by its output compared the value's text, not jsonb's equality (only an ordinal was resolved), and that a
numeric quotient under a DISTINCT ON or a DISTINCT was the engine's double's text, as no cell rode beside it. Its
second round found the same text through a DISTINCT over a pass-through (`SELECT DISTINCT * FROM (…) s`: whether the
cells ride was decided per form), and that every DISTINCT, GROUP BY and `=` compared a quotient's double, so
1.00000000000000000001 and 1.00000000000000000002 were one group (pre-existing at the base). The class round's decision:
a numeric the plan decides exactly is equated by its exact program's value (`exactKey`), the pass-through's DISTINCT keyed
by the inner query's cells, and what cannot take a key refused by name; IN and the order of quotients equal to 17
digits are a listed difference, since a key there would have to sort as a numeric does.

**Step 3: `USING`, `NATURAL` and computed keys.** Through the listener, a 2 GB limit, 8 M facts beside 3 M rows of about 3 kB
that compress well (346 MB on disk, so the spill and the seconds before are smaller than the issue's 9.1 GB of noise; the
minimum of warm runs, a machine at load 28):

| Shape | Before | After |
|---|---|---|
| `USING`, sorted | 3.7 s, 2.5 GiB | 0.15 s, none |
| `USING`, LEFT, no sort | 1.9 s, 2.1 GiB | 0.05 s, none |
| FULL `USING`, by the merged column | 3.5 s, 2.3 GiB | 0.16 s, none |
| `NATURAL`, sorted | 2.7 s, 2.3 GiB | 0.16 s, none |
| A `*`, `USING` | 3.9 s, 2.4 GiB | 0.16 s, none |
| Computed output, by name / ordinal | 2.7 / 3.1 s, 2.3 GiB | 0.13 / 0.17 s, none |
| Computed output, a wrapper's, by name | 5.0 s, 2.2 GiB | 0.10 s, none |
| Computed key, repeated expression (already by row number) | 0.22 s | 0.15 s |
| Narrow `USING`, `LIMIT 100` / `OFFSET 2,000,000` | 31 / 188 ms | 38 / 153 ms |
| Narrow computed output | 27 ms | 25 ms |

Decided: a merged column is read through Postgres's join alias variables and never named by a side the fetch picks,
because only the analysis knows the side (an inner join prefers the side that needs no cast, so `int JOIN bigint` reads the
bigint). A computed key is read from the analysis as well as the tree: the tree alone cannot tell a collation's second key
from a value, so a volatile key the rewrite wrote as several keys stays as it was. `NATURAL` becomes the USING of the
columns Postgres merged because a copy's own table has hidden columns a NATURAL would join on, and because DuckDB refuses a
NATURAL of no column in common, which Postgres reads as every pair. It is written so in EVERY statement, by the rewrite
(`naturalWritten`), not by the rows a LIMIT chooses alone: written there first, a count, a sort with no LIMIT and a list
that reads no table still reached DuckDB as NATURAL and were refused (the review of PR 155).

### What a synced table takes on disk, and the room kept beside it (issue 1075, 2026-11-15)

**Decision.** Before a table is added (the web page's Add and Columns…, `mason add`, a deploy's plan), its synced size is
estimated from the source's catalog alone (src/duck/disk-fit.ts `syncedEstimate`): `pg_table_size` (the heap and its
TOAST, no indexes), the share the entry's columns hold (by `pg_stats.avg_width` in line, by count among the out-of-line
columns for the TOAST bytes), times `STORED_SHARE`, 0.4. It is held to the free disk where the synced data is, less a
reserve: the spill's ceiling as it stands (half of what is free, or `MASON_SPILL_LIMIT`), and what the first syncs under
way need. Past it the add is refused with the numbers (code `disk_short`) unless the person goes ahead anyway. The
mid-sync check (`copyDiskProjection`) stays the backstop. Both carry the shortage as numbers (`DiskShortage`).

**Why the base is `pg_table_size`, never `rows × avg_width`.** A value stored out of line has its pointer's width in
`pg_stats` (18 B for a 2 KB value): `rows × width` was 46 times too small for a table of random text stored
`EXTERNAL`, where `pg_table_size` held its TOAST bytes. The widths only share the table out among its columns.

**The ratio, measured.** DuckDB 2.0.0 (ZSTD strings forced), Postgres 16, synthetic tables synced by the real sync, the
synced table's bytes after a checkpoint (file and log, against an empty store's) over `pg_table_size`:

| Shape | 200,000 rows | 400,000 rows | 1,000,000 rows |
|---|---|---|---|
| integers, timestamps, dates | 0.249 | 0.201 | |
| random text (96 hex characters) | 0.435 | 0.412 | 0.397 |
| repeated words (a title and ~110 characters) | 0.130 | 0.109 | |
| `jsonb` of six keys | 0.163 | 0.150 | 0.140 |
| numerics (`numeric(12,2)`, plain, `numeric(10,0)`) | 0.238 | 0.184 | |
| low-cardinality text | 0.303 | 0.250 | |
| uuids | 0.593 | 0.546 | 0.518 |
| a mixed orders table (text, numeric, timestamp, `jsonb`) | 0.206 | 0.180 | 0.159 |
| text Postgres compressed in line (~4.5 KB, a tenth of the rows) | 0.868 | 0.392 | |
| random text stored `EXTERNAL` (2 KB, a tenth of the rows) | 0.424 | 0.399 | |

The ratio falls as a table grows: a table's fixed cost weighs less (the compressed text was 3 MB at 0.868). 0.4 is at
or above every shape at its largest size but the uuids (0.52, under by a quarter): an estimate that errs to warning,
since the backstop catches one that errs the other way. A real table's ratio is not measured here: its text is likely
more compressible than random hex, so 0.4 likely overstates it.

**The reserve, measured.** What one query over the whole table spills, under a 100 MB limit and one thread, written to
`/dev/null` through `COPY` so the sort runs (peak of the spill folder, sampled every 20 ms), at 1,000,000 rows:

| Shape (synced size) | sort of every column | a window over every row |
|---|---|---|
| random text (53.5 MiB) | 56.6 MiB (1.06×) | 6.9 MiB |
| `jsonb` (33.2 MiB) | 85.5 MiB (2.6×) | 32.8 MiB |
| the mixed orders table (19.2 MiB) | 39.1 MiB (2.0×) | 9.8 MiB |
| uuids (33.7 MiB) | none (sorted in memory) | none |

A sort of the whole table takes one to 2.6 times its synced size, and a join can take far more (8.6 GiB for a top N
over 4 M joined rows: "A top N over joined tables"). No fixed reserve keeps every query whole. So the reserve is the
spill's ceiling as the operator set it, and no more: by default a table may take half of what is free, and at that
limit the room left is about what one whole-table sort of it needs. An operator who wants more tables lets queries
spill less (`MASON_SPILL_LIMIT`). A table synced again whole keeps its synced data until its new data is in, so the
old data is not free space, and the new must fit beside it.

**What the catalog read pays.** The read gains `pg_table_size`, the TOAST's size, and a `pg_stats` subquery a table
(sizes and statistics, never a row). 400 tables of 20 columns, best of 5, on a machine at a load average of 16:
3.0–3.9 s without them, 3.3–5.5 s with them, across three runs. One read of `pg_stats` for every table (a materialized
CTE) was no faster. The read is made only when asked (issue 890), and the estimate is computed with it, never at a
read of the run's state.

### Text compression by column (issue 1140, 2026-11-18)

**Decision.** The instance still forces ZSTD (`force_compression`, src/duck/store.ts `INSTANCE_SETTINGS`), as the
default. But when a table's copy is made, each text column (VARCHAR or JSON) is given its own method in the table's
definition, `USING COMPRESSION`, which wins over the instance's (src/duck/text-compression.ts `textStorage`):
- **the dictionary** (`dict_fsst`, the analyzer's own choice for text) when the sample's values average under 64 bytes,
  or repeat (its distinct values at most an eighth of its values);
- **ZSTD** for long values that do not repeat, and for a column whose text could reach 16 KiB. For a text, varchar or
  char, that is a sampled value of 16 KiB or more. For any other type (json, jsonb, citext, xml and the rest), the
  sample has only each value's size as Postgres stored it, so the dictionary needs every sampled value stored
  uncompressed and under 2,000 bytes (`dictionaryHolds`). Such a value prints in under 12,000 bytes of text. A value
  Postgres compressed says nothing of its text's length, and before Postgres 14 the source cannot say which it
  compressed, so those columns keep ZSTD.

The inputs come from one sample of the source, read in the copy's transaction (`beginCopy`, `textStorageOf`). It reads
about 100 pages chosen at random (`TABLESAMPLE SYSTEM … REPEATABLE`), and sends back one row of aggregates. It reads
at most 10,000 rows, and a wide table gives far fewer: about 1,900 rows from 100 pages of a table of 527 pages. Lengths come first, read from each value's header (`octet_length` of a text; `pg_column_size` of a json or
jsonb, whose text would have to be made whole, with `pg_column_compression` from Postgres 14), so no large value is
taken out of its TOAST table. Only the long columns the dictionary could hold are then hashed for their distinct values
(`hashtextextended`, which a FIPS-mode Postgres allows where it refuses `md5`), on the same pages. The rows hashed are
held to about 16 MiB of text, a stored size counted at six times itself, the most its text can be. A compaction decides again from
the table's own rows (src/duck/compact.ts `rewrite`): eight runs of row ids, at most a piece's rows, halved when it runs
out of memory. A column with no value sampled (an empty table) gets no clause and keeps the instance's ZSTD.

**Why the instance keeps ZSTD.** A column's own method holds for every row written to it later, by the poll or the
stream, through a checkpoint and a restart (the definition is in the file). A table made before this change has no
clause, so its new rows keep the instance's ZSTD, as before. The other way round, dropping `force_compression`, would
have stored those tables' new rows by the analyzer, and a JSON column with one large document in a row group is stored
Uncompressed: an upgrade would have grown every append-only JSON table. Every path that makes a table without a clause (a
generated table's `CREATE TABLE AS`, a stored JSON path's `ADD COLUMN`) also keeps today's ZSTD. A column given
`dict_fsst` under the forced instance stores exactly what the analyzer would: the same bytes and times in every shape
below.

**Why.** On the cold benchmark at 100 M orders, `orders.status` (six values) took 645 MB under ZSTD and 41 MB with the
analyzer's choice, and "count by status" read cold took 4.03 s against 0.17 s, with the same answer. ZSTD was forced in
the first place because the analyzer stored a large JSON column Uncompressed (0.66 GB a million rows, against 0.26 GB
forced). Both hold: the dictionary for what dashboards group and filter on, ZSTD for documents.

**When the analyzer stores text Uncompressed.** The dictionary cannot hold a value of 16 KiB or more (DuckDB 2.0 at
256 KiB blocks: 16,383 bytes kept it, 16,384 did not). One such value in a row group, and the whole row group is stored
Uncompressed, a forced `dict_fsst` included (it falls back, it never fails). Documents of 700 bytes with one of 45 KB in a
hundred took 1,451 MB a million rows Uncompressed, against 312 MB under ZSTD. A sample may miss rare large values in a
short column, and the cost is not small. A row group holds 122,880 rows, so a large value in one row of 100,000 puts
one in nearly every row group, and nearly the whole column is stored Uncompressed. The review of PR 1141 measured
5 M rows of such a short column at 63 MB, against 21 MB under ZSTD. That is the worst case of a text column given the
dictionary: three times ZSTD's size, never the 51 times a large document stored Uncompressed costs. A compaction
decides again from the table's own rows, and so sees a large value the source's sample missed only if its own sample
holds one.

The first version of this rule measured a json or jsonb by its size as stored, and compared that with the 16 KiB
limit, which applies to the text. The review of PR 1141 found 20,000 jsonb documents of 800 keys and five distinct
values, 51,892 bytes of text each and 3,383 bytes stored compressed. They were given the dictionary and took 995 MB
Uncompressed, against 19.3 MB under ZSTD on main. A stored size now gives the dictionary only when no value is
compressed and every one is small.

**Measured.** DuckDB 2.0.0, 4 threads, a laptop. One column of a million rows of each shape, the
same rows in the same order for each method. The size is the database file's after a checkpoint. "Fresh scan" is
`sum(strlen(v))` in a newly opened instance: the engine's own cache is cold, but the OS's page cache is not (it could not
be dropped here), so a read from disk costs the bytes on top. "Filter" and "group by" are warm, the best of five.
`dict_fsst` (a column's own, under the forced instance) gave the same bytes and times as the analyzer in every shape.
Every answer was the same under both methods.

| Shape (avg bytes, distinct) | MB analyzer | MB ZSTD | fresh scan ms | filter ms | group by ms |
|---|---|---|---|---|---|
| status (7 B, 6) | 0.8 | 6.8 | 1 / 4 | 1 / 5 | 1 / 7 |
| country code (2 B, 209) | 1.6 | 6.8 | 1 / 2 | 1 / 2 | 1 / 3 |
| name (18 B, 8 k) | 2.6 | 8.9 | 1 / 6 | 1 / 6 | 2 / 10 |
| email (27 B, unique) | 8.7 | 13.1 | 5 / 7 | 7 / 7 | 14 / 16 |
| hex id (32 B, unique) | 18.4 | 21.8 | 6 / 4 | 5 / 4 | 8 / 9 |
| URL (43 B, unique) | 10.8 | 13.1 | 5 / 10 | 12 / 18 | 25 / 27 |
| small JSON (68 B, unique) | 29.6 | 28.1 | 8 / 13 | 18 / 24 | 19 / 26 |
| free text, random words (113 B, unique) | 62.7 | 55.8 | 10 / 25 | 33 / 48 | 16 / 29 |
| free text, a sentence or two (175 B, unique) | 34.6 | 38.8 | 10 / 29 | 30 / 52 | 129 / 146 |
| free text, random words (223 B, unique) | 123.0 | 100.7 | 21 / 53 | 59 / 103 | 18 / 59 |
| long label (186 B, 40) | 1.3 | 8.9 | 1 / 7 | 1 / 6 | 1 / 13 |
| text of 220 B, 1,000 values | 4.7 | 51.7 | 1 / 25 | 2 / 64 | 5 / 28 |
| text of 220 B, 5,000 values | 96.2 | 87.8 | 17 / 48 | 55 / 88 | 15 / 47 |
| JSON (708 B, unique) | 275.0 | 209.5 | 38 / 117 | 132 / 194 | 112 / 195 |
| JSON (704 B, 300 values) | 2.6 | 40.9 | 1 / 29 | 1 / 103 | 79 / 108 |
| JSON (704 B, 1,000 values) | 87.0 | 98.6 | 15 / 54 | 69 / 130 | 93 / 137 |
| JSON (706 B, 3,000 values) | 230.7 | 158.3 | 33 / 87 | 104 / 164 | 105 / 168 |
| long JSON (1,734 B, unique) | 682.1 | 518.8 | 197 / 298 | 179 / 406 | 269 / 476 |
| JSON (1,127 B), one of 45 KB in 100 | 1,451.0 Uncompressed | 312.2 | 193 / 201 | 92 / 255 | 138 / 305 |

So the rule's thresholds. Below 64 bytes the dictionary is 1.2 to 8.5 times smaller, and as fast or faster except on hex
ids. From 64 bytes, of values that do not repeat, ZSTD is smaller in every shape but one: 5 to 16 % for random words and
small JSON, 24 % from 700 bytes, and 36 % for the cold benchmark's jsonb (below). Sentences of 175 bytes are the
exception, 11 % larger. ZSTD reads such a column 1.5 to 3 times slower when it is cached. But a dashboard filters and
groups on short codes, not on unique documents, and a cold read pays for a column's bytes. So from 64 bytes: ZSTD. Values that repeat are many times smaller in the
dictionary at any length, until there are too many distinct values for a block's dictionary: 1,000 of 220 B or of 700 B
still repeat, 3,000 of 700 B and 5,000 of 220 B no longer do. A sample of 10,000 rows sees 1,000 distinct at a tenth,
3,000 at about three tenths, so the line is an eighth. A smaller sample, from a wide table, sees a larger share
distinct, so it calls fewer columns repeated.

**The cold benchmark's columns, and why the threshold is 64 bytes.** The rule first gave the dictionary to everything
under 256 bytes. On the cold benchmark at 100 M orders (`scripts/bench-replica-cold.ts` `coldDataSql`), that made a
count by status 4.03 s to 0.51 s, but the synced data grew from 8.29 to 8.91 GiB (+7.5 %). Its columns, measured at 2 M
rows from the same SQL on a laptop, each column in a file of its own (MB, ZSTD against the dictionary; a warm filter
the best of five):

| Column (avg bytes, distinct) | MB ZSTD | MB dictionary | warm filter ms |
|---|---|---|---|
| `orders.status` (7 B, 6) | 12.5 | 1.3 | 5 / 1 |
| `orders.note` (34 B, 4; 30 % non-null) | 12.8 | 1.3 | 8 / 2 |
| `orders.payload` jsonb (156 B of text, 176 B stored, unique) | 65.5 | 102.3 | 92 / 67 |
| `customers.name` (small at 2 M) | 0.8 | 0.8 | 1 / 1 |
| `customers.email` (small at 2 M) | 0.8 | 1.0 | 1 / 1 |

At 100 M rows the payload costs about 1.8 GB more with the dictionary, against about 1.1 GB the status and the note
save. That is the box's +0.62 GiB. With the threshold at 64 bytes, the payload keeps ZSTD and the status and note keep
the dictionary. The price is the payload's warm filter, 92 ms against 67 ms over 2 M rows.

**What it costs a first sync.** Nothing measurable. The sample is two small reads on the source, and a dictionary is
no slower to write than ZSTD. The real sync of 2 M orders from a local Postgres 18 (a six-value status, an email, a jsonb
of ~350 bytes), main against this change, three runs alternated: 5.16, 5.51 and 5.62 s against 4.67, 5.23 and 5.37 s.
The file went from 287.8 to 278.7 MB (the jsonb, ZSTD under both, is most of it), and a count by status in a fresh
instance from 6–9 ms to 2–3 ms, with the same answer.

**An upgrade.** Nothing is read again. A table synced before keeps its stored method until it is synced again whole or
compacted (Mason compacts a table by itself once half its blocks are waste: deleted rows, or a row group per checkpoint). Then the rule applies.

**Not done.** A generated table is made by `CREATE TABLE AS`, which takes no clause, so its text keeps the instance's
ZSTD. A stored JSON path's column too, until its table is compacted. The disk check's `STORED_SHARE` (0.4) was measured
with ZSTD everywhere, so it now over-estimates a table of short text, which only errs on the safe side.

### A time's 15-minute bucket (issue 1146, 2026-11-18)

**Decision.** Beside each `timestamptz` column, a synced table holds an INTEGER: the value's 15 minutes of UTC
(src/duck/bucket-column.ts). A GROUP BY of a timestamptz column's hour, day, week, month, quarter or year, planned in a
zone other than UTC, or in UTC over a table of 10 M rows or more (issue 1174), groups by that bucket first
(src/duck/bucket-group.ts). It then works out the unit once a bucket,
instead of once a row. The rules are in duck-copy.md and duck-rewrite.md ("a time's unit grouped by its bucket").

**Why it is exact.** Every zone the engine knows has been a multiple of 15 minutes from UTC since 1980. So a local
hour, day, week, month, quarter or year starts on a bucket's edge, and a bucket never straddles two units.
`tests/duck-bucket-zones.test.ts` checks this for every zone the engine knows, so an engine upgrade that changes the
zone data fails CI. The test also found what the issue missed:
- Six zones changed offset at a minute past midnight since 1980, off a bucket's edge. They are St. John's (and its
  names CNT and Canada/Newfoundland) and Goose Bay until 2011, Moncton until 2006, Gaza and Hebron in 2010 and 2011,
  and Casey from 2020 to 2022. In these zones a bucket can hold both sides of a change.
- So the plan reads the session's zone where it runs. In those zones (`OFF_BOUNDARY_ZONES`) every row is truncated as
  before. A zone added to the engine's data with such a change fails the test until it is named.
- Pacific/Kiritimati's −10:40 ended in 1979, which is the 1980 cutoff.

**A cold query reads the bucket alone** (the owner's decision on PR 1149, 2026-11-18). The issue proposed reading
the column's earliest value from its statistics as the plan is made, and keeping today's plan when it is before 1980 or
infinite. But a plan is cached by its text, and a prepared statement keeps its plan, so such a guard goes stale as rows
sync. The first form of this change truncated each such row itself, and so read the time column as well as the bucket:
a cold read saved no bytes. Now:
- The bucket is NULL for a NULL, and `BUCKET_NONE` (-1) for a value no bucket decides: before 1980, from year 10000,
  ±infinity. Every write path computes it from the row (`bucketSql`), so the write that adds such a row marks it in its
  own transaction.
- The inner query is a UNION ALL of two branches. One takes the rows whose bucket is not -1 and reads the bucket. The
  other takes the rows whose bucket is -1 and reads the time.
- On a table that holds no -1, the engine's own statistics of the bucket say the second branch's filter is false, and
  it plans that branch as an empty result. The join beside it reads one vector and stops. So the time is not read.
- The statistics are read as the statement is planned, in the transaction that runs it. A statement prepared before a
  row of -1 was committed, and run after, still counted that row (measured on the engine directly). Nothing about the
  rows is recorded beside them, and nothing a cached plan holds can go stale.
  `tests/duck-time-bucket.test.ts` plans a statement on a clean table, then writes such a row by insert and by update,
  and holds the answers to Postgres. A plan whose second branch is always empty fails it.
- On a table that holds such a row, the second branch reads the time only in the row groups whose bucket's minimum is
  -1. A deleted row leaves the statistics wide until a compaction rewrites the table, which costs speed, never an answer.
- The owner suggested a flag kept beside the table and read through a session variable. A variable is set before the
  statement and folded into it as it is bound, outside the statement's own transaction. So a write committed in between
  could meet a flag that still said "clean". The bucket's own statistics have no such gap.
- Both branches read the FROM and the WHERE. A statement whose FROM or WHERE could answer twice differently keeps its
  plan: a volatile call, a LIMIT or OFFSET, a sample, a LATERAL item or a function in the FROM, a WITH query with one.

**When it is used, by measurement:**
- **In UTC, only over a table of 10 M rows or more** (issue 1174, below). There the truncation is already the
  instant's arithmetic, so the bucket saves less, and the second GROUP BY costs more where a bucket holds few rows. The
  plan reads the rows the sync counted in the copy of the column's table (`UTC_BUCKET_ROWS`, src/duck/rewrite.ts). A
  table the sync has not counted keeps the arithmetic. The plan is exact in any zone either way. The plan cache keeps a
  plan by its zone, so only a prepared statement can run a plan made in another zone, and it answers right with
  either plan (`tests/duck-time-bucket.test.ts`).
- **One column's bucket a statement**, the first key's. Grouped by two columns' buckets, the inner groups are pairs of
  buckets, nearly one a row. Every other key, a unit of another column included, is one inner key, computed a row.
  At 5 M rows (24 rows a bucket) a month and a week of two columns took 139 ms against main's 125. At 50 M rows (240 a
  bucket) it took 559 ms against 1,000, so it stays.
- **A sum or an average of a float keeps its plan.** Doubles added in another order can differ in the last digit. The
  oracle found it ("675" where Postgres has "675.0000000000001").

**A `timestamp` has no bucket.** Its truncation never reads the session's zone. It is the engine's arithmetic, which
the bucket did not beat in UTC.

**A table synced before has no bucket**, and keeps today's plan until it is synced again whole. Nothing is read again
on upgrade.

**Measured** on a laptop against main (5026d3da), over a synthetic source synced into a fresh file: 50 M orders with
two timestamptz columns (a quarter of one NULL), joined to 2.5 M customers. The times are in order, each with its own
microseconds. Warm, over the Postgres API, min of 2 runs alternating main and head, one client and ten at once. The
last column is the statement's SQL run in a fresh engine instance over the file, its own buffer cold: the bytes it read
(the profiler's `total_bytes_read`) and its time. The machine's page cache was not cleared.

| Query | Zone | 1 client, main → head | 10 clients, main → head | read cold, main → head |
|---|---|---:|---:|---:|
| Revenue by month | Asia/Kathmandu | 456 → 60 ms | 5,092 → 594 ms | 182.7 → 44.6 MB, 533 → 62 ms |
| Orders by day | Asia/Kathmandu | 456 → 76 ms | 4,424 → 607 ms | 182.7 → 44.6 MB, 501 → 60 ms |
| Revenue by month, joined to customers (the cold benchmark's) | Asia/Kathmandu | 1,185 → 775 ms | 12,256 → 7,875 ms | 336.9 → 212.1 MB, 1,275 → 832 ms |
| Month by status and ship week (two columns) | Asia/Kathmandu | 1,000 → 559 ms | 10,014 → 5,969 ms | 346.6 → 247.7 MB, 1,021 → 564 ms |
| Revenue by month | UTC | 126 → 134 ms | 1,244 → 1,397 ms | 182.7 → 185.6 MB, 145 → 142 ms |
| Revenue by month, joined to customers | UTC | 565 → 497 ms | 4,844 → 4,523 ms | 336.9 → 353.1 MB, 499 → 553 ms |

- In UTC both send the engine the same SQL. Timed alone over the two files, alternating, revenue by month took 132 ms
  at main and 126 at the head with one connection, and 1,435 ms at both with ten. The differences above are noise.
- **The first sync** took 12.04 s against 11.27 s (+7%, the min of 2).
- **The synced data** took 584.9 MB against 557.1 MB (+5%). At 5 M rows with rows in random time order, the worst case
  for the bucket's compression, it took 94.6 MB against 70.0 MB (+35%).
- A query that also filters on the time (`WHERE created_at >= …`) reads the time for its own filter.

**In UTC too, over a big table (issue 1174, 2026-11-19).** Profiling the cold benchmark at 100 M orders found ten
clients in UTC limited by CPU, and revenue by month cheaper grouped by the bucket by hand (10.3 against 6.9
CPU-seconds a query). So a plan made in UTC takes the bucket too, where the table is big enough. Measured on a laptop
(Apple, 10 cores, 32 GiB, Node 26) over the cold benchmark's data (`coldDataSql`): 30 M orders and 1.5 M customers
over two years, synced from a local Postgres 18. Beside them, tables of 5,000 and 1 M rows and samples of 3 M, 6 M and
10 M orders, all over the same two years (70,080 buckets). Warm, one client over the Postgres API, the median of 7
runs. Main (db568e92) and the head were each started over the same file in turn. CPU is the Mason process's own time
over the query (`ps`). The "by the bucket" column below 10 M is the head before it was limited to 10 M, which took the
bucket over every table.

| Query, in UTC | Table's rows | main: wall, CPU | by the bucket: wall, CPU |
|---|---:|---:|---:|
| Revenue by month, joined to customers (the cold benchmark's) | 30 M | 226 ms, 1.78 s | 166 ms, 1.44 s |
| Orders by month | 30 M | 78 ms, 0.71 s | 44 ms, 0.32 s |
| Orders by day | 30 M | 63 ms, 0.54 s | 44 ms, 0.32 s |
| Orders by hour | 30 M | 101 ms, 0.62 s | 78 ms, 0.36 s |
| Orders by day and status | 30 M | 104 ms, 0.70 s | 81 ms, 0.54 s |
| By month / day / hour | 10 M | 30 / 26 / 70 ms, 0.24 / 0.18 / 0.24 s | 20 / 20 / 56 ms, 0.12 / 0.12 / 0.16 s |
| By month / day / hour | 6 M | 19 / 17 / 49 ms, 0.14 / 0.11 / 0.16 s | 15 / 17 / 52 ms, 0.08 / 0.08 / 0.13 s |
| By month / day / hour | 3 M | 12 / 12 / 42 ms, 0.07 / 0.06 / 0.10 s | 13 / 16 / 53 ms, 0.05 / 0.06 / 0.10 s |
| Customers by month / day | 1.5 M | 7 / 7 ms, 0.04 / 0.03 s | 10 / 10 ms, 0.03 / 0.03 s |
| By month / hour | 1 M | 7 / 39 ms, 0.03 / 0.07 s | 11 / 54 ms, 0.03 / 0.08 s |
| By month / day / hour | 5,000 | 3 / 5 / 13 ms | 8 / 9 / 19 ms |

- Ten clients at once, each sending the query once, the slowest of the ten, the median of 5 rounds: revenue by month
  joined to customers took 2,276 ms at main and 1,796 ms at the head (19.8 against 15.9 CPU-seconds). Orders by month
  took 799 ms against 391 (7.4 against 3.4 CPU-seconds).
- Revenue by month in Asia/Kathmandu, which took the bucket before, measured the same at both (201 and 187 ms).
- Every answer was the same at both (an md5 of the rows).
- **Why 10 M.** What decides is the rows a bucket holds, which the plan cannot know: it knows the table's rows, not the
  span of its times. At 43 rows a bucket (3 M rows over two years) the bucket cost the same CPU and up to 11 ms more. At
  86 (6 M) it cost less CPU and about the same time, and from 143 (10 M) less of both. 10 M rows over six years of times
  is still about 45 a bucket. A smaller table loses at most a few milliseconds by the arithmetic, so it keeps it.
- The oracle's tables are small, so its statements in UTC take the arithmetic. The bucket's plan in UTC is held to
  Postgres by `tests/duck-time-bucket.test.ts`, whose tables the sync is told are big.

**The benchmark's joined query, and its customer's year.** It groups by `date_trunc('year', c.created_at)` too, which
the plan works out once a joined row, after the join. Measured by hand on the head's file at 50 M, in Kathmandu, warm:
main's plan took 1,036 ms, the head's 665 ms, and the same with the year worked out once a customer before the join
(a subquery over customers) 293 ms, with the same answer. So moving the second column's unit below the join would take
the query to about a third of main's time. That is a change of its own, not this one.

### A small table's size: not measured until DuckDB's own checkpoint (issue 815; the owner, 2026-11-11)

**What was wrong.** A copy's size is its distinct blocks (`pragma_storage_info`), and a copy whose rows are all in the
write-ahead log has none. Mason never checkpointed, and DuckDB checkpoints by itself only when the log passes
`checkpoint_threshold` (16 MiB) or the store closes, so a 25,000-row table synced in under a second stayed unmeasured
for the life of a run, its page saying the size was coming. DuckDB says nothing of the bytes a segment held in memory
(`pragma_storage_info` gives a transient segment no block and no size, `estimated_size` is a row count, and the log is
the whole instance's), so there is no estimate to give without a checkpoint. PR 826 first had the usage sampler
checkpoint before measuring such a copy; what that cost, and why it was dropped, follow.

**Measured** (DuckDB 2.0.0 through the store's own executor, Node 26, a 4-vCPU 15 GiB VM; synthetic: a checkpointed
20 M-row, 5-column table, 242 MB; one change per run — a `CHECKPOINT` on a connection of its own, against the same run
without it, 10 trials an arm, each from an empty log; beside it on two other connections an aggregate over the 20 M rows
in a loop, ~230 ms, and a poll's transaction in a loop, 500 rows deleted and inserted by key in a 1 M-row table):

| what the log held | checkpoint | aggregate p50 / p95, without → with | poll p50 / p95 / max, without → with |
|---|---|---|---|
| a 25,000-row, 4-column table (0.9 MiB, the issue's) | 38 – 67 ms | 255 / 296 → 255 / 291 ms | 8.3 / 16.8 / 43 → 8.0 / 18.7 / 54 ms |
| 400 transactions of 2,000 rows (9 MiB) | 135 – 192 ms | 246 / 291 → 255 / 310 ms | 8.0 / 15.9 / 42 → 8.1 / 18.4 / 62 ms |
| 50,000 rows deleted and inserted over the 20 M (2.8 MiB) | 62 – 92 ms | 284 / 311 → 269 / 324 ms | 9.6 / 18.6 / 32 → 9.4 / 18.9 / 56 ms |

The aggregate moved within its noise; a poll +2 ms at p95 and +11 – 24 ms at most: cheap. DuckDB's own checkpoint, by contrast,
runs INSIDE the commit that crosses the threshold: the same poll took 5 – 10 ms below it and 88 – 122 ms crossing it (5
trials). A checkpoint taken earlier writes what that one would have written later. Bulk inserts of a full row group or
more are written to the file as they commit (a 300,000-row table left 0 bytes of log), so what a checkpoint writes is
small transactions' rows. That is not bounded by the threshold: beside concurrent writers DuckDB skips its own
checkpoint, and the review saw a log of 120 – 250 MB. The page cache it could evict was not measured on a machine whose
cache is smaller than its table. DuckDB refuses a `CHECKPOINT` while another connection's open transaction has updated
rows or changed the catalog ("Cannot CHECKPOINT: there are other write transactions active"), and while another is
running an insert (8 of 8 tries during a first sync's chunks, the review); never beside a read, nor an open transaction
that only inserted or deleted.

**A checkpoint DuckDB cannot finish invalidates the database** (PR 826's review): on a 60 MB volume left 100 KiB free,
the sampler's checkpoint of a 1.0 MB log failed "No space left on device", and every statement after it, before and after
the space was freed, failed `XX000 … database has been invalidated` until the run restarted, while `mason status` said
it ran; main kept serving the same volume, a write that did not fit failing its own commit alone. With 600 KiB free it
succeeded. What a checkpoint needs, measured (each shape on a fresh file beside a checkpointed 2 M-row table, the file's
growth and the engine's memory peak over what it held before):

| what the log held | log | file grown | memory over |
|---|---|---|---|
| the issue's 25,000 rows × 4 columns | 918 KiB | 256 KiB | 0 |
| 10 rows | 0.3 KiB | 256 KiB | 0.3 MiB |
| 20 tables of 500 rows | 317 KiB | 5 MiB | 0.7 MiB |
| 100,000 rows of 3 incompressible strings | 13.7 MiB | 4.5 MiB | 1.5 MiB |
| 300 transactions of 2,000 rows | 10.8 MiB | 4.5 MiB | 2.8 MiB |
| 400 values of 96 KB | 36.6 MiB | 256 KiB | 0 |
| 50,000 rows deleted and inserted over the 2 M | 2.6 MiB | 2 MiB | 0 |

So the rows take at most 0.8 times the log, and every table written takes a block (256 KiB) however few its rows. A
fix round guarded the checkpoint with that room (twice the log and a block for every table and 8 more on the disk; twice
the log and an eighth of `store.memoryLimitBytes` in the engine's memory), and the same 100 KiB volume then skipped it and
kept serving. What a guard cannot rule out: a checkpoint that fails for another reason (an I/O error; until issue 371's
fix, a merge of a first sync's out-of-line values, which "Large values out of line" records failing under a memory limit,
and whose memory the log does not show) invalidates the database, earlier than DuckDB's own would have been taken.

**Decision (the owner, 2026-11-11).** The sampler never checkpoints. A checkpoint's failure is fatal to the instance —
the review's near-full disk — and a size is not worth a new way to stop a run serving. A served copy with rows and no
block of its own is not measured and never written as 0; the Tables view's tooltip and `mason usage` say why (its rows
are written into the file at DuckDB's own checkpoint, when the log passes 16 MiB, or when Mason stops). What the change
kept: the synced data's file counts its write-ahead log (src/duck/file-bytes.ts `syncedDataBytes`, the one reader).
**Where.** src/duck/usage.ts (`size`), src/duck/file-bytes.ts; tests/duck-usage.test.ts, tests/cli-run-server.test.ts.

**What such a table shows (issue 883; the owner, 2026-11-12).** The Size cell said "—" for three reasons a reader could
not tell apart. The run now says which, once (`unsizedTables`, src/duck/usage.ts; `GET /api/usage` `unsized`, beside
`sizedAt`, when the sampler last measured, and `walBytes`, the log's size now — one file-size read, never a checkpoint):
a served table measured since its first sync with no block is `in-log`, shown `< 3 MiB`, the log's size rounded up to a
whole MiB (its rows take at most 0.8 times the log, its block 256 KiB, above) — but only while the FILE has not been
written since the measure. PR 902's review met the gap: a 60,000-row table measured `in-log` beside a 7.7 MB log, two
more tables pushed the log past 16 MiB, DuckDB checkpointed, and the next read said "< 1 MiB" of the new 3 KB log while
the table took 1.8 MB in the file (the sampler writes the log every minute, so a log is rarely empty). So a measure keeps
the file's stamp (its size and modification time to the nanosecond, `fileStamp`, src/duck/file-bytes.ts: a stat, no
database work), taken as the facts it measures are read; DuckDB writes the file only at a checkpoint or for a bulk
insert's whole row groups, so a stamp unchanged says no row left the log since, and a changed one, or an empty log, says
some may have: `written-since`, shown `Measuring…` (whose rows moved cannot be told without database work, so it says
they may be this table's). Each other `Measuring…` says its own reason: `synced-since` (its first sync finished after
the measure) or `not-measured-yet` (no measure since Mason started: after a restart, never "synced since", which it was
not). One whose first sync is not done shows nothing.

### First copy, and the poll's cost on the source

Four tables of a real database (the largest keyed tables under 5 GiB), each copied in one transaction through the
`postgres` extension, on a laptop:

| table | rows | source bytes | first copy | a poll's scan (5 polls) | its count |
|---|---|---|---|---|---|
| T1 (20 columns, jsonb) | 1.38 M | 4.93 GiB | 44.1 s | 2.3 – 5.7 s | 66 – 103 ms |
| T2 (8 columns, jsonb) | 23.4 M | 4.64 GiB | 47.3 s | 4.9 – 8.4 s | 690 – 849 ms |
| T3 (6 columns, jsonb) | 1.44 M | 2.17 GiB | 14.2 s | 2.9 – 3.7 s | 190 – 230 ms |
| T4 (8 columns, jsonb) | 3.16 M | 1.33 GiB | 4.8 s | 1.4 – 3.5 s | 98 – 213 ms |

13.1 GiB in 110 s (~120 MiB/s) into an 8.8 GiB file; a poll 13–17 s of the source's time, its snapshot read 0–13 ms.

### How far behind Postgres (issue 1207, 2026-12-01)

**The question.** How long after a commit on Postgres can a query through Mason see it? docs/MEASUREMENTS.md "How
far behind Postgres" has the numbers, and docs/BENCHMARK.md "The latency mode" the method
(`node scripts/bench-replica.ts --latency`). They were measured in a 4 vCPU, 15.7 GiB development container, not the
benchmark machine (the owner's decision: that session could not reach it). The run is one command, to repeat there.

**How it is measured, and why.**
- **A commit's lag ends when a query through the listener sees it**, never when the stream says it applied it. That
  is what a dashboard meets. One process writes and probes, so both times are on one clock.
- **The probe runs at most every 50 ms.** Back to back it sent about 100 queries a second. A dry run measured the same
  lag either way, so the lighter probe was kept.
- **A run's writer goes on 5 s past its window.** The stream applies a batch at a commit once 500 ms have passed since
  its first change, or else at its next keepalive, which Mason asks for every 10 s. A run that stopped writing at its
  window's end put its last commits at up to 10 s, and that was 1 % of a 100-a-second run: its p99. The slow rates
  measure what a lone commit waits for on their own.
- **Each run changes one thing** from the run it names: the rate, the rows a transaction, queries beside it, the
  streamed table's size, a stop's length, a first sync beside it.
- **A poll's time on Postgres is read from Postgres's log** (`log_min_duration_statement = 0` for Mason's role), apart
  from Mason's own time for the poll (its `polled` events).

**What it found** (the section says it with the numbers).
- Under a steady load the lag is the batch: 0.35 to 0.6 s at the median, under 1 s at p99, from 10 to 1,000
  transactions a second.
- A table over `BIG_TABLE_ROWS` is applied at most every `BIG_APPLY_MS` (5 s), so its median lag was 2.8 s. Whether a
  table is large is decided from Postgres's row count when the tables are read. The streamed table grew past 1 M rows
  during the runs and was applied as large only after Mason's next start.
- The stream applied at most about 4,300 rows a second there. At 10,000 rows a second the lag grew for the whole run,
  to 3 minutes.
- A poll's stretch works as written (`nextPollDelayMs`): at 100 M rows a poll took 32 s, and the polls came 160 s apart
  under `sync: poll 5s`.

### A Metabase dashboard, Postgres against Mason

Metabase 0.64.2.8, six cards over a synthetic database (200 k customers, 5 M orders, 10 M order items, 1.8 GB) on an
untuned Postgres 18 (128 MB shared_buffers, 4 MB work_mem, indexed on the join and date columns), every card at once, 11
loads after a warm one; every card's rows equal:

| card | Postgres p50 | Mason p50 |
|---|---|---|
| orders by status (5 M rows) | 1953 ms | 496 ms |
| revenue by month | 3385 ms | 647 ms |
| orders by a customer column (implicit join, 200 k) | 2244 ms | 583 ms |
| units by order status (implicit join, 10 M × 5 M) | 8043 ms | 818 ms |
| orders per day in a quarter, one status | 1807 ms | 740 ms |
| native: top products (`count(DISTINCT)` over 10 M) | 19087 ms | 451 ms |
| **the dashboard** | **19088 ms** (17.3 – 24.8 s) | **833 ms** (0.59 – 1.66 s) |

A tuned Postgres would close part of the gap, not 23×.

### Mason against a Postgres read replica

**Decision (2026-11-17, #1121).** The published run is the cold mode (`node scripts/bench-replica.ts --cold`,
`scripts/bench-replica-cold.ts`). Three queries (a count over every row, a sum by month over a join, a lookup by primary
key) at 1 M, 10 M and 100 M rows, sent once by 1 client or by 10 at the same moment. Before every run the engine is
restarted and the OS page cache dropped. A cell's number is the median of 3 runs of the slowest client. Postgres and
Mason (the `mason-data` image) each run in a container with the same `--cpus`, `--memory` and `--memory-swap`. The
client is pgbench, timed by its per-transaction log. The data has random UUID primary keys and no index on status.
Each run records what the measured engine read from disk (its cgroup's `io.stat`), and the fixture names the disk.
docs/BENCHMARK.md "The cold mode" has the method in full.

**Why.**
- **The reader's question.** A reader asks how long one query takes the first time, with one user and with ten. The
  warm mode's p95 over a mix of six queries does not answer that, and it hides which query was slow.
- **Equal resources.** In the warm mode Postgres ran in a container with a memory limit, while Mason ran in the script's
  process with no limit on its page cache. A cgroup v2 limit counts the page cache, so a container each with the same
  limits gives both the same cache. Mason is the image a deployment runs, so its engine gets what it gets in production
  (half the container).
- **Cold is the hard case, and repeatable.** A warm cache measures the machine's RAM against the table's size. A
  restart and a dropped page cache make every run start from the disk, so 3 runs agree.
- **The lookup trap.** A pgbench script that picks each client's row inside the SQL (`CASE :client_id WHEN 0 THEN …`)
  made Mason's lookup look many times slower than it is, because its engine does not push that filter down. Each client
  is sent its row as a plain literal (`\if :client_id = …` in the script), and a test holds the script to it.
- **The data an application has (Tom, 2026-11-17).** Many applications key their tables by UUID, and a random key
  spreads a lookup's index over the whole table. A count by a column with no index is what a dashboard often sends; with
  an index on status, Postgres could answer it from the index alone. The first runs had bigint keys and that index, and
  were stopped for this.
- **The disk decides Postgres's cold time.** A cold scan is bounded by the disk's throughput, so each run's bytes read
  and the disk's own numbers are published beside the times.
- **One engine at a time.** Mason is stopped while Postgres is measured. Postgres must stay up while Mason is measured,
  because a Mason start reads its source's catalog, so it is restarted first and left idle.

**Before (the warm mode, kept).** `scripts/bench-replica.ts` without `--cold` sweeps each axis until Postgres's p95 of a six-statement mix reaches a target
(`--target-postgres-seconds`; a minute for its main run): rows at 8 clients about √10 a step (`nextSize`), then
clients at the largest size under the target, doubling (`clientSteps`) to 1,024. Each engine is measured with the other
stopped. It was the published run until #1121, and its renderer is kept, held by `tests/fixtures/bench-replica-warm.json`;
`docs/BENCHMARK.md` "The warm mode" has the method in full (a replica's settings and indexes for the container's memory,
answers compared before timing, the median of runs).

**Why it swept.** A grid compares sizes someone picked; a replica's owner asks where Postgres stops being usable. An idle engine
keeps its buffers and takes the other's page cache, which on a 15 GiB machine is the comparison itself.
`max_connections` is raised past the clients so the sweep measures answers, not refusals (a replica's default is 100).

**Results so far: laptop smokes, not the published numbers.** The committed fixture's sweep to 2 s crossed it at its
first cell (1 M rows, 8 clients: Postgres p95 2.23 s, Mason 153 ms; 15.1 statements/s against 118; the slowest statement
the top-20 join, Postgres p50 2.04 s); an earlier grid at 1 M rows had the mix's p95 at 251 ms / 23 ms with one client and
1.02 s / 76 ms with eight. Statements that read every row cost Postgres a heap scan and Mason a scan of the columns they
name; those an index answers are Postgres's (the point lookup 0.3 ms against 1.9 ms alone; Mason's rose to 20–22 ms beside
the scans, why not measured). Not shown: 10 M+ rows, a page cache smaller than the tables, a write load beside the reads,
a real database's rows.

### DuckDB alone against the oracle

**Decision.** Every oracle run asks each statement, as written, of a plain DuckDB connection over the same copy
(`duckdbAlone`); `tests/fixtures/oracle-duckdb-alone.json` holds the tallies, rendered in docs/SQL-SUPPORT.md's table (the README says the headline), and a move of
over a percentage point fails until it is rewritten. **Why.** It measures what Mason adds over its engine (docs/SQL-SUPPORT.md "Why not DuckDB by
itself" has the current run's tallies). When it was added, of 2,753 statements Mason answered 94.7 % exactly (1.0 % a decided difference, 4.3 % refused by name, no wrong value); DuckDB alone
30.9 % exactly, 25.0 % the right rows under its own names, 16.2 % refused with its error, 12.6 % a wrong value, 6.1 % wrong
rows or order. By group on DuckDB alone: common whole statements 80 % identical, the BI shapes 21 %, the type matrix 36 %;
what fails includes integer division (`7 / 2` is 3.5), LIKE's escapes, an array's text (`[0,1]`), a libc collation's order.

### Joins on hidden integer keys (issue 1144, 2026-11-18)

**Decision.** For each reference the sources file names (`references:`), where the referenced key is clearly larger
than a small integer (a UUID, a text, a key of several columns, or an integer whose range is at least 64 times its
rows), the synced data holds a dictionary of the key's values (`_mason.ref_keys_…`), each given a number once, and a
hidden BIGINT on both tables: the number of the row's key. A join on the reference's columns, as a conjunct of an ON or
a WHERE, joins on the two numbers (src/duck/reference-keys.ts, src/duck/rewrite.ts `referenceJoins`). A dense integer
key (a serial) gets none: the engine bit-packs it to the few bits its number would take.

**Why a dictionary, not the referenced row's number.** The issue proposed numbering the referenced rows and giving each
referencing row its row's number, with a check that the referenced key is unique and a fallback to the plain join for
an orphan. A dictionary of the values instead makes the number a function of the value: two rows' numbers are equal
exactly when their keys are. So uniqueness and orphans need no check. A key held twice has one number, an orphan's key
has a number no referenced row holds, a row deleted and inserted again keeps its key's number. A NULL key is -1 on the
referenced side and 0 on the other, so it never matches. That differs from `=` only in FALSE against NULL, which is why
only a conjunct of an ON or a WHERE is rewritten. The cost is that the dictionary keeps a deleted key's number for ever.

**Why numbers are given on the writer alone.** A number must never be given twice. Two connections that each read the
dictionary's largest number and added to it would. So the writer alone adds to a dictionary: the stream's batches and
the writer's polls number their rows in their own transaction, and the rest (a first sync, a catch-up, a compaction) is
numbered on the writer's turn after, a chunk at a time. A side table is numbered before its swap from the dictionary as
it is, read only, and a key new since then is left for the writer.

**Why whether a number is still right is read from the store (the review of PR 1159).** The first version decided it
from what the numbering's last turn had found: the hidden columns each table held (`present`) and the dictionaries it
had made (`made`). A swap or a compaction cleared a table from `present` until the next turn, 50 ms later. A stream
batch in that window updated a key in place without clearing its number, so the row kept its old key's number, and
nothing was left unnumbered for the check to see. A FULL JOIN then answered 324 323 251 where Postgres answered 349 348
275. And a dictionary was named for its key's table and columns alone. After a type change at the source on both sides
(uuid to text, bigint to text), the old dictionary stayed, the new values were cast into it, and `upper(<uuid>)` or
`'01000003'` joined a key it is not equal to (62 rows against 60). A value the old type could not hold failed the side
table's numbering at every retry, and the table never synced again. Now every write decides from the store in its own
transaction, a dictionary belongs to its key's types, a hidden column's name carries its dictionary's, a dictionary is
dropped only once no column holds its numbers, and a row is numbered only where no cast is needed. So a number cannot
outlive its key, whatever a swap, a timer, a restart or a change of type does.

**Why numbering never joins on a row id.** The first version numbered a batch's rows by `UPDATE … FROM (…) s WHERE
t.rowid = s.r`. Under DuckDB 2.0.0, the join filter on the row id read past the scan's vector: the process aborted in
1 run of 4 of a stream batch on 20,000 rows (macOS's allocator caught the corruption; Guard Malloc showed the read in
`BloomFilterExecutor::FilterSelection`). The update now joins on the key's own columns, from the batch's distinct keys
and their numbers, which no run of 3 under Guard Malloc or 10 under load crashed.

**Why the check is a transaction, not a condition.** A row not numbered yet holds NULL, and joined on numbers it would
match nothing. So a statement that joins on numbers first checks, in a transaction, that no row of those tables is
unnumbered, and then runs in the same snapshot (src/duck/store.ts `numbersHold`). Otherwise it runs as written. The first
version put the check in the statement's WHERE, as `CASE WHEN EXISTS (… IS NULL) THEN error(…)`. DuckDB evaluates a WHERE
only on rows that reach it, and an inner join whose only pair was an unnumbered row answered no row and raised nothing.
A check on each key as the join reads it (`CASE WHEN h IS NULL THEN error() ELSE h END`) did raise, but it hid the column
from the planner: the join's estimate was 746 billion rows, and its min-max filter on the probe side was gone.

**Measured.** 100 M orders, 5 M customers for each kind of key, synthetic (scratch Postgres 18 on the same laptop: 10
cores, 32 GiB, NVMe). One query: revenue by order month and signup year over the join, 72 rows. Before is the same
build with no `references:` (what main does).

| key | the orders' key column read | warm (min of 5) | cold (3 runs) |
|---|---|---|---|
| UUID | 1.60 GiB → 0.31 GiB | 0.83 s → 0.83 s | 1.07–1.20 s → 0.83–0.88 s |
| text (`cus_` and 16 hex digits) | 1.20 GiB → 0.31 GiB | 1.42 s → 0.83 s | 1.63–1.71 s → 0.87–0.93 s |
| sparse 60-bit integer | 0.79 GiB → 0.31 GiB | 0.82 s → 0.85 s | 0.89–0.92 s → 0.84–0.88 s |
| dense serial (no hidden key) | 0.40 GiB, the same | 0.82 s → 0.85 s | 0.86–0.90 s → 0.85–0.89 s |

The first sync of the five tables took 40.6 s before and 53.5 s after. The synced data grew from 4.04 GiB to 5.19 GiB.

The cold runs read 42 GB before each run to push the tables out of the page cache, then ran the SQL Mason sent in a
new engine instance. On a local NVMe disk the read is cheap, so a cold run costs little more than a warm one. What a
join reads drops by 0.5 to 1.3 GiB for each reference at this size, and on a disk that reads 125 MB/s (an EBS gp3
volume's baseline) that is 4 to 10 s a query. Warm, a UUID and a sparse integer join as fast as their numbers do. A
text key joins faster on its number (1.42 s → 0.83 s). The cost is the hidden columns: about 312 MiB a reference on the
orders (about 26 bits for each of 100 M rows), 13 MB on each customers table, and the dictionaries. The first
sync took 13 s more for three references.

### A key of one side, computed on that side (issue 1160, 2026-11-18)

**Decision.** In a grouped join, a GROUP BY key that reads one table alone is computed in a derived table of that
table, before the join, and the statement groups by its column (src/duck/side-first.ts). The cold benchmark's revenue
query groups by the orders' month and the customers' signup year. The year was computed once a joined row, 20 times a
customer. Now it is computed once a customer. The derived table keeps the table's FROM name and lists each column the
SELECT reads of it, hidden ones included, so the join on a reference's numbers (issue 1144) and a time's bucket (issue
1146) read as before.

**Why only a key that cannot fail.** Computed before the join, the key is computed on every row of its table, also on
the rows the join drops. A key that can raise an error would raise it for a row Postgres never computes it on. So only a
short list of nodes moves, each one the engine computes from any value of its type. The edges were measured on the
engine, not assumed. A time zone's conversion (`timezone(zone, ts)`) raises "Unable to convert TIMESTAMPTZ to local
TIMESTAMP" at the engine's last instant in a +14 zone, so it stays. ICU's date_trunc, date_part and a cast to a date do
not raise there. A date's truncation raises past the last timestamp, so it stays. The integer arithmetic the rewrite
writes a truncation in moves only where interval arithmetic over the times a copy can hold proves every value fits 64
bits. A Mason function stays, since it may refuse a row.

**Why the null-extended side needs a strict key.** On the side an outer join extends with NULLs, the derived table's
column is NULL on an extended row. Postgres computes the key there over NULL columns. A truncation of NULL is NULL, so
it moves. `coalesce(c.region, 'none')` is 'none', so it stays.

**Why the key is applied only where it saves work.** It saves work only where the join has more rows than the side.
The plan knows no join's size, only each table's count from the sync. So it moves a key only where its table holds at
most half the rows of the biggest other table, and no WHERE or ON conjunct filters the other tables. Measured on 50 M
orders and 2.5 M customers (below), a filter that kept one month of orders made the move cost: 35 to 42 ms in UTC, 50 to
56 ms in Asia/Kathmandu. A filter that kept six months made it save, 202 to 113 ms in Asia/Kathmandu. That gain is
left, since the plan cannot tell the two apart. At equal sizes it saves nothing.

**Why a bucket's truncation moves too.** Issue 1146 groups a time's unit by its 15-minute bucket. Left to that rewrite,
the customers' month is a bucket per joined row, then a truncation per bucket. Moved, it is a truncation per customer.
A month of the customers' signups over 50 M orders in Asia/Kathmandu took 383 ms by the bucket and 233 ms computed first.
A key of the larger side keeps its bucket.

**Measured.** 50 M orders and 2.5 M customers, synthetic, with the customers' reference declared (issue 1144) and the
times' buckets (issue 1146). Laptop: Apple, 10 cores, 32 GiB. The SQL Mason sent, run warm on the synced data, the
median of 5 to 7 runs, every answer the same by a digest of its rows.

| query | zone | before | after |
|---|---|---|---|
| revenue by order month and signup year | Asia/Kathmandu | 660 ms | 283 ms |
| revenue by order month and signup year | UTC | 383 ms | 331 ms |
| customers joined to customers (2.5 M each), forced | Asia/Kathmandu | 54 ms | 55 ms |
| customers joined to customers (2.5 M each), forced | UTC | 37 ms | 39 ms |
| orders joined to orders (50 M each), forced | Asia/Kathmandu | 827 ms | 835 ms |
| orders joined to orders (50 M each), forced | UTC | 598 ms | 561 ms |

The joins of two equal sides were written by hand with the key moved ("forced"), since the size rule keeps them. They
show it saves nothing there, so the rule costs nothing.

### The catalog's check of the tables (issue 1206, 2026-11-30)

**Decision.** Before a table is served, the listener's catalog is asked whether it holds it (issue 1197). That check
now starts nothing where the catalog's own facts decide it (`catalogVerdict`, src/api/postgres/catalog.ts). The facts
are the types of pg_catalog, the ones a primary key or unique index takes, the ones that take a collation, and the
collations. They belong to the catalog's Postgres build, so they ship as `catalog-facts.ts`, and a test holds that file
to the catalog's own answer. Where the facts cannot tell, the catalog is started, and one pass finds every table it
refuses. The DDL runs in one transaction, a savepoint a statement. A pass that left tables out is rolled back, and the
start boots once more without them: two boots, never one a table. A check that fails serves no table it never saw
held, and is made again on its own schedule until it answers.

**The options measured.** The issue named three. Each was built and timed on the same machine and data (below).
- One pass finds every table refused. Kept. Alone, it leaves one start for every change of the tables: adding 10
  tables still took 29.0 s against main's 32.6 s. It saves the most where tables are refused: 8 of them took 24.2 s
  against main's 133 to 161 s.
- The facts decide the check. Chosen: it removes the start from every change of tables of ordinary types. With it,
  adding tables takes what it took with no check at all.
- Every added table checked in one start. Not built. With the facts, a table of ordinary types needs no start to
  batch. A type the catalog lacks costs one start the first time it is met. The catalog then says it lacks it (its
  `to_regtype`), and every later check decides that type without a start.

**Why the facts decide only what they can prove.** A table is decided held only where the rules prove what a start
would do. These are the rules:
- Each column has a type the catalog has, with a typmod inside Postgres's limits. Or it has an enum or a made type the
  DDL declares, or citext. citext's array counts only beside a column of citext, which makes the extension.
- No name is empty, longer than 63 bytes (Postgres cuts it, and two names cut alike are one), or holds a NUL. None is a
  system column's, in a schema Postgres reserves, or one the catalog's own objects take: `<table>_pkey`, a foreign
  key's `_fkey`, Postgres 18's `_not_null`, citext's type, or a type of pg_catalog.
- Each key has 1 to 32 distinct columns. Each column has no collation of its own, and a type that a default btree
  operator class takes, as GetDefaultOpClass picks one.
- A foreign key joins two such columns of one type.
- Every statement and every CREATE TABLE line is of a form these rules read (`covered`).

A table is decided left out only when a column's type is one the catalog said it lacks. That means a plain name of its
build that its `to_regtype` found missing, never citext, whose extension a try may simply not have made. Anything else
is a start, which answers in the catalog's own words. A test holds each decision of some 200 shapes to the catalog's
answer. The review of PR 1221 found 24 that the first rules called held where a start refused. Among them were a
`citext[]` column with no citext beside it, a foreign key between two collations, `xmin` as a column's name and a key of
33 columns. It also found citext learnt as lacking once a start left out the only citext table, which then refused
every citext table after it.

**OIDs.** A pass rolled back still takes OIDs. So the start after it boots afresh, and the catalog gives each type the
OID a fresh boot of the tables served gives. A driver that caches a type's OID by its data source, such as Npgsql, sees
the same OIDs at every start of the same tables.

**What it does not change.** A query on a synced table still waits while tables are added: the listener replaces its
catalog when the tables change, and the next statement starts it again (`Server.schema`). This was so before issue
1197, and the check adds nothing to it. At this machine's quieter load it was a slowest query of 6.3 to 7.5 s with the
change, and 6.9 to 7.6 s with no check at all.

**Measured.** Synthetic tables on Postgres 19.0, in a throwaway cluster: 10 tables of one row of `bigint`, `text`,
`numeric(12,2)` and `timestamptz`, 9 of one `oid8` column, 40 of `bigint`, `varchar(40)` and `timestamptz`, and a
`served` table of 100,000 rows. Each run is a fresh project in poll mode, timed from the command to every table synced
and served (to every table decided, for tables the catalog refuses: `mason wait` ends at the first failure). "Starts" is
the catalog starts its log says. Machine: 4 cores, 16 GiB, Node 26.13.1, shared with other sessions; load average 3
to 9 for these runs. "No check" is main with the check turned off. "One pass" is this change without the facts, as
first built: a try after a pass that left tables out ran on the instance already booted, one boot less than now. The
rows of refused tables were measured again once a start booted afresh for that try: two boots, one start logged.

| case | main | no check | one pass | this change |
|---|---|---|---|---|
| `mason start` with 41 tables | 113.3 s, 41 starts | 14.1, 16.5 s | | 14.5, 14.6, 16.0 s, no start |
| adding 10 tables at once | 32.6 s, 10 starts | 3.9, 4.1 s | 29.0 s, 10 starts | 4.1, 9.5, 5.5 s, no start |
| adding 10 tables one at a time | 45.4 s, 10 starts | 17.9, 25.0 s | | 20.1, 22.1 s, no start |
| adding 8 tables the catalog refuses | 132.9, 160.6 s, 8 starts | | 24.2 s, 8 starts | 10.1, 10.6 s, 1 start |
| `mason start` with 9 tables it refuses, and 1 more | 204.8, 217.5 s, 10 starts | | 31.1 s, 10 starts | 14.5, 18.0 s, 1 start |
| its first query after that | 3.8, 4.3 s | | 3.6 s | 3.8, 4.3 s |
| adding 10 tables while a session queries `served` | 34.2 s | 6.4, 7.6 s | | 5.0, 8.7 s |
| the slowest of those queries | 8.1 s, 10 of 43 over 1 s | 6.9, 7.6 s, 2 of 24 | | 6.3, 7.5 s, 2 of 23 or 24 |

The same runs earlier the same day, under a load average of 8 to 25, kept the order: adding 10 tables took 82.8 s on
main and 8.2 s with the change; 8 refused tables took 506.1 s, 128.2 s with one pass, and 19.9 s; a start with 9
refused took 595 to 617 s, 124.6 s and 11.4 s. A query issued while tables were added waited up to 29 s on main.
