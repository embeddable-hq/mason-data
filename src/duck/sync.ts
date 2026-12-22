/**
 * THE COPY AND ITS FRESHNESS (the prototype, docs/DESIGN.md decisions F and G, step 0): every added table —
 * a table the project's sources file names, as `mason add` writes it there — is copied into DuckDB as `<schema>.<table>`
 * through DuckDB's `postgres` extension (`ATTACH … (TYPE postgres, READ_ONLY)`: type-faithful, streamed, nothing
 * created on the source), its listed columns only, stored in the order the source's scan delivers its rows (its heap
 * order: about the order they were inserted in, on a table that mostly grows) and with NO key constraint or index
 * (`copy` says what was measured).
 *
 * KEPT CURRENT AS THE SOURCES FILE SAYS, PER TABLE (`AddedTable.sync`, src/lib/table-sync.ts; GitHub issue 33): `off`
 * (the default) reads a table again only when asked (`pollNow`, `mason sync`), `poll <interval>` by MASON'S XMIN
 * POLL (step 1, decision G; `MASON_DUCK_SYNC=poll`, the default) at that interval, and `replication` by the database's
 * change log (src/duck/stream.ts) through the project's ONE slot and publication, which carries the replicated tables
 * only (`ensurePublication`) — the polled tables polled beside the stream, the slot made when the first table is
 * replicated and dropped, verified gone, when the last one no longer is (`retireReplication`). Each polled table is polled by ONE
 * DuckDB transaction of its own (one over every table held them all behind the slowest), which reads the source through the attached extension — which runs every read of a
 * DuckDB transaction in ONE Postgres REPEATABLE READ READ ONLY transaction (verified: a count inside it did
 * not move for an INSERT committed outside it), so every read below sees one snapshot — and commits what it read:
 *   1. the snapshot (`pg_current_snapshot()`, src/cdc/poll.ts SNAPSHOT_SQL);
 *   2. per table, every row whose `xmin` is at or past the table's WATERMARK (the oldest transaction running at the
 *      last poll, `pg_snapshot_xmin`; src/cdc/poll.ts xmin8Sql), written by its primary key — the keys deleted, then
 *      the rows inserted (`writeByKey`: no index, so no `INSERT OR REPLACE`) — so a row read again because its
 *      transaction was still running last time is simply written again;
 *   3. per table, the source's count against DuckDB's; only when they differ (a DELETE, a TRUNCATE, a key an UPDATE
 *      changed) are the keys compared — DuckDB anti-joins the source's keys — and a key the source lacks is deleted;
 *   4. the new watermarks (`_mason.poll_state`), in the SAME DuckDB transaction as the rows: a poll that dies leaves
 *      both as they were, and is read again.
 * The first copy pins its snapshot first and records ITS watermark, as the change reader records one before its copy,
 * and is read in chunks held to that snapshot, which resume (`copy`; the smallest table first, `copyOrder`). What a poll costs the source — a scan per table (no index covers xmin) and a
 * count — is timed, per table, in the log's `poll:` line. A table's next poll waits its interval, stretched to four
 * times what its last poll took (`nextPollDelayMs`), and the next pass waits at least four times what the last pass's
 * polls took together: so the polls never take more than a fifth of the source's time, whatever the intervals say. The
 * size of a table decides nothing here: `mason add` writes `sync: off` for a big one (src/lib/table-sync.ts
 * BIG_TABLE_ROWS), in the file, where a reviewer sees it.
 *
 * A REBUILD RUNS BESIDE, NEVER INSTEAD (adding one 195 M-row table stopped every other table's
 * freshness, and held the slot's WAL, for the 35 minutes of its copy). A copy, and the catch-up poll after it, run one
 * at a time (a queue: DuckDB's memory limit is shared) on a DuckDB connection of their own (the
 * `rebuilder` lane), writing only their own table, its side table and its ledger rows — DuckDB's MVCC lets two
 * transactions write different rows of one database. Everything else that writes runs on `store.writer`, one turn at a
 * time (`onWriter`: a statement on a connection lands inside whatever transaction is open there): the stream's batches,
 * the polls, the attachment of the source, and every rebuild's SWAP, so a table is never dropped under a write of it.
 * A table rebuilt is left out of the polls and the stream until its swap, then caught up by ONE poll from its
 * watermark before it joins them again (src/duck/stream.ts "why replaying is safe" says why nothing is lost).
 *
 * STEP 0 (`MASON_DUCK_SYNC=recopy`) keeps the crude way: the whole table copied again every interval, in one DuckDB
 * transaction. Bounded by the table's size; kept to compare against.
 *
 * WHAT IS KEPT (`_mason.copy_state`, one row per table, in the same file): the phase, rows, the source's bytes, how
 * long the copy took and when, and the error of the last attempt — `mason status` / `wait` read it through the run's
 * `/api/state`, and docs/DESIGN.md's measurements are read from it. A copy in progress has a row of its own
 * in `_mason.copy_progress` (`CopyProgress`), written with each chunk and removed with its swap.
 *
 * Read-only on the source (CLAUDE.md): only SELECTs, through a READ_ONLY attachment.
 */
import type { DuckStore } from "./store.ts";
import type { Tally } from "./tally.ts";
import { syncedDataBytes } from "./file-bytes.ts";
import { DISK_SHORT, DiskShortError, humanBytes, syncShortWords, type DiskShortage } from "./disk-fit.ts";
import { DEFAULT_MEMORY_RULE, endedTransaction, freeBytesAt, MASON_SCHEMA, NO_ROLE_SESSION, pgErrorOf, SessionSetup } from "./store.ts";

/** the session the generated tables' run passes the Mason functions: no slot of the cancel table (src/duck/cancel.ts
 *  `slotOf`), so never cancelled through it; a stop interrupts the run's connection instead */
const GENERATED_SESSION = "generated";
import { GeneratedTables, type GeneratedOptions } from "./generated.ts";
import { KeptJsonPaths, type KeptOptions } from "./kept.ts";
import { ReferenceNumbers } from "./reference-keys.ts";
import type { Source, SourceColumnInfo, SourceTable, SourceView } from "../cli/preflight.ts";
import { DuckDBEnumType, DuckDBListType, type DuckDBType } from "@duckdb/node-api";
import type { DuckConnection } from "./executor.ts";
import type { PgApiType, PgCollation, PgColumn, PgJoin, PgSchema, PgTable, PgView } from "../api/postgres/schema.ts";
import { wireColumn } from "./types.ts";
import { fileFactsSql, holderSql, nextPollDelayMs, rowsHeldSql, SNAPSHOT_SQL, snapshotHolder, snapshotXmin, xmin8Sql, xminBeforeHolds, xminBeforeSql } from "../cdc/poll.ts";
import { pgIdent } from "../cdc/pg-wire.ts";
import { identitySql, placeOf, placeSql, regclassName, shapeColumns, shapeOid, shapeSql, shapeTuples } from "../cdc/shape.ts";
import { keyHeldProblem, keyHeldSql } from "../cdc/key-held.ts";
import { identityVerdict, recordOf, unionOut, type CarriedRecord, type ColumnRecord, type EntryWords, type FormerRecord, type RecordedColumn } from "./column-identity.ts";
import type { RelationColumn } from "../cdc/pgoutput.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { PgConnection, formatLsn, parseLsn, pgLiteral, type PgConnectOptions } from "../cdc/pg-wire.ts";
import { createSlot, currentLsn, dropSlot, readSlot, visibleLsn, type SlotState } from "../cdc/source.ts";
import { holdOf } from "./held-types.ts";
import { NUMERIC_TYPE, plainNumeric, scaleColumn, scaleOfText, scaleSql } from "./scale-column.ts";
import { bucketColumn, bucketed, bucketSql } from "./bucket-column.ts";
import { columnsKey, layoutOf, numberedFrom, readStored, tablesThere, unnumbered, wholeRead, type Retired, type StoredFacts } from "./reread.ts";
import { hiddenColumns } from "./hidden-columns.ts";
import { addCounts, countsText, duckValue, fold, foldInto, noChanges, noCounts, ReplicationStream, type ChangeCounts, type StreamedTable, type TableChanges } from "./stream.ts";
import { didYouMean } from "../lib/did-you-mean.ts";
import { numericWiderThan } from "../lib/pg-numeric.ts";
import { columnListText, gapLine, namedPublicationVerdict, openNowOf, openSql, readNamedPublication, writersOf, writersOver, writersRecheckMs, writersSql, type WriterWait } from "./publication.ts";
import { isFailure, type SyncEventInput } from "./events.ts";
import { originHere } from "../lib/failure-facts.ts";
import { abandonBuild, beginBuild, coverNothing, dropLookup, fillBuilt, keySpread, LOOKUP_MIN_ROW_GROUPS, LOOKUP_REMEASURE_MS, LOOKUP_TAIL_SHARE, lookupKeyType, lookupTail, lowerCovered, openLookups, spreadWanted, swapBuilt, targetOf } from "./key-lookup.ts";
import { COMPACT_DISK_MARGIN_BYTES, COMPACT_MIN_WASTE_BLOCKS, COMPACT_WASTE_SHARE, CompactNoRoom, CompactTooLarge, dropLeftovers, pieceRows, readShape, rewrite, sideOf, spilled, swapSql, unspilled, wasteOf, type TableShape, type Waste } from "./compact.ts";
import { extensionFailure, loadPostgresSql } from "./extensions.ts";
import { compressionClause, distinctRows, exactLength, isTextType, needsDistinct, sourceDistinctSql, sourceLengthsSql, lengthSamplesOf, textStorage, withDistinct, type TextStorage } from "./text-compression.ts";
import { errorCode, errorText, maskPasswordKeyword, messageOf } from "../lib/secret-mask.ts";
import { BIG_TABLE_ROWS, intervalOf, msText, syncedText, syncText, syncWords, type PolledSync, type TableSync } from "../lib/table-sync.ts";
import { relationKey } from "../lib/relation-key.ts";
import { oneLine } from "../lib/one-line.ts";

/** how a run keeps its copies current: each table as its `sync:` says (`poll`; a table with none — a test's — polled at
 *  the run's interval), each as its `sync:` says with a table with none streamed (`replication`: a test's run of the
 *  stream), or every table copied again whole (step 0, `recopy`) */
export type SyncMode = "poll" | "recopy" | "replication";
export function syncModeOf(env: NodeJS.ProcessEnv): SyncMode {
  const v = env.MASON_DUCK_SYNC || "poll";
  if (v !== "poll" && v !== "recopy") throw new Error(`MASON_DUCK_SYNC must be poll or recopy, got ${JSON.stringify(v)}`);
  return v;
}

/** An added table: the source's, narrowed to the columns its entry in the sources file copies (the key always among
 *  them; src/cli/sources.ts addedTables). `key` is what it is copied by; `primaryKey`, when present, the source's own
 *  primary key (none) where the sources file names a `key:` — the catalog declares only what the source does. `sync`
 *  is how the sources file keeps it current after its first copy (its entry's, else the file's, else `off`); a table
 *  with none — a test's — is polled at the sync's own interval (`Sync.syncOf`). Its key is written by only while the
 *  database still enforces it (src/cdc/key-held.ts, issue 1027). */
export type AddedTable = Pick<SourceTable, "source" | "schema" | "table" | "key" | "columns" | "foreignKeys" | "bytes" | "rows"> & Partial<Pick<SourceTable, "rowTypeOid" | "uniqueKeys" | "shape" | "oid">> &
  { primaryKey?: string[]; sync?: TableSync; replicaIdentity?: SourceTable["replicaIdentity"];
    /** its foreign keys as the sources file's `references:` names them, each to a table the file syncs (`schema.table`):
     *  what src/duck/reference-keys.ts numbers. Absent: none named, or a test's table */
    fileReferences?: Array<{ columns: string[]; table: string; targetColumns: string[] }>;
    /** where the sources file names it (`mason/sources/app.yml: tables.logs`), for a refusal that names the file and the
     *  key (`keyNotHeld`); none for a test's table */
    entryAt?: string;
    /** its entry in the sources file, for the line a hold for its columns says (src/duck/column-identity.ts); absent from
     *  a test's table */
    entry?: EntryWords };

export type CopyPhase = "waiting" | "copying" | "copied" | "failed";

/** The slot and publication a replication run reads; `owned` when the publication is Mason's own to make and alter. */
export interface SyncReplication { slot: string; publication: string; owned: boolean }

/**
 * WHEN A POLLED TABLE IS POLLED NEXT: its interval after its last poll ended, stretched to four times that poll's own
 * time (`nextPollDelayMs`) — so one table's polls never take more than a fifth of the source's time, whatever its
 * `sync: poll <interval>` says (a 20 s poll of a table set to `poll 5s` waits 80 s).
 */
export function nextPollAt(endedMs: number, intervalSeconds: number, pollMs: number): number {
  return endedMs + nextPollDelayMs(intervalSeconds * 1000, pollMs);
}

/**
 * HOW LONG THE NEXT PASS WAITS: until the first polled table is due — and at least four times what the last pass took
 * (its polls, one after another on the writer), so ALL the tables' polls together never take more than a fifth of the
 * source's time, however many are due at once. Bounded by setTimeout's 2^31 - 1 ms: a later poll is waited for in
 * steps, a pass that finds nothing due polling nothing.
 */
export function passDelayMs(earliestDueMs: number, nowMs: number, lastPassMs: number): number {
  return Math.min(2 ** 31 - 1, Math.max(0, earliestDueMs - nowMs, 4 * lastPassMs));
}

/** A schedule's timer (`timerAt`): the time it fires at by `Date.now()`, and how to cancel it, a re-arm included. */
export interface TimerAt { readonly at: number; cancel(): void }

/**
 * A TIMER THAT NEVER FIRES BEFORE `at` BY `Date.now()` (issues 925, 937). Every schedule of the sync is one: the next
 * pass (`timer`), a back-off's wake (`wake`), the stream's restart (`streamTimer`) and the compaction's check.
 *  - Why: a timer counts on the event loop's clock, which can run up to a millisecond ahead of `Date.now()`, and on
 *    some machines always does. The code a timer runs decides by `Date.now()` (a pass polls the tables whose `dueAt` has
 *    come). A pass that fired a millisecond early attached the source and polled nothing.
 *  - So a timer that fires before `at` arms itself again for the time left, at least 1 ms. It never spins: each re-arm
 *    waits out what `Date.now()` says is left. A clock stepped back waits the longer, as every time the sync derives
 *    from `Date.now()` does.
 *  - `cancel` clears whichever timeout is armed, so nothing is left behind after `stop`, and a re-arm never fires.
 *  - Each schedule keeps its own handle. A kick cancels only the next pass's, never another schedule's (issue 908).
 */
export function timerAt(at: number, fire: () => void, opts: { unref?: boolean } = {}): TimerAt {
  let timeout: NodeJS.Timeout | null = null;
  let cancelled = false;
  const arm = (least: number): void => {
    // setTimeout's own bound: a later time is waited for in steps
    timeout = setTimeout(() => {
      timeout = null;
      if (cancelled) return;
      if (Date.now() < at) { arm(1); return; }
      cancelled = true;
      fire();
    }, Math.min(2 ** 31 - 1, Math.max(least, Math.ceil(at - Date.now()))));
    if (opts.unref === true) timeout.unref();
  };
  arm(0);
  return {
    at,
    cancel: () => {
      cancelled = true;
      if (timeout !== null) { clearTimeout(timeout); timeout = null; }
    },
  };
}

/** The least grace a polled or recopied table is given past its interval before it is behind (`keptPromise`): a pass
 *  attaches the source and queues on the writer, so a poll due now lands a little later. */
export const POLL_GRACE_FLOOR_SECONDS = 60;
/** How old a STREAMED table's synced data may be before it is behind (`keptPromise`): an idle healthy stream says it has
 *  everything the database wrote on the keepalive it asks for every 10 s (src/duck/stream.ts `sendStatus(…, true)`),
 *  so 120 s is twelve of them, and past `wal_sender_timeout`'s default 60 s: one reconnect never crosses it. */
export const REPLICATION_BEHIND_SECONDS = 120;

/** What a table's sync promises (`KeptCurrent.promisedSeconds`) and what would make it late now (`lateWhy`). */
export interface KeptPromise { promisedSeconds: number | null; lateWhy: string | null }

/**
 * WHAT A TABLE'S `sync:` PROMISES: the age of its synced data past which it is BEHIND, and the facts that would make it
 * so now — the one derivation (`Sync.keptOf` calls it; src/cli/readiness.ts `behindOf` compares it with the age at the
 * moment asked). It reads what the schedule reads (`nextPollAt`'s table poll, `passDelayMs`'s last pass), never a second
 * measure, and changes neither load rule: it says them.
 *  - `poll`: its interval plus max(60 s, twice its own last poll this run; 60 s when not measured, as after a start);
 *  - `recopy`: the run's interval plus max(60 s, twice the last pass);
 *  - `replication`: `REPLICATION_BEHIND_SECONDS`;
 *  - `off`: nothing (null): it is as of its last `mason sync`, and never behind.
 */
export function keptPromise(o: { mode: "poll" | "recopy" | "replication" | "off"; intervalSeconds: number; lastPollMs: number | null; lastPassMs: number;
  pending: string | null; notRunning: string | null; passFailed: boolean; dueMs: number | null; now: number }): KeptPromise {
  if (o.mode === "off") return { promisedSeconds: null, lateWhy: null };
  if (o.mode === "replication") {
    return { promisedSeconds: REPLICATION_BEHIND_SECONDS, lateWhy: o.pending !== null ? o.pending : o.notRunning !== null ? `the stream is not running: ${o.notRunning}`
      : "the stream has not had everything the database wrote since then (the Stream section says its lag)" };
  }
  const own = o.mode === "recopy" ? o.lastPassMs : o.lastPollMs;
  const promisedSeconds = o.intervalSeconds + Math.max(POLL_GRACE_FLOOR_SECONDS, own === null ? 0 : (2 * own) / 1000);
  const interval = o.intervalSeconds * 1000;
  const fifth = "to keep the database's load to a fifth";
  let lateWhy: string;
  if (o.pending !== null) lateWhy = o.pending;
  else if (o.passFailed) lateWhy = `the sync's last pass failed (mason logs --events says why): it is tried again every ${msText(interval)}`;
  else if (o.mode === "recopy") lateWhy = o.lastPassMs === 0 ? "it is read again whole at the next pass"
    : `the last pass, which reads every table again whole, took ${msText(o.lastPassMs)}, and Mason waits four times a pass between passes ${fifth}`;
  else if (4 * o.lastPassMs > interval && 4 * o.lastPassMs >= 4 * (o.lastPollMs ?? 0)) {
    lateWhy = `every polled table's polls took ${msText(o.lastPassMs)} in the last pass, and Mason waits four times that between passes ${fifth}`;
  } else if (o.lastPollMs !== null && 4 * o.lastPollMs > interval) {
    lateWhy = `its own poll took ${msText(o.lastPollMs)}, and Mason waits four times a table's poll before its next ${fifth}`;
  } else if (o.lastPollMs === null) lateWhy = "it has not been polled since Mason started: it is polled at the next pass";
  else lateWhy = o.dueMs !== null && o.dueMs > o.now ? `its next poll is due ${clock(o.dueMs)} UTC` : "its poll is due, after the polls of the pass before it";
  return { promisedSeconds, lateWhy };
}

/** what one table's poll found (`Sync.pollNow`): the rows it wrote, the keys it deleted, the source's count after */
/**
 * WHAT ONE POLL DID TO ONE TABLE (`poll`; `mason sync --json`'s `tables[]`, the `synced` and `polled` events' words):
 * `added` the rows whose key the synced table did not hold before the write, `updated` the rows whose key it held (its
 * row replaced by the source's), `deleted` the keys the source no longer holds. Told apart on Mason's side, by what the
 * write by key already counts (`writeStaged`'s delete, or a large poll's anti-join of its stage), never by another read
 * of the source.
 */
export interface PolledTable { table: string; added: number; updated: number; deleted: number; rows: number; ms: number }

/** a table `mason sync` named in replication mode (`Sync.pollNow`): nothing to poll, so where the stream is and its part */
export interface StreamedAnswer { table: string; position: string; state: StreamTableStatus["state"]; why: string | null }

/** a poll asked for that cannot run (`Sync.pollNow`), its reason in the asker's words: `code` is the CLI's failure code */
export class PollRefused extends Error {
  /** `busy`: a sync of the table is running or waiting to start, and a second is never queued (issue 1007) */
  readonly code: "not_found" | "nothing_yet" | "refused" | "busy";
  /** how a reader follows it to its end: `wait` when `mason wait` does (a first sync, a whole read again, a catch-up —
   *  what its words say), else none (`mason status`) */
  readonly follow: "wait" | null;
  constructor(code: PollRefused["code"], message: string, follow: "wait" | null = null) { super(message); this.code = code; this.follow = follow; }
}
/** a sync of the table the run is making or about to make, which `mason wait` waits for: refused busy, saying so */
const readingRefusal = (message: string): PollRefused => new PollRefused("busy", message, "wait");

/** a sync by hand of a table the run does not hold (`Sync.pollNow`'s `not_found`, and `/api/state`'s `syncRefusal` of a
 *  table not added): ONE wording, `known` the tables it holds (its `did you mean`) */
export const notAddedRefusal = (source: string, known: readonly string[]): PollRefused =>
  new PollRefused("not_found", `${source} is not added (mason add adds it)${didYouMean(source, [...known])}`);

/** a statement interrupted, or never started, because the sync is stopping (`Sync.stop`): a stop, never a failure */
export class Stopping extends Error {
  constructor() { super("Mason is stopping"); }
}

/** a sync of a table cut short because the table was removed while it ran (issue 1034, `Sync.cutShort`): a stop of that
 *  table's sync alone, never a failure and never a back-off */
export class Removed extends Error {
  readonly source: string;
  constructor(source: string) { super(`${source} is no longer added`); this.source = source; }
}

/** a table the database no longer keeps apart by the key it is synced by (src/cdc/key-held.ts, issue 1027): its read is
 *  refused before it writes by that key, the synced data left as it was, its words the developer's (`keyNotHeld`) */
export class KeyNotHeld extends Error {}

/** Where a table is on the database: its schema and name. */
export interface Place { schema: string; table: string }

/**
 * WHETHER AN ADDED TABLE'S NAME IS NO TABLE ON THE DATABASE NOW (issue 1199), from one catalog query (`Sync.placesNow`):
 * `shape` is the shape of the table its name is now (`shapeSql`), null when the name is no table. A rename, a move to
 * another schema or a drop does that. A name that is a table, its own or another made or renamed into its place, is the
 * sources file's (that one is read again whole, `Sync.columnsChanged`). A table whose oid the run never read (a test's)
 * is never gone.
 */
export function nameGone(oid: number | undefined, shape: string | null | undefined): boolean {
  return oid !== undefined && shape === null;
}

/**
 * WHETHER A TABLE'S NAME IS STILL THE TABLE THE RUN TOOK (issue 1208), from `Sync.placesNow`'s answer: `gone` when the
 * name is no table (`nameGone`: renamed, moved or dropped), `other` when it is a table of another oid (dropped and made
 * again, or another renamed into its place), null when it is its own table, or when the run never read its oid (a
 * test's) or the name was not looked at. What a look at a replicated table decides by (`Sync.placesMoved`).
 */
export function placeVerdict(oid: number | undefined, p: { shape: string | null } | undefined): "gone" | "other" | null {
  if (oid === undefined || p === undefined) return null;
  if (nameGone(oid, p.shape)) return "gone";
  const now = p.shape === null ? null : shapeOid(p.shape);
  return now !== null && now !== oid ? "other" : null;
}

/** where a table whose name is no table is now, in words (`placeSql`'s answer): what the log and its event say */
export function goneWords(t: Pick<AddedTable, "schema">, at: Place | null): string {
  if (at === null) return "no table of that name is on the database now, and the table it was is gone (dropped)";
  return `it was ${at.schema === t.schema ? "renamed" : "moved to another schema"} on the database, and is ${at.schema}.${at.table} now`;
}

/** how many times a look at the tables' names is asked when its answer holds two states of the catalog
 *  (`Sync.placesNow`): a rename committing between its two reads, which a new statement sees whole */
const PLACES_ATTEMPTS = 3;

/** the catch-up mark of a streamed table the stream carried under another name (`refuseStreamed`'s `renamed`), or a
 *  look found renamed away (`placesMoved`) */
const RENAMED_WHY = "after it was renamed on the database";
/** the catch-up marks of a replicated table a look found dropped, or another table at its name (`placesMoved`) */
const DROPPED_WHY = "after it was dropped on the database";
const REPLACED_WHY = "after another table took its name on the database";

/**
 * HOW OFTEN THE REPLICATED TABLES' NAMES ARE LOOKED AT ON THE DATABASE when nothing else has looked since (issue 1208;
 * `Sync.lookAtPlaces`). A DROP, a CREATE or a RENAME sends the stream no change, and a pass runs only when something
 * kicks it, so a table dropped and made again under its name was never looked at again: it served its old rows as
 * current, and the new table's rows never arrived. 30 s: such a change is noticed well inside the 120 s a streamed table
 * promises (`REPLICATION_BEHIND_SECONDS`), and since a streamed table is current only as of the last look that answered
 * (`streamedSyncedAt`), three looks can fail in a row (a database restarting) before it reads as behind. A look is ONE
 * catalog query for every replicated table (`placesNow`), on the connection `databasePosition` reads the position on:
 * no row of a table read, no lock, never a connection a table. `mason status`, `mason wait` and `mason sync` look too,
 * at most every 5 s (`databasePosition`'s own bound).
 */
export const PLACE_LOOK_MS = 30_000;

/** the shape `columnsChanged` reads a table again for when its name is no table (`nameGone`) */
const GONE_SHAPE = "(no table)";

/**
 * HOW LONG A CATCH-UP REFUSED FOR ITS KEY WAITS before it asks the database again (issue 1062), never a failure's
 * growing back-off (up to 6 hours): the key comes back when the database's owner restores it, and the table should be
 * current soon after. An attempt refused costs the database one connection and one catalog query, no row read, as
 * the key is asked before the poll reads anything (`poll`'s `keyNotHeld`).
 */
export const KEY_RETRY_MS = 60_000;
/** a check of the tables that failed (`schemaBuilt`) is made again after this, then twice as long each time it fails
 *  again, at most `CATALOG_RETRY_MAX_MS`: a start of the catalog can fail for a while (its deadline under load, a crash) */
export const CATALOG_RETRY_MS = 5_000;
export const CATALOG_RETRY_MAX_MS = 5 * 60_000;

/** HOW OFTEN A REPLICATED TABLE HELD BY ITS ENTRY IS LOOKED AT AGAIN (`lookAtHeld`), beside a relation message of it: as
 *  a catch-up refused for its key asks again (`KEY_RETRY_MS`), one catalog row read, no row of the table */
export const HELD_LOOK_REPLICATED_MS = KEY_RETRY_MS;

/** the catch-up mark of a streamed table refused for its key (`refuseKey`), in `_mason.catch_up`: how its catch-up knows,
 *  after a restart too, to wait for the stream to pass where the key came back (`keyBackPassed`) */
const KEY_REFUSED_WHY = "after the database stopped keeping its rows apart by its key";

/** how long a catch-up of a table refused for its key waits for the stream to pass where the key came back, before it
 *  is tried again in `keyRetryMs` */
const KEY_PASS_WAIT_MS = 30_000;

export interface CopyState {
  source: string;
  phase: CopyPhase;
  /** its whole read stopped short of disk (src/duck/disk-fit.ts `DiskShortage`, the backstop's numbers), until a whole
   *  read of it is swapped in; in memory, never the ledger's */
  diskShort?: DiskShortage;
  rows: number | null;
  /** the source table's size on disk when copied (pg_total_relation_size, from the catalog read) */
  bytes: number | null;
  /** how long the last whole copy took */
  seconds: number | null;
  copiedAt: string | null;
  error: string | null;
  /** synced, but the catalog leaves it out, so no query can read it: why, in a person's words, the end of `error` too
   *  (`state`, issue 1197); in memory, never the ledger's */
  notServed?: string;
  /** while a table copies: its committed chunks' rows (exact), else absent */
  rowsSoFar?: number | null;
  /** while a table copies: the source's estimate of its rows that `rowsSoFar` is a share of, else absent */
  rowsEstimate?: number | null;
  /** while a table's chunks are read: what they have done and are doing at the moment the state is asked
   *  (`copyProgressNow`), so a reader of it moves between two commits; else absent */
  progress?: CopyProgressView;
  /** its last poll in this run, running or done (`PollProgress`): how far a sync by hand of it is (issue 1173); absent
   *  before its first poll of the run */
  polling?: PollProgress;
  /** the copy is in a layout this Mason no longer keeps (`RETIRED_LAYOUT`): it serves as it was until it is copied
   *  again, in heap order */
  retired?: string;
  /** when the copy was last brought current, how long that took and by what (`Synced`); absent before its first copy */
  synced?: Synced;
  /** copied, and caught up by one poll before the polls or the stream keep it current again (`behind`): why */
  behind?: string;
  /** ITS WHOLE SYNC WAITS for an open transaction on the database to end (`RewriteWait`, issue 1066): why, in the words
   *  of its last check (the transaction named only while it was open then), and when that check was, ISO 8601 UTC. A
   *  wait, never a failure: a first sync still waiting, a table synced before serving its synced data meanwhile */
  syncWaits?: { why: string; checkedAt: string };
  /** a copy or a catch-up of it is running now (one rebuild at a time): a table copied before serves that copy meanwhile */
  rebuilding?: "copy" | "catch-up" | "compact";
  /** when the rebuild running now (`rebuilding`) began, ISO 8601 UTC: a copy's whole read, then its catch-up from its
   *  own start — what the web page's Sync events says it has run for so far (issue 1011) */
  rebuildingSince?: string;
  /** what its space holds that is no longer its rows, and its last compaction (`Sync.compact`, src/duck/compact.ts):
   *  present once its first check read it, or once it was compacted */
  compaction?: Compaction;
  /** why a sync by hand of it (`mason sync <table>`, the page's Sync now) is refused NOW, in the refusal's own words, or
   *  null when it would run: `Sync.syncRefusal`, the one check `pollNow` refuses with. Present on every state a run's
   *  `state` answers */
  syncRefusal?: string | null;
  /** how the run keeps this copy current NOW (`Sync.keptOf`): present on every state a run's `state` answers */
  kept?: KeptCurrent;
  /** the columns its synced data holds now, in order (the copy's own, `asCopied`): while its columns changed on the
   *  database and it is read again whole, these are what is served, not the sources file's of the moment (issue 977) */
  syncedColumns?: string[];
  /** ITS LOOKUP BY KEY (src/duck/key-lookup.ts, issue 1148): present once its key's spread was measured or its side
   *  table built. `column` is set while a side table is built over that key column (what a plan routes a lookup by it
   *  through); the rest says why it has one or not */
  lookup?: KeyLookupView;
}

/** A TABLE'S LOOKUP BY KEY, as `CopyState.lookup` says it (`Sync.lookups`): the key column its side table is built
 *  over (null: none), how many of its row groups a key's value falls in on average and how many it has, as last
 *  measured, and its side table's last build (ISO, its seconds and entries) */
export interface KeyLookupView { column: string | null; perKey: number | null; rowGroups: number | null; measuredAt: string | null; builtAt: string | null; seconds: number | null; entries: number | null }

/**
 * WHEN A COPY WAS LAST BROUGHT CURRENT (`CopyState.synced`; mason status, `/api/state` `tables[].sync`). `at` is the
 * moment the copy held everything the database had committed as of the sync that brought it there, and ONE VALUE: the
 * time the ledger holds (`copied_at`, `polled_at`, `applied_at`), taken once, written and remembered alike, never a
 * second clock read at the commit (`Sync.polledAt`):
 *  - `copy`: right after its swap (the whole copy in, as of its first snapshot; its catch-up follows);
 *  - `poll`, `catch-up`: the poll's start, at or before its source snapshot, so it never says more than the rows hold —
 *    its rows and its watermark are one transaction (a catch-up is the one poll that brings a new copy current);
 *  - `stream` (replication mode): the start of the last batch the stream applied while the table was streamed — the
 *    position that batch records covers every table streamed, changed in it or not. A database that commits nothing
 *    sends no batch, so this ages while nothing changes, as `stream.lag.seconds` does.
 * `seconds` is how long that sync took: the copy's whole time, THIS table's poll (never the pass's), the batch's apply;
 * null when not known (read back at a start: the ledger keeps when a poll began, not how long it took). Nothing here
 * is relative to now: a reader derives the age (`ageSeconds`, src/cli/run-server.ts).
 */
export interface Synced { at: string; seconds: number | null; by: "copy" | "poll" | "catch-up" | "stream" }

/**
 * HOW A COPY IS KEPT CURRENT, NOW: the ONE derivation, by the sync (`Sync.keptOf`), that `mason status` (`state`'s
 * `kept`, `streamStatus`'s tables; under `--json` each table's `kept`, as it is: src/cli/run-server.ts runState) and
 * EXPLAIN (src/duck/explain.ts `keptText`) read. EXPLAIN once derived it from
 * the poll's ledger alone (`_mason.poll_state`), and a project switched to logical replication was said to be "kept
 * current by polling, last poll" two days before, while status said streamed.
 * - `poll`: the poll's mode, its table kept current as its `sync` says (src/lib/table-sync.ts: `off`, read again only when
 *   asked — `mason sync` — or `poll` every `seconds`); `syncedAt` its last copy or poll, `nextAt` when its next poll is
 *   due (null: off, or not polled now); `pending` why the copy is not kept current now,
 *   its phase included — waiting for its copy, being copied, its copy failed, to be copied again, or caught up by one
 *   poll first (`notStreamedWhy`'s words) — so `kept` read alone never says a table not copied is polled;
 * - `recopy`: copied again whole every interval (every table, whatever its state: `pass`); `pending` as the poll's, for
 *   a table not copied now (waiting, being copied, its copy failed);
 * - `replication`: its part in the stream (`StreamTableStatus`'s state and why), where the stream is (`position`, the
 *   status's), the commit time of the newest change applied this run, why the stream is not running (null: it is), and
 *   `syncedAt`: the copy is current as of then — the last moment the stream had everything the database wrote (a
 *   keepalive with nothing pending, a batch applied) while the table was streamed, else its last copy or poll.
 * Each but `generated` carries what its sync promises (`keptPromise`): `promisedSeconds`, the age of the synced data
 * past which it is behind (null: nothing promised, `off`), and `lateWhy`, the facts that would make it late now —
 * absent from a run before they were said.
 */
export type KeptCurrent =
  | ({ by: "poll"; sync: PolledSync; syncedAt: string | null; nextAt: string | null; pending?: string } & Partial<KeptPromise>)
  | ({ by: "recopy"; copiedAt: string | null; syncedAt?: string | null; pending?: string } & Partial<KeptPromise>)
  | ({ by: "replication"; slot: string; state: StreamTableStatus["state"]; why: string | null; position: string; lastCommit: string | null;
    notRunning: string | null; syncedAt: string | null; waits?: string } & Partial<KeptPromise>)
  | { by: "generated"; text: string };

/**
 * WHERE THE STREAM IS, for `mason status`, `mason wait` and their `--json` (`Sync.streamStatus`; the test server's
 * first replication run printed one stream line in 35 minutes, and status showed no position, lag or count, so the slot
 * on the database was the only way to tell it worked). Positions are Postgres's `X/Y`, times ISO.
 */
export interface StreamStatus {
  /** the replication slot's name (the one object Mason makes on the database) */
  slot: string;
  /** the WAL the slot holds on the database (`SlotWal`), read at most every SLOT_READ_MS on the position's connection */
  slotWal: SlotWal;
  publication: string;
  /** a stream is running now; when not, `failure` says why and when it starts again (null: it has not started yet) */
  running: boolean;
  failure: { error: string; retryAt: string } | null;
  /** everything the database wrote up to it is in DuckDB (applied, or passed over: none of the added tables' changes) */
  position: string;
  /** the end of the last commit applied with changes, as `_mason.stream_state` records it */
  applied: string;
  /** the database's own position (pg_current_wal_lsn, pg_last_wal_replay_lsn on a standby) and when it was read — at most
   *  every 5 s, over a connection of its own (`databasePosition`) — or why it could not be */
  database: { lsn: string; at: string } | { error: string };
  /** how far behind: the WAL between `position` and the database's, and the age of the newest change applied (its commit
   *  on the database to now: an upper bound on commit → queryable right after a change; it grows while nothing changes) */
  lag: { bytes: number | null; seconds: number | null };
  /** the last batch applied with changes: when, and when its newest transaction committed on the database */
  lastBatch: { appliedAt: string; committedAt: string } | null;
  tables: StreamTableStatus[];
}
/**
 * THE WAL THE REPLICATION SLOT HOLDS ON THE DATABASE (pg_replication_slots, src/cdc/source.ts `readSlot`): from its
 * restart_lsn to the database's position now, in bytes; Postgres's `wal_status`; and `safe_wal_size`, how many more bytes
 * of WAL may be written before Postgres invalidates the slot — null when `max_slot_wal_keep_size` is unset (-1: the slot
 * holds WAL for ever while nothing reads it, CLAUDE.md "Hard-won gotchas") or the slot is lost. `at` is when it was read.
 * A read that failed is its error, never a 0.
 */
export type SlotWal = { walHeldBytes: number; walStatus: "reserved" | "extended" | "unreserved" | "lost" | null; safeWalSizeBytes: number | null; at: string } | { error: string };

/** How often the slot's WAL is read at most (`streamStatus`): a catalog view's row, on the connection the database's
 *  position is read on, so never a connection of its own — and never per poll or per batch. */
export const SLOT_READ_MS = 30_000;

/** The slot as `readSlot` read it, as `SlotWal` says it. */
export function slotWalOf(s: SlotState, name: string, at: number): SlotWal {
  if (!s.exists) return { error: `replication slot ${name} does not exist on the database (the next pass makes it again)` };
  const status = s.walStatus === "reserved" || s.walStatus === "extended" || s.walStatus === "unreserved" || s.walStatus === "lost" ? s.walStatus : null;
  // a lost slot's WAL was freed by Postgres (its restart_lsn is null): it holds none; any other null is not known
  if (s.retainedBytes === null && status !== "lost") return { error: `replication slot ${name} has no restart position yet: the WAL it holds is not known` };
  return { walHeldBytes: s.retainedBytes === null ? 0 : Number(s.retainedBytes), walStatus: status, safeWalSizeBytes: s.safeBytes === null ? null : Number(s.safeBytes), at: new Date(at).toISOString() };
}

export interface StreamTableStatus {
  /** `schema.table` */
  table: string;
  /** streamed: its changes applied as they come; catching-up: copied, one poll from its watermark first (the stream holds
   *  its changes meanwhile); compacting: being compacted, its changes kept aside until the compaction ends; waiting: not streamed until copied and caught up; left-out: the publication does not carry it */
  state: "streamed" | "catching-up" | "compacting" | "waiting" | "left-out";
  /** why it is not streamed, in the reader's words; null when it is */
  why: string | null;
  /** catching up: queued for its poll, waiting for the transactions that write it to end (`waits` says so in the
   *  reader's words; issue 1212), polling, or applying what the stream held meanwhile; from: the watermark's time
   *  (the poll reads every row changed since); startedAt: when its poll started; held: the changes the stream holds of it;
   *  retryAt: when it is tried again after a failure (`backOff`), null when it is not waiting out one */
  catchUp?: { phase: "queued" | "waits" | "polling" | "applying"; waits?: string; from: string | null; startedAt: string | null; held: number; retryAt: string | null };
  /** compacting: the changes the stream kept aside since its compaction began, applied when it ends (issue 904) */
  compacting?: { held: number };
  /** the changes the stream applied to it this run, as the database made them */
  applied: ChangeCounts;
}

export const ident = (name: string): string => `"${name.replaceAll('"', '""')}"`;
export const literal = (s: string): string => `'${s.replaceAll("'", "''")}'`;
export const SRC = "_mason_source";
/** a poll's changed rows, staged per table (`poll`): a TEMP table, the writer's own */
const POLL_STAGE = "_mason_polled_";
/**
 * THE MOST CHANGED ROWS ONE POLL WRITES TO A TABLE IN ONE STATEMENT AND TRANSACTION (`poll`): past it, the rows go in
 * committed pieces of this many, a piece a range of the stage's rowids (a pushed-down filter of its scan). Set
 * when the copy had a primary key: at 64 MB on 1 M uuid keys one INSERT OR REPLACE of 600,000 changed rows
 * ran out of memory (its index). Without one (heap order, no index, measured on DuckDB 2.0.0) a piece is a
 * DELETE of its keys joined against the table's key column, then an INSERT (`writeByKey`): a scan of the key column per
 * piece, the price of having no index — 50,000 keys into 1 M uuid rows at 64 MB took 3 ms to delete and 8 ms to
 * insert, into 10 M at 2 GB 15 ms and 11 ms. The pieces stay: they bound what one transaction holds.
 */
const POLL_PIECE_ROWS = 50_000;
/** the table a copy builds beside the one that serves (`copy`), swapped in when whole */
const SIDE_SUFFIX = "__mason_copy";
/** the keys and rows one write by key deletes and inserts (`writeByKey`), TEMP tables of the writer's */
const WRITE_KEYS = "__mason_write_keys";
const WRITE_ROWS = "__mason_write_rows";
/** an unchanged-TOAST update's rows, the key and the columns it carries (`updateCarried`), a TEMP table of the
 *  writer's, and the column numbering its rows */
const WRITE_PARTIAL = "__mason_write_partial";
const WRITE_ROW = "__mason_row";

/**
 * A WRITE BY KEY WITHOUT AN INDEX: the rows of `target` whose key is one of `relation`'s (a table or a parenthesised
 * SELECT, its key columns named `named`, in the key's order) deleted by ONE join against the table's key column — a
 * scan of that column, the price of having no index (`POLL_PIECE_ROWS` has the measurements; a bigserial key prunes,
 * heap order putting its zonemaps in order). Answers how many went. A table with no key deletes nothing.
 */
async function deleteKeys(w: DuckConnection, t: Pick<AddedTable, "key">, target: string, relation: string, named: readonly string[]): Promise<number> {
  if (t.key.length === 0) return 0;
  const on = t.key.map((k, i) => `t.${ident(k)} = k.${ident(named[i]!)}`).join(" AND ");
  return Number((await w.run(`DELETE FROM ${target} AS t USING ${relation} AS k WHERE ${on}`)).rowsChanged);
}

/** a poll's staged rows (`where`: a range of them, or all) written by key into the table: their keys deleted, then the
 *  rows inserted. The stage's columns are named by position (`c0`, `c1`, …), the table's order. A plain numeric of
 *  `scaled` (one its table holds a hidden scale column for) is staged as the source's text, and its scale computed from it;
 *  a timestamptz of `buckets` (one its table holds a hidden bucket column for) has its bucket computed from its value.
 *  `kept` null writes no stored JSON path: a whole sync's side table, whose paths `fillSide` fills before its swap.
 *  Answers how many of the staged rows' keys the table held before the write (the rows its delete removed): the rows
 *  UPDATED, the rest of the stage ADDED (`PolledTable`) — DuckDB's own count of the delete, so no statement more */
export async function writeStaged(w: DuckConnection, t: Pick<AddedTable, "key" | "columns" | "source">, target: string, stage: string, where: string, kept: KeptJsonPaths | null,
  scaled: readonly string[] = [], buckets: readonly string[] = [], lookup = false): Promise<number> {
  const named = t.key.map((k) => `c${t.columns.findIndex((c) => c.name === k)}`);
  const held = await deleteKeys(w, t, target, `(SELECT ${named.map(ident).join(", ")} FROM ${stage}${where})`, named);
  // the rows inserted below may take row ids its side table covers (src/duck/key-lookup.ts): what it covers lowered first
  if (lookup) await lowerCovered(w, t.source, target);
  // the table's columns named, its plain numerics' scales and its stored JSON paths computed from the staged text and JSON
  const stored = kept?.stored(t.source, (c) => ident(`c${t.columns.findIndex((x) => x.name === c)}`)) ?? { names: [], values: [] };
  const scales = scaled.map((c) => scaleSql(ident(`c${t.columns.findIndex((x) => x.name === c)}`)));
  // and each timestamptz's 15-minute bucket (src/duck/bucket-column.ts), from the staged value
  const own = t.columns.map((x) => x.name);
  const bucketValues = buckets.map((c) => bucketSql(ident(`c${own.indexOf(c)}`)));
  await w.run(`INSERT INTO ${target} (${[...t.columns.map((c) => ident(c.name)), ...scaled.map((c) => ident(scaleColumn(c, own))), ...buckets.map((c) => ident(bucketColumn(c, own))), ...stored.names.map(ident)].join(", ")}) ` +
    `SELECT ${[...t.columns.map((_, i) => ident(`c${i}`)), ...scales, ...bucketValues, ...stored.values].join(", ")} FROM ${stage}${where}`);
  return held;
}

// THE LAYOUTS A START READS AGAIN WHOLE, and the check that finds each: src/duck/reread.ts, the one module the start and
// `mason upgrade --check` both call (issue 1069)
export { BOM_LAYOUT, HELD_LAYOUT, lostType, MISSING_LAYOUT, RETIRED_LAYOUT, SCALE_LAYOUT } from "./reread.ts";

/**
 * How long a failed copy waits before it is tried again: four times the attempt, at least 5 minutes, doubled for each
 * failure in a row, at most 6 hours (a copy whose sort failed for good read a production replica whole for
 * 20 minutes at every pass). A restart, or a change of the table's columns or key, tries it at once.
 */
export function copyRetryDelayMs(failures: number, attemptMs: number): number {
  return Math.min(6 * 3_600_000, Math.max(300_000, 4 * attemptMs) * 2 ** Math.max(0, failures - 1));
}

/**
 * THE ORDER TABLES ARE COPIED IN (the test server: three small tables — 776, 15 k and 22 M rows — waited the
 * whole 23 minutes of a 196 M-row table's copy before they were current): the smallest first, by the catalog's row
 * estimate (`AddedTable.rows`; unknown last), ties by the source's bytes, then by name — so most tables are current
 * within seconds while a big one copies. A first copy and a copy again (a retired layout, changed columns) alike.
 */
export function copyOrder<T extends Pick<AddedTable, "source" | "rows" | "bytes">>(tables: readonly T[]): T[] {
  const rank = (rows: number | null): number => rows === null || rows < 0 ? Infinity : rows;
  // Infinity - Infinity is NaN, falsy: two unknown estimates fall through to their bytes
  return [...tables].sort((a, b) => rank(a.rows) - rank(b.rows) || a.bytes - b.bytes || (a.source < b.source ? -1 : a.source > b.source ? 1 : 0));
}

/** an added table as its records say it is when it is added (`Sync.addedStatus`): copied at the next pass and why;
 *  copied, but caught up by one poll first and why; a named publication's gap; or copied, and how it is kept current
 *  (`kept`, `Sync.keptWords`: `off` when its sync reads it again only when asked) */
export type AddedTableStatus = { source: string } & ({ copy: string } | { behind: string } | { refused: string } | { kept: string; off: boolean });

/**
 * THE LINE A START (OR AN ADDED TABLE) LOGS ABOUT ITS TABLES: what each one's records say it is, never a promise
 * of a copy that is not coming (the test server: every start said `added <all four tables>: they are copied at the
 * next pass` while all four were copied and streamed from the acknowledged position — read as a long re-copy that never
 * came). ONE line: the tables grouped by state, each group `<n> table(s) <state>: <tables>`, the current ones first,
 * those copied at the next pass last, each with its reason, a current copy with how it is kept so (`keptWords`).
 */
export function addedText(tables: readonly AddedTableStatus[]): string {
  const groups = new Map<string, { rank: number; sources: string[] }>();
  for (const t of tables) {
    const [rank, state] = "copy" in t ? [3, `synced at the next pass (${t.copy})`]
      : "behind" in t ? [2, `already synced, caught up by one poll first (${t.behind})`]
      : "refused" in t ? [4, `not synced or streamed (${t.refused})`]
      : t.off ? [1, `already synced, ${t.kept}`]
      : [0, `already synced and ${t.kept}`];
    const g = groups.get(state) ?? { rank, sources: [] };
    g.sources.push(t.source);
    groups.set(state, g);
  }
  return [...groups].sort(([, a], [, b]) => a.rank - b.rank)
    .map(([state, g]) => `${g.sources.length} table${g.sources.length === 1 ? "" : "s"} ${state}: ${g.sources.join(", ")}`).join("; ");
}

/**
 * THE LARGEST CHUNK OF A COPY (`copy`): about this many rows by the catalog's estimate — on the test server a copy read ~140,000
 * rows a second, so 2 M rows is ~15 s, and on this laptop's disposable Postgres 3 M rows read in 2.7 to 5.5 s in two
 * chunks. A chunk costs ~30 ms beyond its rows (its commit, snapshot and file check: 15 chunks of that table read in 2.4
 * to 2.5 s, 2 in 2.0 to 2.1; docs/DESIGN.md "The copy in chunks"). Bounded in pages: at least one, at most
 * `COPY_CHUNK_MAX_PAGES` (1 GiB of 8 kB pages), and that many where the estimate is unknown or the heap is wide. It is
 * the CEILING: the chunks themselves are sized by the time they take here (`nextChunkPages`).
 */
export const COPY_CHUNK_ROWS = 2_000_000;
const COPY_CHUNK_MAX_PAGES = 131_072;
/** the pages of a chunk of a table of `pages` heap pages and about `rows` rows (`COPY_CHUNK_ROWS`): the ceiling */
export function chunkPages(pages: number, rows: number | null, targetRows: number = COPY_CHUNK_ROWS): number {
  if (pages <= 0 || rows === null || rows <= 0) return COPY_CHUNK_MAX_PAGES;
  return Math.min(COPY_CHUNK_MAX_PAGES, Math.max(1, Math.round(targetRows / (rows / pages))));
}

/**
 * A CHUNK'S OUT-OF-LINE BYTES ARE BOUNDED BY THE MEMORY (issue 96: a table of ~20,000 rows of ~68 KB of `jsonb` out of
 * line has a heap of a few hundred pages, so its rows ceiling was the whole table, read as ONE chunk, which ran out of
 * a 7.8 GiB limit). A heap page holds a TOAST pointer of ~20 bytes where the row holds its value, so the rows ceiling
 * (`chunkPages`, measured on heap rows) cannot see what a chunk reads; the source's catalog can: its TOAST table's bytes
 * (`pg_table_size` of `reltoastrelid`), a heap page's share of them, read each attempt (`Sync.outOfLineBytes`). The
 * ceiling is then at most `budget / out-of-line bytes a page` pages, at least one: the budget is the memory limit
 * (`store.memoryLimitBytes`) times `COPY_CHUNK_MEMORY_SHARE`, shared by the readers that may read at once
 * (`MASON_COPY_PARALLEL`). A table with nothing out of line gets exactly the rows ceiling.
 *
 * MEASURED (DuckDB 2.0.0, `duckdb_memory()` sampled every 50 ms; docs/DESIGN.md "Large values out of line"): a chunk
 * of `jsonb` held ~5.5 times its bytes on the source while it read (366 MiB for one 67 MB page), one of uncompressed
 * text 1 to 2 times; so a chunk is given an eighth of the limit, the rest left to the readers beside it, the stream,
 * the polls and the queries, and a chunk that still runs out goes on smaller (`readChunks`).
 */
export const COPY_CHUNK_MEMORY_SHARE = 1 / 8;
/** the bytes one reader's chunk may read out of line: the memory limit's share (`COPY_CHUNK_MEMORY_SHARE`), split
 *  between the readers that may read at once */
export function chunkBudgetBytes(memoryLimitBytes: number, readers: number): number {
  return (memoryLimitBytes * COPY_CHUNK_MEMORY_SHARE) / Math.max(1, readers);
}
/** THE CEILING of a chunk of a table of `pages` heap pages, about `rows` rows and `outOfLine` bytes out of line
 *  (its TOAST table's; null: unknown): the rows ceiling (`chunkPages`), held to `budget` bytes out of line, at least
 *  one page */
export function chunkCeiling(pages: number, rows: number | null, outOfLine: number | null, budget: number, targetRows: number = COPY_CHUNK_ROWS): number {
  const byRows = chunkPages(pages, rows, targetRows);
  if (outOfLine === null || outOfLine <= 0 || pages <= 0) return byRows;
  return Math.min(byRows, Math.max(1, Math.floor(budget / (outOfLine / pages))));
}

/**
 * NO TABLE IS REFUSED BY ARITHMETIC (fix round 1 of PR 380): whether the engine can write a table's values is the
 * engine's to say, at the write (53200 at a chunk's read or commit, `readChunks`), never a formula over the source's
 * catalog. A refusal decided up front from the TOAST bytes in a row group, measured on a few rows of ~100 KB, refused
 * 140,000 rows of ~2.6 KB through a 128 MB limit that the base synced in one chunk. The small row groups a copy of
 * large values leaves are never merged by a checkpoint (issue 371: such a merge that did not fit invalidated the
 * database; src/duck/store.ts INSTANCE_SETTINGS `max_vacuum_tasks`).
 */

/** WHY A TABLE IS NOT SYNCED IN THIS MEMORY (`readChunks`): its rows, the limit as set, and the ways out — in the
 *  operator's words, never the engine's own remedies (its threads, its settings) */
export function tooLargeText(source: string, what: string, memoryLimitBytes: number): string {
  return `the rows of ${source} are too large for the memory the synced data may use: ${what}, in ${humanBytes(memoryLimitBytes)} ` +
    `(MASON_DUCKDB_MEMORY; unset, ${DEFAULT_MEMORY_RULE}). Raise MASON_DUCKDB_MEMORY and start mason again, or ` +
    `mason add ${source} --columns … without its widest columns`;
}

/** A CHUNK'S RANGE GIVEN BACK to what is left to read (`readChunks`: its chunk ran out of memory and rolled back):
 *  put among `gaps` in page order and joined to the gaps it meets, so the gaps still tile what no chunk committed —
 *  no page twice, none skipped */
export function giveBack(gaps: PageRange[], r: PageRange): void {
  gaps.push({ ...r });
  gaps.sort((a, b) => a.first - b.first);
  for (let i = 0; i + 1 < gaps.length;) {
    const a = gaps[i]!, b = gaps[i + 1]!;
    if (a.end !== null && a.end === b.first) { gaps.splice(i, 2, { first: a.first, end: b.end }); continue; }
    i++;
  }
}

/**
 * HOW LONG A CHUNK SHOULD TAKE TO READ, in seconds (`MASON_COPY_CHUNK_SECONDS`, 1 to 300, default 12:
 * a laptop copying a 20 M-row table from a database over the internet showed `0 of ~20,126,276 rows` for minutes, then
 * jumped by 27 %). A chunk is the unit that commits — what a stop rolls back and what `mason wait` can count — and the
 * same 2 M rows that take ~6 s on the test server's replica took minutes over a WAN, so a chunk is sized by the rate
 * measured HERE, never by a row estimate alone (`nextChunkPages`).
 */
export const COPY_CHUNK_SECONDS = 12;
const COPY_CHUNK_SECONDS_MIN = 1, COPY_CHUNK_SECONDS_MAX = 300;
export function copyChunkSecondsOf(env: NodeJS.ProcessEnv): number {
  const v = env.MASON_COPY_CHUNK_SECONDS;
  if (v === undefined || v === "") return COPY_CHUNK_SECONDS;
  const n = Number(v);
  if (!/^\d+(\.\d+)?$/.test(v.trim()) || n < COPY_CHUNK_SECONDS_MIN || n > COPY_CHUNK_SECONDS_MAX) {
    throw new Error(`MASON_COPY_CHUNK_SECONDS=${JSON.stringify(v)} is not a number of seconds from ${COPY_CHUNK_SECONDS_MIN} to ${COPY_CHUNK_SECONDS_MAX}: each of a first sync's chunks is sized to take ` +
      `about that long to read, and a stop reads at most that much again, so set it lower for a first sync that moves more often or higher for fewer, larger chunks, or unset it for ${COPY_CHUNK_SECONDS}`);
  }
  return n;
}

/** the smallest chunk, in pages (1 MiB of 8 kB pages), unless the ceiling is smaller: below it a chunk's own round
 *  trips (its snapshot, file check, ledger row and commit) are what it measures */
export const COPY_CHUNK_MIN_PAGES = 128;
/** how much of the ceiling a chunk is before anything is measured: enough to measure, small enough to move soon */
const COPY_FIRST_CHUNK_SHARE = 0.1;
/** the weight of the newest chunk in a copy's rate (`nextRate`), a moving average: 0.7 when it read slower than the rate
 *  so far, 0.3 when faster — quick to shrink, slow to grow, because a chunk sized for a rate the link no longer has is
 *  minutes nobody sees move, and one too small costs ~30 ms */
export const COPY_RATE_WEIGHT = { slower: 0.7, faster: 0.3 } as const;

/** A READER'S MEASURED RATE (`nextRate`): what one reader — one backend on the source — reads a second, here */
export interface ChunkRate { pagesPerSecond: number; rowsPerSecond: number; bytesPerSecond: number; chunks: number }

/** the rate after a chunk of `pages` heap pages and `rows` rows read in `seconds`: the first chunk's own, then an
 *  exponentially weighted moving average (`COPY_RATE_WEIGHT`, by whether the chunk read slower or faster in pages) */
export function nextRate(prev: ChunkRate | null, m: { pages: number; rows: number; seconds: number; blockSize: number }): ChunkRate {
  const s = Math.max(0.001, m.seconds), pages = Math.max(1, m.pages);
  const now = { pagesPerSecond: pages / s, rowsPerSecond: m.rows / s, bytesPerSecond: (pages * m.blockSize) / s };
  if (prev === null) return { ...now, chunks: 1 };
  const w = now.pagesPerSecond < prev.pagesPerSecond ? COPY_RATE_WEIGHT.slower : COPY_RATE_WEIGHT.faster;
  const mix = (a: number, b: number): number => (1 - w) * a + w * b;
  return { pagesPerSecond: mix(prev.pagesPerSecond, now.pagesPerSecond), rowsPerSecond: mix(prev.rowsPerSecond, now.rowsPerSecond),
    bytesPerSecond: mix(prev.bytesPerSecond, now.bytesPerSecond), chunks: prev.chunks + 1 };
}

/**
 * THE PAGES OF A COPY'S NEXT CHUNK: before anything is measured a tenth of the ceiling (`chunkPages`), at least
 * `COPY_CHUNK_MIN_PAGES`; then what one reader reads in `seconds` at the measured rate, between those two. Re-sized at
 * every chunk taken, so a copy that slows (a WAN, a busy source) cuts smaller chunks, and one that speeds up larger.
 */
export function nextChunkPages(ceiling: number, rate: ChunkRate | null, seconds: number): number {
  const floor = Math.min(ceiling, COPY_CHUNK_MIN_PAGES);
  if (rate === null) return Math.max(floor, Math.round(ceiling * COPY_FIRST_CHUNK_SHARE));
  return Math.min(ceiling, Math.max(floor, Math.round(rate.pagesPerSecond * seconds)));
}

/**
 * A COPY AS ITS CHUNKS ARE READ (`readChunks`, kept in memory while they are): what `Sync.state` turns into the copy's
 * progress at the moment it is asked (`copyProgressNow`), so `mason wait` moves between two commits.
 */
export interface CopyLive {
  /** the heap's pages when the copy began */
  pages: number;
  /** the committed chunks: how many, their pages, their rows (a resumed copy's included) */
  chunksDone: number; pagesDone: number; rowsDone: number;
  /** pages no chunk has taken yet */
  untaken: number;
  /** the pages the next chunk would be taken at (`nextChunkPages`) */
  chunkPages: number;
  /** how many readers the copy reads with */
  readers: number;
  /** the chunks being read now: since when (ms), and their pages */
  reading: Array<{ since: number; pages: number }>;
  /** one reader's measured rate this attempt, null until a chunk committed */
  rate: ChunkRate | null;
  /** rows per heap page: the committed chunks', else the catalog's estimate, else unknown */
  rowsPerPage: number | null;
  /** what its pages left are projected to add on disk, bytes (`copyDiskProjection`, at each chunk's check); null until
   *  it can be said */
  diskNeeded: number | null;
}

/**
 * WHERE THE COPY'S FILE IS, AND THE DISK UNDER IT (`Sync.diskStatus`, `/api/state` `disk`): the bytes free there — the
 * sync's own `diskFree`, the one a copy is held to — and, while copies run, what their pages left are projected to add
 * (`copyDiskProjection`, as each chunk's check last computed it: summed over the copies, null while none can say). A
 * free space that cannot be read is its error.
 */
export interface DiskStatus { path: string; freeBytes: number | null; projectedBytes: number | null; error?: string }

/**
 * A POLL OF A TABLE AT A MOMENT (`CopyState.polling`, issue 1173: a sync by hand of a 17 M-row table showed a full bar
 * and nothing moving for minutes). A poll is ONE read of the table's CHANGED rows (rows written since its watermark: the
 * database scans the whole table and sends only those), then their write by key, then the database's count of its rows
 * beside the synced table's, and — only when the two differ — a read of the database's keys to find the rows it deleted.
 * Every row is counted on Mason's side as it arrives (src/duck/tally.ts), never by a query of its own on the database:
 *  - `step`: `starting` (a sync by hand's read begun: the database attached, its columns checked, its snapshot
 *    taken), `reading` its changed rows, `writing` them by key, `counting` its rows on the database and in the synced
 *    table, `deleting` (reading the database's keys to find the rows it no longer holds), `done` (its poll committed);
 *  - `changedRows`: the changed rows read so far (exact once read: the stage's own count); null when uncounted;
 *  - `keysRead` / `keysTotal`: while `deleting` and after it, the keys read so far, and the database's count of its rows
 *    the poll already read (the total that read ends at, exact); null before;
 *  - `pieces`: a large set of changed rows is written a piece at a time after the read commits: how many are written, of
 *    how many; null otherwise.
 * There is no total for the changed rows: the database says how many only when it has sent them all.
 */
export interface PollProgress {
  startedAt: string;
  step: "starting" | "reading" | "writing" | "counting" | "deleting" | "done";
  changedRows: number | null;
  keysRead: number | null;
  keysTotal: number | null;
  pieces: { written: number; of: number } | null;
}

/** a poll's progress as it runs (`Sync.polling`): the tallies counting its reads, read at the moment the state is asked */
interface PollLive {
  startedAt: string;
  step: PollProgress["step"];
  changed: Tally | null;
  /** the stage's own count once read (exact) */
  changedRows: number | null;
  keys: Tally | null;
  keysTotal: number | null;
  pieces: { written: number; of: number } | null;
}

/** a poll's progress at the moment asked (`CopyState.polling`) */
function pollProgressNow(l: PollLive): PollProgress {
  return {
    startedAt: l.startedAt, step: l.step,
    changedRows: l.changedRows ?? l.changed?.rows() ?? null,
    keysRead: l.keysTotal === null ? null : l.keys?.rows() ?? null,
    keysTotal: l.keysTotal, pieces: l.pieces === null ? null : { ...l.pieces },
  };
}

/** A COPY'S PROGRESS AT A MOMENT (`CopyState.progress`), for `mason wait` and `mason status` to render */
export interface CopyProgressView {
  /** the committed chunks, and about how many the copy will have (the ones left at the size the next would be) */
  chunksDone: number; chunksTotal: number;
  /** the chunks being read now, and how long the oldest of them has been */
  reading: number; readingSeconds: number | null;
  /** the rows the chunks being read have read by now at the measured rate, each held under `READING_SHARE_CAP` of its
   *  EXPECTED rows (its pages at the rows a page so far), so a commit that holds them moves the count forward. An
   *  estimate: a chunk's pages may hold fewer (the heap's last page, a sparse range), and the count then steps back to
   *  what committed; `share`, of exact pages, never does. 0 until something is measured */
  rowsReading: number;
  /** what the copy reads a second, its readers together (null: nothing measured yet), and the time its pages left take at it */
  rowsPerSecond: number | null; bytesPerSecond: number | null; secondsLeft: number | null;
  /** how much of the heap is read: the committed chunks' pages and what the ones in flight have read by now, of the pages
   *  counted when the copy began, below 1 until the copy is done. PAGES, never rows: the ranges are exact where the row
   *  count is Postgres's estimate, which a copy can outrun (23.7 M rows under an estimate of 20.1 M, and a
   *  share of the rows went back to 0 % once past it) — so it never moves backwards */
  share: number;
}

/** the most of a chunk's expected rows its reading may count before it commits (`copyProgressNow`) */
export const READING_SHARE_CAP = 0.9;

/** What a copy has done and is doing at `now` (ms): the committed chunks, plus the chunks in flight at the measured rate. */
export function copyProgressNow(l: CopyLive, now: number): CopyProgressView {
  const left = l.untaken <= 0 ? 0 : Math.ceil(l.untaken / Math.max(1, l.chunkPages));
  const oldest = l.reading.reduce<number | null>((o, r) => o === null || r.since < o ? r.since : o, null);
  const view = { chunksDone: l.chunksDone, chunksTotal: l.chunksDone + l.reading.length + left, reading: l.reading.length,
    readingSeconds: oldest === null ? null : Math.max(0, (now - oldest) / 1000) };
  const share = (pages: number): number => Math.min(0.99, Math.max(0, pages / Math.max(1, l.pages)));
  if (l.rate === null) return { ...view, rowsReading: 0, rowsPerSecond: null, bytesPerSecond: null, secondsLeft: null, share: share(l.pagesDone) };
  const rate = l.rate;
  let rowsReading = 0, pagesReading = 0;
  for (const r of l.reading) {
    const s = Math.max(0, (now - r.since) / 1000);
    pagesReading += Math.min(READING_SHARE_CAP * r.pages, rate.pagesPerSecond * s);
    rowsReading += l.rowsPerPage === null ? 0 : Math.min(READING_SHARE_CAP * r.pages * l.rowsPerPage, rate.rowsPerSecond * s);
  }
  // the readers at work while the pages left are read: no more than the chunks left to read
  const active = Math.max(1, Math.min(l.readers, l.reading.length + left));
  const pagesLeft = Math.max(0, l.untaken + l.reading.reduce((n, r) => n + r.pages, 0) - pagesReading);
  return { ...view, rowsReading: Math.floor(rowsReading), rowsPerSecond: rate.rowsPerSecond * active, bytesPerSecond: rate.bytesPerSecond * active,
    secondsLeft: pagesLeft / (rate.pagesPerSecond * active), share: share(l.pagesDone + pagesReading) };
}

/** a range of a copy's heap pages, `first` to before `end`; the heap's last range is open-ended (`end` null): a page
 *  added since the copy counted them is read too */
export interface PageRange { first: number; end: number | null }

/** The pages a copy has read: every committed range's, the open-ended one to the heap's end. */
export function pagesRead(done: readonly PageRange[], pages: number): number {
  return done.reduce((n, d) => n + (d.end ?? pages) - d.first, 0);
}

/**
 * WHAT A COPY'S PAGES LEFT WOULD ADD ON DISK, from what the pages this attempt read added to the file (the
 * test server's copy of a 194 M-row table was at 49 GB after 38% of it, with 75 GB free, and nothing said so until the
 * disk filled). Null until this attempt read 1% of the heap (at least a page), or when the file shrank meanwhile (a
 * checkpoint): too early to say. `readChunks` holds `needed` to what is free where the file is, and fails the copy
 * past it with the way out, its chunks kept, as a failed copy is tried again (tests/duck-copy-disk.test.ts;
 * tests/integration/duck-poll.itest.ts).
 */
export function copyDiskProjection(c: { pages: number; done: readonly PageRange[]; doneAtStart: readonly PageRange[]; bytesAtStart: number; bytesNow: number }): { needed: number; perPage: number; left: number } | null {
  const read = pagesRead(c.done, c.pages);
  const since = read - pagesRead(c.doneAtStart, c.pages);
  const added = c.bytesNow - c.bytesAtStart;
  if (since < Math.max(1, c.pages / 100) || added <= 0) return null;
  const perPage = added / since;
  const left = Math.max(0, c.pages - read);
  return { needed: perPage * left, perPage, left };
}

/** Bytes for a person (src/duck/disk-fit.ts, the one writer of them, kept importable from here). */
export { humanBytes };

/**
 * THE CHUNKS A COPY HAS STILL TO READ (`readChunks`): every range of the heap no committed chunk (`done`) covers, in
 * page order, cut into chunks of `size` pages — the gap before the heap's end into chunks of its own (they meet a
 * committed chunk exactly), the rest up to `pages` with its last chunk open-ended. A copy of one reader leaves no gap
 * (its chunks commit in order), one of several may: a chunk committed past one in flight that died.
 */
export function chunksToRead(pages: number, size: number, done: readonly PageRange[]): PageRange[] {
  const gaps = copyGaps(done), out: PageRange[] = [];
  for (let r = takeChunk(gaps, pages, size); r !== undefined; r = takeChunk(gaps, pages, size)) out.push(r);
  return out;
}

/** every range of the heap no committed chunk (`done`) covers, in page order, whole: the last one open-ended */
export function copyGaps(done: readonly PageRange[]): PageRange[] {
  const out: PageRange[] = [];
  let cursor: number | null = 0;
  for (const d of [...done].sort((a, b) => a.first - b.first)) {
    if (cursor === null) break;
    if (d.first > cursor) out.push({ first: cursor, end: d.first });
    cursor = d.end === null ? null : Math.max(cursor, d.end);
  }
  if (cursor !== null) out.push({ first: cursor, end: null });
  return out;
}

/** THE NEXT CHUNK of `size` pages, cut from the first of `gaps` (which it shortens): a gap that meets a committed chunk
 *  is cut up to it exactly, the open-ended one into closed chunks while pages before `pages` are left, then open-ended.
 *  Undefined when nothing is left. Chunks of one size are `chunksToRead`'s; `readChunks` takes each at the size the
 *  measured rate says (`nextChunkPages`). */
export function takeChunk(gaps: PageRange[], pages: number, size: number): PageRange | undefined {
  const g = gaps[0];
  if (g === undefined) return undefined;
  const n = Math.max(1, size);
  if (g.end !== null) {
    const end = Math.min(g.end, g.first + n);
    if (end >= g.end) gaps.shift(); else gaps[0] = { first: end, end: g.end };
    return { first: g.first, end };
  }
  if (g.first + n < pages) { gaps[0] = { first: g.first + n, end: null }; return { first: g.first, end: g.first + n }; }
  gaps.shift();
  return { first: g.first, end: null };
}

/** the pages of `gaps` before the heap's end (`pages`): what no chunk has taken yet */
export const gapPages = (gaps: readonly PageRange[], pages: number): number => gaps.reduce((n, g) => n + Math.max(0, (g.end ?? pages) - g.first), 0);

/** the page before which every page of a copy is read (`done`, its committed chunks, from page 0 with no gap), or null
 *  when every page is: its swap is next */
export function readThrough(done: readonly PageRange[]): number | null {
  let cursor = 0;
  for (const d of [...done].sort((a, b) => a.first - b.first)) {
    if (d.first > cursor) break;
    if (d.end === null) return null;
    cursor = Math.max(cursor, d.end);
  }
  return cursor;
}

/** the committed chunks past the first gap, said beside `readThrough`'s page: `` when there are none */
export function pastPages(done: readonly PageRange[]): string {
  const at = readThrough(done);
  const past = at === null ? 0 : done.filter((d) => d.first > at).length;
  return past === 0 ? "" : ` (and ${past} chunk(s) past it)`;
}

/**
 * HOW MANY OF A COPY'S CHUNKS ARE READ AT ONCE (`MASON_COPY_PARALLEL`, 1 to 8: the load stays on Mason's
 * side, and the customer's Postgres is never overloaded): each reader is a DuckDB connection of its
 * own, so ONE backend on the source. A chunk's time is one backend's throughput — on the test server's read replica one 2 M-row
 * chunk of a table with two wide text columns took 6.1 s, of which the TID range scan was 0.6 s and the rest that
 * backend detoasting, formatting and sending at ~150 MB/s — so one reader took the 22 M-row table 72 s where the
 * extension's attached scan (about ten backends at once) took 28 s. A bounded few is the point between: about the old
 * scan's time while the source carries that many backends, never ten (docs/DESIGN.md "Chunks read N at a time").
 */
export const COPY_PARALLEL = 3;
const COPY_PARALLEL_MAX = 8;
export function copyParallelOf(env: NodeJS.ProcessEnv): number {
  const v = env.MASON_COPY_PARALLEL;
  if (v === undefined || v === "") return COPY_PARALLEL;
  const n = Number(v);
  if (!/^\d+$/.test(v.trim()) || n < 1 || n > COPY_PARALLEL_MAX) {
    throw new Error(`MASON_COPY_PARALLEL=${JSON.stringify(v)} is not a number of readers from 1 to ${COPY_PARALLEL_MAX}: each reads a first sync's chunks on a backend of the database's own, ` +
      `so set it to 1 (one at a time, the lightest on the database) up to ${COPY_PARALLEL_MAX}, or unset it for ${COPY_PARALLEL}`);
  }
  return n;
}

/** a copy begun before that cannot be continued as it stands (`copy`): started over once, said with this reason */
class StartOver extends Error {}

/** A WHOLE SYNC'S SIDE TABLE, CAUGHT UP BEFORE ITS SWAP (`catchUpSide`, `poll`'s `into`): its name in the table's
 *  schema, the whole read's first snapshot it is caught up from, and — once the poll committed — the snapshot and the
 *  time it was read at, which the swap carries as the table's watermark and `polled_at` */
interface IntoSide { table: string; watermark: string; done?: { snapshot: string; at: string } }

/** A WHOLE SYNC'S SIDE TABLE, CAUGHT UP (`catchUpSide`): the snapshot and the time its catch-up read at (the swap's
 *  watermark and `polled_at`), the table's rows then and the rows that poll changed, how long it took, whether the
 *  stream held the table's changes from before it (`holding`, replication), and the table's catch-up mark as it began:
 *  a mark set since (a slot made meanwhile) is not this catch-up's to end (`swapCaughtUp`) */
/** `covered`: no transaction that wrote the table was open when its poll began (issue 1212, `writersOpenNow`), so the poll
 *  holds everything the stream does not carry: else the table stays behind at its swap, and `catchUp` waits for them */
interface SideCaught { snapshot: string; at: string; rows: number; changed: number; ms: number; holding: boolean; mark: { why: string } | undefined; covered: boolean }

/** WHY A WHOLE SYNC'S TABLE IS MARKED BEHIND at its swap (`_mason.catch_up`): ended in the swap's own writer's turn once
 *  the changes the stream held are applied, or by its catch-up when a slot was made meanwhile (`catchUpSide`) */
const WHOLE_READ_WHY = "after its whole read";

/** HOW OFTEN A WHOLE SYNC THAT WAITS FOR AN OPEN TRANSACTION CHECKS AGAIN (`RewriteWait`): a read of the catalog, and
 *  of the table only for a rewrite not checked before (`rowsHeldSql`) */
export const REWRITE_RECHECK_MS = 30_000;

/**
 * A WHOLE SYNC THAT WOULD READ NONE OF ITS TABLE'S ROWS (issue 1025): the table was rewritten (an ALTER TABLE that
 * rewrites it, a TRUNCATE and a load, pg_repack) after the oldest transaction still open on the database began, so
 * every row now carries an xmin at or past the first snapshot's xmin, which the copy's hold (`xminBeforeSql`) leaves
 * out: its chunks would read none, and its catch-up every row in one read of the source (`catchUpSide`; before issue
 * 1066, swapped in first, the table served 0 rows until it). So the sync WAITS for that transaction to end, checked
 * every `REWRITE_RECHECK_MS`, and the table's synced data serves as it was meanwhile: a wait, never a failure, said as
 * one (`waits`, `CopyState.syncWaits`, a `sync_waits` event), its holder named only while it is open (`holderSql`).
 * `writtenBy` is the rewrite's catalog row (`fileFactsSql`), so a check again of the same rewrite reads no row (`said`:
 * said before, in these words).
 */
class RewriteWait extends Error {
  readonly writtenBy: string;
  readonly said: boolean;
  constructor(message: string, writtenBy: string, said: boolean) { super(message); this.writtenBy = writtenBy; this.said = said; }
}

/** A WAIT AN OLDER MASON RECORDED AS ITS TABLE'S ERROR (#1058, before issue 1066), as its words began: a wait now is
 *  never an error, so such an error left in the ledger is the wait's own, cleared by the next wait's check */
const OLDER_WAIT_ERROR = /^the database rewrote .+ after a transaction that is still open on the database began/;

/** HOW LONG THE CHECK OF A REWRITTEN TABLE'S ROWS WAITS FOR ITS LOCK ON THE SOURCE (`heldReadsNone`, issue 1066): a
 *  check queued behind a migration's ACCESS EXCLUSIVE lock gives up soon, and is tried again `REWRITE_RECHECK_MS` later */
export const REWRITE_CHECK_LOCK_MS = 1_000;

/** Whether `e` is a read the source stopped by its `statement_timeout` or `lock_timeout` (`heldReadsNone`): a decision,
 *  so it reads the error's raw words (`messageOf`), Postgres's own (the extension passes them on, as "ERROR: …") */
function sourceTimedOut(e: unknown): boolean {
  return /canceling statement due to (?:statement|lock) timeout/.test(messageOf(e));
}

/** the words for a table rewritten after a read's snapshot was taken (issue 1025), `when` saying which read */
function rewrittenText(source: string, when: string): string {
  return `the database rewrote ${source} ${when} (its file changed: a TRUNCATE, VACUUM FULL, CLUSTER, an ALTER TABLE that rewrites it, or a tool that swaps its file such as pg_repack)`;
}

/** A COPY IN PROGRESS: what it was begun with (`_mason.copy_progress`, one row per table, written once in its own
 *  transaction) — the first snapshot every chunk is held to (null: a recopy, one transaction), the columns it is made
 *  with (`columnsKey`), its exact numerics' scales, its heap pages when it began — and what it has committed since
 *  (`_mason.copy_chunks`, a row per chunk, each in its chunk's transaction): the chunks' page ranges, their rows, and
 *  the source table's file they were read from (`pg_relation_filenode`, null until a chunk read it) */
interface CopyProgress {
  snapshot: string | null; columns: string; exact: Map<string, number>; filenode: number | null; pages: number; done: PageRange[]; rows: number;
}

/** WHAT A COPY'S CHUNK DID, for a test (`Sync`'s `onChunk`): read (its rows in, before its commit) or committed — its
 *  pages, the ceiling and the measured rate it was sized by (`nextChunkPages`), and once committed the seconds it took
 *  from its BEGIN to its COMMIT (what `nextRate` is fed) */
export interface ChunkEvent { source: string; first: number; end: number | null; reader: number; rows: number; phase: "read" | "committed";
  pages: number; ceiling: number; sizedBy: ChunkRate | null; seconds?: number }

/** a time as the log and `mason status` say a next attempt's: `14:05` (UTC) */
const clock = (ms: number): string => new Date(ms).toISOString().slice(11, 16);

/** How long a failed replication stream waits before it starts again: the interval, doubled for each failure in a row
 *  (an applied batch resets the count), at most 5 minutes — each start decodes the slot's WAL again on the source */
export function streamRetryDelayMs(intervalMs: number, failures: number): number {
  return Math.min(300_000, intervalMs * 2 ** Math.max(0, failures - 1));
}

/** what Mason's backends on the source are called (pg_stat_activity.application_name): the copy's readers and the polls */
export const SOURCE_APPLICATION_NAME = "mason-data";

/**
 * THE ENGINE NEVER HOLDS THE SOURCE'S PASSWORD IN A STRING IT REPEATS (issue 599). DuckDB's `postgres` extension
 * repeats an ATTACH's path whole in its error (`Unable to connect to Postgres at "<path>": …`), and every connection
 * reads it in `duckdb_databases()`; a run whose source restarted under it wrote `password='…'` to its log, its ledger,
 * `mason status` and the web page. So the path is `attachPath`'s, which takes nothing but the sslmode, and the
 * credentials go through the extension's SECRET MANAGER (`sourceSecretSql`): a temporary, in-memory secret of TYPE
 * postgres, made on the writer's turn just before the ATTACH that names it and dropped right after it, whatever the
 * ATTACH did (`attach`). Measured on the extension pinned in cli/extensions.json: its error says the path alone,
 * `duckdb_secrets()` says `password=redacted`, the attachment keeps the credentials it merged at the ATTACH (a copy's
 * readers and a reconnect after a restart connect with the secret gone), and it quotes each value for libpq itself.
 * Not PGPASSWORD: the process's environment is every child's, and setting it races the engine's threads reading it.
 * Whatever a dependency repeats one day, the sync's exits mask it (src/lib/secret-mask.ts).
 */
export function attachPath(s: Pick<Source, "sslmode">): string {
  const v = (x: string): string => `'${x.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
  return [`sslmode=${v(s.sslmode)}`, `application_name=${v(SOURCE_APPLICATION_NAME)}`].join(" ");
}

/** THE ATTACH THE SYNC RUNS: the secret path's, always. A test that shows the mask alone (tests/integration/duck-secret.itest.ts)
 *  replaces it through `attachSeamForTest`, which a run never imports: no option, setting or environment reaches it */
const secretAttachSql = (s: Source): string => `ATTACH ${literal(attachPath(s))} AS ${SRC} (TYPE postgres, SECRET ${SOURCE_SECRET}, READ_ONLY)`;
let attachSqlOf: (s: Source) => string = secretAttachSql;
export const attachSeamForTest = {
  /** replaces the ATTACH (null: the secret path's again), for a test's process alone */
  set(f: ((s: Source) => string) | null): void { attachSqlOf = f ?? secretAttachSql; },
};

/** the secret the ATTACH names: an explicit name, so no other ATTACH takes it (only `__default_postgres` is taken
 *  unnamed), and a wire session's planned SQL cannot name it */
export const SOURCE_SECRET = "mason_source_credentials";

/** the source's credentials as the extension's secret: temporary (in memory, never written to disk) and replaced, its
 *  password left out when there is none (libpq then reads PGPASSWORD or a pgpass file, as it did before) */
export function sourceSecretSql(s: Pick<Source, "host" | "port" | "database" | "user" | "password">): string {
  return `CREATE OR REPLACE TEMPORARY SECRET ${SOURCE_SECRET} (TYPE postgres, HOST ${literal(s.host)}, PORT ${literal(String(s.port))}, ` +
    `DATABASE ${literal(s.database)}, USER ${literal(s.user)}${s.password ? `, PASSWORD ${literal(s.password)}` : ""})`;
}

/** `postgres_query` over the attached source: a read of Postgres's own SQL in the DuckDB transaction's snapshot */
const pq = (sql: string): string => `postgres_query(${literal(SRC)}, ${literal(sql)})`;

/**
 * A NUMERIC THE EXTENSION WOULD READ AS A DOUBLE — one with no precision, or one past DuckDB's 38 digits (a Rails
 * `decimal`, Prisma's `Decimal` numeric(65,30)) — is copied EXACTLY instead: read as its text and stored as
 * DECIMAL(38, s) when every value fits 38 digits (one aggregate over the column, in the copy's own snapshot, says). For
 * an unconstrained column s is the most decimals a value has; for a declared scale, the most its values USE (19.99 in a
 * numeric(65,30) is stored as DECIMAL(38,2): at 30 a sum past 10^8 would overflow), and Postgres's 30 are written back by
 * the wire and the rewrite (src/duck/types.ts `padDecimals`, src/duck/rewrite.ts `displayScale`). One that does not fit
 * stays a double, said in the log. A later value with more digits or decimals than s re-copies the table at its new
 * width (`WIDER`) rather than being rounded. Postgres keeps each value's own scale where an unconstrained column's
 * differ (`1` beside `1.50`), so beside such a column the copy holds each value's in a hidden column, which every write
 * computes from the source's text (src/duck/scale-column.ts; issue 946) and the rewrite prints each value with.
 */
const WIDER = "mason: a numeric value wider than its synced column";

/** Whether a ROLLBACK's `e` says the engine had ended the transaction itself: src/duck/store.ts's, which the
 *  compaction reads too (src/duck/compact.ts) */
export { endedTransaction };

/** Whether `e` is a numeric of `source` wider than its synced column (`WIDER`): a decision, so it reads the error's raw
 *  words (`messageOf`), never the words Mason repeats (`errorText`) — the stream's, the catch-up's and the poll's alike */
export function widerIn(e: unknown, source: string): boolean {
  return messageOf(e).includes(`${WIDER} [${source}]`);
}

/** a source numeric the extension reads as a DOUBLE: no precision, or more than DuckDB's 38 digits */
function readsAsDouble(type: string): boolean {
  const m = NUMERIC_TYPE.exec(type);
  return m !== null && (m[1] === undefined || Number(m[1]) > 38);
}

/** a DuckDB check on a numeric's text that it fits DECIMAL(38, scale): an error naming the table where it does not */
function fitsDecimal(column: string, scale: number, source: string, significant: boolean): string {
  const v = ident(column);
  // a declared scale's text has its trailing zeros (19.990000…): only the decimals a value uses must fit
  const decimals = significant ? `rtrim(regexp_extract(${v}, '\\.(\\d+)', 1), '0')` : `regexp_extract(${v}, '\\.(\\d+)', 1)`;
  return `CASE WHEN length(${decimals}) > ${scale} OR length(regexp_extract(${v}, '^-?(\\d+)', 1)) > ${38 - scale} ` +
    `OR ${v} IN ('NaN', 'Infinity', '-Infinity') THEN error(${literal(`${WIDER} [${source}]`)}) ELSE ${v} END AS ${v}`;
}

/** a numeric's text that does not fit DECIMAL(38, scale): `fitsDecimal`'s rule, for a value the stream brings (the one
 *  rule, src/lib/pg-numeric.ts `numericWiderThan`) */
const widerThan = (text: string, scale: number, significant: boolean): boolean => numericWiderThan(text, scale, significant);

/** The DuckDB type a copied column is stored as: the extension's own, but a JSON for a json / jsonb (it reads them as text). */
/** a char(n) column (format_type's `character(n)`): the extension reads its values with the padding trimmed */
const CHAR_TYPE = /^character\((\d+)\)$/;
/** a column as it is stored: a char(n) value padded back to n, as Postgres holds it */
function storedValue(c: SourceColumnInfo): string {
  const m = CHAR_TYPE.exec(c.type);
  return m ? `rpad(${ident(c.name)}, ${m[1]}, ' ')` : ident(c.name);
}

function storedType(c: SourceColumnInfo, scanned: string): string {
  const hold = holdOf(c.type, c.typeKind);
  return hold === "text" ? "VARCHAR" : hold === "text[]" ? "VARCHAR[]" : /^jsonb?$/.test(c.type) ? "JSON" : scanned;
}

/** a DuckDB connection the sync runs statements on, and whether a long one is running on it (`interruptible`): what
 *  `stop` interrupts, each connection its own */
interface Lane { readonly conn: DuckConnection; inFlight: boolean;
  /** the source's backend its long statement reads on, and its transaction's start (`noteBackend`): what a removal
   *  cancels on the source (`cutShort`), as DuckDB's interrupt does not reach a query that waits there */
  backend?: SourceBackend | null;
  /** a stop's cancel on the source was sent for this statement (`stop`): its failure is the stop's, never the read's */
  cancelSent?: boolean }
interface SourceBackend { pid: number; since: string }
/** one cut or one stop whose reads are cancelled on the source (`cancelBackends`): what it is said as, and whether a
 *  failed cancel was said already, so it is said once, never at every round */
interface CancelEpisode { readonly what: string; failureSaid: boolean }
/** how long one round of cancels on the source may take, its connect included (`cancelBackends`) */
const CANCEL_DEADLINE_MS = 5_000;

/** a rebuild waiting its turn (`enqueue`): a whole copy, or the one poll that catches a table up before it is kept
 *  current again */
/** a rebuild of a copied table */
type TableRebuild = "copy" | "catch-up";
/** a rebuild of a synced table: a copy, its catch-up, or its compaction (`compact`: the table's own rows rewritten) */
type Rebuilt = TableRebuild | "compact";
/** a table's side table for its lookups by key built, sorted (`buildLookup`, src/duck/key-lookup.ts): the table is
 *  read, never rebuilt, and kept current meanwhile */
type RebuildKind = Rebuilt | "generated" | "lookup";
interface Rebuild { kind: RebuildKind }
/** the order the queue takes them in: a catch-up is one poll that makes a copied table current; a generated table's
 *  re-run reads what the copies hold, so it goes behind them; a compaction gives back space and changes no row, so it
 *  goes last, and never beside a first sync (one rebuild at a time) */
const REBUILD_ORDER: readonly RebuildKind[] = ["catch-up", "copy", "generated", "lookup", "compact"];

/**
 * A SYNCED TABLE'S SPACE (`CopyState.compaction`, mason status; src/duck/compact.ts): `deadShare`, the share of its
 * stored rows that are deleted rows it still holds, and `wasteShare`, the share of its blocks the next compaction
 * would give back, both as last read (`checkedAt`; null: not read yet); its last compaction (`at`, ISO, its `seconds`);
 * and while a compaction failed, its error and when it is tried again (`retryAt`). A compaction's failure is never
 * the table's `error`: the table is served and kept current all the same.
 */
export interface Compaction { deadShare: number | null; wasteShare: number | null; checkedAt: string | null; at: string | null; seconds: number | null; error: string | null; retryAt: string | null;
  /** why a table due is not compacted now (`compactBlocker`: the disk, a column named rowid), or null */
  waiting: string | null }

/** how often the synced tables' space is read (`checkCompaction`), and the first read after the sync opens: a run
 *  stopped and started often leaves a row group a table each time, so the first read comes early */
export const COMPACT_CHECK_MS = 10 * 60_000;
export const COMPACT_FIRST_CHECK_MS = 60_000;
/** what the sync's catch-up ledger says of a streamed table whose compaction a crash cut short: its changes the stream
 *  held meanwhile were acknowledged, so its next start catches it up by one poll (`_mason.catch_up`) */
const COMPACT_CUT_SHORT = "after its compaction was cut short";
/** where a streamed table's changes go while it is compacted (`spilling`, `replaySpill`), and how many are read back a
 *  piece: a stream batch's own bound (`applySize`'s pieces), so a replay holds no more memory than a batch */
const SPILL_TABLE = `${MASON_SCHEMA}.compact_held`;
/** why a streamed table being compacted is not current now (`streamTable`'s `compacting`; issue 904), in the reader's words */
export const COMPACTING_WHY = "it is being compacted, and the changes made since are applied when the compaction ends";
const SPILL_PIECE = 50_000;
/** when the space is read, and what makes a table due (src/duck/compact.ts `wasteOf`) */
/** when a table is given a side table for its lookups by key (a key's value in at least `minRowGroups` of its row
 *  groups) and when it is built again (its tail past `tailShare` of its rows): src/duck/key-lookup.ts */
export interface LookupOptions { minRowGroups?: number; tailShare?: number }

export interface CompactOptions { checkMs?: number; firstCheckMs?: number; wasteShare?: number; minWasteBlocks?: number;
  /** a test's hold before each piece of a compaction (src/duck/compact.ts `RewriteHooks.beforePiece`) */
  beforePiece?: (source: string) => Promise<void> | void }

export class Sync {
  private readonly store: DuckStore;
  private readonly source: Source;
  private readonly log: (line: string) => void;
  private readonly intervalMs: number;
  private readonly mode: SyncMode;
  /** each polled table's watermark: the snapshot of the last poll that stored it */
  private readonly snapshots = new Map<string, string>();
  /** how long the last pass took: the next waits at least four times that (its polls' share of the source's time) */
  private lastPassMs = 0;
  /** each polled table's next poll (ms since the epoch: its last poll's end plus its interval, stretched to four times
   *  that poll — `nextPollDelayMs`); absent: from its last poll's time in the ledger (`dueAt`). One pass polls the
   *  tables due and the timer waits for the next one due (`nextPassDelay`), never a timer per table: a pass also
   *  queues the copies and drops removed tables, and attaches the source once for all of it — timers of their own would
   *  each attach it, and race those for the writer's turn */
  private readonly due = new Map<string, number>();
  /** each table's sync as its last poll or copy recorded it (`_mason.poll_state.sync`; null: recorded before syncs were) */
  private readonly recordedSync = new Map<string, string | null>();
  /** the tables whose sync changed since they were last polled (`setTables`): kept, and caught up by ONE poll now */
  private readonly switched = new Set<string>();
  /** how long each table's last poll took, this run (ms): its next waits four times that, and mason add estimates by it */
  private readonly lastPollMs = new Map<string, number>();
  /** each table whose copy failed: the failures in a row, and when it is tried again (`copyRetryDelayMs`) */
  private readonly retries = new Map<string, { failures: number; at: number }>();
  /** each copied table in a layout this Mason no longer keeps (`RETIRED_LAYOUT`), found at `open`: copied again */
  private readonly retired = new Map<string, Retired>();
  /** the catalog's own connection (`rebuildSchema`): it sees only what a copy or poll has committed, and is never
   *  held by a copy's statement, so a table is served the moment its copy commits */
  private catalog: DuckConnection | null = null;
  /** the catalog's rebuilds, one at a time */
  private schemaBuild: Promise<void> = Promise.resolve();
  private tables = new Map<string, AddedTable>();
  private views: PgView[] = [];
  /** the source's collations (src/cli/preflight.ts), which the catalog declares where it lacks one (`setCollations`) */
  private collations: PgCollation[] = [];
  private readonly states = new Map<string, CopyState>();
  /** each copied table's columns as its copy was made with them (`columnsKey`): a change copies it again */
  private readonly copiedAs = new Map<string, string>();
  /** THE COPY'S OWN COLUMNS, as `_mason.copy_state.columns` records them: what every write to it is shaped by (`asCopied`),
   *  never the sources file's columns of the moment nor the publication's */
  private readonly copiedColumns = new Map<string, SourceColumnInfo[]>();
  /** A WHOLE SYNC'S SIDE TABLE'S COLUMNS, from the moment its catch-up begins until its swap (`catchUpSide`): the changes
   *  the stream holds meanwhile are written into it once swapped in, so they are decoded in its columns (`asCopied`) */
  private readonly sideColumns = new Map<string, SourceColumnInfo[]>();
  /** the pass a failed rebuild's back-off waits for (`wakeAt`): replication mode runs a pass only when kicked */
  private wake: TimerAt | null = null;
  /** THE NEXT PASS's timer, and nothing else: a kick clears it. Each other schedule has a field of its own (`wake`,
   *  `streamTimer`, `compactTimer`), so a kick, or a pass timed again, never discards one (issue 908: the stream's restart
   *  lived here, a kick inside its wait cleared it, and the stream stayed stopped for the rest of the run) */
  private timer: TimerAt | null = null;
  /** the stream's restart after a failure (`startStream`): a pass at `streamAt`, which starts it. Never cleared by a kick:
   *  a pass kicked sooner is too soon to start the stream, and this one is still to come */
  private streamTimer: TimerAt | null = null;
  private running: Promise<void> | null = null;
  private attached = false;
  private loaded = false;
  private stopped = false;
  /** REPLICATION: the publication and slot the `replication` tables are read through (`owned`: the publication is
   *  Mason's own, made and kept equal to the replicated tables; else the operator named it, and it is only read —
   *  src/duck/publication.ts), null in a run that cannot stream (the demo's); the stream while it runs, the last commit
   *  DuckDB applied */
  private replication: SyncReplication | null;
  /** A PUBLICATION NAMED WHILE THE RUN IS UP (issue 1247: the web page's and `mason publication`'s), not read yet: the
   *  next pass retires what the slot read before and reads this one (`switchPublication`); undefined when none waits */
  private switchTo: SyncReplication | undefined = undefined;
  /** what the switch waiting said it waits for, said once (`switchPublication`) */
  private switchWaitSaid: string | null = null;
  /** told when the slot is made (true) and when it is dropped, verified gone (false): the run records it, so `mason
   *  destroy` drops what was made by its own name (src/cli/dev.ts) */
  private readonly onReplication: ((made: boolean) => void) | undefined;
  /** the last moment the stream had everything the database wrote (a keepalive with nothing pending, a batch applied):
   *  a streamed table's copy is current as of then (`keptOf`'s syncedAt) */
  private streamCurrentAt: number | null = null;
  private stream: ReplicationStream | null = null;
  private appliedLsn = 0n;
  /** the slot has a row in `_mason.stream_state`: what this copy applied of it is known */
  private slotKnown = false;
  /** a slot is being made (`prepareReplication`, from its marks' commit until it exists and its tables are marked anew):
   *  no catch-up ends a mark meanwhile (`catchUp`) */
  private makingSlot = false;
  /** A REPLICATED TABLE'S CATCH-UP THAT WAITS FOR THE TRANSACTIONS THAT WRITE IT (issue 1212; `writersOverNow`): read once
   *  for its mark, when its catch-up first begins, and checked at each pass (`checkWriters`) until all have ended
   *  (`over`). Postgres publishes none of a transaction's changes from before its table joined the publication, so no
   *  poll taken while one is open covers the table. Kept for its mark alone: a new mark reads them anew */
  private readonly writerWaits = new Map<string, { mark: { why: string }; wait: WriterWait; over: boolean }>();
  /** the words of the last check of the writers that failed (`settleWriters`): said once */
  private writerCheckFailed: string | null = null;
  /** THE TABLES COPIED BUT NOT YET CAUGHT UP (`_mason.catch_up`, so a run that stops first catches them up at its next
   *  start), and why: left out of the polls and the stream until one poll from their watermark (`catchUp`). Each mark is
   *  an object of its own, so a catch-up clears only the mark it caught up (a slot made again meanwhile marks anew) */
  private readonly behind = new Map<string, { why: string }>();
  /** REPLICATION: the changes the stream decoded of each table being caught up, held until its catch-up poll commits
   *  and applied after it (src/duck/stream.ts "why replaying is safe") */
  private readonly held = new Map<string, TableChanges>();
  /** REPLICATION: what the stream applies, by source — the tables joined, and those held — read at each change */
  private readonly streamed = new Map<string, StreamedTable>();
  /** the streamed tables by their oid (`StreamTarget.byOid`): made again with `streamed` (`refreshStreamed`) */
  private readonly streamedByOid = new Map<number, string>();
  /** the last `StreamedTable.stay` given (`refreshStreamed`) */
  private lastStay = 0;
  /** a NAMED publication's gaps: each added table it does not carry, with the refusal (neither copied nor streamed) */
  private readonly unpublished = new Map<string, string>();
  /** a NAMED publication's column list, of each table it lists the columns of (`verifyPublication`): what the stream's
   *  relation carries of it (`relationOf`) */
  private readonly publishedColumns = new Map<string, readonly string[]>();
  /** the shape each table's stream relation was last refused under for columns that moved (`refuseStreamed`): refused
   *  again under it, it backs off, so a relation that never lines up is not caught up again and again */
  private readonly movedUnder = new Map<string, string | undefined>();
  /** WHAT THE RUN TOOK OF EACH TABLE'S COLUMNS, BY IDENTITY (`_mason.column_identity`, src/duck/column-identity.ts; issue
   *  1073): its oid, and each column's number, the name it was taken under and whether it is synced */
  private readonly columnRecords = new Map<string, ColumnRecord>();
  /** THE RECORDS NO ENTRY HOLDS AS ITS OWN, BY RELATION (`_mason.column_identity_former`, issue 1080): a relation a table
   *  named before, and one that holds a table not by its own record */
  private readonly formerRecords = new Map<number, FormerRecord>();
  /** THE TABLES HELD BY THEIR COLUMNS' IDENTITY (issue 1073), and why: a column the sources file left out would be synced
   *  under another name — or by their entry, which the run cannot take as it is (issue 1074). Not copied, polled, caught
   *  up or streamed; their synced data served as it was */
  private readonly unplaced = new Map<string, string>();
  /** the error each table a named publication did not carry was given (`settlePrepared`): cleared by the pass that finds
   *  it carried again, and by nothing else that pass */
  private readonly gapErrors = new Map<string, string>();
  /** a named publication that does not publish TRUNCATE has been said (once a run) */
  private truncateSaid = false;
  /** the tables a named publication carries with a column list, said once a run (`columnListText`) */
  private readonly columnListSaid = new Set<string>();
  /** the last pass failed: in replication mode it is tried again after the interval, the stream started by it */
  private passFailed = false;
  /** a table copied again because a numeric arrived wider than its copy, this run: bounded (`startStream`) */
  private readonly widened = new Map<string, number>();
  /** each copied table's column types as DuckDB holds them (DESCRIBE), read once per copy */
  private readonly duckTypes = new Map<string, Map<string, string>>();
  /** the stream's failures in a row: each restart waits twice the one before (`streamRetryDelayMs`), until `streamAt`
   *  (a pass kicked sooner leaves it stopped, and the pass `streamTimer` kicks then starts it) */
  private streamFailures = 0;
  private streamAt = 0;
  /** when each copy was last brought current, and how (`Synced`): seeded at `open` from the ledger, moved by every
   *  swap, poll commit and stream batch */
  private readonly synced = new Map<string, Synced>();
  /** where the sync's failures and notable events go (src/duck/events.ts `SyncEvents.record`): never the writer's turn */
  private readonly onEvent: (e: SyncEventInput) => void;
  /** THE RUN READS A TABLE'S COLUMNS AGAIN when its shape changed on the database (issue 977; src/cli/dev.ts): its catalog
   *  read alone, the sources file read against it and the tables set again (`setTables`), so `needsCopy` syncs it again
   *  whole with its columns now. Rejects when the read failed */
  private readonly onColumnsChanged: ((sources: string[]) => Promise<void>) | undefined;
  /** the tables whose columns the run is reading again now (`columnsChanged`): not polled, copied or caught up meanwhile */
  private readonly reshaping = new Map<string, Promise<void>>();
  /** the shape each table's columns were last read again for (`columnsChanged`): a shape read again once, never at
   *  every poll — the sources file may not take it (an entry naming a column gone), and the poll then says so */
  private readonly reshapedTo = new Map<string, string>();
  /** THE TABLES HELD BY THEIR ENTRY (issue 1074): each looked at again on the database as its `sync:` would read it
   *  (`lookAtHeld`), so a hold whose cause the database fixes (a rename put back, a unique index restored) is let go */
  private heldByEntry = new Set<string>();
  /** the run reads a held table's catalog row again, and the sources file when the row changed (src/cli/dev.ts) */
  private readonly onHeldLook: ((sources: string[]) => Promise<boolean>) | undefined;
  /** the held tables being looked at now (`lookAtHeld`): one look at a time each */
  private readonly heldLooking = new Map<string, Promise<void>>();
  /** when each polled table held by its entry is looked at next (`heldLooks`): at its poll's interval */
  private readonly heldLookAt = new Map<string, number>();
  /** the replicated tables a stream's relation message asks to check (`relationSeen`), at the next pass */
  private readonly shapeChecks = new Set<string>();
  /** when a replicated table's shape was last checked for a relation message that carried its copy's columns */
  private readonly relationCheckedAt = new Map<string, number>();
  /** when each table was last copied or polled, its `syncedAt`: `_mason.poll_state.polled_at` and nothing else — the
   *  value `pollStateSql` wrote is the one set here once its transaction commits, and `readPolledAt` only moves a time
   *  forward, so nothing moves it back (a time read at the commit stood until that read replaced it: a `syncedAt` that
   *  went backwards). A copy's is its watermark's, taken before the swap; `copied_at`, after it, is `Synced.at`'s */
  private readonly polledAt = new Map<string, string>();
  /** the store's writer: the stream's batches, the polls, the source's attachment and every swap, one turn at a time */
  private readonly writerLane: Lane;
  /** the rebuilds' own connection (`open`): a copy or a catch-up, beside the writer's work */
  private rebuilderLane: Lane | null = null;
  /** the writer's turns (`onWriter`): each job runs once every one queued before it has ended */
  private writerTurn: Promise<void> = Promise.resolve();
  /** the rebuilds waiting, by source; the one running and its loop (`drainRebuilds`) */
  private readonly queued = new Map<string, Rebuild>();
  /** the rebuild running now, and since when (ms): a copy's whole read, then its catch-up from the moment that begins */
  private rebuildingNow: { source: string; kind: Rebuilt; since: number } | null = null;
  private rebuilding: Promise<void> | null = null;
  /** the source attached for this many users (a pass, a rebuild): DETACHed when the last ends (`detach`) */
  private sourceUsers = 0;
  private currentSchema: PgSchema;
  /** what the catalog last built from: replaced (a new object) only when it changes */
  private schemaKey = "";
  /** the tables the catalog could not read, and why (`catalogTypes`): each said once a reason */
  private readonly unread = new Map<string, string>();
  /** the listener's catalog, asked which tables it holds (`useCatalogProbe`); what it last answered, by `<schema>.<table>`,
   *  and the schema it answered of (`schemaBuilt`, issue 1197) */
  private catalogProbe: ((schema: PgSchema) => Promise<ReadonlyMap<string, string>>) | null = null;
  private catalogLeftOut: ReadonlyMap<string, string> = new Map();
  private probedKey = "";
  /** A CHECK OF THE TABLES THAT FAILED IS MADE AGAIN ON ITS OWN SCHEDULE (the review of PR 1221: a table it left
   *  unserved stayed so until a restart, since nothing rebuilt the catalog for a `sync: off` table): its timer, and how
   *  long the next one waits (doubled at each failure, from `catalogRetryMs` to `CATALOG_RETRY_MAX_MS`) */
  private catalogRetry: TimerAt | null = null;
  private catalogRetryNextMs: number;
  private readonly catalogRetryMs: number;
  /**
   * A FIRST SYNC THE CATALOG HAS NOT READ YET (issue 920): marked just before its swap records it copied, when the
   * catalog does not hold the table, and cleared by the first rebuild of the catalog that reads that record
   * (`schemaBuilt`). Meanwhile `state()` says it is still syncing, so `/healthz`, `mason wait` and `mason status` never
   * say a table is synced while a query of it meets 42P01. The record comes first and the rebuild after it, so without
   * this a client that connected as soon as Mason said ready met the error.
   */
  private readonly joining = new Set<string>();
  /** REPLICATION, WHERE THE STREAM IS (`streamStatus`, the stream's log): the changes it applied this run by table, and
   *  since its last periodic line (`reportStream`, every `streamReportMs` when something moved) */
  private readonly appliedCounts = new Map<string, ChangeCounts>();
  private readonly sinceLine = new Map<string, ChangeCounts>();
  private lineAt = Date.now();
  private readonly streamReportMs: number;
  /** about how many rows a copy's largest chunk reads (`chunkPages`, the ceiling): COPY_CHUNK_ROWS, or a test's own */
  private readonly copyChunkRows: number;
  /** how many of a copy's chunks are read at once, each on a connection of its own (`COPY_PARALLEL`) */
  private readonly copyParallel: number;
  /** how long a copy's chunk should take to read, in seconds (`COPY_CHUNK_SECONDS`, `nextChunkPages`) */
  private readonly copyChunkSeconds: number;
  /** how often a whole sync that waits for an open transaction checks again (`RewriteWait`) */
  private readonly rewriteRecheckMs: number;
  /** the tables whose whole sync waits for an open transaction older than their rewrite (`RewriteWait`): the rewrite's
   *  catalog row (`fileFactsSql` `written_by`) and the words said of it at the last check, with its holder as it was
   *  then (`holderSql`), and when that was — so a check again of it reads no row, and `state` says the wait
   *  (`CopyState.syncWaits`) */
  private readonly rewriteWaits = new Map<string, { writtenBy: string; message: string; decided: boolean; checkedAt: string }>();
  /** the error a whole sync's failure recorded on its table (`copy`), so a wait after it clears that error alone, never
   *  one another flow recorded on the table served (its stream's, a publication's gap, its poll's) */
  private readonly wholeErrors = new Map<string, string>();
  /** each copy whose chunks are being read, as they are (`CopyLive`): `state` renders it at the moment it is asked */
  private readonly copyLive = new Map<string, CopyLive>();
  /** each table whose last whole read stopped short of disk, its numbers (`DiskShortError`): said on its state until a
   *  whole read of it is swapped in */
  private readonly shortages = new Map<string, DiskShortage>();
  /** a test's: told what each chunk did (`ChunkEvent`), inside the chunk's transaction before it commits ("read") and
   *  once it has ("committed") */
  private readonly onChunk: ((e: ChunkEvent) => void | Promise<void>) | undefined;
  /** bytes free on the disk the file is on (a test's: a full disk) */
  private readonly diskFree: (dir: string) => number;
  /** the copy's readers past the rebuilds' own connection, open while it reads (`readChunks`): what `stop` interrupts too */
  private readonly copyLanes = new Set<Lane>();
  /** THE TABLES WHOSE SYNC IS CUT SHORT because they were removed while it ran (issue 1034: a removed table's first sync
   *  ran on for hours, and every table queued behind it waited): its statements interrupted every 50 ms (`cutTimer`)
   *  until the rebuild or the poll ends, which drops what it left (`rebuild`) or kicks the pass that does */
  private readonly cutting = new Set<string>();
  private cutTimer: NodeJS.Timeout | null = null;
  /** the cancels on the source of a cut or a stop (`cancelOnSource`): the round in flight, when the last began, and the
   *  cut's episode (a new one each time the cut's timer starts) */
  private cancelling: Promise<void> | null = null;
  private cancelledAt = 0;
  private cutEpisode: CancelEpisode = { what: "a removed table's read", failureSaid: false };
  /** how many times each table was removed this run (`setTables`): a rebuild taken from the queue before a removal and
   *  started after it is cut short too, even when the table was added again meanwhile (`rebuild`) */
  private readonly removals = new Map<string, number>();
  /** the table the writer's poll reads now (a pass's poll on schedule, a sync by hand): what its removal interrupts */
  private writerPolling: string | null = null;
  /** each table's last poll in this run, running or done (`PollProgress`, issue 1173): what a sync by hand of it shows */
  private readonly polling = new Map<string, PollLive>();
  /** a read went uncounted for want of a free tally slot: said once */
  private tallyShortSaid = false;
  /** each synced table's space and last compaction (`Compaction`), and the back-off of a compaction that failed */
  private readonly compactions = new Map<string, Compaction>();
  /** THE LOOKUPS BY KEY (src/duck/key-lookup.ts): the tables with a row in its ledger (a side table built or being
   *  built: each write that may add rows to one lowers what it covers, `lowerCovered`), those whose side table is
   *  built (by source, its key column: what a plan routes a lookup through), what each says (`KeyLookupView`), and a
   *  failed build's back-off */
  private readonly lookupRows = new Set<string>();
  private readonly lookupBuilt = new Map<string, string>();
  private readonly lookupViews = new Map<string, KeyLookupView>();
  private readonly lookupRetries = new Map<string, { failures: number; at: number }>();
  private readonly compactRetries = new Map<string, { failures: number; at: number }>();
  /** the streamed tables being compacted: their changes are written to `SPILL_TABLE`, never into the table (`compact`) */
  private readonly spilling = new Set<string>();
  /** WHEN EACH TABLE BEING COMPACTED WAS LAST CURRENT (issue 904): `keptOf`'s syncedAt at the moment its changes began to
   *  be kept aside, and how many changes the stream kept aside since. Its `synced` stays as it was meanwhile
   *  (`applyChanges`), and moves to the stream's last position only once what was kept aside is applied (`replaySpill`) */
  private readonly heldFrom = new Map<string, { syncedAt: string | null; held: number }>();
  /** the time of the last batch the stream applied with a position (`Synced.at` of a streamed table) */
  private lastPositionAt: string | null = null;
  /** the spill's order: one number a change, rising across the run (a spill is cleared at every open) */
  private spillSeq = 0n;
  /** the connection the space is read on (`checkCompaction`): never the writer's, nor the rebuilds' a copy holds */
  private compactReader: DuckConnection | null = null;
  private compactTimer: TimerAt | null = null;
  private checkingCompaction: Promise<void> | null = null;
  private readonly compactOptions: Required<Omit<CompactOptions, "beforePiece">> & Pick<CompactOptions, "beforePiece">;
  private readonly lookupOptions: Required<LookupOptions>;
  private reportTimer: NodeJS.Timeout | null = null;
  /** the last batch applied with changes: when, and when its newest transaction committed on the database (ms) */
  private lastBatch: { appliedAt: number; committedAt: number } | null = null;
  /** the tables the stream applies as they come, as `refreshStreamed` last made them: a table joining or leaving is said */
  private joinedNow = new Set<string>();
  /** why a table is about to join, said on its join line (`catchUp`) */
  private readonly joinWhy = new Map<string, string>();
  /** the table being caught up, and what its catch-up is doing */
  private catchingUp: { source: string; phase: "polling" | "applying"; startedAt: number } | null = null;
  /** the tables the pass running now polls on their schedule, each until its poll ended: a sync by hand of one is
   *  refused `busy` meanwhile, never queued behind the pass to read it again (issue 1007) */
  private readonly scheduledNow = new Set<string>();
  /** each table's last poll on its schedule: when it began (before its snapshot) and what it found. A sync by hand asked
   *  before it began (both `performance.now()`, monotonic) and queued behind its pass is answered by it, never a second read (issue 1007's review: a Sync now
   *  asked as the pass began, before it collected the tables due, read the table twice) */
  private readonly scheduledPolls = new Map<string, { startedAt: number; found: PolledTable }>();
  /** the stream's last failure and when it starts again; cleared when it starts */
  private streamFailure: { error: string; retryAt: number } | null = null;
  /** A WHOLE-SYNC FAILURE NOT YET OVER, as its event said it (`table: null`): the stream stopped, over when it next applies
   *  a batch; the publication and slot could not be made ready, over when a pass makes them so; the database's attach,
   *  over when an attach succeeds. Its end is a `recovered` event of no table, which lets the next such failure be said again
   *  (src/duck/events.ts: a failure said word for word within an hour is one event unless it recovered between) */
  private readonly wholeFailure: { stream: string | null; prepare: string | null; attach: string | null } = { stream: null, prepare: null, attach: null };
  /** the database's position as last read (`databasePosition`), and the read in flight */
  private dbPosition: { lsn: bigint; at: number } | { error: string; at: number } | null = null;
  /** the slot's WAL as last read (`databasePosition`, at most every SLOT_READ_MS), and when */
  private slotWal: { wal: SlotWal; at: number } | null = null;
  private dbPositionRead: Promise<void> | null = null;
  /** THE LAST LOOK AT THE REPLICATED TABLES' NAMES THAT ANSWERED (issue 1208; `lookAtPlaces`, a pass's
   *  `prepareReplication`): when its query was sent. A streamed table is current only as of it (`streamedSyncedAt`) */
  private placesLookedAt: number | null = null;
  /** when the last look began, answered or not, and the next one's timer (`armPlaceLook`), and a look's failure as last
   *  said (said once until its words change) */
  private placesTriedAt = 0;
  private placeTimer: TimerAt | null = null;
  private placeLookFailed: string | null = null;
  /** THE STORED JSON PATHS (src/duck/kept.ts): every write below computes them; the plans read them */
  readonly kept: KeptJsonPaths;
  /** THE GENERATED TABLES (src/duck/generated.ts): every commit that changes a copy marks them, the rebuild queue runs them */
  readonly generated: GeneratedTables;
  /** THE REFERENCES' HIDDEN INTEGER KEYS (src/duck/reference-keys.ts, issue 1144): made and numbered on the writer's
   *  turn (`numbersRun`), in a stream batch's and a writer's poll's own transaction, and in a side table before its swap */
  readonly numbers: ReferenceNumbers;
  /** the next numbering turn, while rows are left to number or a table was written (`numbersSoon`) */
  private numbersTimer: ReturnType<typeof setTimeout> | null = null;
  /** the numbering's last failure, said once until its words change */
  private numbersFailed: string | null = null;
  /** the references the schema was last built with (`schemaBuilt`), their hidden columns: what a numbering turn holds
   *  the references now to, so the schema is built again whenever they differ, whatever built it last */
  private schemaReferences = "[]";
  /** the connection their runs read and write on (`open`), set up as a session: what `stop` interrupts */
  private generatedLane: Lane | null = null;
  /** the generated lane's session set-up: settled before each plan and run (`GeneratedHost.settle`) */
  private generatedSession: SessionSetup | null = null;
  /** the review's check's own connection and its set-up, never the run's (`GeneratedHost.checkConnection`) */
  private generatedCheck: { conn: DuckConnection; setup: SessionSetup } | null = null;

  /** how long a catch-up refused for its key waits before it asks the database again (`keyRetryAt`) */
  private readonly keyRetryMs: number;
  /** a test's hold before a key-refused catch-up reads the key (`keyBackPassed`); none in a run */
  private readonly onKeyBack: (() => Promise<void>) | undefined;
  /** what each table's catch-up last said of waiting for its key: said again only when its words change, never once a
   *  minute while the key stays gone (the review of PR 1068: 1,440 log lines and events a day a table) */
  private readonly keyWaitSaid = new Map<string, string>();

  constructor(store: DuckStore, source: Source, database: string, log: (line: string) => void, intervalMs: number, mode: SyncMode = "poll",
    replication: SyncReplication | null = null,
    options: { streamReportMs?: number; copyChunkRows?: number; copyParallel?: number; copyChunkSeconds?: number; rewriteRecheckMs?: number; onChunk?: (e: ChunkEvent) => void | Promise<void>; diskFree?: (dir: string) => number;
      json?: Partial<KeptOptions>; generated?: GeneratedOptions; onReplication?: (made: boolean) => void;
      /** each failure and notable event of the sync, as it happens (src/duck/events.ts): the run records them */
      onEvent?: (e: SyncEventInput) => void;
      /** a table's columns changed on the database: the run reads them again and sets the tables (`onColumnsChanged`) */
      onColumnsChanged?: (sources: string[]) => Promise<void>;
      /** a table held by its entry looked at again: the run reads its catalog row, and the sources file when the row
       *  changed; true when it did (`onHeldLook`) */
      onHeldLook?: (sources: string[]) => Promise<boolean>;
      /** when the synced tables' space is read and when one is compacted (`CompactOptions`): the defaults, but in tests */
      compact?: CompactOptions;
      /** when a table is given a side table for its lookups by key, and when it is built again (`LookupOptions`): the
       *  defaults, but in tests */
      lookup?: LookupOptions;
      /** how long a catch-up refused for its key waits before it asks again (`KEY_RETRY_MS`): the default, but in tests */
      keyRetryMs?: number;
      /** how long a check of the tables that failed waits before it is made again, at first (`CATALOG_RETRY_MS`): the
       *  default, but in tests */
      catalogRetryMs?: number;
      /** a test's hold in a key-refused table's catch-up, between its connection and its read of the key
       *  (`keyBackPassed`): what lets a test commit the key's return just before that read */
      onKeyBack?: () => Promise<void> } = {}) {
    this.onKeyBack = options.onKeyBack;
    this.lookupOptions = { minRowGroups: LOOKUP_MIN_ROW_GROUPS, tailShare: LOOKUP_TAIL_SHARE, ...options.lookup };
    this.compactOptions = { checkMs: COMPACT_CHECK_MS, firstCheckMs: COMPACT_FIRST_CHECK_MS, wasteShare: COMPACT_WASTE_SHARE, minWasteBlocks: COMPACT_MIN_WASTE_BLOCKS, ...options.compact };
    this.store = store; this.source = source; this.log = log; this.intervalMs = intervalMs; this.mode = mode;
    this.streamReportMs = options.streamReportMs ?? 60_000;
    this.keyRetryMs = options.keyRetryMs ?? KEY_RETRY_MS;
    this.catalogRetryMs = options.catalogRetryMs ?? CATALOG_RETRY_MS;
    this.catalogRetryNextMs = this.catalogRetryMs;
    this.copyChunkRows = options.copyChunkRows ?? COPY_CHUNK_ROWS;
    this.copyParallel = options.copyParallel ?? COPY_PARALLEL;
    if (!Number.isInteger(this.copyParallel) || this.copyParallel < 1 || this.copyParallel > COPY_PARALLEL_MAX) {
      throw new Error(`a first sync reads with 1 to ${COPY_PARALLEL_MAX} readers, not ${this.copyParallel} (Mason bug: report it; copyParallelOf reads MASON_COPY_PARALLEL)`);
    }
    this.copyChunkSeconds = options.copyChunkSeconds ?? COPY_CHUNK_SECONDS;
    if (!(this.copyChunkSeconds > 0)) throw new Error(`a first sync's chunk takes a positive number of seconds, not ${this.copyChunkSeconds} (Mason bug: report it; copyChunkSecondsOf reads MASON_COPY_CHUNK_SECONDS)`);
    this.rewriteRecheckMs = options.rewriteRecheckMs ?? REWRITE_RECHECK_MS;
    this.onChunk = options.onChunk;
    this.onEvent = options.onEvent ?? (() => undefined);
    this.onColumnsChanged = options.onColumnsChanged;
    this.onHeldLook = options.onHeldLook;
    this.diskFree = options.diskFree ?? freeBytesAt;
    if (mode === "replication" && replication === null) throw new Error("replication mode needs its slot and publication (Mason bug: report it)");
    this.replication = replication;
    this.onReplication = options.onReplication;
    this.currentSchema = { database, tables: [] };
    this.writerLane = { conn: store.writer, inFlight: false };
    this.numbers = new ReferenceNumbers({
      // never beside a write off the writer's turn: a catch-up's poll, a compaction (a whole read writes its side table)
      busy: (source) => (this.rebuildingNow?.source === source && this.rebuildingNow.kind !== "copy") || this.catchingUp?.source === source || this.spilling.has(source),
      recorded: (source) => this.states.get(source)?.phase === "copied" ? this.copiedColumns.get(source)?.map((c) => c.name) : undefined,
      log: (line) => this.log(line),
      errorText: (e) => this.errorText(e),
    });
    this.kept = new KeptJsonPaths(store, {
      onWriter: (f) => this.onWriter(f),
      // every copy served, by its own columns (a table removed serves until the pass drops it)
      served: () => new Map([...this.states.values()].filter((s) => s.phase === "copied" && this.copiedColumns.has(s.source))
        .map((s) => [s.source, this.copiedColumns.get(s.source)!.map((c) => ({ name: c.name, type: c.type }))])),
      recorded: () => this.recordedColumns(),
      rebuilding: (source) => this.rebuildingNow?.source === source,
      lowerCovered: async (source) => { if (this.lookupRows.has(source)) await lowerCovered(this.store.writer, source, targetOf(source)); },
      log: (line) => this.log(line),
    }, { enabled: options.json?.enabled ?? true, ...options.json });
    const generatedLane = (): Lane => {
      if (this.generatedLane === null) throw new Error("the generated tables' connection is not open (Mason bug: report it)");
      return this.generatedLane;
    };
    this.generated = new GeneratedTables(store, {
      onWriter: (f) => this.onWriter(f),
      connection: () => generatedLane().conn,
      settle: async () => {
        if (this.generatedSession === null) throw new Error("the generated tables' connection is not open (Mason bug: report it)");
        await this.generatedSession.settle(NO_ROLE_SESSION);
      },
      checkConnection: () => {
        if (this.generatedCheck === null) throw new Error("the generated tables' check connection is not open (Mason bug: report it)");
        return this.generatedCheck.conn;
      },
      settleCheck: async () => {
        if (this.generatedCheck === null) throw new Error("the generated tables' check connection is not open (Mason bug: report it)");
        await this.generatedCheck.setup.settle(NO_ROLE_SESSION);
      },
      enqueue: (name) => this.enqueue(name, { kind: "generated" }),
      interruptible: (f) => this.interruptible(generatedLane(), f),
      added: (name) => this.addedAs(name),
      syncedAt: (base) => this.synced.get(base)?.at ?? null,
      rebuildCatalog: () => this.rebuildSchema(),
      schema: () => this.currentSchema,
      retryDelayMs: copyRetryDelayMs,
      stopping: (e) => e instanceof Stopping,
      log: (line) => this.log(line),
      event: (e) => this.event(e),
    }, options.generated ?? {});
  }

  /**
   * A BASE IS THERE WHEN THE CATALOG HOLDS IT (issue 387), the generated tables' `added` (src/duck/generated.ts
   * `GeneratedHost.added`): `copied` only when the copy is recorded copied AND the catalog's schema (`currentSchema`, what
   * the listener's catalog is replaced from and every definition is planned over) holds the table; a table the sources
   * file adds that the catalog does not hold yet is `adding`, whatever its copy's phase. The copy records `copied` before
   * its rebuild of the catalog (which reads that record), and the rebuild waits behind any other: said `copied` from the
   * phase alone, a definition planned in between met 42P01 for a synced table and was refused, and a run could be planned
   * over a catalog without its base. The one place this is decided: the check and `ready` read it.
   */
  private addedAs(name: string): "copied" | "adding" | "view" | null {
    // ONE TABLE BY THE ENGINE'S RULE (src/lib/relation-key.ts, issue 996): a synced `public.gdup` holds `public.Gdup`'s
    // name too, since the synced data stores them as one table. A view of the database is no table there
    // (`expandViews`), and the catalog keeps `"Report"` and `report` apart, so a view holds its own spelling alone
    const key = relationKey(name);
    const t = this.tables.get(name) ?? [...this.tables.values()].find((x) => relationKey(x.source) === key);
    if (t !== undefined) return this.states.get(t.source)?.phase === "copied" && this.currentSchema.tables.some((x) => x.schema === t.schema && x.name === t.table) ? "copied" : "adding";
    // removed (`mason remove`) but not dropped yet: its table holds the name until the pass drops it, which lets a
    // generated table of the name go first (`generated.dropped`)
    if ([...this.states.keys()].some((s) => relationKey(s) === key)) return "adding";
    return this.views.some((v) => `${v.schema ?? "public"}.${v.name}` === name) ? "view" : null;
  }

  /** the rebuilds' connection: open from `open` until `stop` */
  private get rebuilder(): Lane {
    if (this.rebuilderLane === null) throw new Error("the sync's rebuild connection is not open (Mason bug: report it)");
    return this.rebuilderLane;
  }

  /** an event of the sync, to its record (src/duck/events.ts), which never throws into the sync; a sink that does is
   *  said, and the sync goes on (its state and its log line hold what happened) */
  private event(e: SyncEventInput): void {
    // a failure that caught no error (a gap the sync found itself) has its origin where it is said (issue 924)
    if (isFailure(e.kind) && e.cause === undefined && e.origin === undefined) e = { ...e, origin: originHere(this.event) };
    try { this.onEvent(e); }
    catch (x) { this.log(`the sync's event (${e.kind}${e.table ? ` ${e.table}` : ""}) could not be recorded: ${this.errorText(x)}`); }
  }

  /** A CAUGHT ERROR'S WORDS, AS THE SYNC REPEATS THEM (src/lib/secret-mask.ts `errorText`): every engine or driver
   *  error becomes text here, once, where it enters — a log line, an event, a table's `error`, an answer is built from
   *  it — a `password=` value masked, nothing else changed (no error the sync meets holds the password: it travels in
   *  the temporary secret alone, whose own error is never repeated). A decision never reads these words: it reads
   *  `messageOf`, the raw ones. tests/secret-mask.test.ts holds src/duck/sync.ts and stream.ts to both */
  private errorText(e: unknown, o: { stack?: boolean } = {}): string { return errorText(e, o); }

  /** a whole-sync failure (`wholeFailure`) is over: said once, as a `recovered` event of no table */
  private recovered(what: keyof Sync["wholeFailure"], words: string): void {
    const was = this.wholeFailure[what];
    if (was === null) return;
    this.wholeFailure[what] = null;
    this.event({ kind: "recovered", table: null, message: `${words} (it had failed: ${was.split("\n")[0]})` });
  }

  /** `f` on the writer's next turn: once every job queued before it has ended, so no other job's statement lands inside
   *  its transaction. A job never queues another and waits for it (it would wait for itself) */
  private onWriter<T>(f: () => Promise<T>): Promise<T> {
    const turn = this.writerTurn.then(f);
    // the next job waits for this one either way: its failure is its caller's
    this.writerTurn = turn.then(() => undefined, () => undefined);
    return turn;
  }

  async open(): Promise<void> {
    this.rebuilderLane = { conn: await this.store.instance.connect(), inFlight: false };
    await this.store.writer.run(`CREATE TABLE IF NOT EXISTS ${MASON_SCHEMA}.copy_state (source VARCHAR PRIMARY KEY, phase VARCHAR, "rows" BIGINT, bytes BIGINT, seconds DOUBLE, copied_at TIMESTAMPTZ, error VARCHAR, columns JSON)`);
    // the re-sort's count of rows written out of key order (in the earlier layout): gone with the key order
    for (const gone of ["written", "counted"]) await this.store.writer.run(`ALTER TABLE ${MASON_SCHEMA}.copy_state DROP COLUMN IF EXISTS ${gone}`);
    await this.store.writer.run(`CREATE TABLE IF NOT EXISTS ${MASON_SCHEMA}.poll_state (source VARCHAR PRIMARY KEY, snapshot VARCHAR, polled_at TIMESTAMPTZ, sync VARCHAR)`);
    // the sync each table was last polled or copied under (src/lib/table-sync.ts syncText): a change is caught up by one poll
    await this.store.writer.run(`ALTER TABLE ${MASON_SCHEMA}.poll_state ADD COLUMN IF NOT EXISTS sync VARCHAR`);
    // replication mode's record: per slot, the end of the last commit applied, in the same transaction as its rows
    await this.store.writer.run(`CREATE TABLE IF NOT EXISTS ${MASON_SCHEMA}.stream_state (slot VARCHAR PRIMARY KEY, lsn VARCHAR, applied_at TIMESTAMPTZ)`);
    // the tables copied (or under a new slot) and not yet caught up by their one poll (`behind`), written
    // with the swap and removed with the catch-up: a run that stops between catches them up at its next start
    await this.store.writer.run(`CREATE TABLE IF NOT EXISTS ${MASON_SCHEMA}.catch_up (source VARCHAR PRIMARY KEY, why VARCHAR, since TIMESTAMPTZ)`);
    // a copy in progress (`CopyProgress`): what it was begun with, and a row per chunk committed — each in that chunk's
    // transaction, so a copy that dies continues where it was. Removed with the swap. A chunk's row is APPENDED, never
    // an update of one row: several readers commit at once, and DuckDB lets transactions append to one table side by
    // side; the key refuses a chunk committed twice (a Mason bug) at its commit
    await this.store.writer.run(`CREATE TABLE IF NOT EXISTS ${MASON_SCHEMA}.copy_progress (source VARCHAR PRIMARY KEY, snapshot VARCHAR, columns VARCHAR, exact VARCHAR, ` +
      `pages BIGINT, updated_at TIMESTAMPTZ)`);
    await this.store.writer.run(`CREATE TABLE IF NOT EXISTS ${MASON_SCHEMA}.copy_chunks (source VARCHAR, first_page BIGINT, end_page BIGINT, "rows" BIGINT, filenode BIGINT, ` +
      `committed_at TIMESTAMPTZ, PRIMARY KEY (source, first_page))`);
    await this.oneReaderProgress();
    // WHAT THE RUN TOOK OF EACH TABLE'S COLUMNS, BY IDENTITY (issue 1073): a store made before has none, and its tables are
    // taken by name at this start, as they always were
    await this.store.writer.run(`CREATE TABLE IF NOT EXISTS ${MASON_SCHEMA}.column_identity (source VARCHAR PRIMARY KEY, oid BIGINT, columns JSON)`);
    for (const [source, oid, columns] of (await this.store.writer.runAndReadAll(`SELECT source, oid, columns::VARCHAR FROM ${MASON_SCHEMA}.column_identity`)).getRowsJS() as Array<[string, bigint, string]>) {
      const r = recordOf(oid, columns);
      if (r === null) this.log(`${source}: its record of which column is which could not be read (Mason bug: report it), so its columns are taken by name at this start`);
      else this.columnRecords.set(source, r);
    }
    // AND WHAT NO ENTRY HOLDS AS ITS OWN (issue 1080): a relation two tables' or schemas' names moved between entries
    await this.store.writer.run(`CREATE TABLE IF NOT EXISTS ${MASON_SCHEMA}.column_identity_former (oid BIGINT PRIMARY KEY, columns JSON, came_from VARCHAR, held_by VARCHAR)`);
    for (const [oid, columns, from, heldBy] of (await this.store.writer.runAndReadAll(`SELECT oid, columns::VARCHAR, came_from, held_by FROM ${MASON_SCHEMA}.column_identity_former`)).getRowsJS() as Array<[bigint, string, string, string | null]>) {
      const r = recordOf(oid, columns);
      // fail closed: a record that cannot be read holds nothing back, so it is said, and every table it named is placed by its own record
      if (r === null) this.log(`a record of which column is which, of a table renamed on the database (oid ${String(oid)}), could not be read (Mason bug: report it)`);
      else this.formerRecords.set(r.oid, { columns: r.columns, from, heldBy });
    }
    for (const [source, why] of (await this.store.writer.runAndReadAll(`SELECT source, why FROM ${MASON_SCHEMA}.catch_up`)).getRowsJS() as [string, string][]) this.behind.set(source, { why });
    if (this.replication !== null) {
      const r = (await this.store.writer.runAndReadAll(`SELECT lsn FROM ${MASON_SCHEMA}.stream_state WHERE slot = $1`, [this.replication.slot])).getRowsJS();
      this.slotKnown = r.length > 0;
      this.appliedLsn = r.length > 0 ? parseLsn(String(r[0]![0])) : 0n;
    }
    for (const [source, snapshot, sync] of (await this.store.writer.runAndReadAll(`SELECT source, snapshot, sync FROM ${MASON_SCHEMA}.poll_state`)).getRowsJS() as [string, string, string | null][]) {
      this.snapshots.set(source, snapshot);
      this.recordedSync.set(source, sync);
    }
    await this.readPolledAt();
    await this.scrubLedger();
    const r = await this.store.writer.runAndReadAll(`SELECT source, phase, "rows", bytes, seconds, epoch_ms(copied_at), error, columns::VARCHAR FROM ${MASON_SCHEMA}.copy_state`);
    for (const row of r.getRowsJS()) {
      const [source, phase, rows, bytes, seconds, copiedMs, error, columns] = row as [string, CopyPhase, bigint | null, bigint | null, number | null, number | bigint | null, string | null, string | null];
      // an instant as a run writes it (ISO, UTC), never DuckDB's text of it in the connection's zone
      const copiedAt = copiedMs === null ? null : new Date(Number(copiedMs)).toISOString();
      if (columns !== null) { const c = JSON.parse(columns) as SourceColumnInfo[]; this.copiedAs.set(source, columnsKey(c)); this.copiedColumns.set(source, c); }
      this.states.set(source, { source, phase: phase === "copying" ? "waiting" : phase, rows: rows === null ? null : Number(rows), bytes: bytes === null ? null : Number(bytes), seconds, copiedAt, error });
    }
    // a table the ledger says is synced with no table under it is synced again, whole (issue 1071), before anything serves
    // it: the stored JSON paths' views, the catalog, the polls
    await this.forgetMissing();
    await this.readSynced();
    await this.findRetired();
    this.removeStageLeftovers();
    // EACH TABLE'S LAST COMPACTION (`compact`), written in its swap's transaction; and what a compaction a crash cut short
    // left beside its table, dropped before anything reads it (a streamed one's held changes are caught up by one poll:
    // its catch-up row, read above)
    await this.store.writer.run(`CREATE TABLE IF NOT EXISTS ${MASON_SCHEMA}.compactions (source VARCHAR PRIMARY KEY, compacted_at TIMESTAMPTZ, seconds DOUBLE, ` +
      `stored_before BIGINT, "rows" BIGINT, row_groups_before BIGINT, row_groups_after BIGINT, bytes_before BIGINT, bytes_after BIGINT)`);
    for (const [source, ms, seconds] of (await this.store.writer.runAndReadAll(`SELECT source, epoch_ms(compacted_at), seconds FROM ${MASON_SCHEMA}.compactions`)).getRowsJS() as Array<[string, number | bigint, number]>) {
      this.compactions.set(source, { deadShare: null, wasteShare: null, checkedAt: null, at: new Date(Number(ms)).toISOString(), seconds, error: null, retryAt: null, waiting: null });
    }
    // what a stream spilled of a table whose compaction a stop or a crash cut short: its mark (`_mason.catch_up`) catches
    // the table up by one poll, which reads it all again
    await this.store.writer.run(`CREATE TABLE IF NOT EXISTS ${SPILL_TABLE} (source VARCHAR, seq BIGINT, "key" VARCHAR, change VARCHAR)`);
    await this.store.writer.run(`DELETE FROM ${SPILL_TABLE}`);
    for (const left of await dropLeftovers(this.store.writer)) this.log(`dropped ${left}: what a compaction cut short (by a stop or a crash) left; its table serves as it was, and is compacted again when it is due`);
    // THE LOOKUPS BY KEY (src/duck/key-lookup.ts): their ledger, a build a stop cut short dropped, the side tables built
    await this.openLookups();
    this.compactReader = await this.store.instance.connect();
    // the stored JSON paths, before the catalog serves anything: each served copy's view, what the file holds
    await this.kept.open();
    // the run's connection is a session's, set up by the one set-up (src/duck/store.ts `SessionSetup`): a plan's SQL reads it
    const conn = await this.store.instance.connect();
    this.generatedSession = await SessionSetup.open(conn, GENERATED_SESSION);
    this.generatedLane = { conn, inFlight: false };
    const checkConn = await this.store.instance.connect();
    this.generatedCheck = { conn: checkConn, setup: await SessionSetup.open(checkConn, GENERATED_SESSION) };
    await this.generated.open();
    this.catalog = await this.store.instance.connect();
    await this.rebuildSchema();
    this.timeCompactionCheck(this.compactOptions.firstCheckMs);
  }

  // ------------------------------------------------------------------------------------------------- the compaction

  /** the next read of the synced tables' space, `ms` from now (`checkCompaction`); never while stopped */
  private timeCompactionCheck(ms: number): void {
    if (this.stopped || this.mode === "recopy") return;
    this.compactTimer?.cancel();
    this.compactTimer = timerAt(Date.now() + ms, () => {
      this.compactTimer = null;
      this.checkingCompaction = this.checkCompaction().catch((e: unknown) => {
        this.log(`the synced tables' space could not be read (read again in ${Math.round(this.compactOptions.checkMs / 60_000)} min): ${this.errorText(e)}`);
      }).finally(() => { this.checkingCompaction = null; this.timeCompactionCheck(this.compactOptions.checkMs); });
    }, { unref: true });
  }

  /** the table's space as a reader is told it (`CopyState.compaction`): its last read and compaction, its failure */
  private compactionOf(source: string): Compaction {
    return this.compactions.get(source) ?? { deadShare: null, wasteShare: null, checkedAt: null, at: null, seconds: null, error: null, retryAt: null, waiting: null };
  }

  /** whether a table may be compacted now: synced and current (neither to be read again nor behind), not queued or
   *  rebuilt, its last failed compaction's back-off over */
  private compactable(t: AddedTable): boolean {
    const st = this.states.get(t.source);
    return this.mode !== "recopy" && st?.phase === "copied" && st.rows !== null && !this.needsCopy(t) && !this.behind.has(t.source) &&
      // a side table's build queued gives way: the compaction gives the table new row ids, and it is built over them after
      (this.queued.get(t.source)?.kind ?? "lookup") === "lookup" && this.rebuildingNow?.source !== t.source && (this.compactRetries.get(t.source)?.at ?? 0) <= Date.now();
  }

  /** why a table due cannot be compacted now, or null: a column named `rowid` (the rewrite reads the engine's row ids
   *  in pieces, which such a column hides), or too little disk for the rewrite (`diskShortFor`) */
  private compactBlocker(t: AddedTable, shape: TableShape, w: Waste): string | null {
    if (this.asCopied(t).columns.some((c) => c.name.toLowerCase() === "rowid")) {
      return "it has a column named rowid, which hides the row numbers its compaction reads in pieces, so it is never compacted";
    }
    return this.diskShortFor(w.bytes - w.wasteBytes, shape.blocks * shape.blockSize, 1);
  }

  /**
   * THE DISK A COMPACTION NEEDS, against what is free where the synced data is (the copy's `diskFree`), or null when it
   * fits: the rows it still has to write (`share` of the live bytes) plus a margin, a quarter of the table's blocks and
   * at least `COMPACT_DISK_MARGIN_BYTES` (the old table's blocks are freed only by the checkpoint after its swap, which
   * also writes what the pieces left in the log). Measured (issue 851's review): on a 200 MB volume holding a 120 MiB
   * table, a rewrite with no such check filled the disk at a commit's checkpoint, and the synced data was invalidated
   * until the run started again. Read before a compaction is queued, and before each of its pieces.
   */
  private diskShortFor(liveBytes: number, tableBytes: number, share: number): string | null {
    const need = Math.ceil(Math.max(0, liveBytes) * share + Math.max(COMPACT_DISK_MARGIN_BYTES, tableBytes / 4));
    let free: number;
    try { free = this.diskFree(path.dirname(this.store.file)); }
    // fail closed: a disk that cannot be read is no room to write in
    catch (e) { return `the free disk where the synced data is could not be read (${this.errorText(e)}), so it is not compacted until it can be`; }
    return free >= need ? null : `it needs ${humanBytes(need)} free on disk to be compacted, and ${humanBytes(free)} is free where the synced data is`;
  }

  /**
   * THE SYNCED TABLES' SPACE, READ (src/duck/compact.ts `readShape`, `wasteOf`): every `COMPACT_CHECK_MS` (and
   * `COMPACT_FIRST_CHECK_MS` after the open), on a connection of its own — the engine's catalog, metadata only — each
   * table's dead share and what a compaction would give back kept for mason status, and a table due queued for its
   * compaction (`compact`), behind any first sync — unless something stops it (`compactBlocker`: the disk, a column
   * named rowid), which is kept as its `waiting` and said, never tried. One table's read that fails is said and the
   * others read on.
   */
  async checkCompaction(): Promise<void> {
    const c = this.compactReader;
    if (c === null || this.stopped || this.mode === "recopy") return;
    for (const t of this.tables.values()) {
      if (this.stopped) return;
      const st = this.states.get(t.source);
      if (st?.phase !== "copied" || st.rows === null || this.needsCopy(t)) continue;
      let shape: TableShape | null;
      try { shape = await readShape(c, t.schema, t.table, st.rows); }
      catch (e) { this.log(`${t.source}: its space could not be read (read again at the next check): ${this.errorText(e)}`); continue; }
      if (shape === null) continue;
      const w = wasteOf(shape, { share: this.compactOptions.wasteShare, minBlocks: this.compactOptions.minWasteBlocks });
      const waiting = w.due ? this.compactBlocker(t, shape, w) : null;
      if (waiting !== null && waiting !== this.compactionOf(t.source).waiting) this.log(`${t.source}: its compaction waits: ${waiting}`);
      this.compactions.set(t.source, { ...this.compactionOf(t.source), deadShare: w.deadShare, wasteShare: w.bytes > 0 ? w.wasteBytes / w.bytes : 0, checkedAt: new Date().toISOString(), waiting });
      // (never while a switch of the publication waits: the switch waits for every rebuild of a replicated table)
      if (w.due && waiting === null && this.compactable(t) && this.switchTo === undefined) { this.enqueue(t.source, { kind: "compact" }); continue; }
      // ITS LOOKUP BY KEY (not beside a compaction: its swap queues the build, `lookupAfterSwap`): a side table whose tail
      // passed its share built again, sorted; a table without one measured again once `LOOKUP_REMEASURE_MS` has passed
      // (its key's spread drifts under an update load)
      try { if (await this.lookupDue(c, t, st.rows)) this.enqueue(t.source, { kind: "lookup" }); }
      catch (e) { this.log(`${t.source}: its side table for lookups by key could not be read (read again at the next check): ${this.errorText(e)}`); }
    }
  }

  /**
   * A SYNCED TABLE COMPACTED (issue 851; src/duck/compact.ts, docs/DESIGN.md "Compaction"), a rebuild of the queue —
   * one at a time, never beside a first sync — that reads the synced data alone, never the source:
   *  1. on the writer's turn, the table is FROZEN: marked as rebuilt, so no poll starts on it (`pollable`; a `mason sync`
   *     is refused by name) and no stored JSON path is filled; a streamed table's changes are SPILLED (`spilling`): each
   *     batch writes them, in the batch's own transaction, as rows of `_mason.compact_held` instead of into the table
   *     — never kept in memory, whatever the stream's rate — and the table is marked in `_mason.catch_up`
   *     (`COMPACT_CUT_SHORT`), so a run that stops or dies before they are applied catches it up by one poll;
   *  2. on the rebuilds' connection, its rows into its side table in pieces held to the memory limit and, before each,
   *     to the disk (`rewrite`, `diskShortFor`): ordinary statements, whose failure — out of memory, no room — is that
   *     table's alone and never fatal;
   *  3. on the writer's turn, the SWAP in one transaction (the copy's own guarantee: a session reads the old table or the
   *     new one, never none and never half of one), the compaction recorded with it; then what was spilled applied in
   *     pieces (`replaySpill`) and the mark removed.
   * A failure drops the side table, applies what was spilled to the table as it was, and is tried again after a back-off
   * (`copyRetryDelayMs`), said in the log, as an event and on its mason status line; never the table's error.
   */
  private async compact(t: AddedTable): Promise<void> {
    const source = t.source, replicated = this.replicated(t);
    const frozen = await this.onWriter(async () => {
      // decided on the turn: the table may have been removed, changed or marked behind since it was queued
      if (this.stopped || !this.tables.has(source) || !this.compactable(t)) return false;
      this.rebuildingNow = { source, kind: "compact", since: Date.now() };
      if (replicated) {
        await this.store.writer.run(`INSERT OR REPLACE INTO ${MASON_SCHEMA}.catch_up VALUES (${literal(source)}, ${literal(COMPACT_CUT_SHORT)}, now())`);
        // a spill a failure left behind is no change of this table's: the mark it stood under was caught up since
        await this.store.writer.run(`DELETE FROM ${SPILL_TABLE} WHERE source = $1`, [source]);
        // current as of now, and no later until what is kept aside from here is applied (issue 904)
        this.heldFrom.set(source, { syncedAt: this.streamedSyncedAt(source, this.joinedNow.has(source)), held: 0 });
        this.spilling.add(source);
      }
      this.refreshStreamed();
      return true;
    });
    if (!frozen) return;
    const started = Date.now();
    const lane = this.rebuilder, c = lane.conn;
    let swapped = false;
    try {
      const before = await readShape(c, t.schema, t.table, this.states.get(source)?.rows ?? null);
      if (before === null) throw new Error(`its synced table is not there (Mason bug: report it, with mason logs)`);
      const plan = wasteOf(before), bytes = before.blocks * before.blockSize;
      const n = pieceRows(this.store.memoryLimitBytes, before);
      const done = await rewrite(c, t.schema, t.table, n, { run: async (sql) => { await this.interruptible(lane, () => c.run(sql)); }, said: (line) => this.log(`${source}: ${line}`),
        room: (left) => this.diskShortFor(plan.bytes - plan.wasteBytes, bytes, left),
        ...(this.compactOptions.beforePiece ? { beforePiece: () => this.compactOptions.beforePiece!(source) } : {}) });
      const at = new Date().toISOString(), seconds = (Date.now() - started) / 1000;
      await this.onWriter(async () => {
        const w = this.store.writer;
        await w.run("BEGIN TRANSACTION");
        try {
          for (const sql of swapSql(t.schema, t.table)) await w.run(sql);
          // its row ids are new: its side table covers nothing until it is built again (src/duck/key-lookup.ts)
          await coverNothing(w, source);
          await w.run(`INSERT OR REPLACE INTO ${MASON_SCHEMA}.compactions (source, compacted_at, seconds, stored_before, "rows", row_groups_before, bytes_before) VALUES ($1, $2::TIMESTAMPTZ, $3, $4, $5, $6, $7)`,
            [source, at, seconds, before.stored, done.rows, before.rowGroups, bytes]);
          await w.run("COMMIT");
        } catch (e) { await w.run("ROLLBACK"); throw e; }
        swapped = true;
        this.lookupBuilt.delete(source);
      });
      await this.replaySpill(t);
      this.compactRetries.delete(source);
      this.compactions.set(source, { ...this.compactionOf(source), deadShare: 0, wasteShare: null, checkedAt: null, at, seconds, error: null, retryAt: null, waiting: null });
      this.log(`compacted ${source} in ${seconds.toFixed(2)} s: ${done.rows.toLocaleString("en-US")} row(s) rewritten from ${before.stored.toLocaleString("en-US")} stored ` +
        `(${Math.round(plan.deadShare * 100)}% deleted) in ${before.rowGroups} row group(s), about ${humanBytes(plan.wasteBytes)} of ${humanBytes(plan.bytes)} given back; its reads went on meanwhile`);
    } catch (e) {
      // the side table goes, and the table as it was serves on: what was spilled is applied to it — but at a stop, which
      // must not wait for it, the mark stands and the next start catches the table up by one poll
      if (!swapped) {
        try { await c.run(`DROP TABLE IF EXISTS ${sideOf(t.schema, t.table)}`); }
        catch (f) { this.log(`${source}: what its compaction left could not be dropped (dropped at the next start): ${this.errorText(f)}`); }
        if (!(e instanceof Stopping)) {
          try { await this.replaySpill(t); }
          catch (f) { this.log(`${source}: the changes the stream spilled during its compaction could not be applied (it is caught up by one poll): ${this.errorText(f)}`); }
        }
      }
      // STILL KEPT ASIDE (a stop, or a replay that failed before it ended): they are not in the table, so it is not
      // current — behind, as its mark in `_mason.catch_up` says, until one poll catches it up (issue 904)
      if (this.spilling.has(source)) {
        this.behind.set(source, { why: COMPACT_CUT_SHORT });
        this.refreshStreamed();
      }
      if (e instanceof Stopping) {
        this.log(`compaction of ${source} stopped: Mason is stopping (rolled back; its synced table serves as it was${replicated ? ", and is caught up by one poll at the next start" : ""})`);
        return;
      }
      const failures = (this.compactRetries.get(source)?.failures ?? 0) + 1;
      const retryAt = Date.now() + copyRetryDelayMs(failures, Date.now() - started);
      this.compactRetries.set(source, { failures, at: retryAt });
      const why = e instanceof CompactTooLarge ? `${e.message} in ${humanBytes(this.store.memoryLimitBytes)} of memory (MASON_DUCKDB_MEMORY)` : e instanceof CompactNoRoom ? e.message : this.errorText(e);
      const m = `its compaction failed, and is tried again after ${clock(retryAt)} UTC (failure ${failures} in a row; its synced table serves as it was, and is kept current): ${why}`;
      this.log(`${source}: ${m}`);
      this.event({ kind: "compact_failed", table: source, message: m, cause: e });
      this.compactions.set(source, { ...this.compactionOf(source), error: m, retryAt: new Date(retryAt).toISOString() });
    } finally {
      await this.onWriter(async () => {
        if (this.rebuildingNow?.source === source) this.rebuildingNow = null;
        this.spilling.delete(source);
        this.heldFrom.delete(source);
        this.refreshStreamed();
      });
      // its replayed changes' rows numbered (src/duck/reference-keys.ts)
      this.numbers.forget(source);
      this.numbersSoon();
    }
  }

  // ------------------------------------------------------------------------------------------- the lookups by key

  /** the ledger of the lookups by key, at the open (src/duck/key-lookup.ts `openLookups`): the tables with a row in it,
   *  and those whose side table is built and what their last build and measure said */
  private async openLookups(): Promise<void> {
    const w = this.store.writer;
    for (const [source, column] of await openLookups(w)) this.lookupBuilt.set(source, column);
    const rows = (await w.runAndReadAll(`SELECT source, epoch_ms(built_at), build_seconds, entries, spread, row_groups FROM ${MASON_SCHEMA}.key_lookups`)).getRowsJS() as
      Array<[string, number | bigint | null, number | null, bigint | null, number | null, bigint | null]>;
    for (const [source, builtMs, seconds, entries, spread, rowGroups] of rows) {
      this.lookupRows.add(source);
      const at = builtMs === null ? null : new Date(Number(builtMs)).toISOString();
      this.lookupViews.set(source, { column: null, perKey: spread, rowGroups: rowGroups === null ? null : Number(rowGroups), measuredAt: at, builtAt: at, seconds, entries: entries === null ? null : Number(entries) });
    }
  }

  /** whether a table may have a side table for its lookups by key: synced and not to be read again whole, its key one
   *  column, no column of its named rowid (which hides the row ids the side table holds), and not in recopy mode */
  private lookupable(t: AddedTable): boolean {
    const st = this.states.get(t.source);
    return this.mode !== "recopy" && st?.phase === "copied" && !this.needsCopy(t) && t.key.length === 1 &&
      !this.asCopied(t).columns.some((c) => c.name.toLowerCase() === "rowid") && (this.lookupRetries.get(t.source)?.at ?? 0) <= Date.now();
  }

  /** after a table's whole read or compaction is swapped in (new row ids): its side table built again over them, or a
   *  table never measured measured (`buildLookup` decides) */
  private lookupAfterSwap(source: string): void {
    const t = this.tables.get(source);
    if (t === undefined || this.lookupBuilt.has(source) || !this.lookupable(t)) return;
    if (this.lookupRows.has(source) || !this.lookupViews.has(source)) this.enqueue(source, { kind: "lookup" });
  }

  /** whether a table's lookup by key is due a build (`checkCompaction`, on its connection): its side table's tail past
   *  its share (`lookupTail`), or a table without one not measured since `LOOKUP_REMEASURE_MS` */
  private async lookupDue(c: DuckConnection, t: AddedTable, rows: number): Promise<boolean> {
    if (!this.lookupable(t) || this.queued.has(t.source) || this.rebuildingNow?.source === t.source) return false;
    if (this.lookupBuilt.has(t.source)) return (await lookupTail(c, t.source, targetOf(t.source), rows, this.lookupOptions.tailShare))?.due ?? true;
    if (this.lookupRows.has(t.source)) return true;
    const measured = this.lookupViews.get(t.source)?.measuredAt ?? null;
    return measured === null || Date.parse(measured) + LOOKUP_REMEASURE_MS <= Date.now();
  }

  /**
   * A TABLE'S SIDE TABLE FOR ITS LOOKUPS BY KEY (src/duck/key-lookup.ts), a rebuild of the queue that reads the table
   * and changes none of its rows, so it is kept current all along. Its key's spread is measured first (`keySpread`);
   * a table without a side table whose key a lookup finds in few row groups is left as it is, the measure said on its
   * line. Else built: begun on the writer's turn (its snapshot), filled on the rebuilds' connection, swapped in on the
   * writer's turn. A failure is the build's alone (the table serves as it was), said, and tried again after a back-off.
   */
  private async buildLookup(source: string): Promise<void> {
    const t = this.tables.get(source);
    if (t === undefined || this.stopped || !this.lookupable(t)) return;
    const lane = this.rebuilder, c = lane.conn, w = this.store.writer;
    const target = targetOf(source), column = t.key[0]!;
    const started = Date.now();
    let open = false;
    try {
      const type = (await c.runAndReadAll(`SELECT data_type FROM duckdb_columns() WHERE database_name = current_database() AND schema_name = $1 AND table_name = $2 AND column_name = $3`,
        [t.schema, t.table, column])).getRowsJS()[0]?.[0] as string | undefined;
      // a key no side table is built for (its type changed since one was): what it had dropped, so no check queues it again
      if (type === undefined || !lookupKeyType(type)) {
        if (this.lookupRows.has(source)) await this.onWriter(async () => {
          await dropLookup(w, source);
          this.lookupRows.delete(source);
          this.lookupBuilt.delete(source);
          this.lookupViews.delete(source);
          this.log(`${source}: its side table for lookups by ${column} dropped: its key's type ${type ?? "(none)"} has none (its lookups read the table itself)`);
        });
        return;
      }
      const spread = await keySpread(c, t.schema, t.table, column, type);
      const view = this.lookupViews.get(source);
      this.lookupViews.set(source, { column: null, builtAt: null, seconds: null, entries: null, ...view, perKey: spread?.perKey ?? null, rowGroups: spread?.rowGroups ?? null, measuredAt: new Date().toISOString() });
      // a table that never had one is given one only when its key is scattered; one that has one keeps it
      if (!this.lookupRows.has(source) && !spreadWanted(spread, this.lookupOptions.minRowGroups)) return;
      const begun = await this.onWriter(async () => {
        if (this.stopped || !this.tables.has(source) || !this.lookupable(t) || this.rebuildingNow?.source === source) return false;
        this.lookupRows.add(source);
        open = true;
        await beginBuild(w, c, source, target, column);
        return true;
      });
      if (!begun) { open = false; return; }
      const entries = await fillBuilt(c, source, target, column, async (sql) => { await this.interruptible(lane, () => c.run(sql)); });
      open = false;
      const seconds = (Date.now() - started) / 1000;
      const covered = await this.onWriter(async () => {
        const v = await swapBuilt(w, source, { seconds, entries, spread });
        if (v !== null) this.lookupBuilt.set(source, column);
        return v;
      });
      if (covered === null) return;
      this.lookupRetries.delete(source);
      this.lookupViews.set(source, { column, perKey: spread?.perKey ?? null, rowGroups: spread?.rowGroups ?? null, measuredAt: this.lookupViews.get(source)?.measuredAt ?? null,
        builtAt: new Date().toISOString(), seconds, entries });
      this.log(`${source}: its side table for lookups by ${column} built in ${seconds.toFixed(2)} s, ${entries.toLocaleString("en-US")} key(s)` +
        (spread === null ? "" : ` (a key's value lies in ${spread.perKey.toFixed(1)} of its ${spread.rowGroups} row groups)`) + `: a lookup by ${column} reads it from here`);
    } catch (e) {
      try { await abandonBuild(c, source, open); }
      catch (f) { this.log(`${source}: what its side table's build left could not be dropped (dropped at the next start): ${this.errorText(f)}`); }
      if (e instanceof Stopping) return;
      const failures = (this.lookupRetries.get(source)?.failures ?? 0) + 1;
      const retryAt = Date.now() + copyRetryDelayMs(failures, Date.now() - started);
      this.lookupRetries.set(source, { failures, at: retryAt });
      const m = `its side table for lookups by key could not be built, and is tried again after ${clock(retryAt)} UTC (its lookups read the table itself meanwhile): ${this.errorText(e)}`;
      this.log(`${source}: ${m}`);
    }
  }

  /** A batch's changes of a table being compacted, as rows of `SPILL_TABLE` in the batch's transaction: a TRUNCATE
   *  first (no key), then each key's net change (src/duck/compact.ts `spilled`), in the order the replay reads them. */
  private async spill(name: string, changes: TableChanges): Promise<void> {
    const rows: string[] = [];
    if (changes.truncated) rows.push(`(${literal(name)}, ${++this.spillSeq}, NULL, '{}')`);
    for (const { key, change } of changes.keys.values()) rows.push(`(${literal(name)}, ${++this.spillSeq}, ${literal(JSON.stringify(key))}, ${literal(spilled(change))})`);
    for (let i = 0; i < rows.length; i += 500) await this.store.writer.run(`INSERT INTO ${SPILL_TABLE} VALUES ${rows.slice(i, i + 500).join(", ")}`);
  }

  /**
   * WHAT THE STREAM SPILLED OF A TABLE WHILE IT WAS COMPACTED, APPLIED (`compact`): read back from `_mason.compact_held`
   * in commit order, `SPILL_PIECE` rows at a time, each piece folded as a batch folds (`fold`) and written as a catch-up
   * writes what it held (`applyChanges` "held"), its rows deleted from the spill in that piece's own transaction — each
   * piece on a writer's turn of its own, so the other tables' batches go on between, and those of this table keep
   * spilling behind it until the piece that finds nothing left, which ends the spilling and removes the mark on that
   * same turn. Its memory is a piece's, whatever was spilled. Changes that cannot be applied leave the mark, and the
   * table is caught up by one poll (`behind`), or read again whole when a numeric outgrew it.
   */
  private async replaySpill(t: AddedTable): Promise<void> {
    const source = t.source;
    for (;;) {
      const more = await this.onWriter(async (): Promise<boolean> => {
        const w = this.store.writer;
        const rows = (await w.runAndReadAll(`SELECT seq, "key", change FROM ${SPILL_TABLE} WHERE source = $1 ORDER BY seq LIMIT ${SPILL_PIECE}`, [source])).getRowsJS() as Array<[bigint, string | null, string]>;
        if (rows.length === 0) {
          this.spilling.delete(source);
          this.heldFrom.delete(source);
          await w.run(`DELETE FROM ${MASON_SCHEMA}.catch_up WHERE source = ${literal(source)} AND why = ${literal(COMPACT_CUT_SHORT)}`);
          this.refreshStreamed();
          // EVERYTHING KEPT ASIDE IS IN THE TABLE NOW, and every batch from here is written into it: it is current as of
          // the stream's last position, which it was not marked at while its changes waited (issue 904)
          const was = this.synced.get(source);
          if (this.joinedNow.has(source) && this.lastPositionAt !== null && (was === undefined || this.lastPositionAt > was.at)) {
            this.synced.set(source, { at: this.lastPositionAt, seconds: null, by: "stream" });
          }
          return false;
        }
        const piece = noChanges(this.streamed.get(source)?.stay ?? null);
        for (const [, key, change] of rows) {
          if (key === null) { piece.truncated = true; piece.keys.clear(); piece.counts.truncates++; continue; }
          const ch = unspilled(change);
          fold(piece, JSON.parse(key) as Array<string | null>, ch);
          if (ch.kind === "delete") piece.counts.deletes++; else piece.counts.updates++;
        }
        const last = rows[rows.length - 1]![0];
        try {
          await this.applyChanges(new Map([[source, piece]]), "held", { inTransaction: async () => { await w.run(`DELETE FROM ${SPILL_TABLE} WHERE source = $1 AND seq <= $2`, [source, last]); } });
        } catch (e) {
          // not applied: the mark stands and the spill goes (the one poll that catches the table up reads what it held)
          this.spilling.delete(source);
          this.heldFrom.delete(source);
          await w.run(`DELETE FROM ${SPILL_TABLE} WHERE source = $1`, [source]);
          if (widerIn(e, source)) this.snapshots.delete(source);
          else this.behind.set(source, { why: COMPACT_CUT_SHORT });
          this.refreshStreamed();
          this.log(`${source}: the changes the stream spilled during its compaction could not be applied: it is ${widerIn(e, source) ? "read again whole, wider" : "caught up by one poll"} (${this.errorText(e)})`);
          return false;
        }
        return true;
      });
      if (!more) return;
    }
  }

  /**
   * THE LEDGER SCRUBBED OF A PASSWORD AN EARLIER MASON WROTE (issue 599): before the engine was given the credentials
   * as a secret, a failed connection's error held `password='…'`, and every table's error (`copy_state.error`) and every
   * event (`sync_events.message`) written then kept it, shown by mason status and the web page for as long as they stand.
   * At every open, those two free-text fields alone are read where they hold a `password=` keyword, its value masked
   * (`maskPasswordKeyword`: the exact leaked form, never a substring of the password now, which a table's name may hold)
   * and written back by bound parameters where that changed them, said in the log with the way out: rotate the password.
   */
  private async scrubLedger(): Promise<void> {
    const w = this.store.writer;
    const KEYWORD = "%password%=%";
    let scrubbed = 0;
    const errors = (await w.runAndReadAll(`SELECT source, error FROM ${MASON_SCHEMA}.copy_state WHERE error ILIKE $1`, [KEYWORD])).getRowsJS() as [string, string][];
    for (const [source, error] of errors) {
      const masked = maskPasswordKeyword(error);
      if (masked === error) continue;
      await w.run(`UPDATE ${MASON_SCHEMA}.copy_state SET error = $1 WHERE source = $2`, [masked, source]);
      scrubbed++;
    }
    // the events' table is SyncEvents' (src/duck/events.ts), opened before the sync by the run; a test's store may have none
    const events = (await w.runAndReadAll(`SELECT count(*) FROM duckdb_tables() WHERE schema_name = $1 AND table_name = 'sync_events'`, [MASON_SCHEMA])).getRowsJS();
    if (Number(events[0]![0]) > 0) {
      const rows = (await w.runAndReadAll(`SELECT DISTINCT message FROM ${MASON_SCHEMA}.sync_events WHERE message ILIKE $1`, [KEYWORD])).getRowsJS() as [string][];
      for (const [message] of rows) {
        const masked = maskPasswordKeyword(message);
        if (masked === message) continue;
        const changed = await w.run(`UPDATE ${MASON_SCHEMA}.sync_events SET message = $1 WHERE message = $2`, [masked, message]);
        scrubbed += changed.rowsChanged;
      }
    }
    if (scrubbed > 0) {
      this.log(`removed the database's password from ${scrubbed} error row(s) an earlier Mason wrote to its record of the sync (issue 599): ` +
        `it was shown by mason status, mason logs --events and the web page, and may stand in .mason/*.log files — change the database user's password (ALTER ROLE … PASSWORD), then delete those log files`);
    }
  }

  /**
   * A REMOVED TABLE'S SYNC, CUT SHORT NOW (issue 1034: a table removed during its first sync was read to its end, hours
   * for a large one, while every table queued behind it waited and the source scanned a table nobody wanted): its first
   * sync, a whole read again or its catch-up (the rebuild running, `rebuildingNow`), or the writer's poll of it (on
   * schedule or by hand, `writerPolling`). Its statements are interrupted as `stop` interrupts them, again every 50 ms
   * (DuckDB loses an interrupt that arrives before its statement starts), until it ends: the chunks in flight roll back,
   * no chunk commits after, and no swap follows. What it left is dropped once nothing writes it any more (`rebuild`'s
   * end, on the writer's turn), and the queue moves on. A compaction is not cut short: it reads no source, and the pass
   * after it drops the table.
   */
  private cutShort(source: string): void {
    const rebuilding = this.rebuildingNow?.source === source && this.rebuildingNow.kind !== "compact";
    if (!rebuilding && this.writerPolling !== source) return;
    this.cutting.add(source);
    this.log(`${source}: its sync is stopped now, as it is no longer added`);
    if (this.cutTimer === null) {
      this.cutEpisode = { what: "a removed table's read", failureSaid: false };
      this.cutTimer = setInterval(() => this.interruptCut(), 50);
    }
    this.interruptCut();
  }

  /** the statements of every sync being cut short (`cutting`) interrupted, each on its own connection; the timer ends
   *  with the last */
  private interruptCut(): void {
    if (this.cutting.size === 0) { if (this.cutTimer !== null) { clearInterval(this.cutTimer); this.cutTimer = null; } return; }
    const backends: SourceBackend[] = [];
    for (const source of this.cutting) {
      const lanes = this.rebuildingNow?.source === source ? [this.rebuilderLane, ...this.copyLanes] : this.writerPolling === source ? [this.writerLane] : [];
      for (const lane of lanes) {
        if (!lane?.inFlight) continue;
        lane.conn.interrupt();
        if (lane.backend) backends.push(lane.backend);
      }
    }
    this.cancelOnSource(backends, this.cutEpisode);
  }

  /** the reads of these backends cancelled on the source (`cancelBackends`), one round at a time, at most every 200 ms:
   *  a cancel that lands between two statements of the read is lost, as an interrupt is, so the caller asks again */
  private cancelOnSource(backends: readonly SourceBackend[], episode: CancelEpisode): boolean {
    if (backends.length === 0 || this.cancelling !== null || Date.now() - this.cancelledAt < 200) return false;
    this.cancelledAt = Date.now();
    this.cancelling = this.cancelBackends(backends, episode).finally(() => { this.cancelling = null; });
    return true;
  }

  /** the tables the project adds now (its sources file): a new one is copied at the next pass unless its copy is already
   *  here and current (said as its records say it, `addedText`), a removed one dropped. `confirmed`: the tables whose
   *  entry the person just wrote against the database's columns as they are now (`mason add` through the run), taken
   *  afresh by name (src/duck/column-identity.ts). `readOnly`: the project's files are deployed read-only, so the
   *  sources file is the owner's committed word, which confirms a column left out that did not move. `held`: the tables
   *  whose entry the run cannot take as it is (issue 1074, src/cli/sources.ts `rereadSources`), each as the run took it
   *  before, and why: held as a table held for its columns is (`placeColumns`), and looked at again (`lookAtHeld`).
   *  What it returns is the catalog rebuilt over them (never rejected: a failure is said in the log) */
  setTables(tables: readonly AddedTable[], o: { confirmed?: ReadonlyArray<{ table: string; shape: string | undefined }>; readOnly?: boolean; held?: ReadonlyMap<string, string> } = {}): Promise<void> {
    // (called at mason start and at mason add / remove only: the catalog's keys and constraints are the source's as of
    // then — docs/DESIGN.md "A count of distinct keys")
    const before = this.tables;
    this.tables = new Map(tables.map((t) => [t.source, t]));
    this.heldByEntry = new Set((o.held ?? new Map()).keys());
    for (const s of [...this.heldLookAt.keys()]) if (!this.heldByEntry.has(s)) this.heldLookAt.delete(s);
    this.placeColumns(tables, new Map((o.confirmed ?? []).map((c) => [c.table, c.shape])), o.readOnly === true, o.held ?? new Map());
    // the references the sources file names: their hidden keys made, dropped and numbered on the writer's turn
    this.numbers.set(tables);
    this.numbersSoon();
    // said as it happens: what is added, each table as its records say it is (`addedText`), and what is no longer
    // (dropped at the next pass)
    const added = tables.filter((t) => !before.has(t.source));
    const removed = [...before.keys()].filter((s) => !this.tables.has(s));
    if (added.length) this.log(addedText(added.map((t) => this.addedStatus(t))));
    // A TABLE WHOSE SYNC CHANGED — by mason add --sync now, or by hand since its last poll (the ledger's record) — keeps
    // its copy and is caught up by ONE poll now, whatever it changed to, then kept as it says: never copied again
    for (const t of tables) {
      const now = syncText(this.syncOf(t)), prev = before.get(t.source);
      const was = prev !== undefined ? syncText(this.syncOf(prev)) : this.recordedSync.get(t.source) ?? null;
      if (was === null || was === now) continue;
      this.due.delete(t.source);
      // recopy copies every table again whatever its sync, and a table whose columns changed too is copied again with
      // them, its new sync recorded at that copy's swap
      const copied = this.states.get(t.source)?.phase === "copied" && this.snapshots.has(t.source) && this.copiedAs.get(t.source) === columnsKey(t.columns);
      if (this.mode === "recopy" || !copied) continue;
      if (this.replicated(t)) {
        // INTO THE STREAM (poll or off → replication): caught up by ONE poll with the stream's changes of it held from
        // just before that poll (`catchUp`), as a slot new to the copy is — once the pass has the publication carry it
        // (`prepareReplication` runs before the pass queues the catch-up). Marked in `_mason.catch_up`, on the writer's
        // turn and so before the catch-up starts: the stream acknowledges what it holds, so a run that dies between
        // the catch-up's poll and the held changes' apply must catch it up again (its recorded sync is already the new)
        this.switched.delete(t.source);
        const why = `after its sync changed from ${was}`;
        if (!this.behind.has(t.source)) {
          const mark = { why };
          this.behind.set(t.source, mark);
          void this.onWriter(() => this.store.writer.run(`INSERT OR REPLACE INTO ${MASON_SCHEMA}.catch_up VALUES (${literal(t.source)}, ${literal(why)}, now())`)).catch((e: unknown) => {
            // its next start catches it up again only by this row: said, and the mark kept for this run's own catch-up
            this.log(`${t.source}: its catch-up could not be recorded (a stop before it ends catches it up again only if its sync changes): ${this.errorText(e)}`);
          });
        }
      } else {
        // OUT OF THE STREAM, or between off and poll: it leaves the stream at its next batch (`refreshStreamed`) and the
        // next pass polls it from its watermark, which every change since is at or past
        this.switched.add(t.source);
      }
      // said, and recorded as the sync's event (src/duck/events.ts): what a table's sync was is history the log alone loses
      const switched = `sync: ${was} → ${now}: its synced data is kept, and caught up by one poll now${this.replicated(t) ? ", then streamed" : ""}`;
      this.log(`${t.source}: ${switched}`);
      this.event({ kind: "sync_changed", table: t.source, message: switched });
    }
    // loud: the copy goes with the table's entry, and comes back only by reading the source again (the test server: a 53 GB
    // copy, 21 minutes of a production replica, dropped by a project file moved aside)
    if (removed.length) this.log(`removed ${removed.join(", ")}: no longer added, so ${removed.length === 1 ? "its synced data is" : "their synced data is"} DROPPED at the next pass — mason add syncs ${removed.length === 1 ? "it" : "them"} again from the source, whole`);
    // A REMOVED TABLE'S SYNC RUNNING NOW STOPS NOW (issue 1034), and one waiting in the queue never starts
    for (const s of removed) { this.removals.set(s, (this.removals.get(s) ?? 0) + 1); this.queued.delete(s); this.cutShort(s); }
    for (const t of tables) if (!this.states.has(t.source)) this.states.set(t.source, { source: t.source, phase: "waiting", rows: null, bytes: t.bytes, seconds: null, copiedAt: null, error: null });
    // a failed copy or catch-up whose table changed (its columns or key, or another table at its name: issue 1241, two
    // tables that swapped names have the same columns) is tried at once: the change may be its fix
    const shape = (t: AddedTable): string => JSON.stringify([columnsKey(t.columns), t.key, t.oid ?? null]);
    for (const t of tables) { const b = before.get(t.source); if (b !== undefined && shape(b) !== shape(t)) this.retries.delete(t.source); }
    // the tables copied before are served at once, not after this start's first pass (its copies may take hours)
    const built = this.rebuildSchema().catch((e: unknown) => this.log(`the catalog could not be rebuilt (it is at the next pass): ${this.errorText(e)}`));
    this.kick();
    return built;
  }

  /** an added table as the sync's records say it is, before the pass that acts on it (`addedText`): `needsCopy`'s reasons
   *  first, in `notStreamedReason`'s words, then a catch-up still owed (`behind`; in replication mode every copy is owed
   *  one under a slot this copy has no record of, `prepareReplication`), then a table the polls leave out */
  private addedStatus(t: AddedTable): AddedTableStatus {
    const st = this.states.get(t.source);
    const firstLine = (s: string | null): string => (s ?? "mason logs says why").split("\n")[0]!;
    // a named publication's gap is said again by the pass, which refuses the table by name until its owner adds it
    if (st?.error?.startsWith("replication: ")) return { source: t.source, refused: firstLine(st.error.slice("replication: ".length)) };
    const copy = st === undefined ? "never synced"
      : st.phase === "failed" ? `its first sync failed: ${firstLine(st.error)}`
      : st.phase !== "copied" ? "its first sync has not finished"
      : this.retired.has(t.source) ? `it is ${this.retired.get(t.source)!.short}`
      : this.readAgainWhy(t);
    if (copy !== null) return { source: t.source, copy };
    const b = this.behind.get(t.source);
    if (b !== undefined) return { source: t.source, behind: b.why };
    if (this.replicated(t) && this.replication !== null && !this.slotKnown) return { source: t.source, behind: `slot ${this.replication.slot} is new to the synced data` };
    const off = this.mode !== "recopy" && this.syncOf(t).mode === "off";
    return { source: t.source, kept: this.keptWords(t), off };
  }

  /** how a copy that is current is kept so, in this run's mode and by its sync: the start line's words (`addedText`) */
  private keptWords(t: AddedTable): string {
    const every = `${Number((this.intervalMs / 1000).toFixed(1))} s`;
    const s = this.syncOf(t);
    return this.mode === "recopy" ? `read again whole every ${every}`
      : s.mode === "replication" ? `streamed from ${formatLsn(this.appliedLsn)}`
      : s.mode === "off" ? `sync: off (read again only by mason sync ${t.source})` : syncWords(s);
  }

  /** how a table is kept current, as the sources file says (`AddedTable.sync`); a table with none — a test's — polled at
   *  the sync's own interval */
  private syncOf(t: AddedTable): TableSync {
    if (t.sync !== undefined) return t.sync;
    return this.mode === "replication" ? { mode: "replication" } : { mode: "poll", every: intervalOf(this.intervalMs / 1000), seconds: this.intervalMs / 1000 };
  }

  /** a table the stream keeps current: its sync is `replication` (never in a run that copies every table again whole) */
  private replicated(t: AddedTable): boolean {
    return this.mode !== "recopy" && this.syncOf(t).mode === "replication";
  }

  /** the added tables the stream keeps current, in the project's order */
  private replicatedTables(): AddedTable[] {
    return [...this.tables.values()].filter((t) => this.replicated(t));
  }

  /** THE RUN STREAMS NOW: a table's sync is `replication` (the slot is made, or kept, and the stream runs) */
  streams(): boolean {
    return this.replication !== null && this.replicatedTables().length > 0;
  }

  /**
   * WHEN A TABLE'S NEXT POLL IS DUE (ms since the epoch), or null when none is: a table whose sync changed at once
   * (`switched`), unless a failed attempt set its next; an `off` one never; a polled one at `due`, else its last poll's
   * time in the ledger plus its interval (a restart does not poll a table before its interval), else now.
   */
  private dueAt(t: AddedTable): number | null {
    const s = this.syncOf(t), d = this.due.get(t.source);
    if (s.mode !== "poll" && !this.switched.has(t.source)) return null;
    if (d !== undefined) return d;
    if (this.switched.has(t.source) || s.mode !== "poll") return 0;
    const at = this.polledAt.get(t.source);
    return at === undefined ? 0 : Date.parse(at) + s.seconds * 1000;
  }

  /** a table polled (by a pass, `mason sync` or its catch-up) in `ms`: its next poll after its interval, stretched to four
   *  times that poll (`nextPollDelayMs`), and its sync now the one recorded (the poll wrote it, `poll`) */
  private polledNow(t: AddedTable, ms: number): void {
    const s = this.syncOf(t);
    this.switched.delete(t.source);
    this.lastPollMs.set(t.source, ms);
    this.recordedSync.set(t.source, syncText(s));
    if (s.mode === "poll") this.due.set(t.source, nextPollAt(Date.now(), s.seconds, ms));
    else this.due.delete(t.source);
  }

  /**
   * WHAT THIS RUN MEASURED OF A TABLE, for `mason add`'s estimate of what polling it costs the database
   * (src/cli/source-edit.ts pollCost): its last poll's time, and ONE reader's rate at its copy — the copy reading now,
   * else the last copy's rows over its time and its readers. Null when nothing of it is measured.
   */
  measured(source: string): { lastPollMs: number | null; copyRowsPerSecond: number | null } | null {
    const st = this.states.get(source);
    const live = this.copyLive.get(source)?.rate?.rowsPerSecond ?? null;
    const copied = st?.phase === "copied" && st.rows && st.seconds ? st.rows / st.seconds / this.copyParallel : null;
    const last = this.lastPollMs.get(source) ?? null;
    return last === null && live === null && copied === null ? null : { lastPollMs: last, copyRowsPerSecond: live ?? copied };
  }

  /**
   * HOW LONG UNTIL THE NEXT PASS, in poll mode (null: none until something kicks one — every table `off`, or nothing
   * copied yet): a pass that failed, or a table waiting for a copy nothing queued, after the sync's interval; else when
   * the first polled table is due — and at least four times the last pass took, so the passes' polls together never
   * take more than a fifth of the source's time. `recopy` copies every table again every interval, stretched the same.
   */
  private nextPassDelay(): number | null {
    if (this.passFailed || this.waiting() || this.switchTo !== undefined) return this.intervalMs;
    if (this.mode === "recopy") return nextPollDelayMs(this.intervalMs, this.lastPassMs);
    // a table copying, queued, or owed its catch-up is not polled by a pass (its catch-up polls it, then `rearm`): counted
    // as due it would run a pass every few ms that polls nothing and attaches the source each time
    const dues = [...this.tables.values()].filter((t) => this.pollable(t)).flatMap((t) => this.dueAt(t) ?? []);
    dues.push(...this.heldLooks().map((t) => this.heldLookAt.get(t.source) ?? 0));
    return dues.length ? passDelayMs(Math.min(...dues), Date.now(), this.lastPassMs) : null;
  }

  /** THE TABLES HELD BY THEIR ENTRY (issue 1074) a pass looks at on a schedule (`heldLookAt`, `lookAtHeld`): a polled one
   *  at its poll's interval, a replicated one every `HELD_LOOK_REPLICATED_MS` and at a stream's relation message
   *  (`relationSeen`). One under `sync: off` is looked at only by `mason sync` of it, as it is polled only so */
  private heldLooks(): AddedTable[] {
    if (this.mode === "recopy" || this.onHeldLook === undefined || this.stopped) return [];
    return [...this.heldByEntry].flatMap((s) => this.tables.get(s) ?? [])
      .filter((t) => (this.replicated(t) || this.syncOf(t).mode === "poll") && !this.heldLooking.has(t.source));
  }

  /** how long until a held table is looked at again: a polled one's interval, else `HELD_LOOK_REPLICATED_MS` */
  private heldLookMs(t: AddedTable): number {
    const s = this.syncOf(t);
    return !this.replicated(t) && s.mode === "poll" ? s.seconds * 1000 : HELD_LOOK_REPLICATED_MS;
  }

  /**
   * A TABLE HELD BY ITS ENTRY, LOOKED AT AGAIN ON THE DATABASE (issue 1074; the reviews of PR 1091): the run reads its
   * catalog row again, and the sources file when that row changed (`onHeldLook`, src/cli/dev.ts), so a hold whose cause
   * the database fixes is let go: a rename put back, a unique index a `key:` needs restored. Main kept such a table and
   * polled it, so it recovered by itself. One look at a time a table; resolves once it ended. A look that fails is said,
   * and the table is looked at again at its next look (it stays held: fail closed).
   */
  async lookAtHeld(sources: readonly string[]): Promise<void> {
    if (this.onHeldLook === undefined || this.stopped) return;
    const ask = sources.filter((s) => this.heldByEntry.has(s) && !this.heldLooking.has(s));
    if (ask.length) {
      const look = this.onHeldLook(ask).then(() => undefined, (e: unknown) => {
        this.log(`${ask.join(", ")}: held by its entry, and could not be looked at again on the database (looked at again at its next look): ${this.errorText(e)}`);
      }).finally(() => {
        for (const s of ask) this.heldLooking.delete(s);
        // ITS NEXT LOOK TIMED (the fourth review of PR 1091): a pass that ended while it looked left it out of the next
        // pass's time (`heldLooks`), and with no other polled table due no pass was timed, so it was never looked at again
        this.rearm();
      });
      for (const s of ask) this.heldLooking.set(s, look);
    }
    await Promise.all(sources.flatMap((s) => this.heldLooking.get(s) ?? []));
  }

  /** a copy or a catch-up of the table is queued (a compaction queued is not one: the table is polled until it runs) */
  private queuedRebuild(source: string): boolean {
    const q = this.queued.get(source);
    return q !== undefined && q.kind !== "compact" && q.kind !== "lookup";
  }

  /** a table a pass would poll now if it were due: copied, not queued or rebuilt, and not owed its catch-up */
  private pollable(t: AddedTable): boolean {
    return !this.needsCopy(t) && !this.behind.has(t.source) && !this.queuedRebuild(t.source) && this.rebuildingNow?.source !== t.source && !this.unplaced.has(t.source);
  }

  /** the source's views (src/cli/preflight.ts VIEWS_SQL), served over the copied tables: in the catalog from the next
   *  pass. A view over a table that is not copied is left out of it (said in the catalog's log) */
  setViews(views: readonly SourceView[]): void {
    this.views = views.map((v) => ({ schema: v.schema, name: v.name, definition: v.definition, ...(v.comment ? { description: v.comment } : {}) }));
  }

  /** the source's collations (src/duck/collation.ts): the catalog declares each it lacks, from the next pass */
  setCollations(collations: readonly PgCollation[]): void {
    this.collations = collations.map((c) => ({ schema: c.schema, name: c.name, provider: c.provider, collate: c.collate, locale: c.locale, deterministic: c.deterministic }));
  }

  /** every table read again from the start: the database was restored to another server (src/cli/dev.ts sourceMove) */
  async rereadAll(): Promise<void> {
    // from watermark 0 every row is read and written again; the count check deletes what the new server lacks
    await this.onWriter(() => this.store.writer.run(`UPDATE ${MASON_SCHEMA}.poll_state SET snapshot = '0:0:'`));
    for (const s of this.snapshots.keys()) this.snapshots.set(s, "0:0:");
  }

  /** The tables the store holds a finished first sync of, as its ledger says from `open` on — before `setTables` names
   *  any, where `state()` lists none: what mason start says only until a first sync is done reads it (issue 888). */
  copiedSources(): string[] {
    return [...this.states.values()].filter((s) => s.phase === "copied").map((s) => s.source);
  }

  state(): CopyState[] {
    const now = Date.now();
    // in the project's order, whatever order the copies ran and were recorded in (`copyOrder`)
    return [...this.tables.keys()].flatMap((source) => this.states.get(source) ?? [])
      .map((s) => { const r = this.retired.get(s.source); return r !== undefined ? { ...s, retired: r.layout } : s; })
      // A FIRST SYNC IS DONE ONCE A QUERY CAN READ IT (`joining`, issue 920): recorded copied, and still syncing here until
      // the catalog has read that record, with every row it read
      .map((s): CopyState => s.phase === "copied" && this.joining.has(s.source) ? { ...s, phase: "copying", rowsSoFar: s.rows } : s)
      // A TABLE THE CATALOG LEAVES OUT IS NOT SERVED, and says why (issue 1197): synced, but no query can read it until its
      // entry changes, so `mason wait` and `mason status` say it failed, with the way out, never that it is served
      .map((s): CopyState => {
        const t = this.tables.get(s.source);
        const why = t === undefined || s.phase !== "copied" || s.error !== null ? undefined : this.catalogLeftOut.get(`${t.schema}.${t.table}`);
        return why === undefined ? s : { ...s, error: `it is not served: ${why}`, notServed: why };
      })
      // a copy's chunks as they are NOW: the rows the ones in flight have read by now at the measured rate
      .map((s) => { const l = this.copyLive.get(s.source); return s.phase === "copying" && l !== undefined ? { ...s, progress: copyProgressNow(l, Date.now()) } : s; })
      // its last poll as it is NOW: the rows its reads have passed so far, counted as they arrive (issue 1173)
      .map((s) => { const p = this.polling.get(s.source); return p === undefined ? s : { ...s, polling: pollProgressNow(p) }; })
      // how it is kept current, and a table the passes leave as copied, from ONE derivation (`keptOf`)
      .map((s) => {
        const t = this.tables.get(s.source);
        if (t === undefined) return s;
        const kept = this.keptOf(t, now);
        return { ...s, kept };
      })
      // when it was last brought current, whether it waits for its catch-up, and whether it is being rebuilt now
      .map((s) => {
        const synced = this.synced.get(s.source), behind = this.behind.get(s.source)?.why;
        const now = this.rebuildingNow?.source === s.source ? this.rebuildingNow : null;
        return { ...s, ...(synced ? { synced } : {}), ...(behind !== undefined ? { behind } : {}),
          ...(now !== null ? { rebuilding: now.kind, rebuildingSince: new Date(now.since).toISOString() } : {}) };
      })
      // its whole sync waits for an open transaction (`rewriteWaits`), while it still needs one: a wait, never a failure
      .map((s) => {
        const wait = this.rewriteWaits.get(s.source), t = this.tables.get(s.source);
        return wait === undefined || t === undefined || !this.needsCopy(t) ? s : { ...s, syncWaits: { why: wait.message, checkedAt: wait.checkedAt } };
      })
      // why a sync by hand of it would be refused now, from the one check pollNow refuses with (in memory: the page asks every 2 s)
      .map((s) => { const t = this.tables.get(s.source); return t === undefined ? s : { ...s, syncRefusal: this.syncRefusal(t)?.message ?? null }; })
      // its first sync stopped short of disk, as numbers, until a whole read of it is swapped in (`shortages`)
      .map((s) => { const d = this.shortages.get(s.source); return d === undefined ? s : { ...s, diskShort: d }; })
      // its space and its last compaction, once read or done (`Compaction`)
      .map((s) => { const c = this.compactions.get(s.source); return c === undefined || s.phase !== "copied" ? s : { ...s, compaction: { ...c } }; })
      // its lookup by key: the key column its side table is built over (what a plan routes through), and why (`buildLookup`)
      .map((s) => { const v = this.lookupViews.get(s.source); return v === undefined || s.phase !== "copied" ? s : { ...s, lookup: { ...v, column: this.lookupBuilt.get(s.source) ?? null } }; })
      // the columns its synced data holds now: what is served while new columns wait for its whole read (issue 977)
      .map((s) => { const c = this.copiedColumns.get(s.source); return c === undefined || s.phase !== "copied" ? s : { ...s, syncedColumns: c.map((x) => x.name) }; })
      // HELD FOR ITS COLUMNS (issue 1073): why, and the line to write, as its error for as long as it is held — in memory,
      // never the ledger's: a start that places its columns has nothing to clear
      .map((s) => { const why = this.unplaced.get(s.source); return why === undefined ? s : { ...s, error: why }; });
  }

  /**
   * HOW AN ADDED TABLE IS KEPT CURRENT, NOW (`KeptCurrent`): the run's mode, then in replication mode its part in the
   * stream (`streamTable`, what `streamStatus` says of it) and where the stream is; in poll mode its sync, its last copy
   * or poll and its next. The one place it is derived: `state` carries it to `mason status` and the listener's EXPLAIN
   * alike.
   */
  private keptOf(t: AddedTable, now: number): KeptCurrent {
    const st = this.states.get(t.source);
    const sync = this.syncOf(t);
    if (this.mode !== "recopy" && sync.mode !== "replication") {
      const polledAt = this.polledAt.get(t.source) ?? null;
      // a copy the passes do not keep current now, and why, from what a poll of it asks (`pollable`): not copied (waiting,
      // being copied, its copy failed: `needsCopy` holds for every phase but copied), to be copied again (its columns
      // changed, a numeric outgrew it, a retired layout), caught up first, or its rebuild not ended yet: the moment this
      // says nothing is pending, `mason sync` of it runs
      const pending = this.pollable(t) ? null : this.notStreamedWhy(t.source);
      const next = pending === null ? this.dueAt(t) : null;
      const promise = keptPromise({ mode: sync.mode === "off" ? "off" : "poll", intervalSeconds: sync.mode === "poll" ? sync.seconds : 0, lastPollMs: this.lastPollMs.get(t.source) ?? null,
        lastPassMs: this.lastPassMs, pending, notRunning: null, passFailed: this.passFailed, dueMs: next, now });
      return { by: "poll", sync, syncedAt: polledAt, nextAt: next === null ? null : new Date(Math.max(next, now)).toISOString(), ...(pending !== null ? { pending } : {}), ...promise };
    }
    // copied again whole every pass, whatever its watermark: only a table not copied now (waiting, being copied, its copy
    // failed) is not kept current; its synced data is as of its copy's watermark (`polled_at`, taken before the swap)
    if (this.mode === "recopy") {
      const pending = st?.phase !== "copied" ? this.notStreamedWhy(t.source) : null;
      const promise = keptPromise({ mode: "recopy", intervalSeconds: this.intervalMs / 1000, lastPollMs: null, lastPassMs: this.lastPassMs, pending, notRunning: null,
        passFailed: this.passFailed, dueMs: null, now });
      return { by: "recopy", copiedAt: st?.copiedAt ?? null, syncedAt: this.polledAt.get(t.source) ?? null, ...(pending !== null ? { pending } : {}), ...promise };
    }
    const s = this.stream;
    const part = this.streamTable(t, now, s);
    // current as of its last copy or poll, or — streamed — the last moment the stream had all the database wrote
    // being compacted: as of the moment its changes began to be kept aside (issue 904)
    const syncedAt = part.state === "compacting" ? this.heldFrom.get(t.source)?.syncedAt ?? null : this.streamedSyncedAt(t.source, part.state === "streamed");
    const notRunning = this.streamDownWhy(s, st);
    const promise = keptPromise({ mode: "replication", intervalSeconds: 0, lastPollMs: null, lastPassMs: this.lastPassMs, pending: part.state === "streamed" ? null : part.why,
      notRunning, passFailed: false, dueMs: null, now });
    return { by: "replication", slot: this.replication?.slot ?? "", state: part.state, why: part.why, position: formatLsn(s?.position() ?? this.appliedLsn),
      lastCommit: this.lastBatch === null ? null : new Date(this.lastBatch.committedAt).toISOString(), notRunning, syncedAt,
      ...(part.catchUp?.waits !== undefined ? { waits: part.catchUp.waits } : {}), ...promise };
  }

  /** a replicated table's copy is current as of its last copy or poll, or — `streamed` — the last moment the stream had
   *  everything the database wrote (`keptOf`'s syncedAt), and no later than the last look that found its name still its
   *  table (issue 1208, `placesLookedAt`): a drop or a table made again under its name sends the stream nothing, so the
   *  stream having everything says nothing of it, and a look that cannot answer leaves the table behind (fail closed) */
  private streamedSyncedAt(source: string, streamed: boolean): string | null {
    const polled = this.polledAt.get(source) ?? null;
    const t = this.tables.get(source);
    const looked = t !== undefined && this.looksAt(t) ? this.placesLookedAt : Infinity;
    const ms = streamed && this.streamCurrentAt !== null && looked !== null ? Math.min(this.streamCurrentAt, looked) : null;
    const at = ms === null ? null : new Date(ms).toISOString();
    return at !== null && (polled === null || at > polled) ? at : polled;
  }

  /** why the stream is not running, in the reader's words (null: it runs): its last failure and when it starts again; the
   *  replication check a pass failed (`prepareReplication`, recorded on each copy's state); a slot not made yet; a sync
   *  stopping; else it starts at the next pass */
  private streamDownWhy(s: ReplicationStream | null, st: CopyState | undefined): string | null {
    if (s !== null) return null;
    const firstLine = (e: string): string => e.replace(/^replication: /, "").split("\n")[0]!;
    if (this.streamFailure !== null) return `${firstLine(this.streamFailure.error)} · it starts again after ${clock(this.streamFailure.retryAt)} UTC`;
    if (st?.error?.startsWith("replication: ")) return firstLine(st.error);
    if (this.replication === null) return "this run reads no slot, so nothing streams it (the demo database has no change log): give its entry sync: poll <interval>";
    if (!this.slotKnown) return `slot ${this.replication.slot} is not made yet: it starts once it is`;
    if (this.stopped) return "Mason is stopping";
    return "it has not started yet: it starts at the next pass";
  }

  /** an added table's part in the stream (`StreamTableStatus` but what it applied): streamed, being caught up, waiting
   *  for its copy, or left out of the publication, and why — what `streamStatus` and `keptOf` both say, each of the
   *  stream `s` it read once */
  private streamTable(t: AddedTable, now: number, s: ReplicationStream | null): Omit<StreamTableStatus, "table" | "applied"> {
    const iso = (ms: number): string => new Date(ms).toISOString();
    if (this.unpublished.has(t.source)) return { state: "left-out", why: this.notStreamedWhy(t.source) };
    const b = this.behind.get(t.source);
    if (!this.needsCopy(t) && b !== undefined) {
      const c = this.catchingUp?.source === t.source ? this.catchingUp : null;
      const held = this.held.get(t.source)?.counts;
      const at = this.retries.get(t.source)?.at ?? 0;
      // WAITING FOR THE TRANSACTIONS THAT WRITE IT (issue 1212): said as what it waits for, never as its turn
      const waits = c === null && this.writersPending(t) ? this.writersWords(this.writerWaits.get(t.source)!.wait) : null;
      return { state: "catching-up", why: waits ?? `caught up by one poll ${b.why}${at > now ? ` — its last catch-up failed, tried again after ${clock(at)} UTC` : ""}`,
        catchUp: { phase: c?.phase ?? (waits !== null ? "waits" : "queued"), ...(waits !== null ? { waits } : {}), from: this.polledAt.get(t.source) ?? null, startedAt: c ? iso(c.startedAt) : null, held: held ? held.inserts + held.updates + held.deletes + held.truncates : 0,
          retryAt: c === null && at > now ? iso(at) : null } };
    }
    // its changes kept aside while it is compacted: not current past the moment they began to be (issue 904)
    const held = this.heldFrom.get(t.source);
    if (held !== undefined && this.spilling.has(t.source) && this.joinedNow.has(t.source)) return { state: "compacting", why: COMPACTING_WHY, compacting: { held: held.held } };
    if (this.joinedNow.has(t.source) || (s === null && !this.needsCopy(t))) return { state: "streamed", why: null };
    return { state: "waiting", why: this.notStreamedWhy(t.source) };
  }

  /**
   * Each table's last copy or poll, from the ledger (a copy writes its watermark there too), ONLY EVER FORWARD: this
   * SELECT's snapshot may be older than a commit on the rebuilds' connection whose time is set while it is answered
   * (`committed`, `swap`), so what it read never replaces a later time, and a table it does not hold is dropped (removed:
   * nothing else drops it) only when no such commit gave it a time meanwhile.
   */
  private async readPolledAt(): Promise<void> {
    const asked = new Map(this.polledAt);
    const r = await this.store.writer.runAndReadAll(`SELECT source, epoch_ms(polled_at) FROM ${MASON_SCHEMA}.poll_state WHERE polled_at IS NOT NULL`);
    const ledger = new Map((r.getRowsJS() as [string, number | bigint][]).map(([source, ms]) => [source, new Date(Number(ms)).toISOString()]));
    for (const [source, at] of this.polledAt) if (!ledger.has(source) && at === asked.get(source)) this.polledAt.delete(source);
    for (const [source, at] of ledger) {
      const now = this.polledAt.get(source);
      if (now === undefined || at > now) this.polledAt.set(source, at);
    }
  }
  /**
   * EACH COPY'S LAST SYNC AS THE LEDGER KEEPS IT, at a start (`Synced`): the swap and every poll write
   * `poll_state.polled_at` in their own transaction, and a copy's `copied_at` is recorded right after its swap — so a
   * copy recorded at or after its table's `polled_at` was last brought current by that copy (its time the copy's
   * `seconds`), else by a poll (its time unknown: null). In replication mode the stream's last batch
   * (`stream_state.applied_at`) is newer for a table it streamed; a table not caught up is left at its copy, and one the
   * named publication does not carry (`unpublished`: never streamed, so the stream's time is not its own) at its copy
   * or poll. `only`: those tables alone, read again (the pass that found them out of the publication), the others'
   * last sync kept as it is.
   */
  private async readSynced(only?: ReadonlySet<string>): Promise<void> {
    const r = await this.store.writer.runAndReadAll(`SELECT p.source, epoch_ms(p.polled_at), epoch_ms(c.copied_at), c.seconds FROM ${MASON_SCHEMA}.poll_state p ` +
      `LEFT JOIN ${MASON_SCHEMA}.copy_state c USING (source) WHERE p.polled_at IS NOT NULL`);
    const streamed = this.replication === null ? [] : (await this.store.writer.runAndReadAll(`SELECT epoch_ms(applied_at) FROM ${MASON_SCHEMA}.stream_state ` +
      `WHERE slot = $1 AND applied_at IS NOT NULL`, [this.replication.slot])).getRowsJS();
    const streamMs = streamed.length ? Number(streamed[0]![0]) : null;
    if (only === undefined) this.synced.clear();
    for (const [source, polled, copied, seconds] of r.getRowsJS() as Array<[string, bigint | number, bigint | number | null, number | null]>) {
      if (only !== undefined && !only.has(source)) continue;
      const at = Number(polled);
      const s: Synced = copied !== null && Number(copied) >= at ? { at: new Date(Number(copied)).toISOString(), seconds, by: "copy" }
        : { at: new Date(at).toISOString(), seconds: null, by: "poll" };
      const streamedIt = !this.behind.has(source) && !this.unpublished.has(source);
      this.synced.set(source, streamMs !== null && streamMs > Date.parse(s.at) && streamedIt ? { at: new Date(streamMs).toISOString(), seconds: null, by: "stream" } : s);
    }
  }
  schema(): PgSchema { return this.currentSchema; }

  start(): void { this.kick(); }

  /** a pass now (or right after the one running) */
  kick(): void {
    if (this.stopped) return;
    if (this.timer !== null) { this.timer.cancel(); this.timer = null; }
    if (this.running !== null) { void this.running.then(() => this.kick()); return; }
    this.running = this.pass().then(() => { this.passFailed = false; }, (e: unknown) => {
      this.passFailed = true;
      this.log(`sync pass failed: ${this.errorText(e)}`);
    }).finally(() => {
      this.running = null;
      if (this.stopped) return;
      // when the next polled table is due (`nextPassDelay`) — the stream keeps a replicated table current between passes,
      // and a pass runs for it when the tables change — or after the interval, when it failed or a table waits for a copy
      // or catch-up nothing has queued (a copy that failed waits its turn, `copyRetryDelayMs`)
      const d = this.nextPassDelay();
      if (d !== null) this.timer = timerAt(Date.now() + d, () => this.kick());
      this.wakeForBackOffs();
      // the replicated tables' names looked at on their own schedule from here (issue 1208): a pass kicked by nothing
      this.armPlaceLook();
    });
  }

  /**
   * THE PASS FOR THE NEXT BACK-OFF STILL TO END, timed again after every pass: `wake` holds ONE time, the earliest asked
   * for, so a later table's back-off asked meanwhile was dropped (`wakeAt`) — and once the earlier one's pass had run, in
   * replication mode nothing ran a pass for the later table (issue 908's class: two schedules in one field, one lost).
   */
  private wakeForBackOffs(): void {
    const now = Date.now();
    const ats = [...this.tables.keys()].map((s) => this.retries.get(s)?.at ?? 0).filter((at) => at > now);
    if (ats.length) this.wakeAt(Math.min(...ats));
    this.wakeForWriters();
  }

  /** THE PASS THAT CHECKS THE WRITERS STILL WAITED FOR AGAIN (issue 1212; `checkWriters` sets each one's `checkAt`): in
   *  replication mode nothing else runs one. Never sooner than a second from now, so a pass that could not check them
   *  does not run again at once */
  private wakeForWriters(): void {
    const ats = [...this.tables.values()].filter((t) => this.writersPending(t)).map((t) => this.writerWaits.get(t.source)!.wait.checkAt);
    if (ats.length) this.wakeAt(Math.max(Date.now() + 1_000, Math.min(...ats)));
  }

  /** an added table needs a copy or a catch-up that is neither queued nor running: a later pass must queue it */
  private waiting(): boolean {
    const busy = (s: string): boolean => this.queuedRebuild(s) || this.rebuildingNow?.source === s || this.reshaping.has(s);
    // a table a named publication does not carry waits for its owner, never for the interval (prepareReplication)
    // a table waiting out a failure's back-off is `wakeAt`'s, never a pass every interval (each one reads the source)
    const backingOff = (s: string): boolean => (this.retries.get(s)?.at ?? 0) > Date.now();
    // a table held for its columns waits for its file, never for the interval (`placeColumns`)
    // a catch-up that waits for the transactions that write its table is `wakeForWriters`'
    return [...this.tables.values()].some((t) => !busy(t.source) && !backingOff(t.source) && !this.unpublished.has(t.source) && !this.unplaced.has(t.source) &&
      (this.needsCopy(t) || (this.behind.has(t.source) && !this.writersPending(t))));
  }

  /**
   * A FAILED COPY, CATCH-UP OR REFUSED STREAM OF A TABLE WAITS before its next attempt (`copyRetryDelayMs`: four times the
   * attempt, at least 5 minutes, doubled per failure in a row, at most 6 hours — at once after a restart or a column/key
   * change, `setTables`), and a pass is kicked then (`wakeAt`). Answers the next attempt's words for its log line and
   * `mason status`.
   */
  private backOff(source: string, attemptMs: number): string {
    const failures = (this.retries.get(source)?.failures ?? 0) + 1;
    const at = Date.now() + copyRetryDelayMs(failures, attemptMs);
    this.retries.set(source, { failures, at });
    this.wakeAt(at);
    return `${clock(at)} UTC (failure ${failures} in a row), or at once when Mason starts again or its columns or key change`;
  }

  /**
   * A pass at `at` (the earliest asked for wins): in replication mode nothing else runs one when a back-off ends.
   * Never before `at` by `Date.now()` (`timerAt`, issue 925): a pass kicked early found the back-off not yet over and
   * skipped the table, and the next wake ran a second pass for it.
   */
  private wakeAt(at: number): void {
    if (this.stopped || (this.wake !== null && this.wake.at <= at)) return;
    this.wake?.cancel();
    this.wake = timerAt(at, () => { this.wake = null; this.kick(); });
  }

  /**
   * AFTER EVERY REBUILD, ITS TABLE'S NEXT STEP: a table that still needs a copy (its columns changed while it was copied, or
   * its copy failed) or a catch-up (its catch-up failed, a slot was made again) gets a pass now — never left for one that
   * may not come: in replication mode a pass runs only when kicked, and a change of its columns that arrived while the table was
   * rebuilt kicked one that passed it over (the test server: a failed catch-up left a 22 M-row table neither streamed
   * nor copied, for good). A pass, not a copy queued here: it re-points Mason's own publication at the added columns
   * first. One backing off waits for its time (`backOff`).
   */
  private followUp(source: string): void {
    const t = this.tables.get(source);
    if (t === undefined || this.stopped || this.unpublished.has(source) || this.unplaced.has(source)) return;
    // copied and caught up: polled from now on, so the next pass is timed again (`rearm`)
    if (!this.needsCopy(t) && !this.behind.has(source)) { this.rearm(); return; }
    const at = this.retries.get(source)?.at ?? 0;
    if (at > Date.now()) this.wakeAt(at);
    else this.kick();
  }

  /**
   * THE NEXT PASS TIMED AGAIN, in poll mode, once a table is copied and caught up: a pass that ended while every table
   * still copied found none due (`nextPassDelay` skips a table that needs its copy) and set no timer, so without this a
   * table's polls never began. A pass running sets its own when it ends, from the state then.
   */
  private rearm(): void {
    if (this.stopped || this.running !== null) return;
    const d = this.nextPassDelay();
    if (d === null) return;
    // NEVER LATER than the pass already timed (issue 851's review: every compaction's end re-timed the next pass from
    // now, four times the last pass on, and with frequent compactions no polled table was polled for 20 minutes)
    const at = Date.now() + d;
    if (this.timer !== null && this.timer.at <= at) return;
    this.timer?.cancel();
    this.timer = timerAt(at, () => this.kick());
  }

  /** one pass, now, every polled table taken as due (an `off` one is not: it is polled only when asked), and its end
   *  awaited (the one running first, if any), and the copies and catch-ups it queued: what a test waits on */
  async once(): Promise<void> {
    while (this.running !== null) await this.running;
    for (const t of this.tables.values()) if (this.syncOf(t).mode === "poll") this.due.set(t.source, 0);
    this.kick();
    if (this.running !== null) await this.running;
    while (this.rebuilding !== null) await this.rebuilding;
  }

  /**
   * A POLL OF EXACTLY THESE TABLES, NOW, whatever their sync says (`mason sync`: an `off` table is read again only so):
   * a pass of its own, queued behind the one running, in one source snapshot as every poll is; a polled table's next
   * poll waits its interval from this one. A replicated table is not polled: its answer is where the stream is
   * (`streamed`), beside the polled ones'. Refused by name (`PollRefused`) for a table not added or not copied yet, and in a run that copies
   * every table again whole. Its failure is its caller's to say: the copies serve as they were, and the passes go on.
   */
  async pollNow(sources: readonly string[]): Promise<{ at: string; tables: PolledTable[]; streamed?: StreamedAnswer[] }> {
    // its failure is the command server's answer, sent as it is: a refusal is Mason's own words, any other error's are
    // made Mason's here (`errorText`), where they leave the sync
    try { return await this.pollNowOf(sources); }
    catch (e) {
      if (e instanceof PollRefused || e instanceof Stopping) throw e;
      // A TABLE REMOVED WHILE IT WAS SYNCED BY HAND (`cutShort`, issue 1034): its sync stopped, rolled back — said as a
      // stop, never a failure, and answered as a table not added is
      if (e instanceof Removed) {
        const m = "its sync by hand stopped, as the table was removed (rolled back)";
        this.event({ kind: "sync_stopped", table: e.source, message: m });
        throw new PollRefused("not_found", `${e.source} was removed while it was synced by hand, so that sync stopped (rolled back)`);
      }
      const m = this.errorText(e);
      // A FAILED SYNC BY HAND IS AN EVENT, as a done one is (`synced`): `POST /api/sync` answers the page before the sync
      // ends (issue 1007), so its reason is the ledger's record, never only the answer of a request no one may hold
      for (const s of sources) this.event({ kind: "sync_failed", table: s, message: `sync by hand failed: ${m.split("\n")[0]}`, cause: e });
      throw new Error(m);
    }
  }

  /**
   * WHY A SYNC BY HAND OF THESE TABLES IS REFUSED NOW, or null when it would start — the checks `pollNowOf` makes, in
   * one call: the run and a table not added (`askedRefusal`, as it is asked), then each table's `syncRefusal` (which
   * `pollNowOf` asks once the pass ahead of it ended). Synchronous, from what the sync holds in memory: `POST /api/sync`
   * answers a refusal at once, and starts the sync only when there is none (issue 1007).
   */
  pollRefusal(sources: readonly string[]): PollRefused | null {
    const asked = this.askedRefusal(sources);
    if (asked !== null) return asked;
    for (const s of sources) { const refused = this.syncRefusal(this.tables.get(s)!); if (refused !== null) return refused; }
    return null;
  }

  /** a sync by hand refused as it is asked, whatever the pass ahead does: the run reads every table whole, or a table is not added */
  private askedRefusal(sources: readonly string[]): PollRefused | null {
    if (this.mode === "recopy") return this.recopyRefusal();
    const missing = sources.find((s) => !this.tables.has(s));
    return missing === undefined ? null : notAddedRefusal(missing, [...this.tables.keys()]);
  }

  private async pollNowOf(sources: readonly string[]): Promise<{ at: string; tables: PolledTable[]; streamed?: StreamedAnswer[] }> {
    const refused = this.askedRefusal(sources);
    if (refused !== null) throw refused;
    const askedAt = performance.now(); // monotonic: a wall clock stepped back would take an earlier poll for one begun after the ask
    const tables = sources.map((s) => this.tables.get(s)!);
    // a replicated table: the stream keeps it current, so nothing to poll — its answer is where the stream is, and its part
    const said = (): StreamedAnswer[] => {
      const now = Date.now(), position = formatLsn(this.stream?.position() ?? this.appliedLsn);
      return tables.filter((t) => this.replicated(t)).map((t) => { const p = this.streamTable(t, now, this.stream); return { table: t.source, position, state: p.state, why: p.why }; });
    };
    const polled = tables.filter((t) => !this.replicated(t));
    // ITS NAME LOOKED AT FIRST (issue 1208): a table dropped or made again under its name sends the stream nothing, so
    // the answer is where the stream is only once a look has seen its name is still its table (at most 5 s old)
    if (polled.length < tables.length && this.streams()) await this.databasePosition();
    if (polled.length === 0) return { at: new Date().toISOString(), tables: [], streamed: said() };
    while (this.running !== null) await this.running;
    if (this.stopped) throw new Stopping();
    // asked after the pass ahead of it: that pass may have copied it, or failed its copy
    for (const t of polled) { const refused = this.syncRefusal(t); if (refused !== null) throw refused; }
    // A TABLE THE PASS AHEAD POLLED, ITS POLL BEGUN AFTER THIS WAS ASKED: that poll is the answer (it read the table as
    // of after the ask), never a second read of it (issue 1007)
    const answered = new Map<string, PolledTable>();
    for (const t of polled) { const p = this.scheduledPolls.get(t.source); if (p !== undefined && p.startedAt >= askedAt) answered.set(t.source, p.found); }
    const toPoll = polled.filter((t) => !answered.has(t.source));
    // ITS READ BEGINS (issue 1173): what a sync by hand of it says from here until its changed rows arrive — the
    // database attached, its columns checked, its snapshot taken (`poll`)
    const starting = (t: AddedTable): void => {
      this.polling.set(t.source, { startedAt: new Date().toISOString(), step: "starting", changed: null, changedRows: null, keys: null, keysTotal: null, pieces: null });
    };
    const poll = toPoll.length === 0 ? Promise.resolve([...answered.values()]) : (async (): Promise<PolledTable[]> => {
      starting(toPoll[0]!);
      await this.onWriter(() => this.attach());
      try {
        // a transaction per table, as the passes poll; a table whose rebuild started since it was asked is refused
        const found: PolledTable[] = [...answered.values()];
        for (const t of toPoll) {
          if (t !== toPoll[0]) starting(t);
          const f = await this.onWriter(async () => { this.refuseRebuilding(t); return this.writerPoll(t, { strict: true }); });
          for (const x of f) this.polledNow(t, x.ms);
          found.push(...f);
        }
        return found;
      } finally { await this.onWriter(async () => { await this.detach(); await this.readPolledAt(); }); }
    })();
    // the pass slot is held until it ends (kick and once queue behind it); its failure reaches the caller through `poll`
    // and the next pass timed again as a pass's end times it (`rearm`): a copy that ended meanwhile found the slot held,
    // and a polled table's next poll moved past the timer set before
    if (toPoll.length > 0) this.running = poll.then(() => undefined, () => undefined).finally(() => { this.running = null; this.rearm(); });
    const order = new Map(polled.map((t, i) => [t.source, i]));
    const found = (await poll).sort((a, b) => (order.get(a.table) ?? 0) - (order.get(b.table) ?? 0));
    // A SYNC BY HAND IS AN EVENT (src/duck/events.ts `synced`), in the words mason sync and the page's Sync now say:
    // a scheduled poll's `polled` event is listed only when a reader asks for the scheduled syncs, so without this one a
    // person who synced and then read the events found only an older copy, and read it as a sync lost. A replicated
    // table asked for is answered with the stream's position and records none: nothing was read for it
    for (const x of found) {
      const by = answered.has(x.table) ? " (by its poll on schedule, which began as it was asked)" : "";
      this.event({ kind: "synced", table: x.table, message: `synced by hand${by}: ${syncedText(x, "poll")}`, tookMs: x.ms });
    }
    // ITS COLUMNS CHANGED ON THE DATABASE (issue 977): read again, then the answer is what that made of it — read again
    // whole with them, which mason wait waits for. Or read again by the run while this sync waited (`setAgain`, issue
    // 1241): answered from the table as it is now
    const reshaped = polled.filter((t) => !found.some((f) => f.table === t.source) && (this.reshaping.has(t.source) || this.setAgain(t)));
    for (const t of reshaped) {
      await this.reshaping.get(t.source);
      const now = this.tables.get(t.source);
      throw (now === undefined ? null : this.syncRefusal(now)) ?? new PollRefused("nothing_yet", this.setAgain(t)
        ? `${t.source}'s columns changed on the database while this sync waited, and were read again: mason sync ${t.source} again syncs it as it is now`
        : `${t.source}'s columns changed on the database, and could not be read again yet (mason logs says why): mason sync ${t.source} again`);
    }
    const missing = polled.filter((t) => !found.some((f) => f.table === t.source));
    if (missing.length) throw new Error(`${missing.map((t) => t.source).join(", ")} has a numeric value wider than its synced DECIMAL column: it is read again whole at the next pass, and current once read`);
    const streamed = said();
    return { at: new Date().toISOString(), tables: found, ...(streamed.length ? { streamed } : {}) };
  }

  /**
   * The sync stopped: no pass starts, and the one running ends at once — its long statement (a copy's scan, a poll's
   * reads; `interruptible`) interrupted, rolled back and said as stopped, never failed (`mason
   * stop` waited for a 30 GB table's sort). DuckDB loses an interrupt that arrives before its statement has started
   * (measured: the statement ran to its end), so it is sent again every 50 ms until the pass has ended.
   * A READ WAITING ON THE SOURCE IS CANCELLED THERE (issue 1037: a chunk, a catch-up or a poll waiting on a lock in the
   * source never saw the interrupt, and the stop waited until the lock was released, which can be never): every lane
   * still in flight 200 ms after the stop began has its noted backend's query cancelled (`cancelOnSource`, as a
   * removal's cut does), again every 200 ms until it ends. A cancel that fails is said once, and the stop then waits
   * for that query to end, as it did before.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) { this.timer.cancel(); this.timer = null; }
    if (this.streamTimer !== null) { this.streamTimer.cancel(); this.streamTimer = null; }
    if (this.wake !== null) { this.wake.cancel(); this.wake = null; }
    if (this.reportTimer !== null) { clearInterval(this.reportTimer); this.reportTimer = null; }
    if (this.compactTimer !== null) { this.compactTimer.cancel(); this.compactTimer = null; }
    if (this.catalogRetry !== null) { this.catalogRetry.cancel(); this.catalogRetry = null; }
    if (this.placeTimer !== null) { this.placeTimer.cancel(); this.placeTimer = null; }
    if (this.numbersTimer !== null) { clearTimeout(this.numbersTimer); this.numbersTimer = null; }
    // a removed table's sync being cut short (`cutShort`) is now the stop's to interrupt, with everything else
    if (this.cutTimer !== null) { clearInterval(this.cutTimer); this.cutTimer = null; }
    // the stream, the pass and the rebuild end together: a batch waiting for the writer's turn behind a poll must not
    // wait for that poll, so each connection's long statement is interrupted from the start; a read the interrupt has
    // not ended within 200 ms is cancelled on the source too (one round at a time)
    const episode: CancelEpisode = { what: "a read Mason was stopping", failureSaid: false };
    this.cancelledAt = Math.max(this.cancelledAt, Date.now());
    const interrupt = (): void => {
      const reading: Lane[] = [];
      for (const lane of [this.writerLane, this.rebuilderLane, this.generatedLane, ...this.copyLanes]) {
        if (!lane?.inFlight) continue;
        lane.conn.interrupt();
        if (lane.backend) reading.push(lane);
      }
      // each statement a cancel is sent for fails as stopped (`interruptible`), never as a failed read
      if (this.cancelOnSource(reading.map((l) => l.backend!), episode)) for (const l of reading) l.cancelSent = true;
    };
    const again = setInterval(interrupt, 50);
    interrupt();
    try {
      // none of them rejects: each says its own failure
      // (and the database's position and the names' look, on a connection of their own, which their timer may have
      // opened: waited for at most CANCEL_DEADLINE_MS, so a database that does not answer never holds the stop)
      const positionRead = this.dbPositionRead === null ? null
        : Promise.race([this.dbPositionRead, new Promise<void>((done) => { setTimeout(done, CANCEL_DEADLINE_MS).unref(); })]);
      await Promise.all([this.stream?.stop(), this.running, this.rebuilding, this.kept.stop(), this.generated.stop(), this.checkingCompaction, positionRead]);
      await this.writerTurn;
    } finally { clearInterval(again); }
    // the round of cancels in flight, if any, ends before the stop does (bounded by `CANCEL_DEADLINE_MS`): no connection
    // of Mason's is left open on the source
    await this.cancelling;
    this.stream = null;
    // the last catalog rebuild ended, either way, before its connection closes: a failure of it is said by its caller
    await new Promise<void>((done) => { this.schemaBuild.then(done, done); });
    this.catalog?.closeSync();
    this.catalog = null;
    this.rebuilderLane?.conn.closeSync();
    this.rebuilderLane = null;
    this.compactReader?.closeSync();
    this.compactReader = null;
    this.generatedLane?.conn.closeSync();
    this.generatedLane = null;
    this.generatedSession = null;
    // after `generated.stop`, which waited for the review and so for any check on it
    this.generatedCheck?.conn.closeSync();
    this.generatedCheck = null;
  }

  /** a poll asked in a run that copies every table again whole at each pass: refused, whatever the table */
  private recopyRefusal(): PollRefused {
    return new PollRefused("refused", "this run reads every table again whole at each pass (MASON_DUCK_SYNC=recopy), so there is nothing to poll");
  }

  /**
   * WHY A SYNC BY HAND OF AN ADDED TABLE IS REFUSED NOW, or null when it would run — the ONE check: `pollNowOf` throws it
   * (once the pass ahead of it ended), and `state` carries its words as `syncRefusal` (`/api/state`, `mason status
   * --json`), so the page offers Sync now exactly when `mason sync` would run. A replicated table is never refused (its
   * answer is where the stream is). It reads only what the sync holds in memory: the page asks for it every 2 s.
   */
  private syncRefusal(t: AddedTable): PollRefused | null {
    if (this.mode === "recopy") return this.recopyRefusal();
    // HELD FOR ITS COLUMNS (issue 1073): never read, whatever its sync
    const unplaced = this.unplaced.get(t.source);
    if (unplaced !== undefined) return new PollRefused("refused", unplaced);
    if (this.replicated(t)) return null;
    // A SYNC OF IT RUNNING OR WAITING TO START IS `busy` (issue 1007: a second is never queued for another read of the
    // table): its first sync, a whole read again, its catch-up, its poll in the pass running now; a failed first sync is not
    const st = this.states.get(t.source);
    if (st?.phase === "failed") return new PollRefused("nothing_yet", `${t.source} is not synced yet (its first sync failed: ${st.error ?? "mason logs says why"}): mason wait waits for it`);
    if (st?.phase !== "copied") return readingRefusal(`${t.source} is not synced yet (its first sync has not finished): mason wait waits for it`);
    const again = this.readAgainWhy(t);
    if (again !== null) return readingRefusal(`${t.source} is being read again whole (${again}): mason wait waits for it`);
    const r = this.retired.get(t.source);
    if (r !== undefined) return readingRefusal(`${t.source} is ${r.layout} (its synced data serves as it was): it is current once read again — mason wait waits for it`);
    // its columns changed on the database and are being read again (issue 977): it is synced again whole with them next
    if (this.reshaping.has(t.source)) return readingRefusal(`${t.source}'s columns changed on the database: they are being read again, and it is synced again whole with them — mason wait waits for it`);
    const rebuilding = this.rebuildingRefusal(t);
    if (rebuilding !== null) return rebuilding;
    if (this.scheduledNow.has(t.source)) {
      const s = this.syncOf(t);
      return new PollRefused("busy", `${t.source} is being synced now${s.mode === "poll" ? `, on its schedule (${syncWords(s)})` : ""}: it is current when that ends`);
    }
    return null;
  }

  /** a poll asked of a table while it is rebuilt or not yet caught up: refused, by name (it is caught up when that ends) */
  private rebuildingRefusal(t: AddedTable): PollRefused | null {
    const now = this.rebuildingNow?.source === t.source ? this.rebuildingNow.kind : null;
    if (now === null && !this.behind.has(t.source)) return null;
    // a compaction rewrites the synced table and reads no source: its polls wait until it ends, then go on from its watermark
    if (now === "compact") return new PollRefused("nothing_yet", `${t.source} is being compacted (its synced data serves as it was, and its polls wait until that ends): mason sync ${t.source} again once it ends`);
    const doing = now === "copy" ? "being read again whole" : `being caught up by one poll ${this.behind.get(t.source)?.why ?? ""}`.trimEnd();
    return readingRefusal(`${t.source} is ${doing} (its synced data serves as it was): it is caught up by one poll when that ends, so there is nothing to poll — mason wait waits for it`);
  }

  /** a poll asked of a table that a rebuild started on since it was asked: refused, by name */
  private refuseRebuilding(t: AddedTable): void {
    const refused = this.rebuildingRefusal(t);
    if (refused !== null) throw refused;
  }

  /** the source's connection, as the sync's own reads and replication make it (never DuckDB's: that is `attach`) */
  private pgOptions(): PgConnectOptions {
    const s = this.source;
    return { host: s.host, port: s.port, database: s.database, user: s.user, password: s.password, sslmode: s.sslmode, applicationName: "mason-data", connectTimeoutMs: 10_000 };
  }

  /**
   * THE SHAPES OF THESE TABLES ON THE DATABASE NOW (src/cdc/shape.ts), by source — ONE catalog query for them all, through
   * the source attached (no connection of its own), each an index lookup of `pg_attribute`: no lock, no row of a table
   * read. null for a table no longer there.
   */
  /**
   * WHY ITS KEY CANNOT BE WRITTEN BY NOW (issue 1027), or null: the database no longer enforces it (src/cdc/key-held.ts).
   * One small catalog query over the source already attached, on `w`: inside a poll's transaction it reads that poll's
   * snapshot. A table with no key is never written by key.
   */
  private async keyNotHeld(w: DuckConnection, t: AddedTable): Promise<string | null> {
    if (t.key.length === 0) return null;
    const r = (await w.runAndReadAll(`SELECT * FROM ${pq(keyHeldSql(t.schema, t.table, t.key))}`)).getRowsJS()[0] as [boolean, string | null, boolean, string | null] | undefined;
    if (r === undefined) return null;
    return keyHeldProblem({ found: r[0], nullable: r[1], held: r[2], usable: r[3] },
      { source: t.source, key: t.key, at: t.entryAt ?? `the sources file's entry for ${t.source}`, own: t.primaryKey !== undefined, replicated: this.replicated(t) });
  }

  /**
   * EACH TABLE'S SHAPE AT ITS NAME NOW (`shapeSql`: null when the name is no table), AND WHERE ITS OID IS (`placeSql`,
   * issue 1199: a table renamed away keeps its oid), in ONE catalog query over the source already attached — or, given
   * `pg`, over that connection (a pass's replication check, before the source is attached). No lock, no row read.
   *
   * ONE STATE OF THE CATALOG, or none (issue 1216): `to_regclass` reads the catalog as it is now, and `pg_class` by oid
   * as of the statement's snapshot, so a rename that commits between the two read the name as no table and the oid as
   * still at that name. Such an answer could not tell, and was said as "renamed, and is public.ev now". It is asked
   * again, as a new statement sees the commit on both sides, and one that keeps contradicting itself fails the check.
   */
  private async placesNow(w: DuckConnection | null, tables: readonly AddedTable[], pg?: PgConnection): Promise<Map<string, { shape: string | null; place: Place | null }>> {
    if (tables.length === 0) return new Map();
    const names = tables.map((t) => regclassName(t.schema, t.table));
    const oids = tables.map((t) => String(Math.trunc(t.oid ?? 0)));
    const sql = `SELECT s.i, ${shapeSql("to_regclass(s.n)")} AS shape, ${placeSql("s.o")} AS place ` +
      `FROM unnest(ARRAY[${names.join(", ")}]::text[], ARRAY[${oids.join(", ")}]::oid[]) WITH ORDINALITY AS s(n, o, i)`;
    for (let attempt = 1; ; attempt++) {
      const rows = pg !== undefined ? (await pg.query(sql)).rows
        : (await w!.runAndReadAll(`SELECT * FROM ${pq(sql)}`)).getRowsJS() as Array<[bigint | number | string, string | null, string | null]>;
      const out = new Map(rows.map(([i, shape, place]) => [tables[Number(i) - 1]!.source, { shape: shape ?? null, place: placeOf(place ?? null) }]));
      // its name no table, and its oid still at its name: two states of the catalog in one answer
      const torn = tables.filter((t) => { const p = out.get(t.source); return p?.shape === null && p.place?.schema === t.schema && p.place.table === t.table; });
      if (torn.length === 0) return out;
      if (attempt === PLACES_ATTEMPTS) throw new Error(`the database's catalog said ${torn.map((t) => t.source).join(", ")} both is and is not a table, ${PLACES_ATTEMPTS} times in a row (a rename committing as it was read): checked again at the next look`);
    }
  }

  /**
   * BEFORE A POLL, ITS TABLES' COLUMNS ON THE DATABASE (issue 977: a running Mason polled a table's old columns for ever,
   * and a column renamed or dropped failed every poll with the engine's Binder Error). A table whose shape differs from the
   * one its catalog read gave (`AddedTable.shape`) has its columns read again (`columnsChanged`), and is polled as it is
   * meanwhile only while every column its copy holds is still there — never when `strict` (a sync by hand answers what
   * it is now). One whose new columns were read and still are not its own (the sources file cannot take them) fails its
   * poll, said with why. A table built without a shape (a test's) is polled as it is.
   */
  private async shapeGate(w: DuckConnection, tables: readonly AddedTable[], strict: boolean): Promise<AddedTable[]> {
    const checked = tables.filter((t) => t.shape !== undefined);
    if (checked.length === 0 || this.onColumnsChanged === undefined) return [...tables];
    const places = await this.placesNow(w, checked);
    const out: AddedTable[] = [];
    for (const t of tables) {
      // ANOTHER TABLE TO THE RUN SINCE THE CALLER TOOK IT (issue 1241: a catch-up took a table, its name was swapped with
      // another's and read again while it waited, and it failed below and backed off for 5 minutes): never polled as the
      // caller took it, and planned again from the table as the run has it now (`setAgain`)
      if (this.tables.has(t.source) && this.tables.get(t.source)!.oid !== t.oid) continue;
      const p = places.get(t.source), shape = p?.shape;
      // ITS NAME IS NO TABLE NOW (issue 1199): renamed, moved to another schema or dropped. Never read by that name (its
      // poll failed with the engine's error at every interval): its catalog is read again, as a column change is, and
      // the run holds its entry until its name is a table again (src/cli/sources.ts `rereadSources`, `lookAtHeld`)
      if (nameGone(t.oid, shape)) {
        if (this.columnsChanged(t, null, p?.place ?? null)) continue;
        throw new Error(`${t.source} is not synced: ${goneWords(t, p?.place ?? null)}, and the sources file names it as ${t.source}. Its synced data serves as it was`);
      }
      // its shape as it was taken: a read again for another shape before it is over
      if (shape === t.shape) this.reshapedTo.delete(t.source);
      // the same, or gone from the database with no oid known (its poll fails, said as it always was)
      if (shape === undefined || shape === null || shape === t.shape) { out.push(t); continue; }
      const read = this.columnsChanged(t, shape);
      // each column its copy holds, by identity: a name now another column's (a swap, issue 1073) is not that column
      const held = this.movedFrom(this.asCopied(t), shape);
      if (!strict && held.length === 0) { out.push(t); continue; }
      // read again now, or read again since the caller took it (`setAgain`): planned again from the table as it is now
      if (read || this.setAgain(t)) continue;
      // read again for this shape already, and the run's tables still do not have it: the sources file cannot take it
      throw new Error(`${t.source}'s columns changed on the database (${shapeColumns(shape).join(", ")}), and its synced data holds ${held.length ? `${held.join(", ")}, which it no longer has as they were` : "others"}: ` +
        "the sources file cannot be read against them as it is (mason status says why), so the synced data serves as it was");
    }
    return out;
  }

  /**
   * A TABLE'S COLUMNS CHANGED ON THE DATABASE (`shape`, as it is now): said, as an event too, and read again by the run
   * (`onColumnsChanged`), which sets the tables — so `needsCopy` syncs it again whole with its columns now, serving its
   * old copy meanwhile. Once a shape: true when it is being read again now, false when it was read for this shape before.
   * A read that fails backs off as a failed copy does, and is tried again at its next poll or check after that.
   */
  private columnsChanged(t: AddedTable, shape: string | null, at: Place | null = null): boolean {
    if (this.reshaping.has(t.source)) return true;
    // a name that is no table now (issue 1199) is one shape of its own: read again once, as any other
    const key = shape ?? GONE_SHAPE;
    if (this.reshapedTo.get(t.source) === key || this.onColumnsChanged === undefined) return false;
    this.reshapedTo.set(t.source, key);
    if (shape === null) {
      const m = `${goneWords(t, at)}: its catalog is read again, and the sources file names it as ${t.source}, so it is held, its synced data served as it was, until it is ${t.source} again`;
      this.log(`${t.source}: ${m}`);
      this.event({ kind: "columns_changed", table: t.source, message: m });
      return this.readAgain(t);
    }
    // against the columns the catalog read last: a column the entry leaves out is no change of the copy's
    const was = t.shape !== undefined ? shapeColumns(t.shape) : this.asCopied(t).columns.map((c) => c.name), now = shapeColumns(shape);
    const gone = was.filter((c) => !now.includes(c)), added = now.filter((c) => !was.includes(c));
    // the same names on other columns (a swap, issue 1073), or a column dropped and added again under its name
    const placed = (s: string): string => JSON.stringify(shapeTuples(s).map((c) => [c.name, c.attnum]));
    const moved = t.shape !== undefined && placed(t.shape) !== placed(shape);
    // another table at its name (dropped and made again, or renamed into its place): another oid
    const other = t.shape !== undefined && shapeOid(t.shape) !== null && shapeOid(t.shape) !== shapeOid(shape);
    const what = other ? `it is another table of that name now (dropped and made again, or renamed into its place)${added.length || gone.length ? `, ${[added.length ? `${added.join(", ")} added` : "", gone.length ? `${gone.join(", ")} gone` : ""].filter(Boolean).join("; ")}` : ""}`
      : [added.length ? `${added.join(", ")} added` : "", gone.length ? `${gone.join(", ")} gone` : "",
        !added.length && !gone.length ? (moved ? "its names are on other columns now" : "a column's type changed") : ""].filter(Boolean).join("; ");
    const m = `its columns changed on the database (${what}): they are read again, and its synced data serves as it was until it is synced again whole with them`;
    this.log(`${t.source}: ${m}`);
    this.event({ kind: "columns_changed", table: t.source, message: m });
    return this.readAgain(t);
  }

  /** the run reads `t`'s catalog again, and the sources file against it (`onColumnsChanged`): `t` is not read meanwhile
   *  (`reshaping`), and a pass is kicked once it ends. True: it is being read again now */
  private readAgain(t: AddedTable): boolean {
    if (this.onColumnsChanged === undefined) return false;
    const done = this.onColumnsChanged([t.source]).catch((e: unknown) => {
      // tried again once its back-off ends: forgotten, so the next poll or check reads it again
      this.reshapedTo.delete(t.source);
      const when = this.backOff(t.source, 0);
      this.log(`${t.source}: its columns could not be read again (tried again after ${when}): ${this.errorText(e)}`);
    }).finally(() => {
      this.reshaping.delete(t.source);
      // its whole read, at once: a pass queues it (in replication mode nothing else runs one)
      if (!this.stopped) this.kick();
    });
    this.reshaping.set(t.source, done);
    return true;
  }

  /**
   * AFTER A READ FAILED, ITS TABLE'S SHAPE NOW (issue 977): a column dropped, renamed or retyped on the database while it
   * was read fails every attempt that names the old columns, so a shape that differs is read again (`columnsChanged`),
   * and the run's tables set again re-plan it — copied with its columns now, or polled again when they are its copy's.
   * A check that fails is said, and made again after its next attempt fails.
   *
   * Answers whether the table CHANGED UNDER THE READ, so its failure is the change's and no failure of its own (issues
   * 1216, 1241: a poll that met a table renamed between its check and its read logged `poll_failed`, and a catch-up
   * that met two tables' swapped names failed and backed off for 5 minutes, serving stale data): true when this check
   * started its table's catalog read again, or the run had set it again already (`setAgain`). The caller then says the
   * error in the log alone, records no failure and backs nothing off; the change is said where it is found. False when
   * nothing new explains it (the same shape, a change read again before, a check that failed): a failure, as ever, so
   * a table that fails for good still says so.
   */
  private async reshapeAfterFailure(w: DuckConnection, t: AddedTable): Promise<boolean> {
    if (this.setAgain(t)) return true;
    if (t.shape === undefined || this.onColumnsChanged === undefined || this.stopped) return false;
    try {
      const p = (await this.placesNow(w, [t])).get(t.source);
      // its name no table now (issue 1199: renamed while it was read): read again, and held by its entry until it is back
      if (nameGone(t.oid, p?.shape)) return this.columnsChanged(t, null, p?.place ?? null);
      if (p !== undefined && p.shape !== null && p.shape !== t.shape) return this.columnsChanged(t, p.shape);
      return false;
    } catch (e) {
      this.log(`${t.source}: its columns could not be checked after its sync failed (checked again after its next attempt): ${this.errorText(e)}`);
      return false;
    }
  }

  /**
   * A STREAM'S RELATION MESSAGE OF A REPLICATED TABLE (src/duck/stream.ts `relation`): its shape is checked at the next
   * pass (`work`) — at once when the relation's columns, their types or type modifiers are not its catalog shape's (a
   * column added, renamed, dropped or of another type: Mason's own publication names each table whole), else at most
   * once a minute (Postgres sends one again after any change of the table's definition, a VACUUM's statistics too; a
   * named publication's column list sends a narrower relation). A generated column Postgres never publishes before 18
   * is no difference.
   */
  private relationSeen(source: string, columns: readonly RelationColumn[]): void {
    const t = this.tables.get(source);
    if (t === undefined || !this.replicated(t) || this.stopped) return;
    // A TABLE HELD BY ITS ENTRY (issue 1074): looked at again at once, its definition having changed on the database
    // (Postgres sends a relation message after any change of it, before its next change)
    if (this.heldByEntry.has(source)) { void this.lookAtHeld([source]); return; }
    if (t.shape === undefined || this.onColumnsChanged === undefined) return;
    const generated = new Set(t.columns.filter((c) => c.generated).map((c) => c.name));
    const shape = shapeTuples(t.shape).filter((c) => !generated.has(c.name));
    const differs = shape.length !== columns.length || shape.some((c, i) => c.name !== columns[i]!.name || c.typeOid !== columns[i]!.typeOid || c.typmod !== columns[i]!.typmod);
    if (!differs && Date.now() - (this.relationCheckedAt.get(source) ?? 0) < 60_000) return;
    this.relationCheckedAt.set(source, Date.now());
    this.shapeChecks.add(source);
    this.kick();
  }

  /**
   * WHICH COLUMN IS WHICH, BY IDENTITY (issue 1073; src/duck/column-identity.ts), as the run's tables are set: each table's
   * columns held to what the run took of them before (`columnRecords`). A table whose entry would sync a column it left
   * out, under another name, is HELD (`unplaced`): said in the log, as an event and as its error while it is held (`state`:
   * `mason status`, the web page), with the line to write; not copied, polled, caught up or streamed, its synced data
   * served as it was. A replicated one is marked behind, so it is caught up by one poll once it is let go (the stream
   * skips its changes meanwhile). A table whose ENTRY the run cannot take (`entryHeld`, issue 1074) is held the same way,
   * as the run took it before, its record left as it was: what it syncs is decided again once its entry is fixed.
   * Every other table's record is written as taken. A copy recorded by a Mason before columns had numbers
   * takes them from its table now, where its names and types are the same: never read again for it.
   */
  private placeColumns(tables: readonly AddedTable[], confirmed: ReadonlyMap<string, string | undefined>, readOnly: boolean, entryHeld: ReadonlyMap<string, string>): void {
    const wasHeld = new Map(this.unplaced);
    this.unplaced.clear();
    // EVERY RECORD READ BEFORE ANY IS WRITTEN (issue 1080): two tables, or two schemas, that swap names bring each its
    // relation to the other's entry, so a table is placed against every record of its relation, its own entry's, the
    // other entries' and the ones no entry holds as its own any more (`formerRecords`)
    const owns = new Map(this.columnRecords);
    const formers = new Map(this.formerRecords);
    const carriedOf = (source: string, oid: number | undefined): CarriedRecord[] => {
      if (oid === undefined) return [];
      const out: CarriedRecord[] = [...owns].filter(([s, r]) => s !== source && r.oid === oid).map(([s, r]) => ({ ...r, from: s }));
      const f = formers.get(oid);
      if (f !== undefined) out.push({ oid, columns: f.columns, from: f.from });
      return out;
    };
    const writes: Array<[string, ColumnRecord]> = [];
    const adopted: Array<[string, SourceColumnInfo[]]> = [];
    // ANOTHER TABLE AT ITS NAME (the re-check of PR 1078: a table dropped and made again, or another renamed into its
    // place, failed every poll for ever): its synced data is another table's, so it is read again whole — its watermark
    // forgotten here and in the ledger, so a restart before that read ends reads it again too
    const replaced: string[] = [];
    // the relations a table is taken as now (their records are its own: no former record of them is kept), the records
    // of another relation a table leaves behind, and the records a table is held by that are not its own
    const takenOids = new Set<number>();
    const left: Array<[string, ColumnRecord]> = [];
    const heldBy: Array<[string, ColumnRecord, string]> = [];
    const unconfirmed: string[] = [];
    for (const t of tables) {
      const byEntry = entryHeld.get(t.source);
      if (byEntry !== undefined) { this.unplaced.set(t.source, byEntry); continue; }
      // A CONFIRMATION IS OF THE TABLE THE ADD SAW (the re-check of PR 1078): its oid, and each column's number, name and
      // type (its shape). Any of it changed since, and it is no confirmation: the table is placed as the run took it
      const asked = confirmed.has(t.source);
      const isConfirmed = asked && confirmed.get(t.source) === t.shape;
      if (asked && !isConfirmed) unconfirmed.push(t.source);
      const own = owns.get(t.source);
      const v = identityVerdict({ source: t.source, oid: t.oid, shape: t.shape, synced: t.columns.map((c) => c.name), entry: t.entry }, own, isConfirmed, readOnly, carriedOf(t.source, t.oid));
      if (v.kind === "held") {
        this.unplaced.set(t.source, v.why);
        // held by a record that is not its own (another entry's, or a name the table it replaced left out): what holds it
        // is kept by its relation, so a restart holds it the same; its own record stays as it is until it is taken
        if (own === undefined || own.oid !== v.record.oid) heldBy.push([t.source, v.record, v.conflicts.find((c) => c.from !== undefined)?.from ?? t.source]);
        continue;
      }
      if (v.kind === "taken") {
        takenOids.add(v.record.oid);
        if (JSON.stringify(v.record) !== JSON.stringify(own ?? null)) writes.push([t.source, v.record]);
        // its record of the relation it named before, which may be on the database under another name now: kept by its oid
        if (own !== undefined && own.oid !== v.record.oid && own.columns.some((c) => !c.synced)) left.push([t.source, own]);
      }
      if (v.kind === "taken" && v.replaced === true) {
        replaced.push(t.source);
        this.snapshots.delete(t.source);
        continue;
      }
      // A RECORD WITHOUT NUMBERS takes them from its table (src/duck/reread.ts `numberedFrom`, which `mason upgrade --check`
      // applies too, so it never lists such a table as read again)
      const copied = this.copiedColumns.get(t.source);
      const numbered = copied === undefined ? null : numberedFrom(copied, t.columns);
      if (numbered !== null) {
        this.copiedColumns.set(t.source, numbered);
        this.copiedAs.set(t.source, columnsKey(numbered));
        adopted.push([t.source, numbered]);
      }
    }
    for (const [source, r] of writes) this.columnRecords.set(source, r);
    // THE FORMER RECORDS (issue 1080): what a table left behind and what holds a table, by relation, every column any of
    // them left out kept out; a relation a table is taken as now has its record as that table's own
    const next = new Map(formers);
    const keep = (oid: number, columns: readonly RecordedColumn[], from: string, holder: string | null): void => {
      const before = next.get(oid);
      next.set(oid, before === undefined ? { columns: [...columns], from, heldBy: holder } : { columns: unionOut(before.columns, columns), from: before.from, heldBy: holder ?? before.heldBy });
    };
    for (const [source, r] of left) keep(r.oid, r.columns, source, null);
    for (const [source, r, from] of heldBy) keep(r.oid, r.columns, from, source);
    for (const oid of takenOids) next.delete(oid);
    const formerWrites: Array<[number, FormerRecord | null]> = [];
    for (const [oid, f] of next) if (JSON.stringify(f) !== JSON.stringify(formers.get(oid) ?? null)) formerWrites.push([oid, f]);
    for (const oid of formers.keys()) if (!next.has(oid)) formerWrites.push([oid, null]);
    for (const [oid, f] of formerWrites) { if (f === null) this.formerRecords.delete(oid); else this.formerRecords.set(oid, f); }
    const held = [...this.unplaced].filter(([s, why]) => wasHeld.get(s) !== why);
    const letGo = [...wasHeld].filter(([s]) => this.tables.has(s) && !this.unplaced.has(s));
    for (const source of unconfirmed) this.log(`${source}: the entry mason add wrote is not taken as confirmed: the table changed on the database after the add read it, so its columns are placed as the run took them before`);
    if (writes.length === 0 && adopted.length === 0 && held.length === 0 && letGo.length === 0 && formerWrites.length === 0) return;
    for (const source of replaced) this.log(`${source}: it is another table of that name on the database now (dropped and made again, or renamed into its place): it is read again whole, and its synced data serves as it was meanwhile`);
    for (const [source, why] of held) { this.log(`${source}: ${why}`); this.event({ kind: "columns_changed", table: source, message: why }); }
    for (const [source] of letGo) { this.log(`${source}: its columns are placed again, so it is synced again`); this.retries.delete(source); }
    void this.onWriter(async () => {
      // the held replicated tables marked behind: the stream skips a held table's changes, caught up by one poll once it
      // is let go
      const marks: string[] = [];
      for (const [source, why] of held) {
        const t = this.tables.get(source), st = this.states.get(source);
        if (t === undefined || st === undefined || this.unplaced.get(source) !== why) continue;
        if (this.replicated(t) && st.phase === "copied" && !this.behind.has(source)) marks.push(source);
      }
      const mark = "after it was held for its columns";
      // ONE TRANSACTION (the re-check of PR 1078): a stop between a record and the watermark it goes with read the two apart
      const w = this.store.writer;
      await w.run("BEGIN TRANSACTION");
      try {
        for (const [source, r] of writes) await w.run(`INSERT OR REPLACE INTO ${MASON_SCHEMA}.column_identity VALUES (${literal(source)}, ${r.oid}, ${literal(JSON.stringify(r.columns))}::JSON)`);
        for (const [oid, f] of formerWrites) {
          if (f === null) await w.run(`DELETE FROM ${MASON_SCHEMA}.column_identity_former WHERE oid = ${oid}`);
          else await w.run(`INSERT OR REPLACE INTO ${MASON_SCHEMA}.column_identity_former VALUES (${oid}, ${literal(JSON.stringify(f.columns))}::JSON, ${literal(f.from)}, ${f.heldBy === null ? "NULL" : literal(f.heldBy)})`);
        }
        for (const [source, c] of adopted) await w.run(`UPDATE ${MASON_SCHEMA}.copy_state SET columns = ${literal(JSON.stringify(c))}::JSON WHERE source = ${literal(source)}`);
        for (const source of replaced) await w.run(`DELETE FROM ${MASON_SCHEMA}.poll_state WHERE source = ${literal(source)}`);
        for (const source of marks) await w.run(`INSERT OR REPLACE INTO ${MASON_SCHEMA}.catch_up VALUES (${literal(source)}, ${literal(mark)}, now())`);
        await w.run("COMMIT");
      } catch (e) {
        await w.run("ROLLBACK");
        throw e;
      }
      for (const source of marks) { this.behind.set(source, { why: mark }); this.held.delete(source); }
      this.refreshStreamed();
    }).catch((e: unknown) => {
      // a record not written is read as it was at the next start: a held table is held again then, a column taken stays as it was
      this.log(`which column is which could not be recorded (said again at the next change): ${this.errorText(e)}`);
    }).finally(() => { if (letGo.length && !this.stopped) this.kick(); });
  }

  /** THE COLUMNS A READ OF `t` NAMES, BY IDENTITY: its table's oid and each column's number — a copy recorded by a Mason
   *  before numbers takes them from its table as the run took it, by name (`placeColumns` holds the two to the same
   *  names). Null when they are not known (a test's table) */
  private identityOf(t: AddedTable): { oid: number; columns: Array<{ attnum: number; name: string }> } | null {
    const now = this.tables.get(t.source);
    const oid = t.oid ?? now?.oid;
    if (oid === undefined) return null;
    const columns: Array<{ attnum: number; name: string }> = [];
    for (const c of t.columns) {
      const attnum = c.attnum ?? now?.columns.find((x) => x.name === c.name)?.attnum;
      if (attnum === undefined) return null;
      columns.push({ attnum, name: c.name });
    }
    return { oid, columns };
  }

  /** the columns of `t` a shape no longer has as they were: by number and name, or by name where the numbers are not known */
  private movedFrom(t: AddedTable, shape: string): string[] {
    const now = shapeTuples(shape), id = this.identityOf(t);
    if (id === null) return t.columns.filter((c) => !now.some((x) => x.name === c.name)).map((c) => c.name);
    // another table at its name: none of its columns is one the copy holds
    const oid = shapeOid(shape);
    if (oid !== null && oid !== id.oid) return id.columns.map((c) => c.name);
    return id.columns.filter((c) => !now.some((x) => x.attnum === c.attnum && x.name === c.name)).map((c) => c.name);
  }

  /**
   * AFTER A READ OF `t`, IN ITS TRANSACTION (issue 1073): each column it named is still the column meant (`identitySql`,
   * src/cdc/shape.ts), asked under the lock the read holds, so no rename can come between. A column renamed since the
   * tables were set may be another column's values under its name (a swap served a salary as `a`): the read fails,
   * nothing of it written, and the table's columns are read again at the next pass, which places them (`placeColumns`).
   */
  private async readStillPlaced(c: DuckConnection, t: AddedTable, what: string): Promise<void> {
    const id = this.identityOf(t);
    if (id === null) return;
    const same = (await c.runAndReadAll(`SELECT * FROM ${pq(identitySql(t.schema, t.table, id.oid, id.columns))}`)).getRowsJS()[0]?.[0];
    if (same === true) return;
    this.shapeChecks.add(t.source);
    this.kick();
    throw new Error(`${t.source}'s columns were renamed on the database while ${what} read it, so a column it names may hold another column's values: ` +
      "nothing of this read is written, and its columns are read again");
  }

  /** WHAT THE STREAM HOLDS A TABLE'S RELATION TO (`relationMoved`, src/duck/stream.ts): its oid and its every column, by
   *  number, as the run took them — a generated one, or one a named publication's column list leaves out, may be absent
   *  from a relation. Nothing for a table built without its oid or shape (a test's) */
  private relationOf(t: AddedTable): Pick<StreamedTable, "relation"> {
    const cols = t.shape === undefined ? [] : shapeTuples(t.shape);
    if (t.oid === undefined || cols.length === 0 || cols.some((c) => !Number.isInteger(c.attnum))) return {};
    const listed = this.publishedColumns.get(t.source);
    return { relation: { oid: t.oid, columns: cols.map((c) => ({ name: c.name, skippable: c.generated || (listed !== undefined && !listed.includes(c.name)) })) } };
  }

  /** an added table with no copy to keep current (never copied, or to be copied again: its columns changed, a numeric
   *  outgrew its copy, or its copy is in a retired layout, `RETIRED_LAYOUT`). A table a named publication does not carry (`unpublished`) needs one too, but waits for
   *  its owner, never for the interval: its callers skip it */
  private needsCopy(t: AddedTable): boolean {
    // the one decision, src/duck/reread.ts's, which `mason upgrade --check` applies to a running Mason's facts too
    return wholeRead({ phase: this.states.get(t.source)?.phase, watermark: this.snapshots.has(t.source), copiedAs: this.copiedAs.get(t.source), retired: this.retired.get(t.source) }, t.columns) !== null;
  }

  /**
   * WHETHER THE RUN HAS SET THIS TABLE AGAIN SINCE THE CALLER TOOK IT (issues 1216, 1241): its catalog read again, so the
   * run's table has another oid or shape than `t`. A read planned from `t` is stale: never made, never said as a failure,
   * and planned again from the table as the run has it now. The one test of it, which `shapeGate`, a catch-up and a
   * sync by hand ask.
   */
  private setAgain(t: AddedTable): boolean {
    const now = this.tables.get(t.source);
    return now !== undefined && (now.oid !== t.oid || now.shape !== t.shape);
  }

  /**
   * THE TABLE AS ITS COPY HOLDS IT: its columns the copy's own (`copiedColumns`), the rest the added table's. Every write to a
   * copy — a stream batch, the changes held during a catch-up, an unchanged-TOAST update, a delete by key, a catch-up poll
   * — is shaped by it, never by the added columns of the moment (which change while a copy runs, as on the test server)
   * nor by what pgoutput's relation carries. A table not copied yet is as it is added. While a whole sync's side table is
   * caught up before its swap (`sideColumns`), its columns: nothing writes the old copy then, and what the stream holds
   * is written into the side table once it is swapped in.
   */
  private asCopied(t: AddedTable): AddedTable {
    const columns = this.sideColumns.get(t.source) ?? this.copiedColumns.get(t.source);
    return columns === undefined ? t : { ...t, columns };
  }

  /**
   * REPLICATION, BEFORE A PASS COPIES: the publication carries every replicated table, and the slot exists — so a table
   * copied now has its changes in the stream from before it joins (src/duck/stream.ts "why replaying is safe"). A slot
   * made now, or one this copy has no record of, carries nothing from before it: the tables already copied are caught
   * up by one poll each before the stream applies their changes (`behind`, recorded before the slot is made).
   * A slot Postgres invalidated (`wal_status = lost`, past `max_slot_wal_keep_size`) lost changes: it is dropped and
   * made again, and the copies are caught up the same way.
   */
  private async prepareReplication(): Promise<void> {
    const r = this.replication!;
    const tables = this.replicatedTables();
    const pg = await PgConnection.connect(this.pgOptions());
    try {
      // EACH ONE WHOSE NAME IS NO TABLE NOW (issue 1199: renamed, moved to another schema, dropped) is read again, so the
      // run holds its entry (`columnsChanged`), before the publication is set. Postgres keeps a table in a publication
      // by its oid, so Mason's own names a renamed one as it is now, never dropped from it and added back (a transaction
      // open across that could reach neither the stream nor the catch-up's poll); a dropped one is in no publication;
      // a named one is not checked for it (a gap there would say a wrong ALTER PUBLICATION … ADD TABLE)
      // A NAME THAT IS ANOTHER TABLE NOW (issue 1208: dropped and made again, or another renamed into its place) is read
      // again whole as that table: marked behind meanwhile, and named here by its name, so Mason's own publication
      // carries the new table and a named one that does not is said as its gap. Both are acted on as a look's are
      // (`placesMoved`), and this is a look: a streamed table is current as of it (`placesLookedAt`)
      const looked = tables.filter((t) => this.looksAt(t));
      const lookedAt = Date.now();
      const places = await this.placesNow(null, looked, pg);
      this.placesLookedAt = lookedAt;
      this.placesMoved(looked.filter((t) => !this.unplaced.has(t.source)), places);
      const gone = new Map<string, Place | null>();
      for (const t of looked) {
        const p = places.get(t.source);
        if (nameGone(t.oid, p?.shape)) gone.set(t.source, p?.place ?? null);
      }
      const named = tables.flatMap((t): AddedTable[] => {
        if (!gone.has(t.source)) return [t];
        const at = gone.get(t.source)!;
        return at === null ? [] : [{ ...t, schema: at.schema, table: at.table, source: `${at.schema}.${at.table}` }];
      });
      const identities = new Map((await pg.query(`SELECT n.nspname || '.' || c.relname, c.relreplident FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace ` +
        `WHERE n.nspname || '.' || c.relname IN (${tables.map((t) => pgLiteral(t.source)).join(", ")})`)).rows.map((x) => [x[0]!, x[1]!] as const));
      // a table that identifies no row would make the app's own UPDATEs and DELETEs on it fail once a publication of
      // updates carries it: never added
      const nothing = tables.filter((t) => identities.get(t.source) === "n").map((t) => t.source);
      if (nothing.length) {
        throw new Error(`${nothing.join(", ")} ${nothing.length === 1 ? "has" : "have"} REPLICA IDENTITY NOTHING: a publication carrying ${nothing.length === 1 ? "it" : "them"} ` +
          `would make the app's own UPDATEs and DELETEs fail, so Mason does not replicate ${nothing.length === 1 ? "it" : "them"}. Give ${nothing.length === 1 ? "its entry" : "their entries"} ` +
          `sync: poll <interval> (poll 5m) in the sources file, or ALTER TABLE … REPLICA IDENTITY DEFAULT on the database`);
      }
      if (r.owned) { if (named.length) await this.ensurePublication(pg, named); }
      else await this.verifyPublication(pg, tables.filter((t) => !gone.has(t.source)));
      const slot = await readSlot(pg, r.slot);
      if (slot.exists && slot.walStatus === "lost") {
        this.log(`replication slot ${r.slot} was invalidated by the database (wal_status lost: it held more WAL than max_slot_wal_keep_size), so changes are missing from it: made again, and the synced tables caught up by one poll`);
        if (slot.active) throw new Error(`replication slot ${r.slot} is lost and still in use by pid ${slot.activePid}`);
        await dropSlot(pg, r.slot);
      } else if (slot.exists && slot.plugin !== "pgoutput") {
        throw new Error(`replication slot ${r.slot} exists with the plugin ${slot.plugin}, not pgoutput: it is not Mason's (drop it, or name another project)`);
      }
      const making = !slot.exists || slot.walStatus === "lost";
      // the replicated tables already copied: the slot carries nothing from before it (a polled one is the poll's)
      const copiedNow = (): AddedTable[] => tables.filter((t) => this.states.get(t.source)?.phase === "copied" && this.snapshots.has(t.source));
      const record = async (copied: readonly AddedTable[]): Promise<void> => {
        const w = this.store.writer;
        await w.run("BEGIN TRANSACTION");
        try {
          await w.run(`INSERT OR REPLACE INTO ${MASON_SCHEMA}.stream_state VALUES ($1, '0/0', now())`, [r.slot]);
          for (const t of copied) await w.run(`INSERT OR REPLACE INTO ${MASON_SCHEMA}.catch_up VALUES (${literal(t.source)}, 'after the slot was made', now())`);
          await w.run("COMMIT");
        } catch (e) {
          await w.run("ROLLBACK");
          throw e;
        }
      };
      if (making) {
        // A SLOT ABOUT TO BE MADE: its tables' catch-ups are DURABLE before it exists — the slot's record at 0/0 and a
        // catch_up row each, committed first (issue 893's review, B1: written only after it, a run killed between the
        // two met at its next start a slot of the name its old record knew and streamed it with no catch-up). And no
        // catch-up ends one of them while it is being made (`makingSlot`, `catchUp`): a catch-up's poll before the slot
        // exists may precede a transaction the slot's creation waits for, which then reaches neither (the second
        // review: a copy's catch-up queued meanwhile took a mark set before the slot and cleared it). The marks a
        // catch-up must clear are set only once the slot exists, below
        await this.onWriter(async () => { await record(copiedNow()); this.makingSlot = true; });
        try {
          const repl = await PgConnection.connect({ ...this.pgOptions(), replication: true });
          try { this.log(`made replication slot ${r.slot} at ${await createSlot(repl, r.slot)} (it holds the database's WAL until Mason reads it: mason destroy drops it, and so does a sources file in which no table's sync is replication)`); }
          finally { repl.close(); }
          this.onReplication?.(true);
        } catch (e) {
          await this.onWriter(async () => { this.makingSlot = false; });
          throw e;
        }
      }
      if (making || !this.slotKnown) {
        // THE SLOT EXISTS (made now, or one this copy has no record of): every replicated table copied by now is marked
        // behind with a mark of its own, so a catch-up that took an earlier one counts for nothing, and is caught up by
        // one poll from here — durable again, as a catch-up ended while the slot was made kept its row
        await this.onWriter(async () => {
          const copied = copiedNow();
          try { await record(copied); }
          catch (e) {
            // a slot made now: its tables' rows were committed before it and no catch-up ended one since, so a restart
            // still catches them up — said, and this run marks them all the same, never leaving the slot's flag set
            // (a flag left set ended no catch-up for the rest of the run: the table polled whole again and again).
            // One this copy has no record of: thrown, and marked at the next pass
            if (!making) throw e;
            this.log(`replication slot ${r.slot}: its tables' catch-ups could not be recorded again after it was made (the ones recorded before it stand, so a restart catches them up): ${this.errorText(e)}`);
          }
          this.makingSlot = false;
          this.appliedLsn = 0n;
          this.slotKnown = true;
          for (const t of copied) this.behind.set(t.source, { why: "after the slot was made" });
          this.refreshStreamed();
        });
      }
      // the transactions the catch-ups wait for, checked (after a slot's creation, which itself waits for every one)
      await this.settleWriters(pg);
    } finally { pg.close(); }
    await this.onWriter(() => this.settlePrepared(tables));
  }

  /**
   * WHAT A PASS'S PUBLICATION CHECK SETTLES, ON THE WRITER'S TURN (`prepareReplication`, once the publication and slot are
   * as they should be): a table a named publication does not carry is refused on its own line (a copy it never had is
   * failed), the others go on; a table it carries AGAIN has that gap's error cleared, and a table never copied the last
   * pass's failure to prepare. NOTHING ELSE: a copy whose stream failed, or that the failed preparation left behind, is
   * current again only once the stream applies a batch with a position (`applyChanges`) — the publication being right
   * says nothing of whether its changes are in the copy, and a pass runs while the stream waits out its back-off.
   */
  private async settlePrepared(tables: readonly AddedTable[]): Promise<void> {
    for (const t of tables) {
      const st = this.states.get(t.source)!;
      const gap = this.unpublished.get(t.source);
      if (gap !== undefined) {
        const error = `replication: ${gap}`;
        if (st.error !== error) { this.log(`${t.source} is not synced or streamed: ${error}`); this.event({ kind: "stream_failed", table: t.source, message: `not synced or streamed: ${error}` }); }
        this.gapErrors.set(t.source, error);
        await this.record({ ...st, phase: st.phase === "copied" ? "copied" : "failed", error });
        continue;
      }
      const gapClosed = this.gapErrors.get(t.source);
      this.gapErrors.delete(t.source);
      if (st.error === null) continue;
      if (st.error === gapClosed || (st.phase !== "copied" && st.error === this.wholeFailure.prepare)) await this.record({ ...st, error: null });
    }
    // a table the publication does not carry was never streamed: its last sync is its copy's or its poll's, never
    // the stream's time a start credited it with (`readSynced` at `open`, before the publication was read)
    const credited = tables.filter((t) => this.unpublished.has(t.source) && this.synced.get(t.source)?.by === "stream").map((t) => t.source);
    if (credited.length) await this.readSynced(new Set(credited));
    // a table the publication stopped carrying leaves the stream; one it carries now may join
    this.refreshStreamed();
  }

  /**
   * A publication the operator NAMED: read as it is, verified, never created, altered or dropped (src/duck/publication.ts).
   * One that cannot be read through at all refuses the pass; a table it does not carry is left out of the copy and the
   * stream (`unpublished`), every other table going on.
   */
  private async verifyPublication(pg: PgConnection, tables: readonly AddedTable[]): Promise<void> {
    const name = this.replication!.publication;
    const described = await readNamedPublication(pg, name, tables);
    const v = namedPublicationVerdict(described, tables);
    if (v.refused !== null) throw new Error(v.refused);
    // what its column lists carry: the stream holds each listed table's relation to them (`relationOf`)
    this.publishedColumns.clear();
    for (const [source, d] of described.tables) if (d.columnList === true && d.published !== null) this.publishedColumns.set(source, d.published);
    this.unpublished.clear();
    for (const [source, m] of v.tables) this.unpublished.set(source, m);
    if (v.noTruncate && !this.truncateSaid) {
      this.log(`publication ${name} does not publish truncate: a TRUNCATE on the database does not reach the synced data (the poll's count would see it: sync: poll <interval> on its entry)`);
      this.truncateSaid = true;
    }
    // a column list is accepted (the publication is its owner's), and what it costs them is said once a run, per table
    const listed = v.listsColumns.filter((t) => !this.columnListSaid.has(t));
    if (listed.length) {
      this.log(columnListText(name, listed));
      for (const t of listed) this.columnListSaid.add(t);
    }
  }

  /**
   * Mason's own publication made, or re-pointed, to carry exactly the added tables, with inserts, updates, deletes and
   * truncates, EACH TABLE WHOLE: never a column list, on any Postgres version, whatever the table's entry syncs.
   * A column list (Postgres 15+) makes the database refuse the application's own `ALTER TABLE … DROP COLUMN` of a listed
   * column, and never publishes a column added later. So the stream carries every column, and the ones the synced table
   * does not hold (an `exclude:`, a `columns:` entry) are dropped as they arrive (`projectTuple`, src/duck/stream.ts),
   * never stored, logged or served. A publication an earlier Mason made with column lists is re-pointed to whole tables
   * at the next pass, once. docs/DESIGN.md "Mason's own publication names each table whole" (2026-11-14) has why, and
   * what was weighed: do not bring a column list back without the owner's decision.
   */
  private async ensurePublication(pg: PgConnection, tables: readonly AddedTable[]): Promise<void> {
    const name = this.replication!.publication;
    const lists = Number((await pg.query("SHOW server_version_num")).rows[0]?.[0] ?? 0) >= 150000;
    const flags = (await pg.query(`SELECT pubinsert AND pubupdate AND pubdelete AND pubtruncate, puballtables FROM pg_publication WHERE pubname = ${pgLiteral(name)}`)).rows[0];
    // each table it carries, and whether it lists columns (a column list exists from Postgres 15: before, none can)
    const now = new Map((await pg.query(lists
      ? `SELECT n.nspname || '.' || c.relname, r.prattrs IS NOT NULL FROM pg_publication_rel r JOIN pg_publication p ON p.oid = r.prpubid JOIN pg_class c ON c.oid = r.prrelid ` +
        `JOIN pg_namespace n ON n.oid = c.relnamespace WHERE p.pubname = ${pgLiteral(name)}`
      : `SELECT schemaname || '.' || tablename, 'f' FROM pg_publication_tables WHERE pubname = ${pgLiteral(name)}`)).rows.map((x) => [x[0]!, x[1] === "t"] as const));
    const listed = [...now].filter(([, l]) => l).map(([t]) => t).sort();
    const same = flags !== undefined && flags[0] === "t" && flags[1] === "f" && now.size === tables.length && listed.length === 0 && tables.every((t) => now.has(t.source));
    if (same) return;
    const list = tables.map((t) => `${pgIdent(t.schema)}.${pgIdent(t.table)}`).join(", ");
    if (flags === undefined) {
      await pg.query(`CREATE PUBLICATION ${pgIdent(name)} FOR TABLE ${list} WITH (publish = 'insert, update, delete, truncate')`);
      this.log(`made publication ${name} for ${tables.map((t) => t.source).join(", ")}`);
    } else {
      if (flags[1] === "t") throw new Error(`publication ${name} is FOR ALL TABLES: it is not the one Mason made (drop it, or name another project)`);
      await pg.query(`ALTER PUBLICATION ${pgIdent(name)} SET TABLE ${list}`);
      await pg.query(`ALTER PUBLICATION ${pgIdent(name)} SET (publish = 'insert, update, delete, truncate')`);
      this.log(`re-pointed publication ${name} at ${tables.map((t) => t.source).join(", ")}: the tables whose sync is replication` +
        (listed.length ? `, each named whole (an earlier Mason listed the columns of ${listed.join(", ")}, which made the database refuse ALTER TABLE … DROP COLUMN of them; the columns Mason does not sync now arrive and are dropped, never stored)` : ""));
    }
    // VERIFIED, never assumed: what the publication carries is what the database says it does
    const carried = (await pg.query(`SELECT schemaname || '.' || tablename FROM pg_publication_tables WHERE pubname = ${pgLiteral(name)}`)).rows.map((x) => x[0]!).sort();
    const wanted = tables.map((t) => t.source).sort();
    if (carried.join("\n") !== wanted.join("\n")) {
      throw new Error(`publication ${name} carries ${carried.join(", ") || "no table"} after it was set to ${wanted.join(", ")} (Mason bug: report it, with mason logs)`);
    }
    if (lists) {
      const still = (await pg.query(`SELECT n.nspname || '.' || c.relname FROM pg_publication_rel r JOIN pg_publication p ON p.oid = r.prpubid JOIN pg_class c ON c.oid = r.prrelid ` +
        `JOIN pg_namespace n ON n.oid = c.relnamespace WHERE p.pubname = ${pgLiteral(name)} AND r.prattrs IS NOT NULL ORDER BY 1`)).rows.map((x) => x[0]!);
      if (still.length) throw new Error(`publication ${name} still lists columns of ${still.join(", ")} after it was set to whole tables (Mason bug: report it, with mason logs)`);
    }
  }

  /**
   * THE TRANSACTIONS THAT WRITE A TABLE, READ NOW ON A CONNECTION OF ITS OWN (issue 1212; src/duck/publication.ts
   * `writersSql`): read after the publication carries the table, however it came to (Mason's own set to carry it, a named
   * one its owner changed, a run before this one), so every transaction that wrote it before it joined and is still
   * open is among them. One more check at once (`openSql`) only on a standby: there `pg_locks` names none of them
   */
  private async readWriters(pg: PgConnection, t: AddedTable): Promise<{ wait: WriterWait; over: boolean }> {
    const text = (await pg.query(writersSql(`${pgIdent(t.schema)}.${pgIdent(t.table)}`))).rows[0]?.[0];
    if (typeof text !== "string") throw new Error("the read of the transactions that write the table answered no value");
    const wait = writersOf(text, Date.now());
    // on a primary the ids just read are open: none, and it is over; some, and it is checked again at its time
    if (!wait.standby) {
      wait.checkAt = wait.since + writersRecheckMs(wait, wait.since);
      return { wait, over: wait.xids.length === 0 };
    }
    return { wait, over: await this.writersOverOn(pg, wait) };
  }

  /** one check of a wait for writers (`openSql`): whether all have ended; when not, its next check is timed */
  private async writersOverOn(pg: PgConnection, wait: WriterWait): Promise<boolean> {
    const text = (await pg.query(openSql(wait.xids))).rows[0]?.[0];
    if (typeof text !== "string") throw new Error("the check of the transactions that write the table answered no value");
    if (writersOver(wait, openNowOf(text))) return true;
    const at = Date.now();
    wait.checkAt = at + writersRecheckMs(wait, at);
    return false;
  }

  /**
   * MAY A CATCH-UP OF A REPLICATED TABLE POLL NOW (`catchUp`): only once every transaction that wrote the table when its
   * mark's catch-up first began has ended. Read once a mark (`writerWaits`), so a busy table's later writers never hold
   * it back; checked again here, and at each pass (`checkWriters`). Said once in the log while it waits
   */
  private async writersOverNow(t: AddedTable, mark: { why: string }): Promise<boolean> {
    const known = this.writerWaits.get(t.source);
    if (known !== undefined && known.mark === mark && known.over) return true;
    const pg = await PgConnection.connect(this.pgOptions());
    let w: { mark: { why: string }; wait: WriterWait; over: boolean };
    try {
      if (known !== undefined && known.mark === mark) w = { ...known, over: await this.writersOverOn(pg, known.wait) };
      else w = { mark, ...(await this.readWriters(pg, t)) };
    } finally { pg.close(); }
    this.writerWaits.set(t.source, w);
    if (!w.over && !w.wait.said) {
      w.wait.said = true;
      this.log(`${t.source}: ${this.writersWords(w.wait)}`);
    }
    return w.over;
  }

  /**
   * THE WRITERS THE CATCH-UPS WAIT FOR, CHECKED AT A PASS (issue 1212): one `openSql` read of their ids, on the pass's
   * connection. A wait that is over lets its catch-up be queued (`work`); one whose table is no longer behind on its mark,
   * or no longer replicated, is dropped (a poll reads every row written since its watermark, whenever it committed).
   */
  private async checkWriters(pg: PgConnection): Promise<void> {
    for (const [source, w] of this.writerWaits) {
      const t = this.tables.get(source);
      if (t === undefined || !this.replicated(t) || this.behind.get(source) !== w.mark) this.writerWaits.delete(source);
    }
    const pending = [...this.writerWaits].filter(([, w]) => !w.over);
    if (pending.length === 0) return;
    const text = (await pg.query(openSql([...new Set(pending.flatMap(([, w]) => w.wait.xids))]))).rows[0]?.[0];
    if (typeof text !== "string") throw new Error("the check of the transactions that write the tables answered no value");
    const now = openNowOf(text);
    const at = Date.now();
    for (const [source, w] of pending) {
      if (this.writerWaits.get(source) !== w) continue;
      if (writersOver(w.wait, now)) {
        w.over = true;
        this.log(`${source}: the transactions that wrote it when its catch-up began have ended: it is caught up by one poll`);
      } else w.wait.checkAt = at + writersRecheckMs(w.wait, at);
    }
  }

  /** a pass's check of the writers (`prepareReplication`): one that fails leaves them waited for (fail closed), said
   *  once in its words, and never fails the pass, which starts the stream for every other table */
  private async settleWriters(pg: PgConnection): Promise<void> {
    try { await this.checkWriters(pg); this.writerCheckFailed = null; }
    catch (e) {
      const m = messageOf(e);
      const waiting = [...this.writerWaits].filter(([, w]) => !w.over).map(([s]) => s);
      if (this.writerCheckFailed !== m) this.log(`replication: the transactions that write ${waiting.join(", ") || "the tables"} could not be checked ` +
        `(${waiting.length === 1 ? "it stays" : "they stay"} behind until they are, checked again at the next pass): ${this.errorText(e)}`);
      this.writerCheckFailed = m;
    }
  }

  /** a replicated table whose catch-up waits for the transactions that write it (`writerWaits`, on its mark now) */
  private writersPending(t: AddedTable): boolean {
    const w = this.writerWaits.get(t.source);
    return w !== undefined && !w.over && this.replicated(t) && this.behind.get(t.source) === w.mark;
  }

  /** what a wait for writers is, in the reader's words: on its line (`streamTable`) and once in the log */
  private writersWords(w: WriterWait): string {
    const n = w.xids.length, one = n === 1;
    const which = n === 0 ? "transactions that write it may be open on the database (it is a standby)" : one ? "a transaction that writes it is open on the database" : `${n} transactions that write it are open on the database`;
    return `${which}, and Postgres never publishes what a transaction wrote before its table was added to the publication: ` +
      `it is caught up by one poll once ${one ? "it ends" : "they end"} (checked again within 30 s)`;
  }

  /**
   * WHETHER A WHOLE SYNC'S CATCH-UP POLL, ABOUT TO BEGIN, WILL COVER ITS TABLE (`catchUpSide`): no transaction that writes
   * it is open now. A read that fails cannot tell: not covered (fail closed), said
   */
  private async writersOpenNow(t: AddedTable): Promise<boolean> {
    try {
      const pg = await PgConnection.connect(this.pgOptions());
      try { return !(await this.readWriters(pg, t)).over; } finally { pg.close(); }
    } catch (e) {
      this.log(`${t.source}: the transactions that write it could not be read (it stays behind, and its catch-up reads them again): ${this.errorText(e)}`);
      return true;
    }
  }

  /**
   * THE PUBLICATION THE SOURCES FILE NAMES NOW, while the run is up (issue 1247: named from the web page or by `mason
   * publication`, or the file edited by hand): read from the next pass on, with no restart. A run that cannot stream (the
   * demo's) has none to switch. The same one is nothing to do.
   */
  usePublication(next: SyncReplication): void {
    if (this.replication === null || this.stopped) return;
    const same = (r: SyncReplication): boolean => r.slot === next.slot && r.publication === next.publication && r.owned === next.owned;
    if (same(this.switchTo ?? this.replication)) return;
    this.switchTo = same(this.replication) ? undefined : next;
    this.switchWaitSaid = null;
    this.kick();
  }

  /**
   * A SWITCH OF THE PUBLICATION, at the start of a pass (`usePublication`): as a start does it (src/cli/replication-mode.ts
   * `staleReplication`, issue 893), the slot made under the publication read before is dropped, verified gone, with
   * Mason's own publication when that was the one read. A slot resumed under another publication decodes a transaction
   * open across its creation without it. The pass then makes the slot anew under the new one, and catches each replicated
   * table up by one poll (`prepareReplication`). With no slot made, the new one is simply read from now on.
   *
   * IT WAITS while a replicated table is being synced whole, caught up or compacted, or is queued for it: each of those
   * holds the stream's changes, which a dropped slot would lose. A pass runs again every interval while it waits
   * (`nextPassDelay`), and what it waits for is said once. Its failure is the pass's, and it is tried again at the next.
   */
  private async switchPublication(): Promise<unknown> {
    const next = this.switchTo;
    if (next === undefined || this.replication === null) return null;
    const was = this.replication;
    if (this.slotKnown || this.stream !== null) {
      const busy = (s: string, k: RebuildKind): boolean => k !== "lookup" && k !== "generated" && this.tables.get(s) !== undefined && this.replicated(this.tables.get(s)!);
      const waitsFor = [...(this.rebuildingNow !== null && busy(this.rebuildingNow.source, this.rebuildingNow.kind) ? [this.rebuildingNow.source] : []),
        ...[...this.queued].filter(([s, r]) => busy(s, r.kind)).map(([s]) => s)];
      if (waitsFor.length) {
        const said = `publication ${next.publication} is read once the sync of ${[...new Set(waitsFor)].join(", ")} ends: switching drops the slot, which holds their changes until then`;
        if (said !== this.switchWaitSaid) { this.log(said); this.switchWaitSaid = said; }
        return null;
      }
      try { await this.retireReplication(`publication ${next.publication} is read now, in place of ${was.publication}, so the slot made under it goes`); }
      catch (e) { return new Error(`publication ${next.publication} is named now, but replication slot ${was.slot} could not be dropped to read it (tried again at the next pass): ${this.errorText(e)}`); }
    }
    this.replication = next;
    this.switchTo = undefined;
    this.switchWaitSaid = null;
    // a named publication's gaps are found again under the new one (`verifyPublication`)
    this.unpublished.clear();
    this.log(`reading publication ${oneLine(next.publication)}${next.owned ? ", Mason's own" : ", read as it is, never altered"}, from now on`);
    return null;
  }

  /**
   * NO TABLE'S SYNC IS REPLICATION ANY MORE (at the start that finds none, or live when the last one leaves): the stream
   * stopped, the slot dropped — it holds the database's WAL while it exists, read or not — and Mason's own publication
   * with it (a named one is its owner's: left as it is), each VERIFIED gone; then this copy's record of the slot goes,
   * so a table replicated again later is caught up by one poll under the slot made anew. Idempotent: what is already
   * gone is not an error. A failure is the pass's, said, and tried again at the next.
   */
  private async retireReplication(why: string | null = null): Promise<void> {
    const r = this.replication!;
    const s = this.stream;
    if (s !== null) { await s.stop(); if (this.stream === s) this.stream = null; }
    const pg = await PgConnection.connect(this.pgOptions());
    const dropped: string[] = [];
    try {
      // the walsender a stop ended lets the slot go a moment later: waited for, at most 10 s
      let slot = await readSlot(pg, r.slot);
      for (let i = 0; slot.exists && slot.active && i < 100; i++) { await new Promise((res) => setTimeout(res, 100)); slot = await readSlot(pg, r.slot); }
      if (slot.exists) {
        if (slot.active) throw new Error(`replication slot ${r.slot} is in use by pid ${slot.activePid ?? "?"}, so it cannot be dropped (another Mason over the same project? stop it)`);
        await dropSlot(pg, r.slot);
        dropped.push(`replication slot ${r.slot}`);
      }
      const hasPub = async (): Promise<boolean> => (await pg.query(`SELECT 1 FROM pg_publication WHERE pubname = ${pgLiteral(r.publication)}`)).rows.length > 0;
      if (r.owned && await hasPub()) {
        await pg.query(`DROP PUBLICATION IF EXISTS ${pgIdent(r.publication)}`);
        dropped.push(`publication ${r.publication}`);
      }
      if ((await readSlot(pg, r.slot)).exists) throw new Error(`replication slot ${r.slot} is still there after pg_drop_replication_slot`);
      if (r.owned && await hasPub()) throw new Error(`publication ${r.publication} is still there after DROP PUBLICATION`);
    } finally { pg.close(); }
    await this.onWriter(async () => {
      await this.store.writer.run(`DELETE FROM ${MASON_SCHEMA}.stream_state WHERE slot = $1`, [r.slot]);
      this.slotKnown = false;
      this.appliedLsn = 0n;
      this.streamCurrentAt = null;
      this.refreshStreamed();
    });
    const gone = dropped.length ? `dropped ${dropped.join(" and ")} from ${this.source.database}, verified gone` : `replication slot ${r.slot} was already gone`;
    const left = r.owned ? "" : `; publication ${r.publication} is its owner's, left as it is`;
    this.log(why !== null ? `${why}: ${gone}${left}` : `no table's sync is replication now: ${gone}` +
      ` (the slot held the database's WAL)${left} — a table set to sync: replication makes the slot again`);
    this.onReplication?.(false);
  }

  /**
   * THE STREAM HAS EVERYTHING THE DATABASE WROTE (a keepalive with nothing pending, or a batch flushed): every streamed
   * table is current as of now (`keptOf`'s syncedAt), and a copied one's replication error (the stream's failure, the
   * preparation's, from this run or one before) is over — the same proof a batch applied with a position gives
   * (`applyChanges`), which an idle database never sends: a healthy table kept a run-old stream error for ever, and
   * `mason wait` read it as failed. Cleared on the writer's turn, one turn at a time.
   */
  private streamCurrent(): void {
    this.streamCurrentAt = Date.now();
    if (this.clearingStreamErrors) return;
    const stale = (source: string): boolean => {
      const st = this.states.get(source);
      return st !== undefined && st.phase === "copied" && st.error?.startsWith("replication: ") === true && !this.unpublished.has(source) && !this.held.has(source);
    };
    if (![...this.joinedNow].some(stale)) return;
    this.clearingStreamErrors = true;
    void this.onWriter(async () => {
      for (const source of this.joinedNow) if (stale(source)) await this.record({ ...this.states.get(source)!, error: null });
      this.recovered("stream", "the stream has everything the database wrote again");
    }).catch((e: unknown) => this.log(`replication: a table's stream error could not be cleared (it is cleared at the next batch): ${this.errorText(e)}`))
      .finally(() => { this.clearingStreamErrors = false; });
  }
  private clearingStreamErrors = false;

  /**
   * The stream started from the slot's acknowledged position, once the slot is known (a pass's `prepareReplication`),
   * and never stopped by a pass: a copy runs beside it. What it applies is `streamed`, read at each change, so a table
   * joins once caught up and leaves when copied again without a restart.
   */
  private startStream(): void {
    if (this.stream !== null || this.stopped || !this.streams() || !this.slotKnown || Date.now() < this.streamAt) return;
    const r = this.replication!;
    this.refreshStreamed();
    const s = new ReplicationStream({
      connect: () => PgConnection.connect({ ...this.pgOptions(), replication: true }), slot: r.slot, publication: r.publication, log: (l) => this.log(l), errorText: (e) => this.errorText(e),
      target: { tables: () => this.streamed, byOid: (relid) => this.streamedByOid.get(relid), apply: (batch, lsn, committedAt) => this.applyStreamed(batch, lsn, committedAt), applied: () => this.appliedLsn,
        refuse: (source, why) => this.refuseStreamed(source, why), verify: (source) => this.verifyStreamed(source), keyHeld: (source, gone) => this.streamKeyHeld(source, gone),
        current: () => { if (this.stream === s) this.streamCurrent(); },
        relation: (source, columns) => this.relationSeen(source, columns) },
    });
    this.stream = s;
    this.streamFailure = null;
    if (this.streamTimer !== null) { this.streamTimer.cancel(); this.streamTimer = null; }
    this.lineAt = Date.now();
    // the stream's periodic line: at most every streamReportMs, and only when it applied something (`reportStream`)
    if (this.reportTimer === null) { this.reportTimer = setInterval(() => this.reportStream(), this.streamReportMs); this.reportTimer.unref(); }
    const joined = [...this.streamed.keys()].filter((x) => !this.held.has(x));
    this.log(`streaming ${joined.length ? joined.join(", ") : "no table yet"} from slot ${r.slot} (publication ${r.publication}), applied through ${formatLsn(this.appliedLsn)}` +
      `${joined.length < this.replicatedTables().length ? "; a table synced or caught up meanwhile joins it once current" : ""}`);
    void s.done.then(async (e) => {
      if (this.stream === s) this.stream = null;
      if (e === null || this.stopped) return;
      // a numeric wider than its copy's DECIMAL: that table leaves the stream and is copied again, wider, and the stream
      // goes on at once without it (it joins again caught up from its new copy) — at most three times a run, past which
      // a value the stream keeps replaying is wider than any copy of now
      const wider = [...this.tables.values()].find((t) => widerIn(e, t.source));
      const n = wider === undefined ? 0 : (this.widened.get(wider.source) ?? 0) + 1;
      if (wider !== undefined && n <= 3) {
        this.widened.set(wider.source, n);
        await this.onWriter(async () => { this.snapshots.delete(wider.source); this.refreshStreamed(); });
        this.log(`replication: ${wider.source} has a numeric value wider than its synced DECIMAL column: it is read again whole, then streamed`);
        this.startStream();
        this.kick();
        return;
      }
      const m = `replication: ${this.errorText(e)}`;
      // a failure that recurs must not restart the stream every second: each restart decodes the slot's WAL again on
      // the source
      this.streamFailures++;
      const wait = streamRetryDelayMs(this.intervalMs, this.streamFailures);
      // the pass `streamTimer` kicks at this time starts the stream: never before it by `Date.now()` (`timerAt`)
      this.streamAt = Date.now() + wait;
      this.streamFailure = { error: m, retryAt: this.streamAt };
      this.log(`${m} (the stream starts again in ${wait / 1000} s, failure ${this.streamFailures} in a row; the synced tables serve as they are)`);
      // one event for the stream, never one per table it kept current (each table's error says it); its failures in a
      // row are left out of the words, so a stream failing for good is one event, not one per restart
      this.event({ kind: "stream_failed", table: null, message: `${m} (the stream starts again by itself; the synced tables serve as they are)`, cause: e });
      this.wholeFailure.stream = m;
      // on the tables the stream kept current when it failed (one being caught up says its own)
      await this.onWriter(async () => { for (const source of this.streamed.keys()) if (!this.held.has(source)) await this.record({ ...this.states.get(source)!, error: m }); });
      // a timer of its own, never the pass's (issue 908): a kick meanwhile runs a pass too soon to start the stream
      // and clears the pass's timer, and this pass is the one that starts it
      if (this.stopped) return;
      this.streamTimer?.cancel();
      this.streamTimer = timerAt(this.streamAt, () => { this.streamTimer = null; this.kick(); });
    });
  }

  /**
   * A STREAMED TABLE'S RELATION MESSAGE, ITS NAMES IN PLACE OR NARROWER (src/duck/stream.ts `relationMoved`, issue 1073):
   * names alone cannot tell a column dropped from one dropped with another renamed into its name, nor a drop and renames
   * that shift every name back into place. A drop is for good, so each column its copy holds still being that column NOW,
   * by number and name (`identitySql`, on a connection of its own), says the relation's names are those columns. Asked
   * once a relation message: Postgres sends one before a table's first change in a stream and after its definition
   * changes. Null when they are; else why not, a check that fails included (fail closed: the table is refused and caught
   * up by one poll, which checks its columns again under its own lock).
   */
  private async verifyStreamed(source: string): Promise<string | null> {
    const t = this.tables.get(source);
    const id = t === undefined ? null : this.identityOf(this.asCopied(t));
    if (t === undefined || id === null) return null;
    let pg: PgConnection | null = null;
    try {
      pg = await PgConnection.connect(this.pgOptions());
      const same = (await pg.query(identitySql(t.schema, t.table, id.oid, id.columns))).rows[0]?.[0];
      if (same === "t") return null;
      return "its columns changed on the database: a column its synced data holds is not that column now (dropped, or renamed)";
    } catch (e) {
      return `its columns changed on the database, and whether the columns its synced data holds are still those columns could not be checked: ${this.errorText(e)}`;
    } finally { pg?.close(); }
  }

  /**
   * A STREAMED TABLE WHOSE RELATION NO LONGER CARRIES A COLUMN ITS COPY HOLDS (a DDL on the database, or a publication's
   * column list narrowed while Mason streams; at the start `checkPublication` refuses the same): refused by name with the
   * way out, the other tables streaming on. It leaves the stream and is marked behind (`_mason.catch_up`, on the writer's
   * turn, so before the stream acknowledges a change it skipped), and caught up by one poll from its watermark once its
   * back-off ends (`backOff`) — that poll, or the next pass's publication check, says whether the column is back; added
   * without it, the table is copied again at once. The stream waits for it: one that cannot be recorded ends the stream with its
   * error, before anything past it is acknowledged.
   */
  private refuseStreamed(source: string, refusal: { missing: readonly string[] } | { moved: string } | { renamed: string }): Promise<void> {
    return this.onWriter(async () => {
      const t = this.tables.get(source);
      if (t === undefined || !this.streamed.has(source)) return;
      // ARRIVING UNDER ANOTHER NAME (issue 1199): renamed on the database, or moved to another schema. Marked behind with
      // a mark of its own before the stream goes on, so what it skips from here is read by one poll, and its name looked
      // at by the next pass (`work`): read again while its name is no table, so the run holds its entry, and caught up
      // by one poll once it is a table again
      if ("renamed" in refusal) {
        await this.store.writer.run(`INSERT OR REPLACE INTO ${MASON_SCHEMA}.catch_up VALUES (${literal(source)}, ${literal(RENAMED_WHY)}, now())`);
        this.behind.set(source, { why: RENAMED_WHY });
        this.held.delete(source);
        if (t.shape !== undefined && this.onColumnsChanged !== undefined) { this.shapeChecks.add(source); this.relationCheckedAt.set(source, Date.now()); }
        this.log(`${source}: replication: the stream carries it as ${refusal.renamed} now (renamed on the database, or moved to another schema), so its changes are not applied under that name. ` +
          `It leaves the stream, and is caught up by one poll, with every change made meanwhile, once it is ${source} again`);
        this.refreshStreamed();
        this.kick();
        return;
      }
      const missing = "missing" in refusal ? refusal.missing : [];
      const cols = missing.join(", ");
      const why = "moved" in refusal ? "after its columns changed on the database" : `after the stream stopped carrying ${cols}`;
      await this.store.writer.run(`INSERT OR REPLACE INTO ${MASON_SCHEMA}.catch_up VALUES (${literal(source)}, ${literal(why)}, now())`);
      this.behind.set(source, { why });
      this.held.delete(source);
      // ITS COLUMNS ARE CHECKED NOW (issue 977): a column renamed or dropped on the database is read again, and the table
      // synced again whole with its columns now — never a way out that narrows an every-column entry
      const checked = t.shape !== undefined && this.onColumnsChanged !== undefined;
      if (checked) { this.shapeChecks.add(source); this.relationCheckedAt.set(source, Date.now()); }
      // A RELATION WHOSE COLUMNS MOVED (issue 1073: a column the copy does not hold renamed, too) is caught up by one poll
      // as soon as its columns are read again, never after a back-off; refused again under the same columns, it backs off
      const moved = "moved" in refusal;
      const again = moved && this.movedUnder.get(source) === t.shape;
      if (moved) this.movedUnder.set(source, t.shape);
      const when = moved && !again && checked ? null : this.backOff(source, 0);
      const pub = this.replication!.publication;
      const them = missing.length === 1 ? "it" : "them";
      const owned = this.replication!.owned;
      const m = ("moved" in refusal ? `replication: ${source}: ${refusal.moved}, so the stream may name another column's values as one it syncs, and its changes are not applied. `
        : `replication: the stream no longer carries ${source}'s ${cols}, which its synced table holds (a column dropped or renamed on the database` +
        `${owned ? "" : `, or ${pub}'s column list narrowed`}), so its changes are not applied. `) +
        `${checked ? `Its columns are read again from the database now, and it is synced again whole with them${moved ? " where the columns it syncs changed" : ""}`
          : "It is synced again whole once its columns are read again: at the next start, or at a mason add of it"}. ` +
        `${owned || moved ? "" : `If ${pub} lists its columns, publish ${them} again (ALTER PUBLICATION ${pub} …). `}` +
        (when === null ? "Until then it is caught up by one poll once they are read" : `Until then it is caught up by one poll again after ${when}`);
      this.log(`${source}: ${m}`);
      this.event({ kind: "stream_failed", table: source, message: m });
      await this.record({ ...this.states.get(source)!, error: m });
      this.refreshStreamed();
      if (this.shapeChecks.has(source)) this.kick();
    });
  }

  /**
   * WHETHER THE DATABASE STILL KEEPS A STREAMED TABLE'S ROWS APART BY ITS KEY (issue 1062; src/duck/stream.ts
   * `keyHeld`), asked when its relation message does not show it: a `FULL` replica identity, or a primary key gone. ONE
   * catalog query (`keyHeldSql`, src/cdc/key-held.ts: `pg_attribute`, `pg_index` and `pg_class` by the table's oid, no
   * lock, no row read), on a connection of its own as `databasePosition` reads, never the writer's turn: the source is
   * attached only while a pass reads it, and the stream waits on this answer. A table whose key no longer holds is
   * refused (`refuseKey`). A read that fails throws: the stream ends with it, nothing past it acknowledged, and asks
   * again when it starts again (fail closed).
   *
   * `gone`: the relation message shows the table had no primary key when its next changes were written (`keyShownGone`).
   * A primary key the database has NOW, immediate, was then restored since: dropped and restored before the stream
   * decoded them, the changes between were written while two rows could share a key, and a key held now does not clear
   * them. A second catalog read (`pg_index.indisprimary`, `indimmediate`) asks for it. A DEFERRABLE primary key, which
   * Postgres never takes as the identity, and a key held by another unique index while the primary key stays dropped,
   * are as the first read says.
   */
  private async streamKeyHeld(source: string, gone: boolean): Promise<boolean> {
    const t = this.tables.get(source);
    if (t === undefined || !this.streamed.has(source) || t.key.length === 0) return true;
    const pg = await PgConnection.connect(this.pgOptions());
    let row: (string | null)[] | undefined;
    let restored = false;
    try {
      row = (await pg.query(keyHeldSql(t.schema, t.table, t.key))).rows[0];
      // a boolean column reads `t` or `f` over the wire (never `::text`, which reads `true`)
      if (gone) restored = (await pg.query(`SELECT EXISTS (SELECT FROM pg_index i WHERE i.indrelid = to_regclass(${regclassName(t.schema, t.table)}) AND i.indisprimary AND i.indimmediate)`)).rows[0]?.[0] === "t";
    } finally { pg.close(); }
    let problem = this.streamKeyProblem(t, row);
    if (problem === null && gone && restored) {
      problem = `${t.entryAt ?? `the sources file's entry for ${t.source}`}: ${t.source} had no primary key (${t.key.join(", ")}) on the database when some of its changes were written, ` +
        "so two of its rows could share it then, though it is back now. Mason does not apply those changes, so that no synced row is lost, and its synced data serves as it was.";
    }
    if (problem === null) return true;
    await this.refuseKey(source, problem);
    return false;
  }

  /** `keyHeldSql`'s row as read over the wire (text: `t` / `f`), in a replicated table's words, or null when it holds */
  private streamKeyProblem(t: AddedTable, row: (string | null)[] | undefined): string | null {
    if (row === undefined) return null;
    return keyHeldProblem({ found: row[0] === "t", nullable: row[1] ?? null, held: row[2] === "t", usable: row[3] ?? null },
      { source: t.source, key: t.key, at: t.entryAt ?? `the sources file's entry for ${t.source}`, own: t.primaryKey !== undefined, replicated: true });
  }

  /**
   * A TABLE REFUSED FOR ITS KEY IS CAUGHT UP ONLY ONCE THE STREAM HAS PASSED WHERE THE KEY CAME BACK (issue 1062). The
   * way out deletes the duplicate and restores the key, often in one transaction. Held from before the stream decoded
   * that transaction, the DELETE of the duplicate is a delete of its KEY, and replayed after the poll it removed the
   * synced row that shared it (seen once in the PR's test). Its relation message cannot tell (a `FULL` identity),
   * and the catalog says the key holds by then. So the key is asked first, then L, on one short connection: a position
   * at or past the end of every transaction that read saw committed (`visibleLsn`, never the write position, which an
   * asynchronous commit is visible before: the review of PR 1068 lost the row so in 2 of 7 aimed tries). Then the stream
   * must pass L before the table's changes are held (`catchUp`'s J). A change decoded after J committed after the key was
   * back, and a key dropped again meanwhile sends a relation message first (`keyHeld`). Throws `KeyNotHeld` while the key
   * is not back or the stream has not passed L within `KEY_PASS_WAIT_MS` (the catch-up asks again in `keyRetryMs`),
   * `Stopping` at a stop.
   */
  private async keyBackPassed(t: AddedTable): Promise<void> {
    const pg = await PgConnection.connect(this.pgOptions());
    let row: (string | null)[] | undefined;
    let at: bigint;
    try {
      await this.onKeyBack?.();
      row = (await pg.query(keyHeldSql(t.schema, t.table, t.key))).rows[0];
      // read AFTER the key: a position at or past the commit that brought it back
      at = await visibleLsn(pg);
    } finally { pg.close(); }
    const problem = this.streamKeyProblem(t, row);
    if (problem !== null) throw new KeyNotHeld(problem);
    for (const until = Date.now() + KEY_PASS_WAIT_MS, poked = { at: 0 }; ;) {
      if (this.stopped) throw new Stopping();
      const s = this.stream;
      if (s !== null && s.position() >= at) return;
      if (Date.now() > until) {
        // the same words at every attempt, which `keyWaitSaid` says once: no position in them, as a position moves
        throw new KeyNotHeld(`its key holds again on the database, and it is caught up once the stream has passed where the key came back, so that no change from before that is applied` +
          `${s === null ? " (the stream is not running now)" : ""}`);
      }
      // an idle stream moves only on the server's keepalive: asked for one
      if (s !== null && Date.now() - poked.at >= 1_000) { s.poke(); poked.at = Date.now(); }
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /**
   * A STREAMED TABLE WHOSE KEY NO LONGER KEEPS ITS ROWS APART ON THE DATABASE (issue 1062: a duplicate's INSERT replaced
   * a synced row): refused by name with the way out, the other tables streaming on, as `refuseStreamed` refuses a
   * column. It leaves the stream and is marked behind (`_mason.catch_up`, on the writer's turn, so before the stream
   * acknowledges a change it skipped). Its synced data serves as it was. Its catch-up poll asks for the key in its own
   * snapshot (`poll`'s `keyNotHeld`) and is refused until it holds again, asked every `keyRetryMs`. Then that one poll
   * reads what the stream skipped, and the table joins the stream again.
   */
  private refuseKey(source: string, problem: string): Promise<void> {
    return this.onWriter(async () => {
      if (!this.tables.has(source) || !this.streamed.has(source)) return;
      const why = KEY_REFUSED_WHY;
      await this.store.writer.run(`INSERT OR REPLACE INTO ${MASON_SCHEMA}.catch_up VALUES (${literal(source)}, ${literal(why)}, now())`);
      this.behind.set(source, { why });
      this.held.delete(source);
      this.keyRetryAt(source);
      // a new refusal: its catch-up's first wait is said again
      this.keyWaitSaid.delete(source);
      const m = `replication: ${problem} It is caught up by one poll once the key holds again. Mason asks the database again ${this.keyRetryWords()}.`;
      this.log(`${source}: ${m}`);
      this.event({ kind: "stream_failed", table: source, message: m });
      await this.record({ ...this.states.get(source)!, error: m });
      this.refreshStreamed();
    });
  }

  /** a table refused for its key asks again in `keyRetryMs` (`KEY_RETRY_MS`), never a failure's growing back-off, and a
   *  pass is kicked then (`wakeAt`). It is not counted as a failure: a key gone for hours must not make the table's next
   *  ordinary failure back off for 6 hours (the review of PR 1068). Answers the time */
  private keyRetryAt(source: string): number {
    const at = Date.now() + this.keyRetryMs;
    this.retries.set(source, { failures: this.retries.get(source)?.failures ?? 0, at });
    this.wakeAt(at);
    return at;
  }

  /** how often a table refused for its key asks again, in words: `every minute` */
  private keyRetryWords(): string {
    const s = Math.round(this.keyRetryMs / 1000);
    return s === 60 ? "every minute" : s % 60 === 0 ? `every ${s / 60} minutes` : `every ${s} s`;
  }

  /**
   * What the stream applies, made again from the tables' state (on the writer's turn, or before the stream exists): a
   * table copied at its present columns and caught up, and a table being caught up (its changes held, `held`). A table
   * that is not — never copied, being copied again, or not caught up — is skipped: its copy's snapshot, or its catch-up,
   * covers what the stream passes over (src/duck/stream.ts "why replaying is safe"). A table here since the last refresh
   * keeps its STAY, a table new here gets one, and `swap` ends it: changes decoded in a stay that ended committed before
   * what came next, so that copy and its catch-up hold them, and only that stay's are applied (`applyStreamed`).
   */
  private refreshStreamed(): string[] {
    const before = new Map(this.streamed);
    this.streamed.clear();
    this.streamedByOid.clear();
    const now = new Set<string>();
    for (const t of this.tables.values()) {
      // a table a named publication does not carry is never streamed (`unpublished`): its changes are not in the slot;
      // nor one whose sync is not replication (it is polled, or off)
      // nor one held for its columns (`placeColumns`): its changes are skipped, and it is caught up once let go
      const joined = this.replicated(t) && !this.behind.has(t.source) && !this.needsCopy(t) && !this.unpublished.has(t.source) && !this.unplaced.has(t.source);
      // in the COPY's columns: a held table's columns may have changed since its copy began (`asCopied`)
      const c = this.asCopied(t).columns;
      if (joined || (this.held.has(t.source) && !this.unplaced.has(t.source))) {
        const entry: StreamedTable = { stay: before.get(t.source)?.stay ?? ++this.lastStay, columns: c.map((x) => x.name), key: t.key, generated: c.filter((x) => x.generated).map((x) => x.name), big: t.rows !== null && t.rows > BIG_TABLE_ROWS,
          ...this.relationOf(t) };
        this.streamed.set(t.source, entry);
        if (entry.relation !== undefined) this.streamedByOid.set(entry.relation.oid, t.source);
      }
      if (joined) now.add(t.source);
    }
    // A TABLE JOINING OR LEAVING THE STREAM IS SAID, with the position it does so at — never a line per batch. Said only
    // while a stream runs: its start names what it streams. What it returns is the tables whose join was said
    const said: string[] = [];
    const s = this.stream;
    if (s !== null) {
      const at = formatLsn(s.position());
      for (const source of this.joinedNow) {
        if (now.has(source)) continue;
        const t = this.tables.get(source);
        // its sync changed: what keeps it current now, in the words of the switch
        const why = t !== undefined && !this.replicated(t)
          ? `its sync is ${syncText(this.syncOf(t))} now, so it is caught up by one poll from its watermark${this.syncOf(t).mode === "off" ? ", then read again only by mason sync" : ", then polled"}`
          : this.notStreamedWhy(source);
        this.log(`${source} leaves the stream at ${at}: ${why}`);
      }
      for (const source of now) {
        if (this.joinedNow.has(source)) continue;
        const why = this.joinWhy.get(source);
        this.log(why === undefined ? `${source} joins the stream at ${at}: the stream carries what follows` : `${why}: it joins the stream at ${at}, which carries what follows`);
        said.push(source);
      }
    }
    this.joinWhy.clear();
    this.joinedNow = now;
    return said;
  }

  /** why an added table is not streamed now (or a removed one no longer), in the reader's words, with what it waits for
   *  next: a failure's back-off (its time), or the rebuild it is queued behind (one runs at a time) */
  private notStreamedWhy(source: string): string {
    const why = this.notStreamedReason(source);
    const at = this.retries.get(source)?.at ?? 0;
    // a sync that waits says when it checks again in its own words: no failure
    const t = this.tables.get(source);
    if (t !== undefined && this.rewriteWaits.has(source) && this.needsCopy(t)) return why;
    if (at > Date.now()) return `${why} — after a failure, tried again after ${clock(at)} UTC`;
    const ahead = this.rebuildingNow;
    if (this.queued.has(source) && ahead !== null && ahead.source !== source) return `${why} — queued behind ${ahead.source}'s ${ahead.kind === "copy" ? "whole read" : ahead.kind === "compact" ? "compaction" : "catch-up"} (one rebuild at a time)`;
    return why;
  }

  /** why a table whose first sync finished is to be read again whole, or null: what the start's line and mason sync say */
  private readAgainWhy(t: AddedTable): string | null {
    if (this.copiedAs.get(t.source) !== columnsKey(t.columns)) return "its columns changed";
    return this.snapshots.has(t.source) ? null : "a numeric value outgrew its synced DECIMAL column";
  }

  private notStreamedReason(source: string): string {
    const t = this.tables.get(source);
    if (t === undefined) return "it is no longer added (its synced data is dropped)";
    // HELD (`placeColumns`: its columns, or its entry, issue 1074): never synced meanwhile, whatever else it waits for
    if (this.unplaced.has(source)) {
      const st = this.states.get(source);
      return st?.phase === "copied" ? "it is held, and serves its synced data as it was: its line says why, and what syncs it again"
        : "it is held, and is not synced: its line says why, and what syncs it";
    }
    const gap = this.unpublished.get(source);
    if (gap !== undefined) return gapLine(gap);
    const st = this.states.get(source);
    // its whole sync waits for an open transaction (`RewriteWait`): said in the words of its last check
    const wait = this.rewriteWaits.get(source);
    if (wait !== undefined && this.needsCopy(t)) return wait.message;
    if (this.copiedAs.has(source) && this.copiedAs.get(source) !== columnsKey(t.columns)) return "its columns changed: it is read again whole, then caught up by one poll";
    if (st?.phase === "copied" && !this.snapshots.has(source)) return "a numeric value outgrew its synced DECIMAL column: it is read again whole, wider, then caught up by one poll";
    const r = this.retired.get(source);
    if (st?.phase === "copied" && r !== undefined) return `it is ${r.short}: it is read again whole, then caught up by one poll`;
    // what follows the copy: a catch-up poll, then the stream or the polls; copied again whole, nothing (`keptOf`'s recopy)
    const joins = this.mode === "recopy" ? "it is kept current once synced" : "it joins once synced and caught up by one poll";
    if (st?.phase === "copying" || this.rebuildingNow?.source === source && this.rebuildingNow.kind === "copy") return `it is being read whole: ${joins}`;
    if (st?.phase === "failed") return `its first sync failed (${(st.error ?? "").split("\n")[0]}): ${joins}`;
    const b = this.behind.get(source);
    if (!this.needsCopy(t) && b !== undefined) return `it is caught up by one poll ${b.why} first`;
    // synced, caught up, and not yet polled (`pollable`): its rebuild's last writer's turn, or a rebuild still queued
    if (st?.phase === "copied") {
      if (this.rebuildingNow?.source === source && this.rebuildingNow.kind === "compact") return "it is being compacted (its synced data serves as it was): its polls go on once that ends";
      if (this.rebuildingNow?.source === source) return "its sync is ending: it is kept current from then on";
      const queued = this.queued.get(source)?.kind;
      if (queued !== undefined && queued !== "compact") return queued === "copy" ? `it is queued to be read whole: ${joins}` : "it is queued to be caught up by one poll";
    }
    return `it waits for its first sync: ${joins}`;
  }

  /**
   * WHERE THE STREAM IS (`StreamStatus`): its position, the database's, the lag, the last batch, and each added table's
   * part in it with what it applied this run. Null outside replication mode. The database's position costs a
   * connection at most every 5 s (`databasePosition`); everything else is the run's own.
   *
   * `refresh: false` NEVER REACHES THE DATABASE: the position and the slot as last read (`database.at`, `slotWal.at` say
   * when), or "not read yet". What an unauthenticated reader asks with (`GET /metrics`, src/cli/run-server.ts
   * `metricsFacts`): a scraper's rate, or anyone's loop on the health port, must never become connections and SELECTs
   * on the source; the usage sampler, `mason status` and `mason wait` keep the reads fresh.
   */
  async streamStatus({ refresh = true }: { refresh?: boolean } = {}): Promise<StreamStatus | null> {
    if (!this.streams()) return null;
    const r = this.replication!;
    const s = this.stream;
    const position = s?.position() ?? this.appliedLsn;
    const db = refresh ? await this.databasePosition() : this.dbPosition ?? { error: "not read yet: nothing has asked where the database is since the run began", at: Date.now() };
    const now = Date.now();
    const iso = (ms: number): string => new Date(ms).toISOString();
    // each table's part, as `keptOf` says it for EXPLAIN (`streamTable`), with what it applied this run
    const tables = this.replicatedTables().map((t): StreamTableStatus =>
      ({ table: t.source, ...this.streamTable(t, now, s), applied: { ...(this.appliedCounts.get(t.source) ?? noCounts()) } }));
    return {
      slot: r.slot, slotWal: this.slotWal?.wal ?? { error: "not read yet: the database did not answer within 3 s" }, publication: r.publication, running: s !== null,
      failure: s === null && this.streamFailure !== null ? { error: this.streamFailure.error, retryAt: iso(this.streamFailure.retryAt) } : null,
      position: formatLsn(position), applied: formatLsn(this.appliedLsn),
      database: "lsn" in db ? { lsn: formatLsn(db.lsn), at: iso(db.at) } : { error: db.error },
      lag: { bytes: "lsn" in db ? Number(db.lsn > position ? db.lsn - position : 0n) : null,
        seconds: this.lastBatch === null ? null : Math.max(0, now - this.lastBatch.committedAt) / 1000 },
      lastBatch: this.lastBatch === null ? null : { appliedAt: iso(this.lastBatch.appliedAt), committedAt: iso(this.lastBatch.committedAt) },
      tables,
    };
  }

  /**
   * THE DATABASE'S OWN POSITION, read over a connection of its own at most every 5 s however often it is asked (`mason
   * wait` asks every second), waited for at most 3 s (the last read is answered meanwhile, with its time). Not the
   * stream's keepalive: that carries the walsender's own read position, not the database's, so it cannot say how far
   * behind the stream is when that matters — while it decodes a backlog. A read that fails is answered as its error.
   * THE SLOT'S WAL (`SlotWal`) is read on the same connection, at most every SLOT_READ_MS (one row of
   * pg_replication_slots): what the slot holds on the database's disk, said by `mason status` and sampled by usage.
   * THE REPLICATED TABLES' NAMES are looked at on it too, at every read (issue 1208, `lookAtPlaces`), and a read is
   * timed every `PLACE_LOOK_MS` when nothing else asked for one (`armPlaceLook`).
   */
  private async databasePosition(): Promise<{ lsn: bigint; at: number } | { error: string; at: number }> {
    const fresh = this.dbPosition !== null && Date.now() - this.dbPosition.at < 5_000;
    if (!fresh && this.dbPositionRead === null) {
      const slotDue = this.slotWal === null || Date.now() - this.slotWal.at >= SLOT_READ_MS;
      const slot = this.replication!.slot;
      this.placesTriedAt = Date.now();
      this.dbPositionRead = (async () => {
        try {
          const pg = await PgConnection.connect(this.pgOptions());
          try {
            this.dbPosition = { lsn: await currentLsn(pg), at: Date.now() };
            if (slotDue) {
              // its own failure is the slot's line alone: the position read above stands
              try { this.slotWal = { wal: slotWalOf(await readSlot(pg, slot), slot, Date.now()), at: Date.now() }; }
              catch (e) { this.slotWal = { wal: { error: `the slot could not be read: ${this.errorText(e)}` }, at: Date.now() }; }
            }
            // THE REPLICATED TABLES' NAMES, on the same connection (issue 1208): its own failure is said once, and the
            // tables are current only as of the last look that answered
            try { await this.lookAtPlaces(pg); }
            catch (e) { this.placeLookSaid(e); }
          } finally { pg.close(); }
        } catch (e) {
          // answered as the status's (and the log line's) own words: the position could not be read, and why
          const m = this.errorText(e);
          this.dbPosition = { error: m, at: Date.now() };
          if (slotDue) this.slotWal = { wal: { error: `the database could not be reached: ${m}` }, at: Date.now() };
          this.placeLookSaid(e);
        } finally { this.dbPositionRead = null; this.armPlaceLook(); }
      })();
    }
    if (!fresh && this.dbPositionRead !== null) await Promise.race([this.dbPositionRead, new Promise<void>((done) => { setTimeout(done, 3_000).unref(); })]);
    return this.dbPosition ?? { error: "the database did not answer within 3 s", at: Date.now() };
  }

  /** a replicated table whose name a look checks (`lookAtPlaces`): one the run read the oid and shape of (a test's table
   *  has neither), in a run that reads a table's catalog again (`onColumnsChanged`) */
  private looksAt(t: AddedTable): boolean {
    return t.shape !== undefined && t.oid !== undefined && this.onColumnsChanged !== undefined;
  }

  /**
   * THE REPLICATED TABLES' NAMES LOOKED AT ON THE DATABASE (issue 1208): a DROP, a CREATE or a RENAME sends the stream no
   * change, and a pass runs only when kicked, so nothing else would see a table dropped, made again under its name, or
   * renamed away with no write. ONE catalog query for every replicated table, on `pg` (`placesNow`: the shape at each
   * name and where each oid is; no lock, no row read). What it finds is acted on at once (`placesMoved`). Run by
   * `databasePosition` on its own connection: on a schedule (`armPlaceLook`, every `PLACE_LOOK_MS`), and when `mason
   * status`, `mason wait` or `mason sync` asks where the stream is. A table held by its entry is the held look's
   * (`lookAtHeld`), one whose catalog is read again now is skipped until it is read.
   */
  private async lookAtPlaces(pg: PgConnection): Promise<void> {
    if (this.stopped || this.replication === null) return;
    const looked = this.replicatedTables().filter((t) => this.looksAt(t) && !this.unplaced.has(t.source) && !this.reshaping.has(t.source));
    const at = Date.now();
    const places = await this.placesNow(null, looked, pg);
    if (this.stopped) return;
    this.placesLookedAt = at;
    this.placeLookFailed = null;
    this.placesMoved(looked, places);
  }

  /** a look at the replicated tables' names that failed: said once, until its words change (decided on its raw words) */
  private placeLookSaid(e: unknown): void {
    const m = messageOf(e);
    if (this.placeLookFailed === m) return;
    this.placeLookFailed = m;
    this.log(`replication: the replicated tables' names could not be looked at on the database (looked at again in ${Math.round(PLACE_LOOK_MS / 1000)} s; ` +
      `until a look answers, they are said behind once ${REPLICATION_BEHIND_SECONDS} s have passed since the last): ${this.errorText(e)}`);
  }

  /**
   * WHAT A LOOK AT THE REPLICATED TABLES' NAMES FOUND, ACTED ON (issue 1208; a look, or a pass's `prepareReplication`):
   * a table whose name is no table now (`gone`: renamed, moved or dropped) or another table (`other`: dropped and made
   * again, or another renamed into its place). Each such table that serves a copy is marked behind AT ONCE, so nothing
   * says it is current from here (`streamTable`: catching up), and the mark is written on the writer's turn, its
   * changes held so far dropped and the stream told (`refreshStreamed`); then its catalog is read again
   * (`columnsChanged`), as #1202 reads a renamed table again. A name that is no table holds its entry until it is a table
   * again, and is caught up by one poll then; a table of another oid is read again whole as that table, Mason's own
   * publication set to carry it at the pass the read kicks (a named publication that does not carry it is said as its
   * gap). A table already marked keeps its mark.
   */
  private placesMoved(looked: readonly AddedTable[], places: ReadonlyMap<string, { shape: string | null; place: Place | null }>): void {
    const marks: Array<[string, string]> = [];
    for (const t of looked) {
      const p = places.get(t.source);
      const v = placeVerdict(t.oid, p);
      if (v === null || p === undefined) continue;
      // read again while the look was asked (its oid the new table's now): the look was of a table that is no longer it
      if (this.tables.get(t.source)?.oid !== t.oid) continue;
      if (this.states.get(t.source)?.phase === "copied" && !this.behind.has(t.source)) {
        const why = v === "other" ? REPLACED_WHY : p.place === null ? DROPPED_WHY : RENAMED_WHY;
        this.behind.set(t.source, { why });
        marks.push([t.source, why]);
      }
      this.columnsChanged(t, v === "gone" ? null : p.shape, p.place);
    }
    if (marks.length === 0 || this.stopped) return;
    void this.onWriter(async () => {
      for (const [source, why] of marks) {
        // let go or caught up since (a whole read's swap, a catch-up): its mark is over, never written back
        if (this.behind.get(source)?.why !== why) continue;
        await this.store.writer.run(`INSERT OR REPLACE INTO ${MASON_SCHEMA}.catch_up VALUES (${literal(source)}, ${literal(why)}, now())`);
        this.held.delete(source);
      }
      this.refreshStreamed();
    }).catch((e: unknown) => {
      // the mark stands for this run; a restart reads the table's catalog again, and a name gone or another table's
      // refuses the start or reads it again whole
      this.log(`replication: ${marks.map(([s]) => s).join(", ")}: marked behind, but the mark could not be recorded (it stands for this run): ${this.errorText(e)}`);
    });
  }

  /**
   * THE NEXT LOOK AT THE REPLICATED TABLES' NAMES TIMED (issue 1208): `PLACE_LOOK_MS` after the last began, whoever asked
   * for it, while a slot is known and a table is replicated. A pass's end and each look's end time it again; never two.
   */
  private armPlaceLook(): void {
    if (this.stopped || !this.streams() || !this.slotKnown) { this.placeTimer?.cancel(); this.placeTimer = null; return; }
    const at = Math.max(Date.now(), this.placesTriedAt + PLACE_LOOK_MS);
    if (this.placeTimer !== null && this.placeTimer.at <= at) return;
    this.placeTimer?.cancel();
    this.placeTimer = timerAt(at, () => { this.placeTimer = null; void this.databasePosition().then(() => this.armPlaceLook()); });
  }

  /**
   * THE STREAM'S PERIODIC LINE, every `streamReportMs` (a minute) and only when it applied something since the last:
   * where it is, what it applied by table, and the lag. Silent when idle; never a line per batch.
   */
  private reportStream(): void {
    const s = this.stream;
    if (this.sinceLine.size === 0 || s === null) return;
    const moved = [...this.sinceLine].map(([source, c]) => `${source} ${countsText(c)}`).join(", ");
    const span = Date.now() - this.lineAt;
    // ONE scheduled-sync event a table for what the stream applied since the last line (src/duck/events.ts `streamed`):
    // never one a batch, which a busy database sends many a second
    for (const [source, c] of this.sinceLine) this.event({ kind: "streamed", table: source, message: `streamed ${countsText(c)} in the last ${secondsText(span)}` });
    this.sinceLine.clear();
    this.lineAt = Date.now();
    const position = s.position();
    const last = this.lastBatch;
    void this.databasePosition().then((db) => {
      const behind = "lsn" in db ? `${(db.lsn > position ? db.lsn - position : 0n).toLocaleString("en-US")} bytes behind the database` : `the database's position could not be read (${db.error})`;
      const age = last === null ? "" : `; the newest change applied was committed ${secondsText(Date.now() - last.committedAt)} ago, and applied ${secondsText(last.appliedAt - last.committedAt)} after its commit`;
      this.log(`replication: applied through ${formatLsn(position)} · in the last ${secondsText(span)}: ${moved} · ${behind}${age}`);
    });
  }

  /**
   * THE STREAM'S BATCH, ON THE WRITER'S TURN: a joined table's changes applied (`applyChanges`, which records the
   * position even when nothing is applied), a table being caught up's held for after its poll (`foldInto`), and one
   * that left since the batch was decoded dropped.
   */
  private applyStreamed(batch: ReadonlyMap<string, TableChanges>, lsn: bigint | null, committedAt: Date): Promise<void> {
    return this.onWriter(async () => {
      this.refreshStreamed();
      const applied = new Map<string, TableChanges>();
      const spill = new Map<string, TableChanges>();
      for (const [name, changes] of batch) {
        // decoded in a stay that ended (before its table was copied again, or left the stream): what they changed
        // committed before the next copy's catch-up, so that copy or its catch-up holds it — never written over them, in
        // a shape the copy may not have, or as an old change after the poll that read a newer one
        if (this.streamed.get(name)?.stay !== changes.stay) continue;
        // being compacted: written beside it, in this batch's transaction, never into it (`compact`)
        if (this.spilling.has(name)) { spill.set(name, changes); continue; }
        const held = this.held.get(name);
        if (held !== undefined) { foldInto(held, changes); continue; }
        applied.set(name, changes);
      }
      // the changes kept aside are counted at the commit that writes them, in the same turn: a reader of
      // `_mason.compact_held` never sees rows the stream's status does not count yet (the review of PR 910)
      await this.applyChanges(applied, { lsn, committedAt }, {
        inTransaction: async () => { for (const [name, changes] of spill) await this.spill(name, changes); },
        committed: () => {
          for (const [name, changes] of spill) {
            const h = this.heldFrom.get(name);
            if (h !== undefined) h.held += changes.counts.inserts + changes.counts.updates + changes.counts.deletes + changes.counts.truncates;
          }
        },
      });
    });
  }

  /**
   * A batch of the stream applied in ONE DuckDB transaction with the position it ends at: per table, a TRUNCATE's
   * rows removed, a row an UPDATE left a large value unchanged in (pgoutput sends none) updated in the columns it
   * carries (`updateCarried`) — read whole from the source by its key where DuckDB has no row to keep the value of, or
   * a column of it is not streamed — then the deleted keys and the whole rows written by key (`writeByKey`). With no
   * index each of those is a scan of the table's key column, so a batch costs a few scans per table, never one per row. A numeric wider than its copy's DECIMAL is the table's to copy
   * again (`WIDER`), never rounded. A null `lsn` is a piece of a large transaction (src/duck/stream.ts): committed, the
   * position left as it was, so a run that dies before the transaction's last piece applies it again whole. What it
   * applied is counted by table (`streamStatus`), and the batch's newest commit time kept.
   *
   * `"held"` is THE CHANGES A CATCH-UP HELD, replayed after its poll (`catchUp`): written, and counted, as a batch's are,
   * but NOT A POSITION of the stream — no `stream_state` row (its LSN and `applied_at` are the batches' that held them),
   * no table's `synced`, no commit time, and not the stream working again (`streamFailures`): the replay ran on the
   * writer, whatever the stream is doing (it may be failing).
   */
  private async applyChanges(batch: ReadonlyMap<string, TableChanges>, from: { lsn: bigint | null; committedAt: Date | null } | "held",
    o: { inTransaction?: () => Promise<void>; committed?: () => void } = {}): Promise<void> {
    const lsn = from === "held" ? null : from.lsn;
    const committedAt = from === "held" ? null : from.committedAt;
    const w = this.store.writer;
    let source: PgConnection | null = null;
    const started = Date.now();
    // EACH TABLE'S ROWS AFTER THE BATCH, kept current at every batch (it was counted at most every 5 s, so a table's
    // count missed the batches after one until another came): what its writes added and removed, which DuckDB says
    // (`rowsChanged`) — never a count(*), which a write by key's deletes make a scan (12 ms on 20 M rows, measured) —
    // written to the ledger IN the batch's transaction, so a run that dies keeps a count equal to its rows
    const rowsAfter = new Map<string, number>();
    // THE TABLES WHOSE ROWS READ AGAIN FROM THE DATABASE MET OTHER COLUMNS (issue 1081, `sourceRows`), and why: those rows
    // are not written, the table marked behind in this transaction, and refused once it commits (`refetchMoved`)
    const movedOnRead = new Map<string, string>();
    // a batch with a position: its time in the ledger and in this run, ONE value (`Synced`)
    const position = lsn === null ? null : { lsn, at: new Date().toISOString() };
    await w.run("BEGIN TRANSACTION");
    try {
      for (const [name, changes] of batch) {
        const added = this.tables.get(name);
        if (added === undefined) continue;
        // written as the COPY's columns, whatever the sources file says now: the stream decoded them so (`refreshStreamed`)
        const t = this.asCopied(added);
        const target = `${ident(t.schema)}.${ident(t.table)}`;
        // its writes below may add rows at row ids its side table covers (src/duck/key-lookup.ts): lowered first, in
        // this transaction, before any of them
        if (this.lookupRows.has(name)) await lowerCovered(w, name, target);
        const types = await this.columnTypes(t, target);
        const cols = t.columns.map((c) => c.name);
        const exact = await this.exactOf(t);
        const scaled = await this.scaledOf(t);
        const buckets = await this.bucketedOf(t);
        const declared = (c: string): boolean => NUMERIC_TYPE.exec(t.columns.find((x) => x.name === c)?.type ?? "")?.[1] !== undefined;
        const value = (c: string, v: string | null): string => {
          const scale = exact.get(c);
          if (scale !== undefined && v !== null && widerThan(v, scale, declared(c))) throw new Error(`${WIDER} [${name}]: ${c} = ${v}`);
          return duckValue(v, types.get(c)!);
        };
        let delta = changes.truncated ? -Number((await w.run(`DELETE FROM ${target}`)).rowsChanged) : 0;
        const whole: Array<Array<string | null>> = [];
        const fetch: Array<Array<string | null>> = [];
        const gone: Array<Array<string | null>> = [];
        // the rows an UPDATE left a large value unchanged in, by the columns they carry: one UPDATE for each set
        const partial = new Map<string, Array<{ key: Array<string | null>; values: Array<string | null | undefined> }>>();
        for (const { key, change } of changes.keys.values()) {
          if (change.kind === "delete") { gone.push(key); continue; }
          if (change.refetch) { fetch.push(key); continue; }
          if (!change.values.includes(undefined)) { whole.push(change.values as Array<string | null>); continue; }
          const carried = cols.filter((_, i) => change.values[i] !== undefined).join("\0");
          const same = partial.get(carried) ?? [];
          partial.set(carried, same);
          same.push({ key, values: change.values });
        }
        for (const [carried, rows] of partial) fetch.push(...await this.updateCarried(t, target, carried.split("\0"), rows, value, types, scaled, buckets));
        if (fetch.length) {
          source ??= await PgConnection.connect(this.pgOptions());
          const read = await this.sourceRows(source, t, fetch);
          if ("moved" in read) {
            // the rest of its changes are the stream's own, decoded under the relation they came with: written. The rows
            // read again are not: its catch-up poll reads them, under a check of its own (`readStillPlaced`)
            movedOnRead.set(name, read.moved);
            const why = "after its columns changed on the database while its changes were applied";
            await w.run(`INSERT OR REPLACE INTO ${MASON_SCHEMA}.catch_up VALUES (${literal(name)}, ${literal(why)}, now())`);
          } else whole.push(...read);
        }
        delta += await this.writeByKey(t, target, gone, whole, value, scaled, buckets);
        // a copy whose rows the ledger does not know (none should be: its copy counts them) is counted, once
        const known = this.states.get(name)?.rows ?? null;
        const rows = known === null ? Number((await w.runAndReadAll(`SELECT count(*) FROM ${target}`)).getRowsJS()[0]![0] as bigint) : known + delta;
        if (rows !== known) await w.run(`UPDATE ${MASON_SCHEMA}.copy_state SET "rows" = $1 WHERE source = $2`, [rows, name]);
        rowsAfter.set(name, rows);
      }
      // THE ROWS IT WROTE NUMBERED in the batch's own transaction (src/duck/reference-keys.ts), so they commit numbered
      for (const name of rowsAfter.keys()) await this.numbers.fillIn(w, name);
      // what else commits with the batch: a compacted table's spilled changes, a replayed piece's rows out of the spill
      await o.inTransaction?.();
      if (position !== null) await w.run(`INSERT OR REPLACE INTO ${MASON_SCHEMA}.stream_state VALUES ($1, $2, $3::TIMESTAMPTZ)`, [this.replication!.slot, formatLsn(position.lsn), position.at]);
      await w.run("COMMIT");
      // what the commit holds, said at once: no reader of the ledger may see it before this run does (`compacting.held`)
      o.committed?.();
    } catch (e) {
      await w.run("ROLLBACK");
      throw e;
    } finally { source?.close(); }
    for (const [name, why] of movedOnRead) await this.refetchMoved(name, why);
    if (lsn !== null) this.appliedLsn = lsn;
    if (from !== "held") this.streamFailures = 0;
    // THE STREAM'S FAILURE IS OVER when it applies a batch WITH A POSITION: every table it keeps current is current as of
    // it. A piece of a large transaction (no position) is not that yet, nor the changes a catch-up held
    if (lsn !== null) this.recovered("stream", "the stream applies changes again");
    let moved = false;
    for (const [name, changes] of batch) {
      if (!this.tables.has(name)) continue;
      // committed: a generated table over it is behind from here (nothing of this is in the transaction above)
      if (changes.truncated || changes.keys.size > 0) this.generated.changed(name);
      for (const into of [this.appliedCounts, this.sinceLine]) {
        const c = into.get(name) ?? noCounts();
        addCounts(c, changes.counts);
        into.set(name, c);
      }
      moved = true;
    }
    if (moved && committedAt !== null && committedAt.getTime() > 0) this.lastBatch = { appliedAt: Date.now(), committedAt: committedAt.getTime() };
    // the rows, as the ledger has them now; with a position, a table the batch wrote is current again (its error, if
    // any, cleared), and so is every table the stream keeps current whose error was the replication's (the stream's
    // failure, the preparation's): the position covers each of them, changed in the batch or not
    for (const [name, rows] of rowsAfter) {
      const st = this.states.get(name);
      if (st === undefined) continue;
      if (st.error !== null && lsn !== null) await this.record({ ...st, rows, error: null });
      else this.states.set(name, { ...st, rows });
    }
    if (lsn !== null) {
      for (const source of this.joinedNow) {
        const st = this.states.get(source);
        if (st !== undefined && st.phase === "copied" && st.error?.startsWith("replication: ")) await this.record({ ...st, error: null });
      }
    }
    // every table the stream keeps current is current as of this batch's position (`Synced`); a piece of a large
    // transaction (no position) and the changes a catch-up held are not a position
    // — but not a table being compacted, whose changes this batch kept aside: it is current as of this position only once
    // they are applied (`replaySpill`; issue 904)
    if (position !== null) {
      this.lastPositionAt = position.at;
      for (const source of this.joinedNow) if (!this.spilling.has(source)) this.synced.set(source, { at: position.at, seconds: (Date.now() - started) / 1000, by: "stream" });
    }
  }

  /**
   * Rows an UPDATE left a large value unchanged in, every one carrying the same columns (`carried`, the key among them):
   * those columns set by ONE `UPDATE … FROM` the rows' keys, in the caller's transaction — with no index an UPDATE by key
   * is a scan of the key column, so never a statement per row (measured on DuckDB 2.0.0: 10,000 such rows
   * into 195 M uuid keys at 2.7 GiB took 1.5–1.8 s). Answers the keys DuckDB holds no row of, read whole from the source.
   */
  private async updateCarried(t: AddedTable, target: string, carried: readonly string[], rows: ReadonlyArray<{ key: Array<string | null>; values: Array<string | null | undefined> }>,
    value: (c: string, v: string | null) => string, types: ReadonlyMap<string, string>, scaled: readonly string[] = [], buckets: readonly string[] = []): Promise<Array<Array<string | null>>> {
    const w = this.store.writer;
    const cols = t.columns.map((c) => c.name);
    const set = carried.filter((c) => !t.key.includes(c));
    // a plain numeric it carries, with its own scale (src/duck/scale-column.ts)
    const scales = set.filter((c) => scaled.includes(c));
    await w.run(`CREATE OR REPLACE TEMP TABLE ${WRITE_PARTIAL} (${ident(WRITE_ROW)} INTEGER, ${[...carried.map((c) => `${ident(c)} ${types.get(c)!}`), ...scales.map((c) => `${ident(scaleColumn(c, cols))} UTINYINT`)].join(", ")})`);
    for (let i = 0; i < rows.length; i += 500) {
      await w.run(`INSERT INTO ${WRITE_PARTIAL} VALUES ${rows.slice(i, i + 500).map((r, j) => `(${[String(i + j), ...carried.map((c) => value(c, r.values[cols.indexOf(c)] ?? null)),
        ...scales.map((c) => String(scaleOfText(r.values[cols.indexOf(c)] ?? null) ?? "NULL"))].join(", ")})`).join(", ")}`);
    }
    const on = t.key.map((k) => `t.${ident(k)} = p.${ident(k)}`).join(" AND ");
    // a stored JSON path of a JSON column it carries, computed from the new value (one it does not carry is unchanged)
    // and a timestamptz it carries, its bucket computed from the new value (src/duck/bucket-column.ts), and a reference's
    // hidden key whose columns it sets, unnumbered: numbered again before the batch commits (src/duck/reference-keys.ts `fillIn`)
    const assign = [...set.map((c) => `${ident(c)} = p.${ident(c)}`), ...scales.map((c) => `${ident(scaleColumn(c, cols))} = p.${ident(scaleColumn(c, cols))}`),
      ...set.filter((c) => buckets.includes(c)).map((c) => `${ident(bucketColumn(c, cols))} = ${bucketSql(`p.${ident(c)}`)}`),
      ...this.kept.storedSet(t.source, set, (c) => `p.${ident(c)}`), ...await this.numbers.unnumberedSet(w, t.source, target, cols, set)];
    const matched = set.length === 0 ? 0 : Number((await w.run(`UPDATE ${target} AS t SET ${assign.join(", ")} FROM ${WRITE_PARTIAL} p WHERE ${on}`)).rowsChanged);
    // only when some row was not there: another scan, to say which
    const missing = matched === rows.length ? [] : (await w.runAndReadAll(`SELECT p.${ident(WRITE_ROW)} FROM ${WRITE_PARTIAL} p ANTI JOIN ${target} t ON ${on}`)).getRowsJS().map((r) => Number(r[0]));
    await w.run(`DROP TABLE ${WRITE_PARTIAL}`);
    return missing.map((i) => rows[i]!.key);
  }

  /**
   * THE STREAM'S WRITE BY KEY, IN THE CALLER'S TRANSACTION: the deleted keys and the whole rows' keys deleted by ONE
   * join against the table's key column (`deleteKeys`), then the rows inserted. No copy has a primary key,
   * so there is no `INSERT OR REPLACE`; a key's row is the source's at the batch's end
   * whatever the table held, as replaying needs (src/duck/stream.ts). A table with no key (none can be added:
   * src/cli/preflight.ts) is only appended to. Answers what it did to the table's count: the rows inserted less the rows
   * its deletes removed (DuckDB's own count of each).
   *
   * NO INSERT … SELECT INTO AN EMPTY `CREATE TABLE AS` OF THIS TRANSACTION (issue 851's review): DuckDB 2.0.0 reads back
   * NOTHING of a table made by an empty CREATE TABLE AS (`… LIMIT 0`) that one INSERT … SELECT of a full row group's
   * rows (122,880) or more then filled in the same transaction — `count(*)` says them all, a scan and a join none, even
   * after the COMMIT — so the keys' delete deleted nothing and every key was inserted twice (a catch-up replaying 1.34 M
   * held changes left 935,331 keys twice). Measured on that version: the same table filled by VALUES of 500 at a time
   * reads back whole (to 1.5 M rows), as does one made before the transaction, one made by an explicit CREATE TABLE
   * (cols) (the review's), or a CREATE TABLE AS that holds the rows itself. So the temp tables here are filled by VALUES
   * only, and the keys deleted are read from both of them at once, never gathered by an INSERT … SELECT.
   * tests/duck-compact.test.ts holds a held set of 300,000 keys through the catch-up's replay.
   */
  private async writeByKey(t: AddedTable, target: string, gone: ReadonlyArray<Array<string | null>>, whole: ReadonlyArray<Array<string | null>>, value: (c: string, v: string | null) => string,
    scaled: readonly string[] = [], buckets: readonly string[] = []): Promise<number> {
    if (gone.length === 0 && whole.length === 0) return 0;
    let delta = 0;
    const w = this.store.writer;
    const cols = t.columns.map((c) => c.name);
    // the columns written: the copy's, then each plain numeric's own scale from the text the source wrote (src/duck/scale-column.ts)
    const list = [...cols.map(ident), ...scaled.map((c) => ident(scaleColumn(c, cols)))].join(", ");
    const at = scaled.map((c) => cols.indexOf(c));
    if (whole.length) {
      await w.run(`CREATE OR REPLACE TEMP TABLE ${WRITE_ROWS} AS SELECT ${list} FROM ${target} LIMIT 0`);
      for (let i = 0; i < whole.length; i += 500) {
        await w.run(`INSERT INTO ${WRITE_ROWS} VALUES ${whole.slice(i, i + 500).map((v) => `(${[...v.map((x, k) => value(cols[k]!, x)), ...at.map((k) => String(scaleOfText(v[k] ?? null) ?? "NULL"))].join(", ")})`).join(", ")}`);
      }
    }
    if (t.key.length > 0) {
      const keys = t.key.map(ident).join(", ");
      await w.run(`CREATE OR REPLACE TEMP TABLE ${WRITE_KEYS} AS SELECT ${keys} FROM ${target} LIMIT 0`);
      for (let i = 0; i < gone.length; i += 500) {
        await w.run(`INSERT INTO ${WRITE_KEYS} VALUES ${gone.slice(i, i + 500).map((k) => `(${t.key.map((c, j) => value(c, k[j] ?? null)).join(", ")})`).join(", ")}`);
      }
      // the deleted keys and the written rows' keys, read from both tables at once (never gathered: the method's header)
      const relation = whole.length ? `(SELECT ${keys} FROM ${WRITE_KEYS} UNION ALL SELECT ${keys} FROM ${WRITE_ROWS})` : WRITE_KEYS;
      delta -= await deleteKeys(w, t, target, relation, t.key);
      await w.run(`DROP TABLE ${WRITE_KEYS}`);
    }
    if (whole.length) {
      // and its stored JSON paths, computed from the rows' JSON (src/duck/kept.ts), and each timestamptz's bucket from its
      // value (src/duck/bucket-column.ts)
      const stored = this.kept.stored(t.source, ident);
      const names = [list, ...buckets.map((c) => ident(bucketColumn(c, cols))), ...stored.names.map(ident)];
      const values = [list, ...buckets.map((c) => bucketSql(ident(c))), ...stored.values];
      delta += Number((await w.run(`INSERT INTO ${target} (${names.join(", ")}) SELECT ${values.join(", ")} FROM ${WRITE_ROWS}`)).rowsChanged);
      await w.run(`DROP TABLE ${WRITE_ROWS}`);
    }
    return delta;
  }

  /** a copied table's columns' DuckDB types, as DESCRIBE spells them (what `duckValue` casts a value's text to) */
  private async columnTypes(t: AddedTable, target: string): Promise<Map<string, string>> {
    let m = this.duckTypes.get(t.source);
    if (m === undefined) {
      m = new Map((await this.store.writer.runAndReadAll(`DESCRIBE ${target}`)).getRowsJS().map((r) => [String(r[0]), String(r[1])] as const));
      this.duckTypes.set(t.source, m);
    }
    return m;
  }

  /**
   * ROWS READ FROM THE SOURCE BY KEY, each column as its text (as the stream sends it); a key it no longer has is left out
   * (its delete is in the stream). A generated column before Postgres 18, or a large value an update left unchanged that
   * DuckDB has no row to keep, is read so. The read names columns, and the stream's relation message came before
   * whatever renamed them since (issue 1081: columns swapped after the update was sent served the left-out values), so
   * each chunk of keys is read in a short transaction of its own, and each column is checked to be the column meant after
   * its rows, under the lock its read holds (`identitySql`, as the poll's `readStillPlaced`) — never one lock over every
   * chunk, which an application's DDL would queue behind. `{ moved }` when one is not: nothing of the read is taken (fail
   * closed).
   */
  private async sourceRows(pg: PgConnection, t: AddedTable, keys: ReadonlyArray<Array<string | null>>): Promise<Array<Array<string | null>> | { moved: string }> {
    const out: Array<Array<string | null>> = [];
    const id = this.identityOf(t);
    // the key's values as untyped literals: Postgres reads each as its column's type, so the primary key's index is used
    const tuple = (k: Array<string | null>): string => `(${k.map((v) => v === null ? "NULL" : pgLiteral(v)).join(", ")})`;
    for (let i = 0; i < keys.length; i += 500) {
      const chunk = keys.slice(i, i + 500);
      const where = t.key.length === 1 ? `${pgIdent(t.key[0]!)} IN (${chunk.map((k) => k[0] === null ? "NULL" : pgLiteral(k[0]!)).join(", ")})`
        : `(${t.key.map(pgIdent).join(", ")}) IN (${chunk.map(tuple).join(", ")})`;
      await pg.query("BEGIN READ ONLY");
      let ended = false;
      try {
        const r = await pg.query(`SELECT ${t.columns.map((c) => `${pgIdent(c.name)}::text`).join(", ")} FROM ${pgIdent(t.schema)}.${pgIdent(t.table)} WHERE ${where}`);
        const same = id === null ? "t" : (await pg.query(identitySql(t.schema, t.table, id.oid, id.columns))).rows[0]?.[0];
        await pg.query("COMMIT");
        ended = true;
        if (same !== "t") return { moved: "its columns were renamed on the database while its changes were applied, so a row read again from the database by a column's name may hold another column's values" };
        out.push(...r.rows);
      } finally {
        // a read that failed: its transaction ended before the connection is used again (its failure is the caller's)
        if (!ended) await pg.query("ROLLBACK").catch((e: unknown) => this.log(`${t.source}: the read of its rows again could not be ended (its connection is closed with the batch): ${this.errorText(e)}`));
      }
    }
    return out;
  }

  /**
   * A TABLE WHOSE ROWS READ AGAIN MET OTHER COLUMNS (issue 1081, `sourceRows`), once the batch that skipped them and marked
   * it behind committed, on the writer's turn (the caller's): out of the stream, its columns read again, and caught up by
   * one poll once they are — said as a refused stream table is (`refuseStreamed`), with no back-off.
   */
  private async refetchMoved(source: string, moved: string): Promise<void> {
    const why = "after its columns changed on the database while its changes were applied";
    this.behind.set(source, { why });
    this.held.delete(source);
    const t = this.tables.get(source);
    if (t?.shape !== undefined && this.onColumnsChanged !== undefined) { this.shapeChecks.add(source); this.relationCheckedAt.set(source, Date.now()); }
    const m = `replication: ${source}: ${moved}. Those rows are not written. Its columns are read again from the database now, and it is caught up by one poll once they are`;
    this.log(`${source}: ${m}`);
    this.event({ kind: "stream_failed", table: source, message: m });
    const st = this.states.get(source);
    if (st !== undefined) await this.record({ ...st, error: m });
    this.refreshStreamed();
    this.kick();
  }

  /** for a test or a wait: resolves once every change the source had committed when it was called is in DuckDB, in every
   *  table the stream keeps current — a table still copying is not waited for, one copied and not yet caught up is, and
   *  so is one being compacted, whose changes are kept aside until its compaction ends (issue 904) */
  async caughtUp(timeoutMs = 30_000): Promise<void> {
    while (this.running !== null) await this.running;
    const pg = await PgConnection.connect(this.pgOptions());
    let target: bigint;
    try { target = await currentLsn(pg); } finally { pg.close(); }
    const until = Date.now() + timeoutMs;
    for (;;) {
      const s = this.stream;
      const behind = [...[...this.behind.keys()].filter((x) => this.tables.has(x)),
        ...[...this.spilling].filter((x) => this.tables.has(x)).map((x) => `${x} (being compacted: its changes are kept aside until it ends)`)];
      if (s !== null && s.position() >= target && behind.length === 0) return;
      if (Date.now() > until) throw new Error(`the stream did not reach ${formatLsn(target)} in ${timeoutMs} ms (${s === null ? "no stream is running" : `at ${formatLsn(s.position())}`}${behind.length ? `; not caught up yet: ${behind.join(", ")}` : ""})`);
      s?.poke();
      await new Promise((res) => setTimeout(res, 100));
    }
  }

  /**
   * A long statement on a lane's connection (or several, none of them a COMMIT, ROLLBACK or DETACH), which `stop`
   * interrupts: never started once the sync is stopping, and its interrupt then thrown as `Stopping`. The flag is
   * cleared before the caller's next statement is issued (one thread), so an interrupt never lands on a rollback; one
   * sent between two statements is cleared by DuckDB when the next starts. An interrupt is the connection's own: the
   * rebuild's never reaches the writer's statement, nor the writer's the rebuild's.
   */
  private async interruptible<T>(lane: Lane, f: () => Promise<T>): Promise<T> {
    if (this.stopped) throw new Stopping();
    lane.inFlight = true;
    try { return await f(); }
    catch (e) { throw this.stopped && e instanceof Error && (/^INTERRUPT Error/.test(e.message) || lane.cancelSent === true) ? new Stopping() : e; }
    finally { lane.inFlight = false; lane.backend = null; lane.cancelSent = false; }
  }

  /** THE SOURCE'S BACKEND A LANE'S TRANSACTION READS ON, and that transaction's start (`now()`, pg_stat_activity's
   *  `xact_start`): one row, read first inside the long statement it is for (`interruptible` forgets it as that ends), so
   *  a removal can cancel exactly that read on the source (`cancelBackends`) */
  private async noteBackend(lane: Lane): Promise<void> {
    const [pid, since] = (await lane.conn.runAndReadAll(`SELECT * FROM ${pq("SELECT pg_backend_pid(), now()::text")}`)).getRowsJS()[0] as [number, string];
    lane.backend = { pid: Number(pid), since };
  }

  /**
   * MASON'S READS CANCELLED ON THE SOURCE: a removed table's (`cutShort`, issue 1034), or every read still in flight at a
   * stop (`stop`, issue 1037). DuckDB's interrupt stops a statement only between the rows it fetches, so a chunk, a poll
   * or a catch-up whose query waits on the source (a lock, a slow scan before its first row) ran on, and its backend
   * with it. Each one is cancelled by `pg_cancel_backend`, on a connection of its own, only while that backend is still
   * in the transaction the lane noted (its `xact_start`): a backend the extension's pool handed to another read since is
   * never touched. Mason's own query, cancelled — no row and no object on the source changes. The round is bounded
   * (`CANCEL_DEADLINE_MS`, its connect included), so a source that does not answer never holds a stop longer.
   * A cancel that fails (refused, the source's connection limit reached) is said once a cut or a stop, in the error's
   * masked words (`errorText`), and changes nothing on the source: that backend reads on until its query ends. Its
   * lane then ends when DuckDB's interrupt reaches the read (between two rows it fetches) or when the query ends,
   * whichever is first, and the cut or the stop waits for its lanes, as before cancels were sent. Measured with every
   * cancel failing (issue 1037): a chunk waiting on a lock held both the cut and the stop for as long as the lock was
   * held. The cancel is asked again every 200 ms, so a source that refused once can still free it.
   */
  private async cancelBackends(backends: readonly SourceBackend[], episode: CancelEpisode): Promise<void> {
    let pg: PgConnection | null = null;
    let over = false;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { over = true; (pg as PgConnection | null)?.close(); reject(new Error(`no answer from the database within ${CANCEL_DEADLINE_MS / 1000} s`)); }, CANCEL_DEADLINE_MS);
    });
    try {
      await Promise.race([late, (async () => {
        const c = await PgConnection.connect({ ...this.pgOptions(), connectTimeoutMs: CANCEL_DEADLINE_MS });
        pg = c;
        // connected only after the deadline: closed at once, nothing sent
        if (over) { c.close(); return; }
        for (const b of backends) await c.query(`SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE pid = ${b.pid} AND xact_start = ${pgLiteral(b.since)}::timestamptz`);
      })()]);
    } catch (e) {
      if (!episode.failureSaid) {
        episode.failureSaid = true;
        this.log(`${episode.what} could not be cancelled on the database (said once; it ends when its query ends): ${this.errorText(e)}`);
      }
    } finally {
      clearTimeout(timer);
      (pg as PgConnection | null)?.close();
    }
  }

  /** the source attached for one more user (a pass, a rebuild), on the writer's turn: ATTACHed by the first. A user
   *  whose attach throws is not one: it never detaches */
  private async attach(): Promise<void> {
    if (!this.attached) {
      // the extension ships with Mason (src/duck/extensions.ts): a LOAD from the platform's package, nothing downloaded;
      // without the package, INSTALL fetches it the first time on a machine (then ~/.duckdb/extensions), said once,
      // and offline the first copy fails here saying why
      if (!this.loaded) {
        const x = this.store.extensions;
        if (!x.shipped) this.log(`Mason's extensions are not installed with it here: ${x.why}. The first sync on this machine downloads its postgres extension`);
        try { await this.store.writer.run(loadPostgresSql(x)); }
        catch (e) { throw new Error(extensionFailure(x, this.errorText(e))); }
        this.loaded = true;
      }
      const w = this.store.writer;
      // the engine's own words are never repeated here: its statement held the password (`sourceSecretSql`)
      try { await w.run(sourceSecretSql(this.source)); }
      // ITS OWN WORDS ARE NEVER REPEATED: the statement held the password, and an error may quote its statement — its
      // code alone is said (src/lib/secret-mask.ts errorCode)
      catch (e) { throw new Error(`the database's credentials could not be set up for the sync (Mason bug: report it, with this code; the error's own words are not shown, as its statement held the password): ${errorCode(e) ?? "no code"}`); }
      // the engine's failure to connect, in Mason's words (`errorText`) where it enters
      try { await w.run(attachSqlOf(this.source)); }
      catch (e) { throw new Error(this.errorText(e)); }
      finally {
        // the attachment keeps what it merged; the secret goes at once, whatever the ATTACH did. One left behind is
        // the instance's, in memory, unreadable (duckdb_secrets() redacts it) and replaced at the next attach: said
        try { await w.run(`DROP TEMPORARY SECRET IF EXISTS ${SOURCE_SECRET}`); }
        catch (e) { this.log(`the database's credentials could not be removed from memory once it was attached (they stay there, never on disk, until the next attach replaces them): ${this.errorText(e)}`); }
      }
      this.attached = true;
    }
    this.sourceUsers++;
  }

  /**
   * THE SOURCE IS ATTACHED ONLY WHILE A PASS OR A REBUILD READS IT. An attached database is every connection's — a wire
   * session's too, and the rebuilds' — and its path (`duckdb_databases()`) is `attachPath`'s, which holds no credential.
   * A session runs only planned SQL (src/duck/plan.ts PlannedSql), which cannot name it; detached when its last user
   * ends (on the writer's turn, so never under a transaction reading it), it is not there to name either.
   */
  private async detach(): Promise<void> {
    this.sourceUsers = Math.max(0, this.sourceUsers - 1);
    if (this.sourceUsers > 0 || !this.attached) return;
    try { await this.store.writer.run(`DETACH ${SRC}`); this.attached = false; }
    // the pass's work stands; still attached, the next pass detaches it again (and attach() sees it is attached)
    catch (e) { this.log(`the source could not be detached after the pass (tried again after the next): ${this.errorText(e)}`); }
  }

  /**
   * A REMOVED TABLE'S SYNCED DATA DROPPED, ON THE WRITER'S TURN (the caller's): its table, the side table a copy left, its
   * ledger rows, its stored JSON paths and what the run holds of it — by the pass, or at the end of its rebuild cut short
   * by its removal (`rebuild`, issue 1034). A table added again since it was removed starts anew: a first sync, waiting,
   * from page 0 (nothing is left to resume or swap in).
   */
  private async dropRemoved(source: string): Promise<void> {
    const [schema, table] = [source.slice(0, source.indexOf(".")), source.slice(source.indexOf(".") + 1)];
    const w = this.store.writer;
    // a generated table of the same name (issue 996) held no table while the synced one held it, and none will be
    // there: what it says it serves is let go on this turn, BEFORE the drop, so no rebuild of the catalog (on its own
    // connection, `setTables` starts one) reads it with nothing under it; it is built again at its next review
    await this.generated.dropped(source);
    // THE TABLE IS THE ONE AT THIS NAME BY `relationKey` (issue 1071): an added entry whose name differs only in case
    // (`orders` beside a removed `"Orders"`, synced by a Mason before issue 1019) had its synced data in this very table,
    // so the drop takes it too. Its ledger rows, keyed by its own spelling, would still say it is synced over no table:
    // they go with the drop, and it is synced again from the source, whole. What the table held may have been either
    // entry's rows, so it is never kept as the kept entry's
    const key = relationKey(source);
    const namesakes = [...this.tables.keys()].filter((s) => s !== source && relationKey(s) === key && this.states.has(s));
    await w.run(`DROP TABLE IF EXISTS ${ident(schema)}.${ident(table)}`);
    // its side table for lookups by key (src/duck/key-lookup.ts)
    await dropLookup(w, source);
    this.lookupRows.delete(source);
    this.lookupBuilt.delete(source);
    this.lookupViews.delete(source);
    this.lookupRetries.delete(source);
    // and what a copy of it left beside it (a crash, a stop, a failure, a removal while it was read: `copy`)
    await w.run(`DROP TABLE IF EXISTS ${ident(schema)}.${ident(`${table}${SIDE_SUFFIX}`)}`);
    // ITS RECORD OF WHICH COLUMN IS WHICH (issue 1073) goes with its entry: added again, its entry is taken afresh, by
    // name. Only a removal forgets it: a table synced again whole for any other reason keeps what it leaves out
    await w.run(`DELETE FROM ${MASON_SCHEMA}.column_identity WHERE source = ${literal(source)}`);
    this.columnRecords.delete(source);
    // and a record of another relation that holds it (issue 1080): its entry gone, nothing of that relation is synced by it
    await w.run(`DELETE FROM ${MASON_SCHEMA}.column_identity_former WHERE held_by = ${literal(source)}`);
    for (const [oid, f] of this.formerRecords) if (f.heldBy === source) this.formerRecords.delete(oid);
    this.unplaced.delete(source);
    this.movedUnder.delete(source);
    await this.forgetSynced(source);
    // its stored JSON paths and its view, and its hidden keys found again
    await this.kept.removed(source);
    this.numbers.forget(source);
    for (const s of namesakes) {
      await this.forgetSynced(s);
      await this.kept.removed(s);
      this.queued.delete(s);
      this.states.set(s, { source: s, phase: "waiting", rows: null, bytes: this.tables.get(s)!.bytes, seconds: null, copiedAt: null, error: null });
      const m = `its synced data was the same table as ${source}'s (the synced data holds names that differ only in case as one table), so it is dropped with ${source}'s and synced again from the source, whole`;
      this.log(`${s}: ${m}`);
      this.event({ kind: "sync_stopped", table: s, message: m });
    }
    this.refreshStreamed();
    const again = this.tables.get(source);
    if (again === undefined) { this.log(`dropped ${source}'s synced data: it is no longer added (mason add ${source} syncs it again from the source, whole)`); return; }
    this.states.set(source, { source, phase: "waiting", rows: null, bytes: again.bytes, seconds: null, copiedAt: null, error: null });
    this.log(`dropped what ${source} held when it was removed: it is added again, so its first sync starts anew from the source, whole`);
  }

  /** A TABLE'S LEDGER ROWS AND WHAT THE RUN HOLDS OF IT, forgotten on the writer's turn (the caller's), keyed by its
   *  source's name as written: after it, `needsCopy` syncs it whole from the source. Its table and stored JSON paths are
   *  the caller's (`dropRemoved`; `open` before the stored paths are read) */
  private async forgetSynced(source: string): Promise<void> {
    const w = this.store.writer;
    for (const ledger of ["copy_state", "poll_state", "catch_up", "copy_progress", "copy_chunks", "compactions", "compact_held"]) await w.run(`DELETE FROM ${MASON_SCHEMA}.${ledger} WHERE source = ${literal(source)}`);
    this.behind.delete(source);
    this.held.delete(source);
    this.snapshots.delete(source);
    this.retries.delete(source);
    this.due.delete(source);
    this.lastPollMs.delete(source);
    this.recordedSync.delete(source);
    this.switched.delete(source);
    this.retired.delete(source);
    this.copiedAs.delete(source);
    this.copiedColumns.delete(source);
    this.states.delete(source);
    this.joining.delete(source);
    this.synced.delete(source);
    this.compactions.delete(source);
    this.compactRetries.delete(source);
    this.copyLive.delete(source);
  }

  /**
   * A TABLE THE LEDGER SAYS IS SYNCED, WITH NO TABLE AT ITS NAME IN THE SYNCED DATA (issue 1071: a Mason before it dropped
   * a table whose name differed only in case from a removed one's, and left the kept entry's rows saying it was synced;
   * every poll of it failed, and the catalog started with no table at all): its ledger forgotten (`forgetSynced`), so it is
   * synced again from the source, whole, and said. Checked at the open, over every row, and when the catalog meets one
   * (`schemaBuilt`), on the writer's turn; never while it is rebuilt (its swap puts the table in). Answers the sources
   * forgotten.
   */
  private async forgetMissing(only?: string): Promise<string[]> {
    const there = await tablesThere(this.store.writer);
    const gone = [...this.states.values()].filter((s) => s.phase === "copied" && (only === undefined || s.source === only) && this.rebuildingNow?.source !== s.source && !there.has(relationKey(s.source)))
      .map((s) => s.source);
    for (const source of gone) {
      await this.forgetSynced(source);
      const t = this.tables.get(source);
      if (t !== undefined) this.states.set(source, { source, phase: "waiting", rows: null, bytes: t.bytes, seconds: null, copiedAt: null, error: null });
      this.log(`${source}: its synced data is missing (the record says it was synced, and no table is there), so it is synced again from the source, whole`);
    }
    return gone;
  }

  /** one pass: every removed table dropped, every added table needing it queued for a copy (step 0: whole, again) or
   *  a catch-up (`enqueue`, run beside), and in poll mode every table kept current polled */
  private async pass(): Promise<void> {
    // a table no longer added (mason remove) is dropped, and its ledger rows with it — one whose rebuild is running is
    // cut short by its removal (`cutShort`) and dropped as that rebuild ends (`rebuild`)
    // (and one whose name an added table's differs from only in case waits while that table is rebuilt: the drop takes its
    // table too, issue 1071, and it is synced again once the drop is done)
    const rebuilding = this.rebuildingNow === null ? null : relationKey(this.rebuildingNow.source);
    for (const source of [...this.states.keys()].filter((s) => !this.tables.has(s) && relationKey(s) !== rebuilding)) {
      this.queued.delete(source);
      await this.onWriter(() => this.dropRemoved(source));
    }
    // REPLICATION, as the tables' syncs say: the publication and slot made ready for the replicated tables and the stream
    // started — or, when none is replicated any more, the slot dropped (verified gone). Its failure is the replicated
    // tables' alone (not copied, not caught up: `work`), and the pass's, said once the polled tables are polled
    let replicationFailed: unknown = null;
    let replicationReady = false;
    for (const source of [...this.unpublished.keys()]) { const t = this.tables.get(source); if (t === undefined || !this.replicated(t)) this.unpublished.delete(source); }
    // A PUBLICATION NAMED WHILE THE RUN IS UP (issue 1247): what the slot read before is retired first
    const switched = await this.switchPublication();
    if (switched !== null) replicationFailed = switched;
    if (this.streams() && this.switchTo === undefined) {
      try { await this.prepareReplication(); replicationReady = true; }
      catch (e) {
        // the way out on the table's own line: a failure that names none (a slot the database will not make, a role that
        // may not replicate) says the line that keeps the tables polled meanwhile — never a bare SQLSTATE's text
        const said = this.errorText(e);
        const names = this.replicatedTables().map((t) => t.source);
        const m = `replication: ${said}${/sync: poll/.test(messageOf(e)) ? "" : ` — ${names.join(", ")} ${names.length === 1 ? "is" : "are"} NOT kept current until it is fixed: ` +
          `give ${names.length === 1 ? "its entry" : "their entries"} sync: poll <interval> (poll 5m) in the sources file to poll ${names.length === 1 ? "it" : "them"} instead`}`;
        this.event({ kind: "stream_failed", table: null, message: m, cause: e });
        this.wholeFailure.prepare = m;
        // a table copied before keeps serving its copy; one never copied is failed, so mason status says why
        await this.onWriter(async () => {
          for (const t of this.replicatedTables()) { const st = this.states.get(t.source)!; await this.record({ ...st, phase: st.phase === "copied" ? "copied" : "failed", error: m }); }
        });
        replicationFailed = e;
      }
      this.recovered("prepare", "the publication and the slot are ready again");
      // the stream starts once the slot is known, and runs from then on whatever the passes and rebuilds do
      if (replicationReady) this.startStream();
    } else if (this.replication !== null && this.switchTo === undefined && (this.slotKnown || this.stream !== null)) {
      try { await this.retireReplication(); }
      catch (e) { replicationFailed = new Error(`no table's sync is replication now, but replication slot ${this.replication.slot} could not be dropped (it holds the database's WAL; tried again at the next pass): ${this.errorText(e)}`); }
    }
    if (this.tables.size === 0) { await this.rebuildSchema(); if (replicationFailed !== null) throw replicationFailed; return; }
    try { await this.onWriter(() => this.attach()); }
    catch (e) {
      const m = this.errorText(e);
      this.event({ kind: "source_unreachable", table: null, message: `could not attach the database: ${m}`, cause: e });
      this.wholeFailure.attach = m;
      // a table copied before keeps serving its copy (and its place in the catalog): the source being away is its error,
      // not a reason to copy it whole again when the source is back; one never copied is failed
      await this.onWriter(async () => {
        for (const t of this.tables.values()) {
          const st = this.states.get(t.source)!;
          await this.record({ ...st, phase: st.phase === "copied" ? "copied" : "failed", error: `could not attach the database: ${m}` });
        }
      });
      // the copies serve while the source is away: the catalog lists them (on a fresh start, nothing else has)
      await this.rebuildSchema();
      throw new Error(`Mason could not attach ${this.source.database} on ${this.source.host}:${this.source.port}: ${m}`);
    }
    this.recovered("attach", "the database is attached again");
    try { await this.work(replicationReady); }
    finally { await this.onWriter(() => this.detach()); }
    await this.rebuildSchema();
    this.numbersSoon();
    if (replicationFailed !== null) throw replicationFailed;
  }

  /**
   * THE REFERENCES' HIDDEN KEYS, ON THE WRITER'S TURN (src/duck/reference-keys.ts): made and dropped as the sources file
   * says (`ensure`), and a chunk of each written table's unnumbered rows numbered (`fill`). Soon after a write, a swap
   * or the tables set, and again while rows are left. A failure is said once (its words) and tried again in 30 s: a
   * row left unnumbered costs a join on its keys' numbers, never an answer (a statement checks them first:
   * src/duck/store.ts `numbersHold`).
   */
  private numbersSoon(ms = 50): void {
    if (this.stopped || this.numbersTimer !== null) return;
    this.numbersTimer = setTimeout(() => { this.numbersTimer = null; void this.numbersRun(); }, ms);
    this.numbersTimer.unref?.();
  }
  private async numbersRun(): Promise<void> {
    if (this.stopped) return;
    let changed = false, left = false, numbered = 0, failed = false;
    // the references the schema tells the listener of (`schemaBuilt`): built again when they differ from those it was
    // last built with, a hidden column made here or found in a table swapped in with it (src/duck/reference-keys.ts
    // `fillSide`). Never this turn's before and after alone: a swap's own build between two turns can leave it behind
    const told = (): string => JSON.stringify(this.numbers.published().map((r) => [r.from.hidden, r.to.hidden]));
    try {
      await this.onWriter(async () => {
        if (this.stopped) return;
        changed = await this.numbers.ensure(this.store.writer);
        ({ left, numbered } = await this.numbers.fill(this.store.writer));
      });
      this.numbersFailed = null;
    } catch (e) {
      failed = true;
      left = true;
      // said once until its words change (decided on its raw words, said through errorText)
      const m = messageOf(e);
      if (this.numbersFailed !== m) this.log(`the hidden keys of the sources file's references could not be numbered (a join on them reads the keys themselves meanwhile; tried again in 30 s): ${this.errorText(e)}`);
      this.numbersFailed = m;
    }
    if (changed || told() !== this.schemaReferences) await this.rebuildSchema().catch((e: unknown) => this.log(`the catalog could not be rebuilt (it is at the next pass): ${this.errorText(e)}`));
    // rows left: the next chunk at once; only a table busy meanwhile (its rebuild): a second from now
    if (left) this.numbersSoon(failed ? 30_000 : numbered > 0 ? 50 : 1_000);
  }

  /** a pass's queueing and polls, the source attached; a replicated table is copied or caught up only once the publication
   *  carries it and the slot exists (`replicationReady`): its changes are in the stream from before it joins */
  private async work(replicationReady: boolean): Promise<void> {
    const started = Date.now();
    // THE REPLICATED TABLES A RELATION MESSAGE ASKED ABOUT (`relationSeen`): their shapes now, one catalog query, and a
    // table whose columns changed read again (`columnsChanged`)
    const asked = [...this.shapeChecks].flatMap((s) => this.tables.get(s) ?? []);
    this.shapeChecks.clear();
    // A TABLE HELD BY ITS ENTRY (issue 1074) at its look's time (`heldLooks`): never polled, but looked at again on the
    // database, so a hold the database fixes is let go with no restart (never awaited: the look reads the catalog on a
    // connection of its own, and sets the tables when its row changed)
    const looks = this.heldLooks().filter((t) => (this.heldLookAt.get(t.source) ?? 0) <= Date.now());
    for (const t of looks) this.heldLookAt.set(t.source, Date.now() + this.heldLookMs(t));
    if (looks.length) void this.lookAtHeld(looks.map((t) => t.source));
    if (asked.length) {
      try {
        const now = await this.onWriter(() => this.placesNow(this.store.writer, asked));
        // its name no table now (issue 1199: the stream carried it under another name), or another table (issue 1208):
        // acted on as a look's finding is, read again
        this.placesMoved(asked, now);
        for (const t of asked) {
          const p = now.get(t.source);
          if (placeVerdict(t.oid, p) === null && p !== undefined && p.shape !== null && p.shape !== t.shape) this.columnsChanged(t, p.shape);
        }
      } catch (e) {
        // asked again at a pass after the sync's interval (in replication mode nothing else runs one); the stream goes on
        for (const t of asked) this.shapeChecks.add(t.source);
        this.wakeAt(Date.now() + this.intervalMs);
        this.log(`replication: the columns of ${asked.map((t) => t.source).join(", ")} could not be checked (checked again in ${Math.round(this.intervalMs / 1000)} s): ${this.errorText(e)}`);
      }
    }
    // a table never copied (or whose copy failed, or whose copy is out of date) is copied whole, beside the rest: the
    // smallest first (`copyOrder`)
    for (const t of copyOrder([...this.tables.values()])) {
      if (this.stopped) return;
      // a failed copy waits its turn (`copyRetryDelayMs`); the error it recorded says when
      if ((this.retries.get(t.source)?.at ?? 0) > Date.now()) continue;
      // a table the named publication does not carry: copied, nothing would keep it current (prepareReplication)
      if (this.unpublished.has(t.source)) continue;
      // held for its columns (`placeColumns`): never read until its file places them
      if (this.unplaced.has(t.source)) continue;
      if (this.replicated(t) && !replicationReady) continue;
      if (this.mode !== "recopy" && !this.needsCopy(t)) continue;
      if (this.queuedRebuild(t.source) || this.rebuildingNow?.source === t.source) continue;
      // its columns are being read again: copied once they are, with them
      if (this.reshaping.has(t.source)) continue;
      // said once: a sync that waits for an open transaction (`RewriteWait`) is queued again at every check
      if (!this.rewriteWaits.has(t.source) && this.states.get(t.source)?.phase === "copied" && this.copiedAs.get(t.source) !== columnsKey(t.columns)) this.log(`${t.source}: its columns are not the ones it was synced with: it is read again whole`);
      this.enqueue(t.source, { kind: "copy" });
    }
    // a table copied and not yet caught up (a slot new to the copy, or a run that stopped first): its one poll
    for (const source of this.behind.keys()) {
      const t = this.tables.get(source);
      // a failed catch-up waits its turn as a failed copy does (`backOff`); the error it recorded says when
      // one that waits for the transactions that write it is queued once they have ended (issue 1212; `checkWriters`, at
      // each pass's replication check, woken by `wakeForWriters`)
      if (t !== undefined && !this.needsCopy(t) && !this.reshaping.has(source) && !this.unplaced.has(source) && (this.retries.get(source)?.at ?? 0) <= Date.now() && (!this.replicated(t) || (replicationReady && !this.writersPending(t)))) this.enqueue(source, { kind: "catch-up" });
    }
    // POLL MODE: the tables due (`dueAt`: a polled one past its interval, one whose sync changed), and not a table whose
    // new columns could not be copied (its copy failed above): it is not polled with them
    const now = Date.now();
    const kept = this.mode !== "recopy" ? [...this.tables.values()].filter((t) => !this.replicated(t) && this.pollable(t) && (this.dueAt(t) ?? Infinity) <= now) : [];
    for (const t of kept) this.scheduledNow.add(t.source);
    let went = true;
    try { went = await this.pollScheduled(kept); } finally { this.scheduledNow.clear(); }
    if (!went) return;
    if (this.mode !== "recopy") await this.onWriter(() => this.readPolledAt());
    this.lastPassMs = Date.now() - started;
  }

  /** the pass's polls of the tables due, in turn, each leaving `scheduledNow` as its poll ends: false when Mason is stopping */
  private async pollScheduled(kept: readonly AddedTable[]): Promise<boolean> {
    for (const t of kept) {
      if (this.stopped) break;
      // A TRANSACTION PER TABLE, on the writer's turn: one table's slow scan holds no other, and a batch of the stream
      // or a swap may run between two. A table rebuilt or not yet caught up is not polled (decided on the turn itself);
      // its catch-up polls it
      try {
        let startedAt = 0;
        const found = await this.onWriter(async () => {
          if (this.rebuildingNow?.source === t.source || this.behind.has(t.source)) return [];
          startedAt = performance.now();
          return this.writerPoll(t);
        });
        // a scheduled sync is an event too, listed only when a reader asks for the scheduled syncs (src/duck/events.ts)
        for (const f of found) { this.polledNow(t, f.ms); this.event({ kind: "polled", table: f.table, message: `synced on schedule: ${syncedText(f, "poll")}`, tookMs: f.ms }); }
        // a sync by hand asked before this poll began, waiting behind the pass, is answered by it (`pollNowOf`)
        for (const f of found) this.scheduledPolls.set(t.source, { startedAt, found: f });
      } catch (e) {
        if (e instanceof Stopping) { this.log("poll stopped: Mason is stopping (rolled back; the synced tables serve as they were)"); return false; }
        // removed meanwhile (`cutShort`): rolled back, and dropped by the pass it kicked — never a failure
        if (e instanceof Removed) {
          const m = "its scheduled sync stopped, as the table was removed (rolled back)";
          this.log(`${t.source}: ${m}`);
          this.event({ kind: "sync_stopped", table: t.source, message: m });
          continue;
        }
        // ITS TABLE CHANGED UNDER ITS READ (issue 1216: renamed between its check of the name and its read, which failed
        // with "does not exist"): the change's, said where it is found, and held or read again — never a poll failed
        if (!(e instanceof KeyNotHeld) && await this.onWriter(() => this.reshapeAfterFailure(this.writerLane.conn, t))) {
          this.log(`${t.source}: its poll stopped: its table changed on the database under its read, so it is planned again from the table as it is now (no failure): ${this.errorText(e)}`);
          continue;
        }
        // tried again after its interval (an `off` table whose sync changed: after the sync's), never at every pass
        const s = this.syncOf(t);
        this.due.set(t.source, Date.now() + (s.mode === "poll" ? s.seconds * 1000 : this.intervalMs));
        // the table serves its copy as it was, and says why it is not current (mason status reads the ledger); the other
        // tables are polled as ever
        const m = `the poll failed, and is tried again at the next one (the synced data serves as it was): ${this.errorText(e)}`;
        this.log(`${t.source}: ${m}`);
        this.event({ kind: "poll_failed", table: t.source, message: m, cause: e });
        await this.onWriter(() => this.record({ ...this.states.get(t.source)!, error: m }));
      } finally { this.scheduledNow.delete(t.source); }
    }
    return true;
  }

  /** a rebuild queued, unless that table's is queued or running already; the queue started if idle. A copy or a
   *  catch-up takes the place of a compaction queued for the table: it is what the table waits on */
  private enqueue(source: string, r: Rebuild): void {
    // (and of a side table's build: the table is read whole by a copy, and its side table built again after it)
    const low = (k: RebuildKind | undefined): boolean => k === "compact" || k === "lookup";
    if (!low(r.kind) && low(this.queued.get(source)?.kind)) this.queued.delete(source);
    // a compaction takes the place of a side table's build queued: the build follows its swap (`lookupAfterSwap`)
    if (r.kind === "compact" && this.queued.get(source)?.kind === "lookup") this.queued.delete(source);
    if (this.stopped || this.queued.has(source) || this.rebuildingNow?.source === source) return;
    this.queued.set(source, r);
    this.drainRebuilds();
  }

  /** THE REBUILD QUEUE, one at a time on the rebuilds' connection: DuckDB's memory limit is one. Each rebuild says its
   *  own failure; one that throws past that is a bug, said */
  private drainRebuilds(): void {
    if (this.rebuilding !== null || this.stopped) return;
    this.rebuilding = (async () => {
      while (!this.stopped) {
        // a catch-up first, then the smallest copy (`copyOrder`): a table queued while a big one copied goes next
        const size = new Map(copyOrder([...this.queued.keys()].flatMap((s) => this.tables.get(s) ?? [])).map((t, i) => [t.source, i]));
        const next = [...this.queued].sort(([sa, a], [sb, b]) => REBUILD_ORDER.indexOf(a.kind) - REBUILD_ORDER.indexOf(b.kind) || (size.get(sa) ?? 0) - (size.get(sb) ?? 0))[0];
        if (next === undefined) return;
        this.queued.delete(next[0]);
        // a generated table's run reads no source: nothing is attached and no table is marked as rebuilt
        const kind = next[1].kind;
        // a side table's build reads the table and rebuilds nothing: it says its own failure
        if (kind === "lookup") { await this.buildLookup(next[0]); continue; }
        if (kind === "generated") {
          await this.generated.run(next[0]).catch((e: unknown) => { if (!(e instanceof Stopping)) throw e; });
          continue;
        }
        const t = this.tables.get(next[0]);
        // held for its columns since it was queued (`placeColumns`): not read; queued again once it is let go
        if (t !== undefined && kind !== "compact" && this.unplaced.has(t.source)) continue;
        // a compaction says its own failure, and changes nothing a copy or a catch-up waits on
        // (its columns changed meanwhile, or its held changes could not be applied: its follow-up below)
        if (kind === "compact") { if (t !== undefined) await this.compact(t); this.followUp(next[0]); this.lookupAfterSwap(next[0]); }
        // a catch-up that found a numeric wider than the copy: copied again, next
        else if (t !== undefined && await this.rebuild(t, kind, this.removals.get(t.source) ?? 0) === "copy again") this.enqueue(t.source, { kind: "copy" });
        // still needing a copy or a catch-up: a pass now, or when its back-off ends
        else this.followUp(next[0]);
        // a whole read swapped in has new row ids: its side table, if it is to have one, is built over them next
        if (kind === "copy" || kind === "catch-up") this.lookupAfterSwap(next[0]);
        // removed while it was rebuilt: the pass that removal kicked left it for this one to drop
        if (!this.tables.has(next[0]) && this.states.has(next[0])) this.kick();
      }
    })().catch((e: unknown) => {
      this.log(`a rebuild failed outside its own handling (Mason bug: report it): ${this.errorText(e, { stack: true })}`);
    }).finally(() => {
      this.rebuilding = null;
      // what was queued behind a rebuild that threw is still queued
      if (!this.stopped && this.queued.size > 0) this.drainRebuilds();
    });
  }

  /**
   * ONE REBUILD, beside the stream and the polls: the table marked as rebuilt on the writer's turn (from then on no poll
   * starts on it), then its copy on the rebuilds' connection, then — a table left behind by it — its catch-up.
   * A REBUILD CUT SHORT BY ITS TABLE'S REMOVAL (`cutShort`, issue 1034) ends here, on the writer's turn, once nothing of it
   * writes any more (every chunk rolled back, no swap): what it and the table held dropped (`droppedCut`), said as a
   * stop, never a failure. `removals` is how many times the table was removed when the queue took it: one removed
   * since, and added again before this turn, is cut short as well, so its new add starts anew.
   */
  private async rebuild(t: AddedTable, kind: TableRebuild, removals: number): Promise<"copy again" | null> {
    // a copy in the words its stop is said in (a first sync, a whole read again); a catch-up is said as one, at its end
    const whole = this.states.get(t.source)?.phase === "copied" ? "whole read again" : "first sync";
    await this.onWriter(async () => {
      this.rebuildingNow = { source: t.source, kind, since: Date.now() };
      if ((this.removals.get(t.source) ?? 0) !== removals) this.cutting.add(t.source);
      this.refreshStreamed();
    });
    let attached = false;
    try {
      if (this.cutting.has(t.source)) return null;
      try { await this.onWriter(() => this.attach()); attached = true; }
      catch (e) {
        // the next pass says the same of every table, and queues it again
        const m = `could not attach the database: ${this.errorText(e)}`;
        this.log(`${kind} of ${t.source} waits: ${m}`);
        this.event({ kind: "source_unreachable", table: t.source, message: `its ${kind} waits: ${m}`, cause: e });
        const st = this.states.get(t.source)!;
        await this.onWriter(() => this.record({ ...st, phase: st.phase === "copied" ? "copied" : "failed", error: m }));
        return null;
      }
      // a numeric wider than the side table's column, found by its catch-up: read again whole, next
      if (kind === "copy" && await this.copy(t) === "copy again") return "copy again";
      if (this.cutting.has(t.source)) return null;
      // the whole read is over, whatever comes next: what the table is said to be doing from here (`notStreamedReason`,
      // `refuseRebuilding`, `state`'s `rebuilding`)
      // a catch-up after a whole read starts its own clock: the page says how long each has run (issue 1011)
      if (this.rebuildingNow?.source !== t.source || this.rebuildingNow.kind !== "catch-up") this.rebuildingNow = { source: t.source, kind: "catch-up", since: Date.now() };
      // a table its copy left behind (`swap`), or one marked so before: one poll, unless a copy of it comes first — the
      // table as it is added NOW, which may have changed while it was copied (then copied again at once: `followUp`)
      const now = this.tables.get(t.source);
      if (now !== undefined && this.behind.has(t.source) && !this.needsCopy(now) && !this.unplaced.has(t.source) && !this.stopped) return await this.catchUp(now);
      // not caught up: nothing is held for it (its next copy's swap holds anew)
      if (this.held.has(t.source)) await this.onWriter(async () => { this.held.delete(t.source); this.refreshStreamed(); });
      return null;
    } finally {
      await this.onWriter(async () => {
        if (attached) await this.detach();
        if (this.cutting.delete(t.source)) await this.droppedCut(t.source, this.rebuildingNow?.kind === "catch-up" ? "catch-up" : whole);
        this.rebuildingNow = null;
        this.refreshStreamed();
      });
    }
  }

  /** a rebuild cut short by its table's removal, ended on the writer's turn (`rebuild`): what it held dropped, said in
   *  the log and as a `sync_stopped` event — a stop, never a failure. A drop that fails is said, and the next pass
   *  drops it again (a table not added is dropped at every pass until it is gone) */
  private async droppedCut(source: string, what: string): Promise<void> {
    this.held.delete(source);
    const m = `its ${what} stopped, as the table was removed: what it had read is dropped${this.tables.has(source) ? " (it is added again, so its first sync starts anew)" : ""}`;
    this.log(`${source}: ${m}`);
    this.event({ kind: "sync_stopped", table: source, message: m });
    try { await this.dropRemoved(source); }
    catch (e) { this.log(`${source}: what its ${what} had read could not be dropped (the next pass drops it): ${this.errorText(e)}`); }
  }

  /**
   * A TABLE CAUGHT UP BY ONE POLL FROM ITS WATERMARK before the polls or the stream keep it current again — after its
   * copy (the copy's snapshot), or a slot new to the copy — on the rebuilds'
   * connection, so the stream and the other tables' polls go on meanwhile. In replication mode the stream holds the
   * table's changes from before the poll's snapshot and applies them after it (src/duck/stream.ts "why replaying is
   * safe"). A table whose sync is `off` is caught up too: the one scan its rebuild costs, then nothing until asked.
   */
  private async catchUp(t: AddedTable): Promise<"copy again" | null> {
    const mark = this.behind.get(t.source)!;
    const replication = this.replicated(t);
    const release = (): Promise<void> => this.onWriter(async () => { this.held.delete(t.source); this.refreshStreamed(); });
    let found: PolledTable[];
    const started = Date.now();
    // A FAILED CATCH-UP waits as a failed copy does (`backOff`), said whole with its next attempt — in the log and in
    // mason status — and is caught up again then: what was held is read again by that poll (still behind, nothing lost)
    const failed = (what: string, e: unknown): Promise<void> => {
      // REFUSED FOR ITS KEY (issue 1027, 1062): asked again in `keyRetryMs`, as the key comes back when the database's
      // owner restores it, and an attempt reads no row. Said once, and again only when its words change: no time in
      // them, as it would change at every attempt (the review of PR 1068)
      if (e instanceof KeyNotHeld) {
        this.keyRetryAt(t.source);
        const m = `${what} (the synced data serves as it was; Mason asks the database again ${this.keyRetryWords()}, and catches it up by one poll once the key holds): ${this.errorText(e)}`;
        if (this.keyWaitSaid.get(t.source) === m) return Promise.resolve();
        this.keyWaitSaid.set(t.source, m);
        this.log(`${t.source}: ${m}`);
        this.event({ kind: "catch_up_failed", table: t.source, message: m, cause: e });
        return this.onWriter(() => this.record({ ...this.states.get(t.source)!, error: m }));
      }
      const when = this.backOff(t.source, Date.now() - started);
      const m = `${what} (the synced data serves as it was; it is caught up by one poll again after ${when}): ${this.errorText(e)}`;
      this.keyWaitSaid.delete(t.source);
      this.log(`${t.source}: ${m}`);
      this.event({ kind: "catch_up_failed", table: t.source, message: m, cause: e });
      return this.onWriter(() => this.record({ ...this.states.get(t.source)!, error: m }));
    };
    // REFUSED FOR ITS KEY (issue 1062): its changes are held only from where the stream has passed the key's return
    // (`keyBackPassed`), never one decoded from before it, written while two rows could share a key
    if (replication && mark.why === KEY_REFUSED_WHY) {
      try { await this.keyBackPassed(t); }
      catch (e) {
        if (e instanceof Stopping) return null;
        await failed("its catch-up waits for its key", e);
        return null;
      }
    }
    // THE TRANSACTIONS THAT WRITE IT, ENDED FIRST (issue 1212): Postgres never publishes what a transaction wrote before
    // the table joined the publication, and a poll taken while it is open cannot see it either. So no row is read until
    // every transaction that wrote the table when this mark's catch-up first began has ended (`writersOverNow`): nothing
    // held meanwhile (the poll from its watermark reads it all), and the pass that finds them ended queues it again
    // (`work`). A wait, never a failure, and never its back-off
    if (replication) {
      let over: boolean;
      try { over = await this.writersOverNow(t, mark); }
      catch (e) {
        await release();
        await failed("its catch-up could not read the transactions that write it", e);
        return null;
      }
      if (!over) { await release(); this.wakeForWriters(); return null; }
    }
    // J: from the writer's turn on, every batch's changes of this table are held (`applyStreamed`)
    if (replication) await this.onWriter(async () => { if (!this.held.has(t.source)) this.held.set(t.source, noChanges()); this.refreshStreamed(); });
    this.catchingUp = { source: t.source, phase: "polling", startedAt: started };
    // the catch-up's poll reads the columns the copy holds (`asCopied`)
    try { found = await this.poll(this.rebuilder, [this.asCopied(t)]); }
    catch (e) {
      this.catchingUp = null;
      await release();
      if (e instanceof Stopping) { this.log(`catch-up of ${t.source} stopped: Mason is stopping (rolled back; it is caught up by one poll at the next start)`); return null; }
      // removed meanwhile (`cutShort`): rolled back, and dropped as its rebuild ends — never a failure or a back-off
      if (this.cutting.has(t.source)) { this.log(`catch-up of ${t.source} stopped: it is no longer added (rolled back)`); return null; }
      // ITS TABLE CHANGED UNDER ITS READ (issue 1199: renamed between its check of the name and its read; issue 1241: its
      // name swapped with another table's): checked first, and a change read again, which holds it by its entry while its
      // name is no table, or syncs it again whole. The change's, never a failure backed off: it is planned again at once
      if (!(e instanceof KeyNotHeld) && await this.reshapeAfterFailure(this.rebuilder.conn, t)) {
        this.log(`catch-up of ${t.source} stopped: its table changed on the database under its read, so it is planned again from the table as it is now (no failure): ${this.errorText(e)}`);
        return null;
      }
      await failed("its catch-up poll failed", e);
      return null;
    }
    // its columns changed on the database: they are read again, and it is copied with them once they are (`work`); or
    // the run read them again since it took the table (`setAgain`): planned again from the table as it is now
    if (found.length === 0 && (this.reshaping.has(t.source) || this.setAgain(t))) { this.catchingUp = null; await release(); return null; }
    // a numeric wider than its copy: the poll said so, and the table is copied again (and caught up after that copy)
    if (found.length === 0) { this.catchingUp = null; await release(); return "copy again"; }
    this.polledNow(t, found[0]!.ms);
    let saidJoin = false;
    if (this.catchingUp?.source === t.source) this.catchingUp.phase = "applying";
    let heldFailure: unknown = null;
    const joined = await this.onWriter(async (): Promise<boolean | "copy again"> => {
      this.catchingUp = null;
      const held = this.held.get(t.source);
      this.held.delete(t.source);
      // removed since its poll ended (`cutShort`): nothing more is applied to it, and it is dropped as its rebuild ends
      if (this.cutting.has(t.source)) { this.refreshStreamed(); return false; }
      if (held !== undefined && (held.truncated || held.keys.size > 0)) {
        try { await this.applyChanges(new Map([[t.source, held]]), "held"); }
        catch (e) {
          const m = this.errorText(e);
          this.refreshStreamed();
          // a numeric wider than its copy: copied again (`needsCopy`), and caught up after that copy
          if (widerIn(e, t.source)) {
            this.snapshots.delete(t.source);
            this.log(`${t.source}: the changes the stream held during its catch-up could not be applied: it is read again whole, wider (${m})`);
            return "copy again";
          }
          heldFailure = e;
          return false;
        }
      }
      // caught up: a failure's back-off and its words are the past
      this.retries.delete(t.source);
      this.keyWaitSaid.delete(t.source);
      const st = this.states.get(t.source);
      if (st !== undefined && st.error !== null) await this.record({ ...st, error: null });
      // a slot made again meanwhile marked it anew: caught up once more. While one is being made, a catch-up ends no
      // mark: its poll may precede a transaction the slot's creation waits for (`prepareReplication` marks it anew)
      if (this.behind.get(t.source) === mark && !this.makingSlot) {
        await this.store.writer.run(`DELETE FROM ${MASON_SCHEMA}.catch_up WHERE source = ${literal(t.source)}`);
        this.behind.delete(t.source);
        this.writerWaits.delete(t.source);
      }
      // ITS JOIN, said with the position it joins at (`refreshStreamed`), on the line that says it was caught up
      this.joinWhy.set(t.source, `caught up ${t.source} by one poll ${mark.why}`);
      saidJoin = this.refreshStreamed().includes(t.source);
      await this.readPolledAt();
      return true;
    });
    if (heldFailure !== null) await failed("the changes the stream held during its catch-up could not be applied", heldFailure);
    if (joined !== true) return joined || null;
    if (saidJoin) return null;
    this.log(`caught up ${t.source} by one poll ${mark.why}: ${this.caughtUpTail(t, replication)}`);
    return null;
  }

  /** what keeps a table current once it is caught up, in the words its catch-up's line ends with (`catchUp`,
   *  `catchUpSide`): a join the stream said itself is not said again */
  private caughtUpTail(t: AddedTable, replication: boolean): string {
    const s = this.syncOf(t);
    return replication ? (this.behind.has(t.source) ? "it is caught up again first (the slot was made again meanwhile)" : "the stream carries what follows once it runs again")
      : s.mode === "off" ? `its sync is off, so it is served as of now: mason sync ${t.source} syncs it again`
        : `the poll keeps it current (${syncWords(s)})`;
  }

  /**
   * A WHOLE SYNC IS SERVED ONLY ONCE IT IS WHOLE (issue 1066): ITS SIDE TABLE IS CAUGHT UP BEFORE IT IS SWAPPED IN. The
   * chunks keep only the rows written before the first snapshot's xmin (`xminBeforeSql`), and an open transaction holds
   * that xmin back — a TRUNCATE, then a transaction left open, then the reload committed, and every row was past it: the
   * table was swapped in with 0 rows and served so until its catch-up. Every rewrite, load or update since the
   * transaction began was the same class, on a smaller scale. So the ONE poll from the whole read's watermark that
   * brings a copy current (`catchUp`) runs INTO THE SIDE TABLE first (`poll`'s `into`), on the rebuilds' connection,
   * and the table is swapped in as of that poll's snapshot, or not at all: until then the table serves its previous
   * synced data, or is not served. In replication mode the stream holds the table's changes from a writer's turn before
   * that poll's snapshot, in the side table's columns (`sideColumns`) and a stay of their own, which goes on past the
   * swap; the swap's own turn applies them (`swapCaughtUp`), as a catch-up's held changes are (src/duck/stream.ts "why
   * replaying is safe"). Answers what it read, "columns changed" (its columns are read again: `columnsChanged`; or held for them, `unplaced`), or
   * "copy again" (a numeric wider than the side table's column).
   *
   * A TABLE SERVED IS MARKED BEHIND FIRST, in the ledger (`_mason.catch_up`), unless it is already (the review of PR
   * 1084): what the stream holds from here is acknowledged as it is held, and a whole sync whose column change was
   * reverted while it read (issue 79) had its table back in the stream, served. A catch-up that ends without a swap —
   * a failure, a stop, a crash, its columns changed, a removal — drops what was held and ends its stay (`releaseSide`),
   * so nothing decoded in the side table's columns reaches the table served, and that table is caught up by one poll
   * from its own watermark (`catchUp`), never left current past changes the stream acknowledged.
   */
  private async catchUpSide(t: AddedTable, watermark: string): Promise<SideCaught | "columns changed" | "copy again"> {
    const holding = this.replicated(t);
    let mark: { why: string } | undefined;
    let unplaced = false;
    // J, as a catch-up's: from the writer's turn on, every batch's changes of this table are held (`applyStreamed`), in a
    // new stay of the side table's columns — what the stream decoded before is older than the poll's snapshot
    await this.onWriter(async () => {
      // held for its columns (`unplaced`, issue 1073): never caught up, so never swapped in, until it is let go
      if (this.unplaced.has(t.source)) { unplaced = true; return; }
      if (holding && this.states.get(t.source)?.phase === "copied" && !this.behind.has(t.source)) {
        await this.store.writer.run(`INSERT OR REPLACE INTO ${MASON_SCHEMA}.catch_up VALUES (${literal(t.source)}, ${literal(WHOLE_READ_WHY)}, now())`);
        this.behind.set(t.source, { why: WHOLE_READ_WHY });
      }
      mark = this.behind.get(t.source);
      this.sideColumns.set(t.source, [...t.columns]);
      if (holding) { this.held.set(t.source, noChanges()); this.streamed.delete(t.source); }
      this.refreshStreamed();
    });
    if (unplaced) return "columns changed";
    const started = Date.now();
    // THE TRANSACTIONS THAT WRITE IT, READ BEFORE THIS POLL'S SNAPSHOT (issue 1212): one open now may have written it
    // before it joined the publication, which neither this poll nor the stream would hold. Then the table is swapped in
    // still behind (`swapCaughtUp`), and `catchUp` waits for them before one more poll
    const covered = !holding || !(await this.writersOpenNow(t));
    const into: IntoSide = { table: `${t.table}${SIDE_SUFFIX}`, watermark };
    const found = await this.poll(this.rebuilder, [t], { into });
    const f = found[0];
    if (f === undefined) return this.reshaping.has(t.source) || this.setAgain(t) ? "columns changed" : "copy again";
    if (into.done === undefined) throw new Error(`the catch-up of ${t.source}'s side table recorded no snapshot (Mason bug: report it, with mason logs)`);
    this.polledNow(t, f.ms);
    return { ...into.done, rows: f.rows, changed: f.added + f.updated + f.deleted, ms: Date.now() - started, holding, mark, covered };
  }

  /**
   * A SIDE TABLE CAUGHT UP, SWAPPED IN, ON THE WRITER'S TURN (`catchUpSide`): with the catch-up's watermark and time. In
   * replication mode the changes the stream held since it began are applied next, in the same turn (`applySideHeld`),
   * so the table joins the stream with none missing: answered true. Its catch-up ends unless a mark was set since it
   * began (a slot made, or being made, meanwhile: `makingSlot`), which its own catch-up ends after (`rebuild`,
   * `catchUp`). A replicated table is marked behind in the swap's transaction, so a run that dies before the held
   * changes are applied catches it up by one poll, as one that dies inside a catch-up does.
   */
  private async swapCaughtUp(t: AddedTable, side: string, c: SideCaught): Promise<boolean> {
    // writers open as its poll began (issue 1212, `catchUpSide`) leave it behind, as a slot made does
    const ends = this.behind.get(t.source) === c.mark && !(c.holding && (this.makingSlot || !c.covered));
    await this.swap(t, side, { snapshot: c.snapshot, behind: c.holding || !ends ? WHOLE_READ_WHY : null, caughtUp: { at: c.at, holding: c.holding } });
    return c.holding && ends;
  }

  /** THE CHANGES THE STREAM HELD WHILE A SIDE TABLE WAS CAUGHT UP, applied on its swap's writer's turn once its ledger row
   *  holds its rows (`swapCaughtUp`), its mark ended and the table joined to the stream. Held changes that cannot be
   *  applied leave it marked, the next ones held for its catch-up, whose poll reads what they changed. Answers whether
   *  the stream said its join (`refreshStreamed`): a stream not running says none */
  private async applySideHeld(t: AddedTable): Promise<boolean> {
    const held = this.held.get(t.source);
    if (held !== undefined && (held.truncated || held.keys.size > 0)) {
      try { await this.applyChanges(new Map([[t.source, held]]), "held"); }
      catch (e) {
        this.held.set(t.source, noChanges());
        this.refreshStreamed();
        this.log(`${t.source}: the changes the stream held while its sync caught up could not be applied, so it is caught up by one poll: ${this.errorText(e)}`);
        return false;
      }
    }
    await this.store.writer.run(`DELETE FROM ${MASON_SCHEMA}.catch_up WHERE source = ${literal(t.source)}`);
    this.behind.delete(t.source);
    this.held.delete(t.source);
    // ITS JOIN, said with the position it joins at, on the line that says it was caught up (`refreshStreamed`)
    this.joinWhy.set(t.source, `caught up ${t.source} by one poll ${WHOLE_READ_WHY}`);
    return this.refreshStreamed().includes(t.source);
  }

  /** a side table's catch-up that ends without a swap (`catchUpSide`): nothing more held for it, its old copy's columns
   *  its own again, and its STAY ENDED, so what the stream decoded in the side table's columns is never written to the
   *  table served (a table served stays marked behind, set as the catch-up began: one poll catches it up) */
  private releaseSide(source: string): Promise<void> {
    return this.onWriter(async () => { this.sideColumns.delete(source); this.held.delete(source); this.streamed.delete(source); this.refreshStreamed(); });
  }

  /**
   * A COPY'S SWAP, ON THE WRITER'S TURN (`onWriter`): the side table a copy built on its own connection replaces the
   * table in ONE transaction between two of the writer's — never beside a poll's or the stream's write of the table,
   * whose commit a DROP under it fails. With it: the copy's watermark and — what the polls and stream skipped while it
   * was copied — the table marked behind (`_mason.catch_up`), its changes held from now (replication), so one poll
   * catches it up (`catchUp`). A copy in a retired layout (`RETIRED_LAYOUT`) is replaced whole here, never converted.
   */
  private async swap(t: AddedTable, side: string, o: { snapshot: string | null; behind: string | null; caughtUp?: { at: string; holding: boolean } }): Promise<void> {
    const w = this.store.writer;
    const target = `${ident(t.schema)}.${ident(t.table)}`;
    // the copy's time in the ledger and in this run, ONE value, and before `copied_at`, recorded after the swap
    // (`readSynced`: a copy recorded at or after its polled_at was last brought current by that copy). A side table
    // caught up before its swap (`caughtUp`): the time its catch-up's snapshot was taken at, so it never says more than
    // the rows hold
    const at = o.caughtUp?.at ?? new Date().toISOString();
    await w.run("BEGIN TRANSACTION");
    try {
      await w.run(`DROP TABLE IF EXISTS ${target}`);
      await w.run(`ALTER TABLE ${side} RENAME TO ${ident(t.table)}`);
      if (o.snapshot !== null) await w.run(this.pollStateSql(t, o.snapshot, at));
      if (o.behind !== null) await w.run(`INSERT OR REPLACE INTO ${MASON_SCHEMA}.catch_up VALUES (${literal(t.source)}, ${literal(o.behind)}, now())`);
      // caught up as of its watermark: a mark from before its catch-up began is over (`catchUpSide`)
      else if (o.caughtUp !== undefined) await w.run(`DELETE FROM ${MASON_SCHEMA}.catch_up WHERE source = ${literal(t.source)}`);
      // the copy is whole: nothing of it is left to continue
      await w.run(`DELETE FROM ${MASON_SCHEMA}.copy_progress WHERE source = ${literal(t.source)}`);
      await w.run(`DELETE FROM ${MASON_SCHEMA}.copy_chunks WHERE source = ${literal(t.source)}`);
      // the stored JSON paths of a column the new copy does not hold went with the old table
      await this.kept.swapping(w, t.source, t.columns.map((c) => c.name));
      // its row ids are new: its side table covers nothing until it is built again (src/duck/key-lookup.ts)
      await coverNothing(w, t.source);
      await w.run("COMMIT");
    } catch (e) {
      await w.run("ROLLBACK");
      throw e;
    }
    // the columns this copy holds, from its swap on: what every write to it is shaped by (`asCopied`), and what its
    // view lists (`kept.swapped`, below)
    this.copiedColumns.set(t.source, [...t.columns]);
    // no plan routes a lookup through its side table until it is built again over the new copy (`buildLookup`)
    this.lookupBuilt.delete(t.source);
    // committed: a new copy, so a generated table over it is behind from here
    this.generated.changed(t.source);
    // and its hidden keys are found again, its unnumbered rows numbered (src/duck/reference-keys.ts)
    this.numbers.forget(t.source);
    this.numbersSoon();
    // the copy's view of its visible columns, made again (its own transaction: DuckDB writes one database a transaction)
    await this.kept.swapped(t.source, t.columns.map((c) => c.name));
    if (o.snapshot !== null) {
      this.snapshots.set(t.source, o.snapshot); this.recordedSync.set(t.source, syncText(this.syncOf(t))); this.switched.delete(t.source); this.due.delete(t.source);
      // synced as of its copy, said at once (a review finding: until the next pass re-read the ledger, a table just
      // copied said "never synced"), and the value the ledger holds, so that read moves nothing
      this.polledAt.set(t.source, at);
    }
    if (o.behind !== null) {
      this.behind.set(t.source, { why: o.behind });
      // the changes held since its catch-up began are kept: they are applied next (`catchUpSide`)
      if (this.replicated(t) && o.caughtUp?.holding !== true) this.held.set(t.source, noChanges());
    } else if (o.caughtUp !== undefined) this.behind.delete(t.source);
    // its columns are the copy's now (`copiedColumns`, above)
    this.sideColumns.delete(t.source);
    this.retired.delete(t.source);
    this.duckTypes.delete(t.source);
    // a new copy, a new stay, whatever the columns: what the stream decoded before this moment is not for it — unless
    // its side table was caught up while the stream held its changes, in this copy's columns (`catchUpSide`): that stay
    // began before its catch-up's snapshot, and goes on
    if (o.caughtUp?.holding !== true) this.streamed.delete(t.source);
    this.refreshStreamed();
  }

  /** a table's watermark, the time and the sync it is polled or copied under (`recordedSync`): ONE row of `_mason.poll_state`.
   *  `at` is the caller's, an ISO instant (`toISOString`, as `copied_at`), the very value it remembers (`polledAt`) */
  private pollStateSql(t: AddedTable, snapshot: string, at: string): string {
    return `INSERT OR REPLACE INTO ${MASON_SCHEMA}.poll_state (source, snapshot, polled_at, sync) VALUES (${literal(t.source)}, ${literal(snapshot)}, ${literal(at)}::TIMESTAMPTZ, ${literal(syncText(this.syncOf(t)))})`;
  }

  /**
   * THE WRITER'S POLL OF ONE TABLE (a pass's on schedule, a sync by hand), on the writer's turn (the caller's): cut short
   * when the table is removed meanwhile (`cutShort`, issue 1034; a poll is a full scan of the source table), thrown as
   * `Removed`, and a table removed before its turn is never polled. What it leaves is dropped by the pass it kicks.
   */
  private async writerPoll(t: AddedTable, o: { strict?: boolean } = {}): Promise<PolledTable[]> {
    if (!this.tables.has(t.source)) throw new Removed(t.source);
    this.writerPolling = t.source;
    try { return await this.poll(this.writerLane, [t], o); }
    catch (e) { throw this.cutting.has(t.source) && !(e instanceof Stopping) ? new Removed(t.source) : e; }
    finally {
      this.writerPolling = null;
      if (this.cutting.delete(t.source)) this.kick();
    }
  }

  /**
   * One poll of the tables given (the passes and `pollNow` give one at a time), in ONE DuckDB transaction over ONE
   * source snapshot (the module's header), on the lane's connection — the writer's, or the rebuilds' for a catch-up —
   * except a table with more than `POLL_PIECE_ROWS` changed rows. Every table's changed rows are read into a STAGE (a
   * TEMP table: no index, spilled past the memory limit) in the snapshot's transaction, and written by key from it
   * (`writeStaged`: their keys deleted, then the rows inserted). A bigger
   * stage is reconciled in that transaction — the count DuckDB WILL hold is its count now and the stage's keys it lacks
   * (a local anti-join of the stage), and only when the source's differs are its keys read and the keys it lacks
   * deleted, as for a small one — and written after it commits, `POLL_PIECE_ROWS` to a committed transaction, the LAST
   * piece's moving the table's watermark (`_mason.poll_state`). Deleting first is also what fits: at 64 MB, 8,000 deletes
   * after 720,000 upserts into an 800,000-row table ran out of memory where before them they did not (measured).
   * Safe for the same reason a poll read twice is: a row a piece writes is the source's row at the snapshot,
   * and a poll that dies between pieces leaves the watermark where it was, so the next poll reads every changed row
   * again and writes it again. A reader may see a table's deletes and earlier pieces before its later ones, as it sees
   * one table's poll before another's. A statement that fails is named in the error (`doing`): a poll runs several
   * against the source and DuckDB, and the engine's message names none. Answers what it found per table (a pieced
   * table's once its last piece is in), or none when a numeric wider than its copy rolled it back.
   *
   * `into` (one table) is A WHOLE SYNC'S SIDE TABLE, caught up before its swap (`catchUpSide`): written there from the
   * whole read's watermark, and nothing of the table served is moved — no watermark, row count, time or error, which its
   * swap carries — and a numeric wider than the side's columns answers none, as it does for a copy.
   */
  private async poll(lane: Lane, all: readonly AddedTable[], o: { strict?: boolean; into?: IntoSide } = {}): Promise<PolledTable[]> {
    const w = lane.conn;
    const into = o.into;
    if (into !== undefined && all.length !== 1) throw new Error(`a whole sync's side table is caught up alone, never beside ${all.length - 1} other table(s) (Mason bug: report it)`);
    // its columns as they are on the database NOW, before its snapshot: a table whose columns changed is read again
    // (`columnsChanged`), and not polled when its copy holds a column it lacks now (renamed or dropped) — or, strict, at all
    const tables = await this.shapeGate(w, all, o.strict === true);
    if (tables.length === 0) return [];
    const timed: string[] = [];
    const found: PolledTable[] = [];
    // the tables whose changed rows are written in pieces once the snapshot's transaction commits
    const pieced: Array<{ t: AddedTable; target: string; stage: string; staged: number; added: number; deleted: number; started: number }> = [];
    // its row counts, kept until its transaction commits (the poll's own: a catch-up's runs beside a pass's)
    const pending = new Map<string, number>();
    const exacts = new Map<string, Map<string, number>>();
    const declared = (t: AddedTable, column: string): boolean => NUMERIC_TYPE.exec(t.columns.find((c) => c.name === column)?.type ?? "")?.[1] !== undefined;
    // the table written: the synced one, or a whole sync's side table (`into`)
    const tableOf = (t: AddedTable): string => into?.table ?? t.table;
    for (const t of tables) exacts.set(t.source, await this.exactOf({ ...t, table: tableOf(t) }, w));
    // the plain numerics each table holds a hidden scale column for (src/duck/scale-column.ts)
    const scaleds = new Map<string, string[]>();
    for (const t of tables) scaleds.set(t.source, await this.scaledOf(t, w, tableOf(t)));
    // and the timestamptz columns it holds a hidden bucket column for (src/duck/bucket-column.ts)
    const bucketeds = new Map<string, string[]>();
    for (const t of tables) bucketeds.set(t.source, await this.bucketedOf(t, w, tableOf(t)));
    // the statement running, for the error of one that fails
    let doing = "reading the source's snapshot";
    const named = (e: unknown): unknown => e instanceof Stopping || e instanceof KeyNotHeld || !(e instanceof Error) ? e : new Error(`${doing}: ${e.message}`, { cause: e });
    // ITS PROGRESS AS IT RUNS (issue 1173): each table's reads counted as their rows arrive (src/duck/tally.ts), never a
    // query of their own on the database; a whole sync's side table (`into`) is its whole sync's, said there
    const lives = new Map<string, PollLive>();
    const live = (t: AddedTable): PollLive | null => lives.get(t.source) ?? null;
    const counted = (): Tally | null => {
      const x = this.store.tally();
      if (x === null && !this.tallyShortSaid) { this.tallyShortSaid = true; this.log("poll: every slot that counts a read's rows is taken, so a poll's progress goes uncounted (Mason bug: report it)"); }
      return x;
    };
    const step = (t: AddedTable, s: PollLive["step"]): void => { const l = live(t); if (l !== null) l.step = s; };
    // a poll that failed or stopped leaves no progress behind: its sync by hand says why it failed
    const unlive = (): void => { for (const [source, l] of lives) if (this.polling.get(source) === l) this.polling.delete(source); };
    // the source's count against DuckDB's, and when they differ the keys DuckDB holds that the source does not deleted
    // (`adds`: the keys a stage still to be written adds to DuckDB's count)
    const reconcile = async (t: AddedTable, target: string, from: string, adds = 0n): Promise<{ rows: number; deleted: number; countMs: number }> => {
      const c0 = Date.now();
      doing = `${t.source}: counting its rows on the source and in the synced table`;
      step(t, "counting");
      const counts = (await w.runAndReadAll(`SELECT (SELECT count FROM ${pq(`SELECT count(*) AS count FROM ${from}`)}), (SELECT count(*) FROM ${target})`)).getRowsJS()[0] as [bigint, bigint];
      const countMs = Date.now() - c0;
      let deleted = 0;
      if (counts[0] !== counts[1] + adds) {
        doing = `${t.source}: deleting the keys the source no longer holds (its keys anti-joined with the synced table's)`;
        const on = t.key.map((k) => `t.${ident(k)} = k.${ident(k)}`).join(" AND ");
        // the keys counted as they arrive, against the count just read (exact: the same snapshot)
        const l = live(t), keys = l === null ? null : counted();
        if (l !== null) { l.step = "deleting"; l.keysTotal = Number(counts[0]); l.keys = keys; }
        const read = pq(`SELECT ${t.key.map(pgIdent).join(", ")} FROM ${from}`);
        try {
          const gone = await w.run(`DELETE FROM ${target} WHERE rowid IN (SELECT t.rowid FROM ${target} t ANTI JOIN ${keys === null ? read : `(SELECT * FROM ${read} WHERE ${keys.filter})`} k ON ${on})`);
          deleted = Number(gone.rowsChanged);
        } finally { keys?.release(); }
      }
      return { rows: Number(counts[0]), deleted, countMs };
    };
    let snapshot = "";
    // THE POLL'S TIME, ONE VALUE: taken before its snapshot, so `syncedAt` never says more than the rows hold, written
    // with its watermark (`pollStateSql`) and remembered as written once that commits (`committed`, `polledAt`)
    const polledAt = new Date().toISOString();
    await w.run("BEGIN TRANSACTION");
    try {
      await this.interruptible(lane, async () => {
        await this.noteBackend(lane);
        const t0 = Date.now();
        const at = (await w.runAndReadAll(`SELECT * FROM ${pq(SNAPSHOT_SQL)}`)).getRowsJS()[0] as [string, string];
        snapshot = at[0];
        const xmax = BigInt(at[1]);
        timed.push(`snapshot ${Date.now() - t0} ms`);
        for (const t of tables) {
          const target = `${ident(t.schema)}.${ident(tableOf(t))}`;
          const from = `${pgIdent(t.schema)}.${pgIdent(t.table)}`;
          const exact = exacts.get(t.source)!;
          // ITS KEY STILL KEPT APART BY THE DATABASE, as this snapshot sees it (issue 1027): written by a key two rows
          // share, the delete by key removes a synced row the poll does not insert again. Refused, rolled back
          doing = `${t.source}: checking that the database still keeps its rows apart by its key`;
          const unsafe = await this.keyNotHeld(w, t);
          if (unsafe !== null) throw new KeyNotHeld(unsafe);
          // an exact numeric as its text, checked to fit its copy's DECIMAL (WIDER: the table is copied again, wider)
          const cols = t.columns.map((c) => exact.has(c.name) ? fitsDecimal(c.name, exact.get(c.name)!, t.source, declared(t, c.name)) : storedValue(c)).join(", ");
          const enums = await enumLists(w, target);
          const pgCols = t.columns.map((c) => pgColumnSql(c, exact, enums)).join(", ");
          const watermark = snapshotXmin(into?.watermark ?? this.snapshots.get(t.source)!);
          const stage = `temp.main.${ident(`${POLL_STAGE}${pieced.length}`)}`;
          const c0 = Date.now();
          doing = `${t.source}: reading its changed rows from the source into the poll's stage`;
          // ITS CHANGED ROWS COUNTED AS THEY ARRIVE (issue 1173): a condition every row passes (src/duck/tally.ts)
          const changed = into === undefined ? counted() : null;
          if (into === undefined) {
            const l: PollLive = { startedAt: new Date(c0).toISOString(), step: "reading", changed, changedRows: null, keys: null, keysTotal: null, pieces: null };
            lives.set(t.source, l);
            this.polling.set(t.source, l);
          }
          // its columns named by position: a source column named rowid would hide the stage's own, which a piece reads
          let staged: number;
          try {
            staged = Number((await w.run(`CREATE OR REPLACE TEMP TABLE ${ident(`${POLL_STAGE}${pieced.length}`)} AS SELECT * FROM (SELECT ${cols} FROM ` +
              `${pq(`SELECT ${pgCols} FROM ${from} WHERE ${xmin8Sql(xmax)} >= ${watermark}`)}${changed === null ? "" : ` WHERE ${changed.filter}`}) AS polled(${t.columns.map((_, i) => `c${i}`).join(", ")})`)).rowsChanged);
          } finally { changed?.release(); }
          { const l = live(t); if (l !== null) l.changedRows = staged; }
          // REWRITTEN SINCE THE POLL'S SNAPSHOT (issue 1025): its read, under the lock it still holds, found the new file,
          // whose rows (an ALTER TABLE's, a TRUNCATE's load) the snapshot cannot see, and the count below would then
          // delete every key the synced table holds. Nothing of it is written; its next poll reads every row again
          const file = await this.fileFacts(w, from, null);
          if (file.seen === null || file.seen !== file.now) {
            throw new Error(`${rewrittenText(t.source, "while this poll read it")}, so the poll's snapshot sees none of its rows: nothing of this read was written, and its next poll reads it again`);
          }
          // RENAMED SINCE THE TABLES WERE SET (issue 1073): a column it named may be another column now; nothing is written
          await this.readStillPlaced(w, t, "this poll");
          if (staged > POLL_PIECE_ROWS) {
            const c1 = Date.now();
            doing = `${t.source}: counting the keys its ${staged} changed row(s) add to the synced table (the stage anti-joined with its keys)`;
            const on = t.key.map((k) => `s.${ident(`c${t.columns.findIndex((c) => c.name === k)}`)} = t.${ident(k)}`).join(" AND ");
            const adds = (await w.runAndReadAll(`SELECT count(*) FROM ${stage} s ANTI JOIN ${target} t ON ${on}`)).getRowsJS()[0]![0] as bigint;
            const { rows, deleted, countMs } = await reconcile(t, target, from, adds);
            // the stage's keys the table lacks are the rows it ADDS, the rest it UPDATES (`PolledTable`): the count above
            pieced.push({ t, target, stage, staged, added: Math.min(staged, Number(adds)), deleted, started: c0 });
            timed.push(`${t.source} ${staged} changed, staged in ${c1 - c0} ms, ${adds} new, counted in ${countMs} ms${deleted ? `, ${deleted} deleted` : ""}`);
            pending.set(t.source, rows);
            continue;
          }
          doing = `${t.source}: writing its ${staged} changed row(s) by key`;
          step(t, "writing");
          // the rows whose key the table held are UPDATED, the rest ADDED (`PolledTable`), as the delete by key counted them
          const updated = Math.min(staged, await writeStaged(w, t, target, stage, "", into === undefined ? this.kept : null, scaleds.get(t.source), bucketeds.get(t.source),
            into === undefined && this.lookupRows.has(t.source)));
          const c1 = Date.now();
          const { rows, deleted, countMs } = await reconcile(t, target, from);
          if (into === undefined) await w.run(this.pollStateSql(t, snapshot, polledAt));
          await w.run(`DROP TABLE ${stage}`);
          timed.push(`${t.source} ${staged} changed in ${c1 - c0} ms, counted in ${countMs} ms${deleted ? `, ${deleted} deleted in ${Date.now() - c1 - countMs} ms` : ""}`);
          found.push({ table: t.source, added: staged - updated, updated, deleted, rows, ms: Date.now() - c0 });
          pending.set(t.source, rows);
        }
      });
      // THE ROWS IT WROTE NUMBERED in its own transaction, on the writer (src/duck/reference-keys.ts); a catch-up's (the
      // rebuilds' connection, which gives no key a number) are numbered on the writer's turn after it
      if (lane === this.writerLane && into === undefined) {
        doing = "numbering the references' hidden keys of the rows it wrote";
        for (const t of tables) if (!pieced.some((p) => p.t.source === t.source)) await this.numbers.fillIn(w, t.source);
      }
      doing = "committing the poll";
      await w.run("COMMIT");
    } catch (e) {
      try { await w.run("ROLLBACK"); }
      catch (r) { this.log(`the poll's ROLLBACK failed too: ${this.errorText(r)}`); }
      // a stage made in the rolled-back transaction went with it
      pieced.length = 0;
      unlive();
      // a numeric wider than its copy: that table is copied again (wider) at the next pass, the others polled
      // matched against the tables' own names (a name may hold a space)
      const wider = e instanceof Error ? tables.find((t) => widerIn(e, t.source))?.source : undefined;
      // a side table's: its whole sync starts over, wider (`catchUpSide`); the table served keeps its watermark
      if (wider !== undefined && into !== undefined) return [];
      if (wider !== undefined && this.snapshots.delete(wider)) {
        this.log(`poll: ${wider} has a numeric value wider than its synced DECIMAL column: it is read again whole at the next pass`);
        return [];
      }
      throw named(e);
    }
    // committed: the watermarks and the row counts move together (a pieced table's with its last piece)
    // and the table's last sync (`Synced`): the poll's time as the ledger now holds it, and how long THIS table's poll took
    const committed = async (source: string, rows: number, ms: number): Promise<void> => {
      // a side table's: what it was read at, for its swap to carry; the table served is as it was
      if (into !== undefined) { into.done = { snapshot, at: polledAt }; return; }
      const l = lives.get(source);
      if (l !== undefined) l.step = "done";
      this.polledAt.set(source, polledAt);
      const st = this.states.get(source)!;
      if (st.rows !== rows || st.error !== null) await this.record({ ...st, rows, error: null }, undefined, w);
      this.snapshots.set(source, snapshot);
      this.synced.set(source, { at: polledAt, seconds: ms / 1000, by: lane === this.writerLane ? "poll" : "catch-up" });
    };
    try {
      for (const [source, rows] of pending) if (!pieced.some((p) => p.t.source === source)) await committed(source, rows, found.find((f) => f.table === source)?.ms ?? 0);
      this.log(`poll: ${timed.join("; ")}`);
      for (const { t, target, stage, staged, added, deleted, started } of pieced) {
        const p0 = Date.now();
        const n = Math.ceil(staged / POLL_PIECE_ROWS);
        const l = live(t);
        if (l !== null) { l.step = "writing"; l.pieces = { written: 0, of: n }; }
        for (let i = 0; i < n; i++) {
          await w.run("BEGIN TRANSACTION");
          try {
            doing = `${t.source}: writing piece ${i + 1} of ${n} of its ${staged} changed row(s) by key`;
            await this.interruptible(lane, () => writeStaged(w, t, target, stage, ` WHERE rowid >= ${i * POLL_PIECE_ROWS} AND rowid < ${(i + 1) * POLL_PIECE_ROWS}`, into === undefined ? this.kept : null, scaleds.get(t.source),
              bucketeds.get(t.source), into === undefined && this.lookupRows.has(t.source)));
            if (i === n - 1 && into === undefined) {
              await w.run(this.pollStateSql(t, snapshot, polledAt));
            }
            doing = `${t.source}: committing piece ${i + 1} of ${n}`;
            await w.run("COMMIT");
            if (l !== null) l.pieces = { written: i + 1, of: n };
          } catch (e) {
            await w.run("ROLLBACK");
            unlive();
            throw named(e);
          }
        }
        const rows = pending.get(t.source)!;
        await committed(t.source, rows, Date.now() - started);
        found.push({ table: t.source, added, updated: staged - added, deleted, rows, ms: Date.now() - started });
        this.log(`poll: ${t.source}: ${staged.toLocaleString("en-US")} changed row(s), written in ${n} pieces in ${Date.now() - p0} ms`);
      }
    } finally {
      for (const { stage } of pieced) await w.run(`DROP TABLE IF EXISTS ${stage}`);
    }
    // committed: a generated table over a table that changed is behind from here (a side table's, once it is swapped in)
    if (into === undefined) for (const f of found) if (f.added > 0 || f.updated > 0 || f.deleted > 0) this.generated.changed(f.table);
    // and what is left unnumbered (a catch-up's rows, a piece's) is numbered on the writer's turn
    if (into === undefined) { for (const f of found) this.numbers.written(f.table); this.numbersSoon(); }
    return found;
  }

  /**
   * A WHOLE COPY OF ONE TABLE, IN THE SOURCE'S HEAP ORDER, WITH NO INDEX (docs/DESIGN.md "Heap order, no index"), IN
   * CHUNKS THAT RESUME (on the test server: a copy of one 196 M-row table was 23 minutes that could not step aside, and one
   * that failed at 90 % started from zero, reading the customer's replica again — ~738 GB over a day's attempts). On
   * the rebuilds' connection, a side table `<table>__mason_copy` is filled a range of the source's heap pages at a
   * time, each sized to take `MASON_COPY_CHUNK_SECONDS` at the rate measured here (`nextChunkPages`; `chunkPages` the
   * ceiling): each chunk a passthrough read (`pq`) of `ctid >= '(p,0)' AND ctid < '(q,0)'` — a TID range scan, the
   * extension's own way of splitting a scan, never an ORDER BY there — appended in the order Postgres's scan delivers
   * it, in a DuckDB transaction of its own that also records the copy's progress (`_mason.copy_progress`,
   * `CopyProgress`), committed. The last chunk is open-ended, so pages past the count read at the start (a table that
   * grew) are read too. Then the writer swaps it in (`swap`; readers see the old copy until then) and it is caught up
   * from the copy's FIRST snapshot (`catchUp`).
   *
   * HELD TO ITS FIRST SNAPSHOT: each DuckDB transaction is a Postgres transaction of its own, so every chunk after the
   * first — and every chunk of a copy resumed by a later run — reads a newer snapshot. Each chunk therefore keeps only
   * the rows written before the first snapshot's xmin, the copy's watermark (src/cdc/poll.ts `xminBeforeSql`, the
   * complement of the poll's "changed since"): a transaction that commits after that snapshot has an id at or past its
   * xmin (it was running then, or began later), and a tuple's xmin never changes, so each chunk's rows are rows of the
   * first snapshot that no later transaction changed. A row updated or deleted since is absent from the copy (its old
   * version is invisible later, its new one is past the watermark) or stale in it (read before the change), exactly as
   * in a one-transaction copy, and a key is never read twice. The catch-up poll from that watermark reads every row the
   * chunks left out and writes it by key, and its count check deletes what the source no longer holds. Two things
   * would break it, and each starts the copy over, said: a rewrite of the source table (VACUUM FULL, CLUSTER, TRUNCATE,
   * a column type change: its rows MOVE between pages, read twice or never) — its file (`pg_relation_filenode`) is read
   * after each chunk, under the lock that chunk's read still holds, and compared with the first chunk's — and a billion
   * transactions since the first snapshot (`xminBeforeHolds`: past 2^31 `age()` wraps). The swap asserts what this
   * gives: as many distinct keys as rows.
   *
   * WHY NO STAGE AND NO KEY (measured on DuckDB 2.0.0, sampling `duckdb_memory()` every 50 ms): an insert into
   * a table with no index writes its row groups to the file as they fill (DuckDB's optimistic writes), so a chunk's
   * memory does not grow with the table — 5,000,000 rows of the test server's table's shape at 256 MB peaked at 244 MiB as one
   * statement; the chunked copy's numbers are in the docs. In heap order the time column's zonemaps prune.
   *
   * READ A FEW AT A TIME (`readChunks`, `COPY_PARALLEL`): each chunk on one of up to `MASON_COPY_PARALLEL` DuckDB
   * connections, each one backend on the source — never the attached scan's ten.
   *
   * RESUMED, NEVER READ TWICE: a copy that died — a crash, `mason stop` (it interrupts the chunks in flight, which alone
   * roll back), a failure — continues with the ranges no chunk committed (`chunksToRead`) when its columns are the same,
   * said ("resuming the copy of …"); changed columns, or a table no longer added, drop the side table and its progress,
   * and so does a copy that ends before any chunk committed (it has nothing to keep but its beginning). A failed copy
   * waits before it is tried again (`copyRetryDelayMs`). Step 0 (`recopy`) has no catch-up to bring what a later
   * snapshot changed: its chunks are one transaction on one connection, and it does not resume. Read-only on the
   * source: SELECTs.
   */
  private async copy(t: AddedTable): Promise<"copy again" | void> {
    const was = this.states.get(t.source)!;
    const first = was.phase !== "copied";
    const w = this.rebuilder.conn;
    if (first) await this.record({ ...was, phase: "copying", error: null }, undefined, w);
    const started = Date.now();
    const side = `${ident(t.schema)}.${ident(`${t.table}${SIDE_SUFFIX}`)}`;
    const recopy = this.mode === "recopy";
    // what this copy has committed of itself: kept for the next attempt (a failure, a stop), dropped when it cannot be
    let kept: CopyProgress | null = null;
    // its side table's catch-up began (`catchUpSide`), and whether the side table was swapped in
    let holdingSide = false, swapped = false;
    try {
      // a copy begun before (a run that died or stopped, a copy that failed): continued where its columns are the same
      kept = recopy ? await this.forgetCopy(t, side) : await this.resumable(t, side);
      const resumed = kept;
      // said once, never at every check of a sync that waits for an open transaction (`RewriteWait`)
      if (resumed === null && !this.rewriteWaits.has(t.source)) {
        // the stream (or the other tables' polls) goes on: the slot holds no WAL for this copy, and the table joins once
        // caught up from the copy's snapshot
        const beside = this.replicated(t) ? "beside the stream, which goes on keeping the other tables current: it is streamed once caught up by one poll from the snapshot it was read at"
          : this.mode !== "recopy" ? "beside the other tables' polls: once read, it is caught up by one poll from the snapshot it was read at" : "beside the other tables";
        const r = this.retired.get(t.source);
        const again = r !== undefined ? `, again (it is ${r.layout})` : "";
        this.log(`syncing ${t.source}${again}: ${t.rows === null ? "rows unknown" : `about ${t.rows} row(s)`}, ${t.bytes} source bytes, ${beside}`);
      }
      // ITS KEY KEPT APART BY THE DATABASE (issue 1027), before a page is read: a copy of rows that share a key is
      // never swapped in (below), and is caught up and polled by that key after
      const unsafe = await this.keyNotHeld(w, t);
      if (unsafe !== null) throw new KeyNotHeld(unsafe);
      let read: { rows: number; seconds: number; progress: CopyProgress };
      try { read = await this.readChunks(t, side, kept, (p) => { kept = p; }); }
      catch (e) {
        if (!(e instanceof StartOver)) throw e;
        // once: a second reason to start over is the copy's failure
        this.log(`starting the sync of ${t.source} over, from its first page: ${this.errorText(e)}`);
        kept = await this.forgetCopy(t, side);
        read = await this.readChunks(t, side, null, (p) => { kept = p; });
      }
      const p = read.progress;
      // AS MANY DISTINCT KEYS AS ROWS (`copy`'s header): every chunk read only the first snapshot's rows, and no page
      // twice. Never expected to fail; when it does (a source rewritten in place in a way its file does not show — none
      // known — or a Mason bug) the copy is not swapped in and starts over at its retry
      if (t.key.length > 0) {
        const [rows, keys] = (await w.runAndReadAll(`SELECT count(*), count(DISTINCT (${t.key.map(ident).join(", ")})) FROM ${side}`)).getRowsJS()[0] as [bigint, bigint];
        if (rows !== keys) {
          kept = await this.forgetCopy(t, side);
          // a key the database stopped enforcing while it was read (an index dropped) is the developer's to fix, said so
          const unsafe = await this.keyNotHeld(w, t);
          if (unsafe !== null) throw new KeyNotHeld(unsafe);
          throw new Error(`its synced data holds ${rows} rows but ${keys} distinct keys (Mason bug: report it, with mason logs): it was not swapped in, and is read again from its first page`);
        }
      }
      // CAUGHT UP BEFORE IT IS SWAPPED IN (issue 1066; `catchUpSide`): what the chunks left out — every row changed since
      // the first snapshot's xmin, which an open transaction holds back — is read by ONE poll into the side table, so
      // what is swapped in is the whole table as of that poll's snapshot, never a part of it (none in recopy mode: its
      // one transaction is whole)
      let caught: SideCaught | null = null;
      if (p.snapshot !== null) {
        holdingSide = true;
        const c = await this.catchUpSide(t, p.snapshot);
        if (c === "copy again" || c === "columns changed") {
          await this.releaseSide(t.source);
          this.copyLive.delete(t.source);
          // a numeric wider than the side table's column: read again from its first page, its columns sized again
          if (c === "copy again") {
            kept = await this.forgetCopy(t, side);
            this.log(`${t.source}: a numeric value is wider than its synced DECIMAL column: it is read again whole, wider`);
            return "copy again";
          }
          // its columns changed on the database meanwhile: they are read again (`columnsChanged`), and it is synced with them
          if (first) await this.record({ ...was, phase: "waiting", error: null }, undefined, w);
          return;
        }
        caught = c;
      }
      const rows = caught?.rows ?? p.rows;
      // its stored JSON paths filled, so the table swapped in has every one whole (src/duck/kept.ts fillSide): after its
      // catch-up, whose rows carry none
      await this.kept.fillSide(w, t.source, side, t.columns.map((c) => c.name), (sql) => this.interruptible(this.rebuilder, async () => Number((await w.run(sql)).rowsChanged)));
      // and its references' hidden keys, numbered from the dictionaries as they are (src/duck/reference-keys.ts)
      await this.numbers.fillSide(w, t.source, side, (sql) => this.interruptible(this.rebuilder, async () => Number((await w.run(sql)).rowsChanged)), (e) => e instanceof Stopping);
      // THE SWAP, on the writer's turn: one transaction, between two of the stream's or the polls'. It carries the
      // catch-up's watermark and removes the copy's progress; the changes the stream held since the catch-up began are
      // applied in the same turn, and the table joins the stream (`swapCaughtUp`). In recopy mode, its one snapshot
      // never for a table removed meanwhile (`cutShort`): decided on the swap's own turn, so a removal before it is seen
      // Its ledger row is written in the same turn, before the held changes are applied (which count from its rows) and
      // before the stream can write it: the table is a copy of these columns from here (`needsCopy`), or it would not
      // join the stream
      let seconds = 0, copiedAt = "", saidJoin = false, heldBack = false;
      await this.onWriter(async () => {
        if (this.cutting.has(t.source)) throw new Removed(t.source);
        // HELD FOR ITS COLUMNS meanwhile (`unplaced`, issue 1073): never swapped in, and its catch-up never ended — the
        // stream skipped its changes while it was held (a table served stays marked behind: `catchUpSide`)
        if (caught !== null && this.unplaced.has(t.source)) { heldBack = true; return; }
        let held = false;
        if (caught === null) await this.swap(t, side, { snapshot: p.snapshot, behind: null });
        else held = await this.swapCaughtUp(t, side, caught);
        swapped = true;
        seconds = (Date.now() - started) / 1000;
        copiedAt = new Date().toISOString();
        // not served until the catalog reads this record (`joining`): marked before it, as `record` sets the phase
        // before it awaits its write
        if (!this.currentSchema.tables.some((x) => x.schema === t.schema && x.name === t.table)) this.joining.add(t.source);
        await this.record({ source: t.source, phase: "copied", rows, bytes: t.bytes, seconds, copiedAt, error: null }, t.columns, this.store.writer);
        this.copiedAs.set(t.source, columnsKey(t.columns));
        this.wholeErrors.delete(t.source);
        if (held) saidJoin = await this.applySideHeld(t);
      });
      if (heldBack) {
        await this.releaseSide(t.source);
        this.copyLive.delete(t.source);
        this.log(`sync of ${t.source} stopped before it was served: ${this.unplaced.get(t.source) ?? "its columns are held"} (its whole read is kept)`);
        if (first) await this.record({ ...was, phase: "waiting", error: null }, undefined, w);
        return;
      }
      this.copyLive.delete(t.source);
      kept = null;
      this.retries.delete(t.source);
      this.log(`synced ${t.source}: ${rows} row(s), ${t.bytes} source bytes, in ${seconds.toFixed(2)} s (read in ${read.seconds.toFixed(2)} s` +
        `${resumed === null ? "" : `, resumed at page ${readThrough(resumed.done) ?? p.pages} of ${resumed.pages}${pastPages(resumed.done)} with ${resumed.rows} row(s) in`}` +
        `${caught === null ? "" : `, then the ${caught.changed} row(s) changed since its read began synced by one poll in ${(caught.ms / 1000).toFixed(2)} s, before it was served`}), stored as the source's scan delivered them, with no index`);
      this.synced.set(t.source, { at: copiedAt, seconds, by: "copy" });
      // its catch-up's line, as a catch-up after a swap says it (`catchUp`), unless the stream said its join, a mark set
      // meanwhile leaves it to a catch-up of its own, or its columns changed while it was read (it is read again whole)
      const now = this.tables.get(t.source);
      if (caught !== null && !saidJoin && !this.behind.has(t.source) && now !== undefined && !this.needsCopy(now)) {
        this.log(`caught up ${t.source} by one poll ${WHOLE_READ_WHY}: ${this.caughtUpTail(t, caught.holding)}`);
      }
      // how long it took, in whole ms as a poll's: the message ends with it as a poll's does (` · 7 min 57 s`), and the
      // web page shows it in a column of its own (src/duck/events.ts `tookMs`). A whole read ADDS every row it holds
      // (`syncedText`, the words a poll's record says): the copy swapped in replaces the old
      const tookMs = Math.round(seconds * 1000);
      this.event({ kind: "full_sync", table: t.source, message: `synced whole: ${syncedText({ added: rows, updated: 0, deleted: 0, rows, ms: tookMs }, "exact")}`, tookMs });
      this.shortages.delete(t.source);
      // in the catalog at once: a pass's other copies may take hours
      await this.rebuildSchema();
    } catch (e) {
      // its chunks are no longer read (a failure after every chunk was read, at its check, fill or swap, included)
      this.copyLive.delete(t.source);
      // nothing more is held for a side table that is not swapped in (`catchUpSide`): its next attempt holds anew
      if (holdingSide && !swapped) await this.releaseSide(t.source);
      // CUT SHORT BY ITS REMOVAL (`cutShort`, issue 1034): its chunks in flight rolled back and no reader reads any more;
      // what it read is dropped as its rebuild ends (`rebuild`), never kept to resume, never a failure or a back-off
      if (this.cutting.has(t.source) && !(e instanceof Stopping)) {
        this.log(holdingSide && !swapped ? `catch-up of ${t.source} stopped: it is no longer added (rolled back)` : `sync of ${t.source} stopped: it is no longer added (the chunks in flight rolled back)`);
        return;
      }
      let k: CopyProgress | null = kept;
      // begun, and no chunk committed: nothing of the source's rows to keep, so its next attempt begins again (a new
      // snapshot), as when the beginning and the first chunk were one transaction
      if (k !== null && k.done.length === 0) {
        try { k = await this.forgetCopy(t, side); }
        catch (f) { this.log(`the sync of ${t.source} could not drop what it began (its next attempt continues it): ${this.errorText(f)}`); }
      }
      const through = k === null ? null : readThrough(k.done);
      const where = k === null ? null : through === null ? "with every page read (its swap is next)" : `at page ${through} of ${k.pages}${pastPages(k.done)}, ${k.rows} row(s) in`;
      if (e instanceof Stopping) {
        // the chunks in flight rolled back: a table never copied continues at the next start, one copied before serves its
        // copy as it was meanwhile. Its catch-up before its swap (`catchUpSide`) is said as a catch-up's stop is
        if (holdingSide && !swapped) this.log(`catch-up of ${t.source} stopped: Mason is stopping (rolled back; its whole read is kept, and it is caught up by one poll at the next start, before it is served)`);
        else this.log(`sync of ${t.source} stopped: Mason is stopping (${where === null ? "rolled back; it is synced at the next start" : `the chunks in flight rolled back; it continues ${where} at the next start`})`);
        if (first) await this.record({ ...was, phase: "waiting", error: null }, undefined, w);
        return;
      }
      // A TABLE REWRITTEN AFTER AN OPEN TRANSACTION BEGAN (issue 1025, `heldFile`): it waits for that transaction,
      // checked again soon and not backed off as a failure is (a check is a catalog read); said once in each wording
      // (a new holder is new words), and said on its line meanwhile (`state`'s `syncWaits`). A WAIT, NEVER A FAILURE
      // (issue 1066: a first sync that waited was `failed`, and `mason add t && mason wait` exited 1 while Mason was
      // only waiting): no error, a first sync still waiting, a copy served before serving as it was
      if (e instanceof RewriteWait) {
        const m = this.errorText(e);
        this.retries.set(t.source, { failures: this.retries.get(t.source)?.failures ?? 0, at: Date.now() + this.rewriteRecheckMs });
        if (!e.said) {
          this.log(`${t.source}: ${m}`);
          this.event({ kind: "sync_waits", table: t.source, message: m });
        }
        // the whole sync's own error is over (an earlier attempt's failure, or an older Mason's wait recorded as one);
        // any other a table served carries — its stream's, a publication's gap, its poll's — is that flow's to clear
        const st = this.states.get(t.source)!;
        const own = st.error !== null && (st.error === this.wholeErrors.get(t.source) || OLDER_WAIT_ERROR.test(st.error));
        this.wholeErrors.delete(t.source);
        await this.record({ ...st, phase: first ? "waiting" : "copied", error: first || own ? null : st.error }, undefined, w);
        // the rewrite may have changed its columns (an ALTER TABLE … TYPE): read again now, as a failed sync's are
        await this.reshapeAfterFailure(w, t);
        return;
      }
      const m = this.errorText(e);
      // tried again after a wait that grows with each failure in a row: a copy failing for good must not read the
      // source at every pass (a 20-minute read of a production replica every 95 minutes) — and then
      // continued where it was, never read again from its first page
      const failures = (this.retries.get(t.source)?.failures ?? 0) + 1;
      const at = Date.now() + copyRetryDelayMs(failures, Date.now() - started);
      this.retries.set(t.source, { failures, at });
      const when = `tried again after ${new Date(at).toISOString().slice(11, 16)} UTC (failure ${failures} in a row), or at once when Mason starts again or its columns or key change` +
        (where === null ? "" : `; it continues ${where}`);
      this.log(`sync of ${t.source} failed: ${m}; ${when}`);
      // STOPPED SHORT OF DISK: its code and numbers on the event and on the table's state (`shortages`), as numbers
      if (e instanceof DiskShortError) this.shortages.set(t.source, e.shortage);
      this.event({ kind: "full_sync_failed", table: t.source, message: `${m}; ${when}`, cause: e, ...(e instanceof DiskShortError ? { code: DISK_SHORT, disk: e.shortage } : {}) });
      // a table that was copied keeps serving its last copy; one never copied is failed
      const error = `${m} (${when})`;
      this.wholeErrors.set(t.source, error);
      await this.record({ ...this.states.get(t.source)!, phase: first ? "failed" : "copied", error }, undefined, w);
      // A COLUMN CHANGED UNDER ITS WHOLE READ (issue 977: a column dropped or renamed while it was read failed it for ever
      // with the same columns): its shape checked now, and a change read again, which syncs it with its columns now
      await this.reshapeAfterFailure(w, t);
    }
  }

  /** Where the copy's file is, the bytes free there, and what the copies running are projected to add (`DiskStatus`). */
  diskStatus(): DiskStatus {
    const dir = path.dirname(this.store.file);
    const needed = [...this.copyLive.values()].map((l) => l.diskNeeded).filter((n): n is number => n !== null);
    const projectedBytes = needed.length ? Math.round(needed.reduce((a, b) => a + b, 0)) : null;
    try { return { path: dir, freeBytes: this.diskFree(dir), projectedBytes }; }
    catch (e) { return { path: dir, freeBytes: null, projectedBytes, error: `the free space where the synced data is could not be read: ${this.errorText(e)}` }; }
  }

  /** The DuckDB file's bytes with its write-ahead log's (what a copy adds lands in the log until a checkpoint): the one
   *  reader of them (src/duck/file-bytes.ts). */
  private fileBytes(): number { return syncedDataBytes(this.store.file) ?? 0; }

  /** Why the copy of `t` must stop now — what its pages left would add is more than the disk has free — or null. What
   *  it projects is kept on the copy's `live` (`diskStatus` says it). */
  private diskShort(t: AddedTable, p: CopyProgress, disk: { bytesAtStart: number; doneAtStart: readonly PageRange[] }, live: CopyLive): DiskShortError | null {
    const bytesNow = this.fileBytes();
    const projected = copyDiskProjection({ pages: p.pages, done: p.done, doneAtStart: disk.doneAtStart, bytesAtStart: disk.bytesAtStart, bytesNow });
    live.diskNeeded = projected?.needed ?? null;
    if (projected === null) return null;
    const free = this.diskFree(path.dirname(this.store.file));
    if (projected.needed <= free) return null;
    // its words and its numbers from one function (src/duck/disk-fit.ts), here measured, not estimated; the room kept
    // for queries is said beside them (the sync stops only past what is free)
    return syncShortWords(t.source, { neededBytes: projected.needed, freeBytes: free, reserveBytes: this.store.spillLimitBytes, file: this.store.file,
      pagesRead: pagesRead(p.done, p.pages), pages: p.pages, addedBytes: bytesNow - disk.bytesAtStart });
  }

  /**
   * THE CHUNKS OF A COPY (`copy`), from `from` (a copy begun before) or begun here (`beginCopy`, a transaction of its
   * own), READ `copyParallel` AT A TIME (`COPY_PARALLEL`, `MASON_COPY_PARALLEL`): each reader a DuckDB connection of
   * its own — the rebuilds' and up to seven opened for this copy — so each is one transaction, hence one backend, on the
   * source (the attachment is the instance's; `postgres_query` on a connection reads through that connection's own
   * transaction, measured: three connections, three backends). The readers take the chunks left in page order, each
   * cut at the size the measured rate says when it is taken (`takeChunk`, `nextChunkPages`), each a DuckDB transaction of its own that appends its rows to the ONE side table and its own row to
   * `_mason.copy_chunks`, committed: DuckDB 2.0 lets transactions append to one table side by side (tests/integration/
   * duck-poll.itest.ts holds it), so no reader waits for another's commit. Chunks commit OUT OF ORDER; each committed
   * one is recorded by its range, so a copy that dies continues with exactly the ranges no chunk committed — the ones
   * in flight, never one read twice (the key of `copy_chunks` refuses that at its commit) nor one skipped.
   *
   * EVERY CHUNK IS HELD TO THE FIRST SNAPSHOT (`xminBeforeSql` from `beginCopy`'s one read; `copy`'s header), whichever
   * reader reads it and whenever, and checks the source table's file after its read: the copy's file is the one its
   * first snapshot sees (`heldFile`), and a chunk that reads another starts the whole copy over (`StartOver`). The first reader to fail —
   * a rewrite, a snapshot held too long, an error, `mason stop` — interrupts the others (sent again every 50 ms: DuckDB
   * loses an interrupt that arrives before its statement starts) and none commits after it: their chunks roll back and
   * are read again by the next attempt. A recopy is one transaction on one reader, no progress. `kept` hears each
   * committed progress; every minute a line says where it is, the chunks of that minute and the readers.
   */
  private async readChunks(t: AddedTable, side: string, from: CopyProgress | null, kept: (p: CopyProgress) => void): Promise<{ rows: number; seconds: number; progress: CopyProgress }> {
    const w = this.rebuilder.conn;
    const recopy = this.mode === "recopy";
    const pgFrom = `${pgIdent(t.schema)}.${pgIdent(t.table)}`;
    const stored = t.columns.map(storedValue).join(", ");
    // named: a copy resumed after its stored JSON paths were filled holds them too (src/duck/kept.ts fillSide)
    const named = t.columns.map((c) => ident(c.name)).join(", ");
    const started = Date.now();
    const lanes: Lane[] = [this.rebuilder];
    // ITS VALUES OUT OF LINE, from the source's catalog (`chunkCeiling`): read once an attempt, before any transaction
    // of the copy (a begun copy's first read fixes its snapshot); sizing only, so a resumed copy reads it again
    const outOfLine = await this.interruptible(this.rebuilder, () => this.outOfLineBytes(pgFrom));
    const limit = this.store.memoryLimitBytes;
    const ceilingOf = (pages: number): number => chunkCeiling(pages, t.rows, outOfLine, chunkBudgetBytes(limit, this.copyParallel), this.copyChunkRows);
    if (recopy) await w.run("BEGIN TRANSACTION");
    try {
      let begun = from;
      if (begun === null) {
        if (!recopy) await w.run("BEGIN TRANSACTION");
        try {
          begun = await this.interruptible(this.rebuilder, () => this.beginCopy(t, side, pgFrom, ceilingOf, outOfLine));
          if (!recopy) {
            await this.writeBegun(t, begun);
            await w.run("COMMIT");
          }
        } catch (e) {
          if (!recopy) await w.run("ROLLBACK");
          throw e;
        }
        if (!recopy) kept(begun);
      }
      let p: CopyProgress = begun;
      // what this attempt adds to the file, against the pages it reads (copyDiskProjection)
      const disk = { bytesAtStart: this.fileBytes(), doneAtStart: p.done };
      // CHUNKS SIZED BY THE TIME THEY TAKE HERE (`nextChunkPages`): the row estimate's chunk is only the ceiling; the
      // first chunks are a tenth of it, to measure, and every later one is what a reader reads in copyChunkSeconds at
      // the rate measured since — cut from what no committed chunk covers (`copyGaps`, `takeChunk`), so a copy resumed
      // reads exactly the ranges it did not commit, whatever size its chunks were
      const ceiling = ceilingOf(p.pages);
      const gaps = copyGaps(p.done);
      let rate: ChunkRate | null = null;
      // the source's page size, for the bytes a second its readers read (pg_relation_size is in bytes; pages are its unit)
      const blockSize = Number((await this.interruptible(this.rebuilder, () => w.runAndReadAll(`SELECT * FROM ${pq("SELECT current_setting('block_size')::int")}`))).getRowsJS()[0]![0]);
      // the side table's enum arrays (`pgColumnSql`; over every type the oracle and the stream suite hold, the enum array
      // is the one a passthrough read types otherwise than the attached scan)
      const lists = await enumLists(w, side);
      const read = t.columns.map((c) => pgColumnSql(c, p.exact, lists)).join(", ");
      // each plain numeric's own scale, from the text the source wrote (src/duck/scale-column.ts)
      const scaled = t.columns.filter((c) => p.exact.has(c.name) && plainNumeric(c.type)).map((c) => c.name);
      const scaledNames = scaled.map((c) => `, ${ident(scaleColumn(c, t.columns.map((x) => x.name)))}`).join("");
      const scaledValues = scaled.map((c) => `, ${scaleSql(ident(c))}`).join("");
      // each timestamptz's 15-minute bucket, from its value (src/duck/bucket-column.ts): the side table's own, so a copy
      // an older Mason began without them reads on without them
      const buckets = await this.bucketedOf(t, w, `${t.table}${SIDE_SUFFIX}`);
      const bucketNames = buckets.map((c) => `, ${ident(bucketColumn(c, t.columns.map((x) => x.name)))}`).join("");
      const bucketValues = buckets.map((c) => `, ${bucketSql(ident(c))}`).join("");
      const watermark = p.snapshot === null ? null : snapshotXmin(p.snapshot);
      // THE COPY'S FILE: the one its first snapshot sees (`heldFile`), or the one its committed chunks were read from; a
      // chunk that reads another starts the copy over, whichever commits
      const filenode = p.filenode;
      if (filenode === null) throw new Error(`the sync of ${t.source} has no file of the source table to hold its chunks to (Mason bug: report it, with mason logs)`);
      // A COPY RESUMED: what a new snapshot sees of its file, before any chunk reads on (issue 1025; one begun by an
      // earlier Mason took its file from its first chunk)
      if (from !== null && p.snapshot !== null) await this.resumedFileHolds(t, pgFrom, filenode, p.snapshot);
      // as many readers as the first chunks fill (a small table opens only the readers it has chunks for)
      const readers = recopy ? 1 : Math.max(1, Math.min(this.copyParallel, chunksToRead(p.pages, nextChunkPages(ceiling, null, this.copyChunkSeconds), p.done).length));
      const pagesDone = pagesRead(p.done, p.pages);
      const live: CopyLive = { pages: p.pages, chunksDone: p.done.length, pagesDone, rowsDone: p.rows, untaken: gapPages(gaps, p.pages),
        chunkPages: nextChunkPages(ceiling, null, this.copyChunkSeconds), readers, reading: [], rate: null,
        rowsPerPage: pagesDone > 0 ? p.rows / pagesDone : t.rows !== null && t.rows > 0 && p.pages > 0 ? t.rows / p.pages : null, diskNeeded: null };
      this.copyLive.set(t.source, live);
      for (let i = 1; i < readers; i++) {
        const lane: Lane = { conn: await this.store.instance.connect(), inFlight: false };
        lanes.push(lane);
        this.copyLanes.add(lane);
      }
      // the first failure, which every reader stops at (the others' are their interruption, or the same cause)
      let failure: { error: unknown } | null = null;
      const fail = (e: unknown): void => {
        failure ??= { error: e };
        for (const l of lanes) if (l.inFlight) l.conn.interrupt();
      };
      // OUT OF MEMORY IN A CHUNK (53200, `pgErrorOf`; never 53400, the spill's ceiling, which is disk): its range is given
      // back (`giveBack`) and the copy reads on with ONE reader (`sole`), each chunk at most half the one that ran out
      // (`memoryPages`, which only shrinks in an attempt); a one-page chunk read alone that runs out fails the copy
      let sole: number | null = null, memoryPages = Infinity;
      // the chunks since the last minute's line, and how long they took
      let lineAt = Date.now(), chunks = 0, chunkMs = 0;
      const reader = async (lane: Lane, k: number): Promise<void> => {
        const c = lane.conn;
        for (;;) {
          if (failure !== null) return;
          // removed meanwhile (`cutShort`): no further chunk is taken, and the others stop at this failure
          if (this.cutting.has(t.source)) { fail(new Removed(t.source)); return; }
          if (sole !== null && sole !== k) return;
          const sizedBy = rate;
          const range = takeChunk(gaps, p.pages, Math.min(memoryPages, nextChunkPages(ceiling, sizedBy, this.copyChunkSeconds)));
          if (range === undefined) return;
          const { first, end } = range;
          // its pages as counted when the copy began (an open-ended last chunk reads what the table grew by too)
          const chunkSize = Math.max(1, (end ?? p.pages) - first);
          const slot = { since: Date.now(), pages: chunkSize };
          live.reading.push(slot);
          // read with no other chunk in flight, by the one reader the copy reads with
          const alone = live.reading.length === 1 && (sole === k || readers === 1);
          live.untaken = gapPages(gaps, p.pages);
          live.chunkPages = nextChunkPages(ceiling, rate, this.copyChunkSeconds);
          const told = { source: t.source, first, end, reader: k, pages: chunkSize, ceiling, sizedBy };
          const c0 = slot.since;
          let inTx = false;
          // THE CHUNK COMMITTED: its range and rows are the copy's and its rate is measured. Once a chunk: after its COMMIT
          // answered, or after a failure its ledger row says it survived (`committedRow`)
          let accounted = false;
          const committed = async (rows: number): Promise<void> => {
            const seconds = (Date.now() - c0) / 1000;
            p = { ...p, filenode, done: [...p.done, range], rows: p.rows + rows };
            accounted = true;
            if (!recopy) kept(p);
            // the measured rate, and the copy's progress, before anything else hears of the commit
            rate = nextRate(rate, { pages: chunkSize, rows, seconds, blockSize });
            const at = live.reading.indexOf(slot);
            if (at >= 0) live.reading.splice(at, 1);
            live.chunksDone++; live.pagesDone += chunkSize; live.rowsDone = p.rows; live.rate = rate;
            live.rowsPerPage = live.pagesDone > 0 ? live.rowsDone / live.pagesDone : live.rowsPerPage;
            live.chunkPages = nextChunkPages(ceiling, rate, this.copyChunkSeconds);
            const now = this.states.get(t.source);
            if (now !== undefined && now.phase === "copying") this.states.set(t.source, { ...now, rowsSoFar: p.rows, rowsEstimate: t.rows });
            await this.onChunk?.({ ...told, rows, phase: "committed", seconds });
            chunks++;
            chunkMs += Date.now() - c0;
          };
          try {
            if (!recopy) { await c.run("BEGIN TRANSACTION"); inTx = true; }
            const rows = await this.interruptible(lane, async (): Promise<number> => {
              await this.noteBackend(lane);
              // each chunk is a transaction, so a snapshot, of its own: held to the first one while that can tell
              if (watermark !== null) {
                const xmax = BigInt((await c.runAndReadAll(`SELECT * FROM ${pq(SNAPSHOT_SQL)}`)).getRowsJS()[0]![1] as string);
                if (!xminBeforeHolds(xmax, watermark)) {
                  throw new StartOver(`${(xmax - watermark).toLocaleString("en-US")} transactions ran on the source since its first snapshot, past what a row's age can tell apart`);
                }
              }
              const where = `ctid >= '(${first},0)'::tid${end === null ? "" : ` AND ctid < '(${end},0)'::tid`}`;
              const r = await c.run(`INSERT INTO ${side} (${named}${scaledNames}${bucketNames}) SELECT ${stored}${scaledValues}${bucketValues} FROM ${pq(`SELECT ${read} FROM ${pgFrom} WHERE ${watermark === null ? where : `${where} AND ${xminBeforeSql(watermark)}`}`)}`);
              // the table's file, under the lock this transaction's read holds until it ends: a rewrite moved its rows
              const node = Number((await c.runAndReadAll(`SELECT * FROM ${pq(`SELECT pg_relation_filenode(${pgLiteral(pgFrom)}::regclass)::bigint`)}`)).getRowsJS()[0]![0]);
              if (node !== filenode) {
                throw new StartOver(`the source rewrote ${t.source} since its sync began (its file changed: a VACUUM FULL, CLUSTER, TRUNCATE or column type change), so its rows moved between pages`);
              }
              // and its columns, under the same lock: a column renamed since the tables were set is never read as another (issue 1073)
              await this.readStillPlaced(c, t, "its sync");
              const n = Number(r.rowsChanged);
              await this.onChunk?.({ ...told, rows: n, phase: "read" });
              if (!recopy) await this.recordChunk(c, t, range, n, node);
              return n;
            });
            // another reader failed while this one read (its interrupt arrived between two statements), or the table was
            // removed (`cutShort`): never committed
            if (failure === null && this.cutting.has(t.source)) fail(new Removed(t.source));
            if (failure !== null) throw (failure as { error: unknown }).error;
            if (!recopy) await c.run("COMMIT");
            await committed(rows);
          } catch (e) {
            const at = live.reading.indexOf(slot);
            if (at >= 0) live.reading.splice(at, 1);
            // ONE READER FROM THE MOMENT THE OUT-OF-MEMORY IS SEEN, before its ROLLBACK yields: the rollback frees what
            // held the others' commits, so a reader set free there would take a full-size chunk beside it
            const outOfMemory = failure === null && !recopy && pgErrorOf(e, "").fields.code === "53200";
            const was = { sole, memoryPages };
            if (outOfMemory) sole ??= k;
            // rolled back, so its connection reads on: a ROLLBACK out of memory itself (measured, with other readers'
            // chunks in flight) is tried again while the others' memory is given back, for about two seconds
            let rolledBack = !inTx;
            for (let attempt = 0; inTx && !rolledBack; attempt++) {
              try { await c.run("ROLLBACK"); rolledBack = true; }
              catch (r) {
                const said = this.errorText(r);
                // the engine ended the transaction itself (measured: "cannot rollback - no transaction is active" after a
                // COMMIT, or a read, out of memory). Whether its chunk committed is the ledger's to say, below, never this
                if (endedTransaction(r)) { rolledBack = true; break; }
                if (attempt < 20 && pgErrorOf(r, "").fields.code === "53200") { await new Promise((ok) => setTimeout(ok, 100)); continue; }
                this.log(`a chunk of ${t.source}'s sync could not be rolled back after it failed (its connection is closed with the sync): ${said}`);
                break;
              }
            }
            // DID IT COMMIT? A COMMIT can answer with an error after its chunk committed (issue 1152: a chunk's COMMIT ran
            // out of memory, its ROLLBACK answered "no transaction is active", and the range given back was read again
            // into the ledger's key). So the chunk's ledger row decides, never the error: a chunk whose row is there
            // committed and is the copy's. One whose row cannot be read fails the copy, which continues from the ledger
            // at its retry (fail closed)
            let landed: boolean | null = accounted;
            if (!landed && !recopy && rolledBack && failure === null) {
              let row: { end: number | null; rows: number } | null = null;
              try { row = await this.committedRow(c, t, range); }
              catch (l) {
                this.log(`whether a chunk of ${t.source}'s sync committed could not be read after it failed: ${this.errorText(l)}`);
                landed = null;
              }
              if (row !== null && row.end !== end) {
                fail(new Error(`the sync of ${t.source} read pages ${first} to ${end ?? "the end"}, but its ledger holds a chunk of pages ${first} to ${row.end ?? "the end"} (Mason bug: report it, with mason logs)`));
                return;
              }
              if (row !== null) { landed = true; await committed(row.rows); }
            }
            if (landed === null) { fail(e); return; }
            if (outOfMemory && failure === null && rolledBack && landed) {
              // committed, so nothing to read again; but the memory was short, so the copy reads on as when a chunk ran out
              memoryPages = Math.max(1, Math.min(memoryPages, Math.floor(chunkSize / 2)));
              live.readers = 1;
              live.chunkPages = Math.min(memoryPages, live.chunkPages);
              if (was.sole === null || was.memoryPages !== memoryPages) {
                this.log(`a chunk of ${chunkSize} page(s) of ${t.source} committed, but its commit ran out of memory: reading on one chunk at a time, ${memoryPages} page(s) each`);
              }
              continue;
            }
            if (outOfMemory && failure === null && rolledBack) {
              giveBack(gaps, range);
              live.untaken = gapPages(gaps, p.pages);
              if (chunkSize <= 1 && alone) {
                const rpp = live.rowsPerPage;
                fail(new Error(tooLargeText(t.source, `one page of its table${rpp === null ? "" : ` (about ${Math.max(1, Math.round(rpp)).toLocaleString("en-US")} row(s))`}, read alone, ran out of memory`, limit)));
                return;
              }
              memoryPages = Math.max(1, Math.min(memoryPages, Math.floor(chunkSize / 2)));
              live.readers = 1;
              live.chunkPages = Math.min(memoryPages, live.chunkPages);
              if (was.sole === null || was.memoryPages !== memoryPages) {
                this.log(`a chunk of ${chunkSize} page(s) of ${t.source} ran out of memory: reading on one chunk at a time, ${memoryPages} page(s) each`);
              }
              continue;
            }
            fail(e);
            return;
          }
          // STOPPED BEFORE THE DISK FILLS: the chunks committed are kept, the copy fails with the way out and is tried
          // again as a failed copy is (freed disk is used at the retry, or at once at the next start)
          const short = recopy ? null : this.diskShort(t, p, disk, live);
          if (short !== null) { fail(short); return; }
          const at = readThrough(p.done);
          if (Date.now() - lineAt >= 60_000 && at !== null) {
            this.log(`syncing ${t.source}: page ${at} of ${p.pages}${pastPages(p.done)}, ${p.rows.toLocaleString("en-US")} row(s) in; ${chunks} chunk(s) in the last minute on ${readers} reader(s), ` +
              `${(chunkMs / chunks / 1000).toFixed(1)} s each` + (rate === null ? "" : `; a reader reads ~${Math.round(rate.rowsPerSecond).toLocaleString("en-US")} rows/s ` +
              `(${humanBytes(rate.bytesPerSecond)}/s of the table's pages), so the next chunk is ${live.chunkPages} page(s), ~${this.copyChunkSeconds} s (MASON_COPY_CHUNK_SECONDS; at most ${ceiling})`));
            lineAt = Date.now(); chunks = 0; chunkMs = 0;
          }
        }
      };
      // an interrupt sent before a reader's statement began is lost: sent again until every reader has stopped
      const again = setInterval(() => { if (failure !== null) for (const l of lanes) if (l.inFlight) l.conn.interrupt(); }, 50);
      try {
        await Promise.all(lanes.map((lane, k) => reader(lane, k)));
        // a range given back once the other readers had finished: the one reader left reads it
        while (failure === null && sole !== null && gaps.length > 0) await reader(lanes[sole]!, sole);
      } finally { clearInterval(again); }
      if (failure !== null) throw (failure as { error: unknown }).error;
      if (gaps.length > 0) throw new Error(`the sync of ${t.source} ended with pages ${JSON.stringify(gaps)} unread (Mason bug: report it, with mason logs)`);
      if (recopy) await w.run("COMMIT");
      return { rows: p.rows, seconds: (Date.now() - started) / 1000, progress: p };
    } catch (e) {
      // a failure or a stop: nothing in flight any more (a copy that read every chunk keeps its progress to its swap, `copy`)
      this.copyLive.delete(t.source);
      if (recopy) await w.run("ROLLBACK");
      throw e;
    } finally {
      for (const lane of lanes.slice(1)) { this.copyLanes.delete(lane); lane.conn.closeSync(); }
    }
  }

  /** A COPY BEGUN, in a transaction of its own: the source's snapshot read FIRST (the transaction's first read fixes the
   *  extension's REPEATABLE READ snapshot; its xmin is the copy's watermark, as the change reader records one before its
   *  copy), the exact numerics' widths, the side table (NO KEY: no PRIMARY KEY or UNIQUE, so no index), and the heap's
   *  pages now (`pg_relation_size`, exact where `relpages` is an estimate) */
  private async beginCopy(t: AddedTable, side: string, pgFrom: string, ceilingOf: (pages: number) => number, outOfLine: number | null): Promise<CopyProgress> {
    const w = this.rebuilder.conn;
    const snapshot = this.mode !== "recopy" ? ((await w.runAndReadAll(`SELECT * FROM ${pq(SNAPSHOT_SQL)}`)).getRowsJS()[0] as [string, string])[0] : null;
    // the backend this transaction reads on, once its snapshot is fixed: what a removal cancels (`noteBackend`)
    await this.noteBackend(this.rebuilder);
    // THE FILE EVERY CHUNK IS HELD TO, the one this snapshot sees, checked before anything reads the table (issue 1025)
    const filenode = await this.heldFile(t, pgFrom, snapshot);
    const described =await w.runAndReadAll(`DESCRIBE SELECT ${t.columns.map((c) => ident(c.name)).join(", ")} FROM ${SRC}.${ident(t.schema)}.${ident(t.table)}`);
    const scanned = new Map((described.getRowsJS() as unknown[][]).map((r) => [String(r[0]), String(r[1])]));
    // a domain's column as its base type reads: the extension's scan of the table does not know a domain
    const domains = t.columns.filter((c) => c.domain === true);
    if (domains.length > 0) {
      const read = await w.runAndReadAll(`DESCRIBE SELECT * FROM ${pq(`SELECT ${domains.map((c) => pgColumnSql(c, new Map(), new Set())).join(", ")} FROM ${pgFrom} LIMIT 0`)}`);
      for (const r of read.getRowsJS() as unknown[][]) scanned.set(String(r[0]), String(r[1]));
    }
    // the numerics the extension would read as doubles: their widths, in the copy's snapshot (NUMERIC_TYPE)
    const exact = await this.exactNumerics(t, scanned, pgFrom);
    const types = new Map(t.columns.map((c) => [c.name, exact.has(c.name) ? `DECIMAL(38,${exact.get(c.name)})` : storedType(c, scanned.get(c.name) ?? "VARCHAR")]));
    const pages = Number((await w.runAndReadAll(`SELECT * FROM ${pq(`SELECT (pg_relation_size(${pgLiteral(pgFrom)}::regclass) / current_setting('block_size')::int)::bigint`)}`)).getRowsJS()[0]![0]);
    // EACH TEXT COLUMN'S COMPRESSION, from a sample of its values in this snapshot (src/duck/text-compression.ts)
    const storage = await this.textStorageOf(t, pgFrom, types, pages);
    const defs = t.columns.map((c) => `${ident(c.name)} ${types.get(c.name)!}${compressionClause(storage.get(c.name) ?? null)}`);
    // each plain numeric's own scales, hidden beside it (src/duck/scale-column.ts)
    for (const c of t.columns) if (exact.has(c.name) && plainNumeric(c.type)) defs.push(`${ident(scaleColumn(c.name, t.columns.map((x) => x.name)))} UTINYINT`);
    // each timestamptz's 15-minute bucket, hidden beside it (src/duck/bucket-column.ts)
    for (const c of t.columns) if (bucketed(c.type) && types.get(c.name) === "TIMESTAMP WITH TIME ZONE") defs.push(`${ident(bucketColumn(c.name, t.columns.map((x) => x.name)))} INTEGER`);
    await w.run(`CREATE SCHEMA IF NOT EXISTS ${ident(t.schema)}`);
    await w.run(`CREATE OR REPLACE TABLE ${side} (${defs.join(", ")})`);
    const ceiling = ceilingOf(pages);
    const byBytes = ceiling < chunkPages(pages, t.rows, this.copyChunkRows) && outOfLine !== null
      ? ` for its ${humanBytes(outOfLine)} of values out of line in ${humanBytes(this.store.memoryLimitBytes)} of memory` : "";
    const firstSize = nextChunkPages(ceiling, null, this.copyChunkSeconds);
    const readers = this.mode === "recopy" ? 1 : Math.min(this.copyParallel, Math.max(1, Math.ceil(pages / firstSize)));
    this.log(`syncing ${t.source}${snapshot === null ? "" : ` as of the source's snapshot ${snapshot}: what commits after it is caught up by one poll once read`}; ` +
      `${pages} page(s) in chunks sized to ~${this.copyChunkSeconds} s of reading each at the rate measured here (MASON_COPY_CHUNK_SECONDS; at most ${ceiling} page(s)${byBytes}), ` +
      `the first of ${firstSize} page(s) to measure it, ${readers === 1 ? "one at a time" : `${readers} at a time (MASON_COPY_PARALLEL), each a backend on the database`}`);
    return { snapshot, columns: columnsKey(t.columns), exact, filenode, pages, done: [], rows: 0 };
  }

  /** THE SOURCE TABLE'S FILE AS THE CONNECTION'S TRANSACTION SEES IT AND AS IT IS NOW (`fileFactsSql`) */
  private async fileFacts(c: DuckConnection, pgFrom: string, watermark: bigint | null): Promise<{ seen: number | null; now: number; replaced: boolean | null; fresh: boolean | null; writtenBy: string | null }> {
    const r = (await c.runAndReadAll(`SELECT * FROM ${pq(fileFactsSql(`${pgLiteral(pgFrom)}::regclass`, watermark))}`)).getRowsJS()[0] as [bigint | null, bigint, boolean | null, boolean | null, string | null];
    return { seen: r[0] === null ? null : Number(r[0]), now: Number(r[1]), replaced: r[2], fresh: r[3], writtenBy: r[4] };
  }

  /**
   * WHETHER A COPY HELD TO `watermark` READS NONE OF THE TABLE'S ROWS, which it has (`rowsHeldSql`, a sample of its
   * rows), in the connection's transaction.
   * HELD TO A CHUNK'S TIME ON THE SOURCE (issue 1066: #1058's check read the whole table under AccessShareLock, and a
   * migration's ALTER queued behind it, the application behind the ALTER): `lock_timeout` (`REWRITE_CHECK_LOCK_MS`) and
   * `statement_timeout` (`MASON_COPY_CHUNK_SECONDS`) set for this one read, `SET LOCAL` in the same transaction. A read
   * they stop could not tell (`none` null): Postgres has aborted the transaction, so the caller ends it, and the sync
   * waits as for a rewrite that kept no row, checked again (fail closed: never a swap it could not verify).
   */
  private async heldReadsNone(c: DuckConnection, pgFrom: string, watermark: bigint): Promise<{ none: boolean | null }> {
    const statementMs = Math.round(this.copyChunkSeconds * 1000);
    await c.run(`CALL postgres_execute(${literal(SRC)}, ${literal(`SET LOCAL lock_timeout = ${Math.min(REWRITE_CHECK_LOCK_MS, statementMs)}`)})`);
    await c.run(`CALL postgres_execute(${literal(SRC)}, ${literal(`SET LOCAL statement_timeout = ${statementMs}`)})`);
    let r: [boolean, boolean];
    try {
      r = (await c.runAndReadAll(`SELECT * FROM ${pq(rowsHeldSql(pgFrom, watermark))}`)).getRowsJS()[0] as [boolean, boolean];
    } catch (e) {
      if (!sourceTimedOut(e)) throw e;
      this.log(`the check of ${pgFrom} for rows a sync would read was stopped by its time limit on the database, so it could not tell: ${this.errorText(e)}`);
      return { none: null };
    }
    // the rest of the transaction runs as the session's settings say
    await c.run(`CALL postgres_execute(${literal(SRC)}, ${literal("SET LOCAL lock_timeout TO DEFAULT")})`);
    await c.run(`CALL postgres_execute(${literal(SRC)}, ${literal("SET LOCAL statement_timeout TO DEFAULT")})`);
    return { none: !r[0] && r[1] };
  }

  /** THE TRANSACTION A WHOLE SYNC WAITS FOR, as it is NOW (`holderSql`, issue 1066), in the connection's transaction:
   *  read before any check of the table's rows (one stopped by its time limit aborts the transaction). Its id and pid
   *  only while it is still open; null once it ended (the next check names the next one). The watermark is the
   *  snapshot's xmin, a transaction running then only when it is under the snapshot's xmax: one taken with none running
   *  has the next id as its xmin, which a later transaction takes (a resumed sync's old snapshot), so none is named */
  private async holderOf(c: DuckConnection, snapshot: string): Promise<{ xid: string; pid: number | null } | null> {
    const watermark = snapshotHolder(snapshot);
    if (watermark === null) return null;
    const r = (await c.runAndReadAll(`SELECT * FROM ${pq(holderSql(watermark))}`)).getRowsJS()[0] as [boolean | null, number | null] | undefined;
    if (r?.[0] !== true) return null;
    return { xid: String(watermark & 0xffffffffn), pid: r[1] === null ? null : Number(r[1]) };
  }

  /**
   * THE FILE A COPY IS HELD TO (issue 1025), read in its beginning's transaction right after its snapshot, before any
   * read of the table: the file THAT SNAPSHOT SEES (`fileFactsSql` `seen`), never the one a first chunk happens to read
   * — a rewrite between the snapshot and the first chunk was read as the copy's file, and its rows, invisible to the
   * hold, were swapped in as 0. Every chunk compares the file it read under its lock with this one (`readChunks`).
   *  - The file changed since the snapshot (`seen` not `now`, or the name is another table now): started over (`StartOver`),
   *    a new snapshot.
   *  - The file the snapshot sees was made at or after the hold's watermark (`fresh`, `replaced`), so by a rewrite after
   *    the oldest transaction still open began: when the hold keeps none of the rows the table has (`heldReadsNone`: a
   *    rewrite that writes its rows again), the sync waits for that transaction (`RewriteWait`); a CLUSTER, VACUUM FULL or
   *    SET TABLESPACE keeps each row's xmin, and the copy goes on. A rewrite found before is not read again.
   * A table created after the watermark is never `replaced`, and is read as before (its rows' xmins past the watermark
   * are its catch-up's).
   */
  private async heldFile(t: AddedTable, pgFrom: string, snapshot: string | null): Promise<number> {
    const c = this.rebuilder.conn;
    const watermark = snapshot === null ? null : snapshotXmin(snapshot);
    const f = await this.fileFacts(c, pgFrom, watermark);
    if (f.seen === null || f.seen !== f.now) throw new StartOver(`${rewrittenText(t.source, "as its sync began")}, so it is read from a new snapshot`);
    if (snapshot === null || watermark === null || f.fresh !== true || f.replaced !== true || f.writtenBy === null) {
      this.rewriteWaits.delete(t.source);
      return f.seen;
    }
    // its holder as it is now, at every check (the oldest transaction open then may have ended, and another older
    // than the rewrite hold it now); a rewrite decided before is not read again, one whose check could not tell is
    const holder = await this.holderOf(c, snapshot);
    const known = this.rewriteWaits.get(t.source);
    if (known?.writtenBy === f.writtenBy && known.decided) throw this.waits(t, f.writtenBy, true, this.rewriteWaitText(t, { none: true }, holder));
    const held = await this.heldReadsNone(c, pgFrom, watermark);
    if (held.none === false) {
      this.rewriteWaits.delete(t.source);
      return f.seen;
    }
    throw this.waits(t, f.writtenBy, held.none === true, this.rewriteWaitText(t, held, holder));
  }

  /** A WHOLE SYNC THAT WAITS (`RewriteWait`), recorded for `state` to say (`rewriteWaits`): said again only when its words
   *  change (a new holder, a check that could tell) */
  private waits(t: AddedTable, writtenBy: string, decided: boolean, message: string): RewriteWait {
    const known = this.rewriteWaits.get(t.source);
    this.rewriteWaits.set(t.source, { writtenBy, message, decided, checkedAt: new Date().toISOString() });
    return new RewriteWait(message, writtenBy, known?.writtenBy === writtenBy && known.message === message);
  }

  /** the words for a whole sync that waits for an open transaction older than its table's rewrite (`RewriteWait`):
   *  because a sync now would read none of its rows, or because the check of its rows could not tell in its time. The
   *  transaction is named only while it is open (`holderOf`): once it ended, its id and its pid are another's to take */
  private rewriteWaitText(t: AddedTable, held: { none: boolean | null }, holder: { xid: string; pid: number | null } | null): string {
    const each = this.rewriteRecheckMs >= 1000 ? `${Math.round(this.rewriteRecheckMs / 1000)} s` : `${this.rewriteRecheckMs} ms`;
    const rewrite = "(an ALTER TABLE that rewrites it, a TRUNCATE and a load, or a tool such as pg_repack)";
    const what = holder === null
      ? `its sync waits for the transactions that were open on the database before it was rewritten ${rewrite} to end.`
      : `its sync waits for transaction ${holder.xid}${holder.pid === null ? "" : ` (pid ${holder.pid} in pg_stat_activity)`} to end. It was open on the database before the table was rewritten ${rewrite}.`;
    const why = held.none === true ? "So a sync now would read none of its rows."
      : `A short read of its rows could not tell within ${this.copyChunkSeconds} s whether a sync now would read them. Another session held a lock on the table, or its first rows are far into it.`;
    const serves = this.states.get(t.source)?.phase === "copied" ? " The synced data serves as it was until then." : "";
    return `${what} ${why} Mason checks again every ${each}.${serves}`;
  }

  /** A RESUMED COPY'S FILE, in a transaction of its own before its chunks read on (issue 1025): the file is the one its
   *  chunks were read from, and was not made after its first snapshot's watermark by a rewrite that wrote its rows
   *  again (which a copy begun by an earlier Mason could have taken from its first chunk); else started over */
  private async resumedFileHolds(t: AddedTable, pgFrom: string, filenode: number, snapshot: string): Promise<void> {
    const w = this.rebuilder.conn;
    const watermark = snapshotXmin(snapshot);
    await w.run("BEGIN TRANSACTION");
    try {
      const why = await this.interruptible(this.rebuilder, async (): Promise<string | RewriteWait | null> => {
        const f = await this.fileFacts(w, pgFrom, watermark);
        if (f.seen === null || f.now !== filenode) return `the source rewrote ${t.source} since its sync began (its file changed: a VACUUM FULL, CLUSTER, TRUNCATE or column type change), so its rows moved between pages`;
        if (f.fresh !== true || f.replaced !== true) return null;
        // the first snapshot's holder, never a transaction that began after it (`holderOf`)
        const holder = await this.holderOf(w, snapshot);
        const held = await this.heldReadsNone(w, pgFrom, watermark);
        if (held.none === true) return `${rewrittenText(t.source, "after its sync's first snapshot")}, so its chunks read none of its rows`;
        // could not tell in its time (issue 1066): the copy keeps its chunks and waits, checked again
        if (held.none === null) return this.waits(t, f.writtenBy ?? "", false, this.rewriteWaitText(t, held, holder));
        this.rewriteWaits.delete(t.source);
        return null;
      });
      if (why instanceof RewriteWait) throw why;
      await w.run("COMMIT");
      if (why !== null) throw new StartOver(why);
    } catch (e) {
      if (!(e instanceof StartOver)) await w.run("ROLLBACK");
      throw e;
    }
  }

  /** THE SOURCE TABLE'S VALUES OUT OF LINE, in bytes: its TOAST table's (`pg_table_size`, no index), 0 with none; the
   *  one reading of it (`chunkCeiling`) */
  private async outOfLineBytes(pgFrom: string): Promise<number> {
    const r = await this.rebuilder.conn.runAndReadAll(`SELECT * FROM ${pq(`SELECT COALESCE((SELECT pg_table_size(reltoastrelid) FROM pg_class WHERE oid = ${pgLiteral(pgFrom)}::regclass AND reltoastrelid <> 0), 0)::bigint`)}`);
    return Number(r.getRowsJS()[0]![0]);
  }

  /** what a copy was begun with, in its beginning's transaction (`CopyProgress`) */
  private async writeBegun(t: AddedTable, p: CopyProgress): Promise<void> {
    await this.rebuilder.conn.run(`INSERT OR REPLACE INTO ${MASON_SCHEMA}.copy_progress VALUES (${literal(t.source)}, ${p.snapshot === null ? "NULL" : literal(p.snapshot)}, ` +
      `${literal(p.columns)}, ${literal(JSON.stringify([...p.exact]))}, ${p.pages}, now())`);
  }

  /** a chunk committed, in its own transaction on its reader's connection (`CopyProgress`): appended, never an update */
  private async recordChunk(c: DuckConnection, t: AddedTable, r: PageRange, rows: number, filenode: number): Promise<void> {
    await c.run(`INSERT INTO ${MASON_SCHEMA}.copy_chunks VALUES (${literal(t.source)}, ${r.first}, ${r.end === null ? "NULL" : r.end}, ${rows}, ${filenode}, now())`);
  }

  /** THE LEDGER ROW OF A CHUNK THAT COMMITTED at `r`'s first page (its end and rows), read on its reader's connection once
   *  its transaction ended; null when none did (issue 1152: whether a chunk that failed committed is the ledger's to say) */
  private async committedRow(c: DuckConnection, t: AddedTable, r: PageRange): Promise<{ end: number | null; rows: number } | null> {
    const row = (await c.runAndReadAll(`SELECT end_page, "rows" FROM ${MASON_SCHEMA}.copy_chunks WHERE source = ${literal(t.source)} AND first_page = ${r.first}`)).getRowsJS()[0] as [bigint | null, bigint] | undefined;
    return row === undefined ? null : { end: row[0] === null ? null : Number(row[0]), rows: Number(row[1]) };
  }

  /**
   * A COPY BEGUN BEFORE, TO CONTINUE (`copy`): what it was begun with, its committed chunks and its side table, when its
   * columns are the ones it was begun with — said, with where it continues and the first snapshot it is held to.
   * Otherwise null, and what it left is dropped (`forgetCopy`), said when there was something.
   */
  private async resumable(t: AddedTable, side: string): Promise<CopyProgress | null> {
    const w = this.rebuilder.conn;
    const r = (await w.runAndReadAll(`SELECT snapshot, columns, exact, pages FROM ${MASON_SCHEMA}.copy_progress WHERE source = ${literal(t.source)}`)).getRowsJS();
    const there = (await w.runAndReadAll(`SELECT count(*) FROM duckdb_tables() WHERE database_name = current_database() AND schema_name = ${literal(t.schema)} AND table_name = ${literal(`${t.table}${SIDE_SUFFIX}`)}`)).getRowsJS()[0]![0] === 1n;
    const row = r[0] as [string | null, string, string, bigint] | undefined;
    // a copy begun by a Mason before columns had numbers continues where its names and types are the same
    if (row === undefined || row[0] === null || (row[1] !== columnsKey(t.columns) && (row[1].includes('"#') || row[1] !== columnsKey(unnumbered(t.columns)))) || !there) {
      if (row !== undefined) this.log(`starting the sync of ${t.source} over, from its first page: ${!there ? "the table it was filling is gone" : row[0] === null ? "it was begun as a recopy" : "its columns are not the ones its sync was begun with"}`);
      return this.forgetCopy(t, side);
    }
    const chunks = (await w.runAndReadAll(`SELECT first_page, end_page, "rows", filenode FROM ${MASON_SCHEMA}.copy_chunks WHERE source = ${literal(t.source)} ORDER BY first_page`)).getRowsJS() as Array<[bigint, bigint | null, bigint, bigint]>;
    // begun and no chunk committed (a run that died between the two): nothing read to keep, and no file its chunks were
    // read from to hold the next ones to (issue 1025), so it begins again, a new snapshot
    if (chunks.length === 0) {
      this.log(`starting the sync of ${t.source} over, from its first page: no chunk of it was read before`);
      return this.forgetCopy(t, side);
    }
    const done = chunks.map(([first, end]) => ({ first: Number(first), end: end === null ? null : Number(end) }));
    const rows = chunks.reduce((n, c) => n + Number(c[2]), 0);
    const p: CopyProgress = { snapshot: row[0], columns: row[1], exact: new Map(JSON.parse(row[2]) as Array<[string, number]>), filenode: chunks.length ? Number(chunks[0]![3]) : null, pages: Number(row[3]), done, rows };
    // a sync begun by a Mason that held no plain numeric's own scale: its rows have none, so it starts over
    const held = await this.scaledOf(t, w, `${t.table}${SIDE_SUFFIX}`);
    if (t.columns.some((c) => p.exact.has(c.name) && plainNumeric(c.type) && !held.includes(c.name))) {
      this.log(`starting the sync of ${t.source} over, from its first page: it was begun by an older Mason, which did not keep each numeric value's own decimals`);
      return this.forgetCopy(t, side);
    }
    const at = readThrough(done);
    this.log(at === null ? `resuming the sync of ${t.source} with every page read (${rows} row(s) in): its swap is next`
      : `resuming the sync of ${t.source} at page ${at} of ${p.pages}${pastPages(done)}, ${rows} row(s) in, held to its first snapshot ${p.snapshot}: the pages read before are not read again`);
    const now = this.states.get(t.source);
    if (now !== undefined && now.phase === "copying") this.states.set(t.source, { ...now, rowsSoFar: rows, rowsEstimate: t.rows });
    return p;
  }

  /**
   * A COPY IN PROGRESS RECORDED BY A MASON OF ONE READER (before copies read in parallel chunks): one progress row whose
   * `next_page` was the page before which every page was read (null: every page). Turned into the chunk it amounts to,
   * so that copy continues where it was rather than reading the source again, and the row's last three columns dropped.
   */
  private async oneReaderProgress(): Promise<void> {
    const w = this.store.writer;
    const old = (await w.runAndReadAll(`SELECT count(*) FROM duckdb_columns() WHERE database_name = current_database() AND schema_name = ${literal(MASON_SCHEMA)} ` +
      `AND table_name = 'copy_progress' AND column_name = 'next_page'`)).getRowsJS()[0]![0] as bigint;
    if (old === 0n) return;
    await w.run("BEGIN TRANSACTION");
    try {
      const moved = Number((await w.run(`INSERT INTO ${MASON_SCHEMA}.copy_chunks SELECT source, 0, next_page, "rows", filenode, updated_at FROM ${MASON_SCHEMA}.copy_progress ` +
        `WHERE snapshot IS NOT NULL AND filenode IS NOT NULL AND (next_page IS NULL OR next_page > 0)`)).rowsChanged);
      for (const gone of ["filenode", "next_page", "rows"]) await w.run(`ALTER TABLE ${MASON_SCHEMA}.copy_progress DROP COLUMN IF EXISTS ${ident(gone)}`);
      await w.run("COMMIT");
      if (moved > 0) this.log(`${moved} sync(s) in progress were begun by a Mason that read one chunk at a time: each continues where it was`);
    } catch (e) {
      await w.run("ROLLBACK");
      throw e;
    }
  }

  /** a copy's side table and progress dropped (on the rebuilds' connection, outside a transaction): its next attempt
   *  starts from the first page. Answers null, the progress there is now */
  private async forgetCopy(t: AddedTable, side: string): Promise<null> {
    const w = this.rebuilder.conn;
    await w.run(`DROP TABLE IF EXISTS ${side}`);
    await w.run(`DELETE FROM ${MASON_SCHEMA}.copy_progress WHERE source = ${literal(t.source)}`);
    await w.run(`DELETE FROM ${MASON_SCHEMA}.copy_chunks WHERE source = ${literal(t.source)}`);
    return null;
  }

  /**
   * THE COPIES IN A LAYOUT THIS MASON NO LONGER KEEPS, read at `open` from what each copy physically is, never from its
   * record alone (src/duck/reread.ts `layoutOf`: `RETIRED_LAYOUT`, `HELD_LAYOUT`, `SCALE_LAYOUT`, `MISSING_LAYOUT`,
   * `BOM_LAYOUT`): each is said by name and copied again through the normal path (`needsCopy`), serving as it was until
   * its swap; never converted in place. A record written before `typeKind` was read is completed (an enum's kind from
   * its stored ENUM), so its key is the one a fresh read makes and it is not read again for nothing. The facts are
   * `readStored`'s, the reader `mason upgrade --check` reads through a running Mason, so the two cannot disagree.
   */
  private async findRetired(): Promise<void> {
    for (const t of await readStored(this.store.writer)) {
      if (this.states.get(t.source)?.phase !== "copied") continue;
      const { retired, columns } = layoutOf(t);
      if (columns !== null && t.record !== null) {
        this.copiedColumns.set(t.source, columns);
        this.copiedAs.set(t.source, columnsKey(columns));
      }
      if (retired === null) continue;
      this.retired.set(t.source, retired);
      this.log(`${t.source}: ${retired.said}`);
    }
  }

  /**
   * WHAT THE SYNCED DATA HOLDS OF EACH TABLE, as a start reads it (src/duck/reread.ts `readStored`), and the tables the
   * sources file adds with their columns as read from the source: what `/api/state?storage=1` publishes, so a newer
   * release's `mason upgrade --check` applies its own checks to them. Read in one transaction of a connection of its
   * own, never the writer's turn; it changes nothing. No secret and nothing of the source's data: names, types, counts.
   */
  async storedFacts(): Promise<StoredFacts> {
    const c = await this.store.instance.connect();
    try {
      await c.run("BEGIN TRANSACTION");
      const tables = await readStored(c);
      await c.run("COMMIT");
      return { format: 1, tables, added: [...this.tables.values()].map((t) => ({ table: t.source, columns: [...t.columns] })), held: [...this.unplaced.keys()] };
    } finally {
      // closed on every way out: a transaction a failed read left open ends with it
      c.closeSync();
    }
  }

  /** what a copy of the retired layout left beside the file (in that layout a copy was staged in a file of its own,
   *  `<file>.stage-<table>.db`, and partitioned into parquet parts beside it, `….parts`): removed, said */
  private removeStageLeftovers(): void {
    const dir = path.dirname(this.store.file), base = `${path.basename(this.store.file)}.stage-`;
    for (const f of fs.readdirSync(dir).filter((x) => x.startsWith(base))) {
      fs.rmSync(path.join(dir, f), { recursive: true, force: true });
      this.log(`removed ${f}: a sync's stage, from an older Mason (a sync now reads the source once, straight into its table)`);
    }
  }

  /**
   * HOW EACH TEXT COLUMN OF A COPY IS STORED (src/duck/text-compression.ts `textStorage`): from a sample of the source's
   * rows in the copy's transaction, its snapshot — about a hundred pages chosen at random, at most 10,000 rows, one row
   * of aggregates back. First its lengths, read from each value's header, never a large value made whole
   * (`sourceLengthsSql`); then, for the long columns alone, their distinct values over about 16 MiB of them, on the same
   * pages (`sourceDistinctSql`). A column with no value sampled is left out, and keeps the instance's ZSTD.
   */
  private async textStorageOf(t: AddedTable, pgFrom: string, types: ReadonlyMap<string, string>, pages: number): Promise<Map<string, TextStorage>> {
    const texts = t.columns.filter((c) => isTextType(types.get(c.name) ?? ""));
    const out = new Map<string, TextStorage>();
    if (texts.length === 0) return out;
    const one = async (sql: string): Promise<unknown[]> => (await this.rebuilder.conn.runAndReadAll(`SELECT * FROM ${pq(sql)}`)).getRowsJS()[0] ?? [];
    // whether the source says which values it stored compressed (`pg_column_compression`, Postgres 14)
    const compressionKnown = Number((await one("SELECT current_setting('server_version_num')::int"))[0]) >= 140000;
    const samples = lengthSamplesOf(texts.map((c) => c.name), await one(sourceLengthsSql(pgFrom, texts.map((c) => ({ column: pgIdent(c.name), type: c.type })), pages, compressionKnown)),
      texts.map((c) => exactLength(c.type)));
    const long = texts.filter((c) => needsDistinct(samples.get(c.name)!));
    if (long.length > 0) {
      const rows = Math.min(...long.map((c) => distinctRows(samples.get(c.name)!)));
      withDistinct(samples, long.map((c) => c.name), await one(sourceDistinctSql(pgFrom, long.map((c) => pgIdent(c.name)), pages, rows)));
    }
    for (const c of texts) {
      const s = textStorage(samples.get(c.name));
      if (s !== null) out.set(c.name, s);
    }
    const named = (s: TextStorage): string => texts.filter((c) => out.get(c.name) === s).map((c) => c.name).join(", ");
    if (out.size > 0) {
      this.log(`${t.source}: its text stored by column, from a sample of its rows: ` +
        [named("dictionary") && `${named("dictionary")} with a dictionary (short or repeated values)`, named("zstd") && `${named("zstd")} with zstd (long values)`].filter(Boolean).join("; "));
    }
    return out;
  }

  /** The table's numerics the extension would read as doubles, each with the DECIMAL(38, s) scale that holds every value
   *  (NUMERIC_TYPE); one whose values do not fit is left out (a double, said). */
  private async exactNumerics(t: AddedTable, scanned: ReadonlyMap<string, string>, pgFrom: string): Promise<Map<string, number>> {
    const wide = t.columns.filter((c) => readsAsDouble(c.type) && scanned.get(c.name) === "DOUBLE");
    const out = new Map<string, number>();
    if (wide.length === 0) return out;
    const parts = wide.map((c) => {
      const v = pgIdent(c.name);
      const finite = `${v}::text NOT IN ('NaN', 'Infinity', '-Infinity')`;
      return `max(scale(${v})) FILTER (WHERE ${finite}), min(scale(${v})) FILTER (WHERE ${finite}), max(scale(trim_scale(${v}))) FILTER (WHERE ${finite}), ` +
        `max(length(trunc(abs(${v}))::text)) FILTER (WHERE ${finite}), count(*) FILTER (WHERE NOT ${finite})`;
    });
    // in the copy's transaction, on the rebuilds' connection: its snapshot
    const row = (await this.rebuilder.conn.runAndReadAll(`SELECT * FROM ${pq(`SELECT ${parts.join(", ")} FROM ${pgFrom}`)}`)).getRowsJS()[0] as Array<bigint | number | null>;
    wide.forEach((c, k) => {
      const [maxScale, , used, digits, special] = row.slice(5 * k, 5 * k + 5).map((x) => x === null ? null : Number(x));
      const declared = NUMERIC_TYPE.exec(c.type)!;
      const scale = declared[1] !== undefined ? used ?? 0 : maxScale ?? 0;
      const width = (digits ?? 1) + scale;
      if ((special ?? 0) > 0) { this.log(`${t.source}.${c.name}: ${special} value(s) NaN or Infinity, which the synced table's DECIMAL cannot hold: synced as a double`); return; }
      if (scale > 38 || width > 38) { this.log(`${t.source}.${c.name}: values of ${digits ?? 1} digit(s) and ${scale} decimal(s) do not fit the synced table's DECIMAL(38): synced as a double (15 significant digits)`); return; }
      out.set(c.name, scale);
    });
    return out;
  }

  /** the exact numerics (NUMERIC_TYPE) of a copied table, from the copy's own DECIMAL columns (on the connection of the
   *  caller's transaction) */
  private async exactOf(t: AddedTable, c: DuckConnection = this.store.writer): Promise<Map<string, number>> {
    const rows = (await c.runAndReadAll(`SELECT column_name, numeric_scale FROM information_schema.columns WHERE table_catalog = current_database() AND table_schema = ${literal(t.schema)} AND table_name = ${literal(t.table)} AND data_type LIKE 'DECIMAL(38,%'`)).getRowsJS() as Array<[string, number]>;
    const numerics = new Set(t.columns.filter((c) => readsAsDouble(c.type)).map((c) => c.name));
    return new Map(rows.filter(([name]) => numerics.has(name)).map(([name, scale]) => [name, Number(scale)]));
  }

  /** the plain numerics (`plainNumeric`) a copied table (or its side table, `table`) holds a hidden scale column for
   *  (src/duck/scale-column.ts), in the table's order, on the connection of the caller's transaction: what every write
   *  of its rows computes. A copy made before the column was held has none, and is read again (`findHeldLayout`) */
  private async scaledOf(t: Pick<AddedTable, "schema" | "table" | "columns">, c: DuckConnection = this.store.writer, table = t.table): Promise<string[]> {
    const plain = t.columns.filter((x) => plainNumeric(x.type)).map((x) => x.name);
    if (plain.length === 0) return [];
    const own = t.columns.map((c) => c.name);
    // the hidden ones alone (src/duck/hidden-columns.ts): a source column may be named like a scale column
    const held = new Set(hiddenColumns((await c.runAndReadAll(`SELECT column_name FROM duckdb_columns() WHERE database_name = current_database() AND schema_name = ${literal(t.schema)} ` +
      `AND table_name = ${literal(table)}`)).getRowsJS().map((r) => String(r[0])), own).filter((h) => h.kind === "scale").map((h) => h.name));
    return plain.filter((x) => held.has(scaleColumn(x, own)));
  }

  /** the timestamptz columns (`bucketed`) a copied table (or its side table, `table`) holds a hidden bucket column for
   *  (src/duck/bucket-column.ts), in the table's order, on the connection of the caller's transaction: what every write
   *  of its rows computes. A copy made before the column was held has none: it is written without, and its GROUP BY of
   *  a time's unit keeps the plan it had, until it is read again whole */
  private async bucketedOf(t: Pick<AddedTable, "schema" | "table" | "columns">, c: DuckConnection = this.store.writer, table = t.table): Promise<string[]> {
    const times = t.columns.filter((x) => bucketed(x.type)).map((x) => x.name);
    if (times.length === 0) return [];
    const own = t.columns.map((c) => c.name);
    // the hidden ones alone (src/duck/hidden-columns.ts): a source column may be named like a bucket column
    const held = new Set(hiddenColumns((await c.runAndReadAll(`SELECT column_name FROM duckdb_columns() WHERE database_name = current_database() AND schema_name = ${literal(t.schema)} ` +
      `AND table_name = ${literal(table)}`)).getRowsJS().map((r) => String(r[0])), own).filter((h) => h.kind === "bucket").map((h) => h.name));
    return times.filter((x) => held.has(bucketColumn(x, own)));
  }

  /** the source columns the ledger records for each synced table (`copy_state.columns`, as read and kept since:
   *  `copiedColumns`) and for each copy in progress its side table (`copy_progress.columns`), by `<schema>.<table>`:
   *  what tells a source column from a column Mason added (src/duck/hidden-columns.ts, issue 998) */
  private async recordedColumns(): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>([...this.copiedColumns].map(([source, columns]) => [source, columns.map((c) => c.name)]));
    for (const [source, key] of (await this.store.writer.runAndReadAll(`SELECT source, columns FROM ${MASON_SCHEMA}.copy_progress`)).getRowsJS() as Array<[string, string | null]>) {
      if (key === null) continue;
      out.set(`${source}${SIDE_SUFFIX}`, (JSON.parse(key) as unknown[][]).map((c) => String(c[0])));
    }
    return out;
  }

  /** the state, kept and written to the ledger, on the connection of the flow that knows it (awaited, and on the
   *  writer only on its turn: a statement on a connection lands inside the transaction open there). The table's row is
   *  that flow's alone while it writes it (a rebuild's table is not polled or streamed until caught up) */
  private async record(s: CopyState, columns?: readonly SourceColumnInfo[], c: DuckConnection = this.store.writer): Promise<void> {
    // A COPY CURRENT AGAIN after its poll, catch-up or stream failed (its error cleared by the flow that keeps it current,
    // never by a copy of it: that is its own `full_sync` event) — the one place an error is cleared, so the one place said
    const was = this.states.get(s.source);
    if (was !== undefined && was.error !== null && s.error === null && was.phase === "copied" && s.phase === "copied" && was.copiedAt === s.copiedAt) {
      this.event({ kind: "recovered", table: s.source, message: `current again (it had failed: ${was.error.split("\n")[0]})` });
    }
    this.states.set(s.source, s);
    const v = (x: string | number | null): string => x === null ? "NULL" : typeof x === "number" ? String(x) : literal(x);
    const sql = `INSERT OR REPLACE INTO ${MASON_SCHEMA}.copy_state (source, phase, "rows", bytes, seconds, copied_at, error, columns) VALUES (${literal(s.source)}, ${literal(s.phase)}, ${v(s.rows)}, ${v(s.bytes)}, ${v(s.seconds)}, ` +
      `${s.copiedAt === null ? "NULL" : `${literal(s.copiedAt)}::TIMESTAMPTZ`}, ${v(s.error)}, ${columns ? `${literal(JSON.stringify(columns))}::JSON` : `(SELECT columns FROM ${MASON_SCHEMA}.copy_state WHERE source = ${literal(s.source)})`})`;
    // the ledger is the record the commands read: a failed write is said, never silent, and the copy itself stands
    try { await c.run(sql); }
    catch (e) { this.log(`recording ${s.source}'s sync state failed: ${this.errorText(e)}`); }
  }

  /** the catalog rebuilt (`schemaBuilt`), after any rebuild already under way */
  private rebuildSchema(): Promise<void> {
    // after the one before, whether it succeeded or failed (its failure is its own caller's to say)
    const next = this.schemaBuild.then(() => this.schemaBuilt(), () => this.schemaBuilt());
    this.schemaBuild = next;
    return next;
  }

  /**
   * ONE TABLE'S COLUMNS AS THE SYNCED DATA HOLDS THEM, for the catalog (`schemaBuilt`), or null when they cannot be read:
   * that table is left out of the catalog and said, and every other table is served (issue 1071: one synced table with
   * no table under it failed every rebuild of the catalog, and the run served no table at all). A synced table with no
   * table under it is synced again whole (`forgetMissing`, on the writer's turn). Said once a reason, until it is read.
   */
  private async catalogTypes(c: DuckConnection, name: string, schema: string, table: string): Promise<Awaited<ReturnType<DuckConnection["prepare"]>> | null> {
    try {
      const types = await c.prepare(`SELECT * FROM ${ident(schema)}.${ident(table)} LIMIT 0`);
      this.unread.delete(name);
      return types;
    } catch (e) {
      // once a reason, told by the error's own words (`messageOf`), never by the words Mason repeats
      const reason = messageOf(e);
      if (this.unread.get(name) !== reason) {
        this.unread.set(name, reason);
        this.log(`${name} is left out of the catalog, as its synced data could not be read (every other table is served): ${this.errorText(e)}`);
      }
      if (this.tables.has(name)) {
        void this.onWriter(() => this.forgetMissing(name)).then((gone) => { if (gone.length > 0) { this.kick(); void this.rebuildSchema().catch((x: unknown) => this.log(`the catalog could not be rebuilt (it is at the next pass): ${this.errorText(x)}`)); } }, (x: unknown) => {
          this.log(`${name}: whether its synced data is missing could not be checked (checked again at the next rebuild of the catalog): ${this.errorText(x)}`);
        });
      }
      return null;
    }
  }

  /** the catalog's tables: every copied table as DuckDB holds it, typed as the source spells it where the wire agrees */
  private async schemaBuilt(): Promise<void> {
    // its own connection, which sees what is committed: never the writer, which a copy's transaction may hold for hours
    const c = this.catalog ?? this.store.writer;
    const r = await c.runAndReadAll(`SELECT source, columns FROM ${MASON_SCHEMA}.copy_state WHERE phase = 'copied'`);
    const copied = new Map((r.getRowsJS() as [string, string | null][]).map(([s, c]) => [s, c === null ? [] : JSON.parse(c) as SourceColumnInfo[]]));
    // the first syncs this rebuild decides (`joining`): their record is read here, so they are served once it ends, or
    // left out and said (`catalogTypes`)
    const decided = [...this.joining].filter((s) => copied.has(s));
    const tables: PgTable[] = [];
    for (const t of this.tables.values()) {
      const cols = copied.get(t.source);
      if (cols === undefined) continue;
      // a table another synced entry's name shares (by `relationKey`, issue 1071: synced by a Mason before issue 1019) may
      // hold that entry's rows: never served as this one's, and the pass that drops the other syncs it again whole
      if ([...copied.keys()].some((s) => s !== t.source && relationKey(s) === relationKey(t.source))) continue;
      const types = await this.catalogTypes(c, t.source, t.schema, t.table);
      if (types === null) continue;
      const duckTypes = new Map(Array.from({ length: types.columnCount }, (_, i) => [types.columnName(i), types.columnType(i)] as const));
      types.destroySync();
      // the column's constraints and default — and below the table's keys and unique indexes — as the source had them
      // when the tables were last set (`setTables`: at mason start, and at mason add / remove; the run's 10-second
      // catalog read reaches the commands' facts, not this): what the copy recorded describes its types, which a
      // change of recopies
      const now = new Map(t.columns.map((c) => [c.name, c]));
      // (a plain numeric whose own scales the copy holds in a hidden column is said so: src/duck/scale-column.ts)
      const columns: PgColumn[] = cols.filter((c) => duckTypes.has(c.name)).map((c) => {
        const col = pgColumn(c, duckTypes.get(c.name)!, now.get(c.name));
        const hidden = scaleColumn(c.name, cols.map((x) => x.name));
        // (and a timestamptz whose 15-minute buckets the copy holds: src/duck/bucket-column.ts)
        const bucket = bucketColumn(c.name, cols.map((x) => x.name));
        if (bucketed(c.type) && duckTypes.has(bucket)) return { ...col, bucket };
        return plainNumeric(c.type) && duckTypes.has(hidden) ? { ...col, scaled: hidden } : col;
      });
      const joins: PgJoin[] = t.foreignKeys.filter((f) => this.tables.has(f.target) && columns.some((c) => c.name === f.column))
        .map((f) => ({ name: f.target.split(".")[1]!, table: f.target, on: [f.column, f.targetColumn], relationship: "many_to_one" }));
      // a unique index over columns the copy keeps: the catalog's too, so a foreign key to it is one (and pg_indexes lists it)
      const uniqueKeys = (t.uniqueKeys ?? []).filter((u) => u.columns.every((c) => columns.some((x) => x.name === c)));
      tables.push({ name: t.table, schema: t.schema, primaryKey: t.primaryKey ?? t.key, columns, joins,
        ...(uniqueKeys.length ? { uniqueKeys } : {}),
        ...(t.rowTypeOid !== undefined && columns.length === cols.length ? { rowTypeOid: t.rowTypeOid } : {}) });
    }
    // ONE SOURCE OF AN ENUM'S LABELS, the synced table's ENUM: a generated table stores the ENUM it was built with, which
    // a value added since (ALTER TYPE … ADD VALUE, re-copied) is not in, so its column declares the type by the synced
    // labels; its own only where no synced column has the type
    const synced = new Map(tables.flatMap((t) => t.columns.flatMap((x) => x.enumLabels !== undefined && x.spelled !== undefined ? [[x.spelled.replace(/\[\]$/, ""), x.enumLabels] as const] : [])));
    // each generated table served, as a copy of its output's types: no key, no joins
    for (const g of this.generated.served()) {
      const types = await this.catalogTypes(c, `${g.schema}.${g.table}`, g.schema, g.table);
      if (types === null) continue;
      const duckTypes = new Map(Array.from({ length: types.columnCount }, (_, i) => [types.columnName(i), types.columnType(i)] as const));
      types.destroySync();
      const columns = g.columns.filter((x) => duckTypes.has(x.name)).map((x) => pgColumn({ name: x.name, type: x.type, notNull: false, comment: null }, duckTypes.get(x.name)!, undefined))
        .map((x) => { const labels = x.enumLabels !== undefined && x.spelled !== undefined ? synced.get(x.spelled.replace(/\[\]$/, "")) : undefined; return labels === undefined ? x : { ...x, enumLabels: labels }; });
      tables.push({ name: g.table, schema: g.schema, primaryKey: [], columns, joins: [], ...(g.comment !== null ? { description: g.comment } : {}) });
    }
    const views = this.views, collations = this.collations;
    const build = (tables: PgTable[]): { schema: PgSchema; key: string } => {
      // THE REFERENCES WHOSE KEYS ARE NUMBERED (src/duck/reference-keys.ts): both sides served, each with its hidden column
      const served = (s: { schema: string; table: string; hidden: string }): boolean => tables.some((t) => t.schema === s.schema && t.name === s.table);
      const references = this.numbers.published().filter((r) => served(r.from) && served(r.to))
        .map((r) => ({ from: { schema: r.from.schema, table: r.from.table, columns: r.from.columns, hidden: r.from.hidden }, to: { schema: r.to.schema, table: r.to.table, columns: r.to.columns, hidden: r.to.hidden } }));
      return { key: JSON.stringify([tables, views, collations, references]),
        schema: { database: this.currentSchema.database, tables, ...(views.length > 0 ? { views } : {}), ...(collations.length > 0 ? { collations } : {}), ...(references.length > 0 ? { references } : {}) } };
    };
    // A TABLE IS SERVED ONLY ONCE THE CATALOG HOLDS IT (issue 1197): the listener's catalog is asked of every table before
    // any is said to be served, and a table it leaves out (a type newer than its Postgres) is left out here too, its
    // first sync held until then (`decided`). Its line says why (`state`), and every other table is served
    const all = build(tables);
    // (no table, nothing to leave out: a run before its first sync starts no catalog for it)
    if (tables.length === 0) this.catalogLeftOut = new Map();
    else if (this.catalogProbe !== null && all.key !== this.probedKey) {
      try {
        this.catalogLeftOut = await this.catalogProbe(all.schema);
        this.probedKey = all.key;
        this.catalogRetryNextMs = this.catalogRetryMs;
        this.catalogRetry?.cancel();
        this.catalogRetry = null;
      } catch (e) {
        // the catalog could not start at all: every statement says so on the wire. The check is made again on its own
        // schedule (`checkCatalogAgain`), whatever else rebuilds the catalog or not
        const waitMs = this.catalogRetryNextMs;
        this.catalogRetryNextMs = Math.min(CATALOG_RETRY_MAX_MS, waitMs * 2);
        const again = `in ${waitMs < 60_000 ? `${Math.round(waitMs / 1000)} s` : `${Math.round(waitMs / 60_000)} min`}`;
        this.log(`the catalog could not be checked for the synced tables (it is checked again ${again}): ${this.errorText(e)}`);
        this.checkCatalogAgain(waitMs);
        // FAIL CLOSED (issue 1206): a table the catalog was not seen to hold is not served. One served before, as it was
        // then, stays served; any other is left out with why (one the catalog left out before keeps the catalog's reason)
        const servedBefore = new Set(this.currentSchema.tables.map((t) => JSON.stringify(t)));
        const unchecked = "the catalog could not check it yet";
        const why = `${unchecked} (${this.errorText(e).split("\n")[0]}). Mason checks it again ${again}`;
        this.catalogLeftOut = new Map(tables.filter((t) => !servedBefore.has(JSON.stringify(t))).map((t) => {
          const key = `${t.schema ?? "public"}.${t.name}`, before = this.catalogLeftOut.get(key);
          return [key, before !== undefined && !before.startsWith(unchecked) ? before : why] as const;
        }));
      }
    }
    const kept = tables.filter((t) => !this.catalogLeftOut.has(`${t.schema ?? "public"}.${t.name}`));
    const built = kept.length === tables.length ? all : build(kept);
    this.schemaReferences = JSON.stringify((built.schema.references ?? []).map((r) => [r.from.hidden, r.to.hidden]));
    if (built.key !== this.schemaKey) {
      this.schemaKey = built.key;
      this.currentSchema = built.schema;
    }
    for (const s of decided) this.joining.delete(s);
  }

  /** the catalog rebuilt, and its check of the tables made again, `ms` from now (`catalogRetry`); never while stopped */
  private checkCatalogAgain(ms: number): void {
    if (this.stopped) return;
    this.catalogRetry?.cancel();
    this.catalogRetry = timerAt(Date.now() + ms, () => {
      this.catalogRetry = null;
      void this.rebuildSchema().catch((e: unknown) => this.log(`the catalog could not be rebuilt (it is at the next pass): ${this.errorText(e)}`));
    }, { unref: true });
  }

  /**
   * THE LISTENER'S CATALOG, ASKED WHICH TABLES IT HOLDS (issue 1197; src/api/postgres/server.ts `probeCatalog`): set once the
   * listener is up, and the catalog rebuilt at once, so the tables synced before it are checked too. Without it (a test
   * of the sync alone) every table the synced data holds is served. Never rejects: a rebuild that fails is said.
   */
  useCatalogProbe(probe: (schema: PgSchema) => Promise<ReadonlyMap<string, string>>): Promise<void> {
    this.catalogProbe = probe;
    return this.rebuildSchema().catch((e: unknown) => this.log(`the catalog could not be rebuilt (it is at the next pass): ${this.errorText(e)}`));
  }
}

const KEPT_ARRAYS = new Set(["json[]", "jsonb[]", "inet[]", "citext[]"]);

/** the columns of a DuckDB table stored as a LIST of ENUM (`pgColumnSql`), on the connection of the caller's
 *  transaction: an enum array is named by its stored type, never its source spelling (`mood[]`, `other.level[]`) */
async function enumLists(c: DuckConnection, table: string): Promise<Set<string>> {
  return new Set(((await c.runAndReadAll(`DESCRIBE ${table}`)).getRowsJS() as unknown[][]).filter((r) => /^ENUM\(.*\)\[\]$/s.test(String(r[1]))).map((r) => String(r[0])));
}

/** a column as `postgres_query` reads it: an exact numeric as its text (DECIMAL takes it digit for digit); a kept array
 *  as text[] — the extension reads a query's citext[] or inet[] as one VARCHAR, a table's as a VARCHAR[] (the corpus
 *  run of fbbf8f08: a table with both an unbounded numeric and a citext[] could not be copied) — and so is an enum
 *  array (`enumLists`: one VARCHAR, '{sad,ok}', which DuckDB cannot cast to its ENUM(...)[]; text[] it casts element by
 *  element). Found once every chunk of a copy read through `postgres_query`: the oracle's enum array failed to
 *  copy; the poll's read of a changed one had failed the same way */
function pgColumnSql(c: SourceColumnInfo, exact: ReadonlyMap<string, number>, lists: ReadonlySet<string>): string {
  if (exact.has(c.name)) return `${pgIdent(c.name)}::text AS ${pgIdent(c.name)}`;
  const hold = holdOf(c.type, c.typeKind);
  if (KEPT_ARRAYS.has(c.type) || lists.has(c.name) || hold === "text[]") return `${pgIdent(c.name)}::text[] AS ${pgIdent(c.name)}`;
  if (hold === "text") return `${pgIdent(c.name)}::text AS ${pgIdent(c.name)}`;
  // a domain's value as its base type, which the extension reads
  return c.domain === true ? `${pgIdent(c.name)}::${c.type} AS ${pgIdent(c.name)}` : pgIdent(c.name);
}

const API_TYPE: Record<number, PgApiType> = { 21: "int2", 23: "int4", 20: "int8", 700: "float4", 701: "float8", 1700: "numeric", 25: "text", 16: "bool", 2950: "uuid", 1082: "date", 1184: "timestamptz", 3802: "jsonb" };

/** an ENUM's labels, of the column or of its list's element; null for any other type */
function enumLabelsOf(t: DuckDBType): readonly string[] | null {
  const own = t instanceof DuckDBListType ? t.valueType : t;
  return own instanceof DuckDBEnumType ? own.values : null;
}

/**
 * A copied column in the catalog: ALWAYS the source's type, as the source spells it (`numeric(12,2)`, `character
 * varying(255)`, `time with time zone`, `point`), so a tool sees the source's own types whatever the copy holds
 * (src/duck/held-types.ts) — but for the one the copy computes as another: a `numeric` past DuckDB's DECIMAL, read as
 * DOUBLE, is `double precision` on the catalog as on the wire (the limits `numeric-over-38-digits`, `numeric-array`).
 */
function pgColumn(c: SourceColumnInfo, duck: DuckDBType, now: SourceColumnInfo | undefined): PgColumn {
  const wire = wireColumn(c.name, duck).oid;
  // an enum (or an array of one) DuckDB holds as its ENUM, in the declared order: declared with its labels, so Postgres
  // orders and compares it by them
  const labels = enumLabelsOf(duck);
  const double = c.type.startsWith("numeric") ? wire === 701 ? "double precision" : wire === 1022 ? "double precision[]" : null : null;
  const spelled = double ?? c.type;
  const kind = (now ?? c).typeKind ?? c.typeKind;
  // a type a database made, held as its text: the catalog declares it as a type with nothing over it
  const made = c.typeOid !== undefined && labels === null && holdOf(c.type, kind) !== "same" ? kind === "c" ? "row" as const : true : undefined;
  // `type` is the ClickHouse path's; the catalog reads `spelled`
  const type: PgApiType = API_TYPE[wire] ?? "text";
  const facts = now ?? c;
  return { name: c.name, type, spelled, ...(c.comment ? { description: c.comment } : {}), ...(labels !== null ? { enumLabels: labels } : {}), ...(made !== undefined ? { made } : {}),
    ...(facts.notNull ? { notNull: true } : {}), ...(facts.default !== undefined ? { default: facts.default } : {}),
    ...(facts.identity !== undefined ? { identity: facts.identity } : {}), ...(facts.sequence !== undefined ? { sequence: facts.sequence } : {}),
    ...(facts.collation !== undefined ? { collation: facts.collation } : {}),
    // a number, whatever spelling the column's record kept (an oid is a string in Postgres's JSON, and a copy's columns are JSON)
    ...(c.typeOid !== undefined && double === null ? { typeOid: Number(c.typeOid), ...(c.typeArrayOid !== undefined ? { typeArrayOid: Number(c.typeArrayOid) } : {}) } : {}) };
}

/** a span as the stream's line says it: `2.1 s`, `3 min`, `2 h` */
function secondsText(ms: number): string {
  const sec = Math.max(0, ms) / 1000;
  return sec < 90 ? `${sec.toFixed(1)} s` : sec < 5400 ? `${Math.round(sec / 60)} min` : `${Math.round(sec / 3600)} h`;
}
