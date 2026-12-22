/**
 * A TABLE'S SYNC, AS THE WEB PAGE OFFERS TO CHOOSE IT (issue 840; `GET /api/tables/<table>/sync`, src/cli/run-server.ts):
 * Same as all tables (the file's top `sync:`, `default`; saved as `sync: "default"`, which takes the entry's own off:
 * issue 1217), or on its own Off, a poll at one of `POLL_PRESETS`, or Live — `sync: replication` — offered only where it can work. The choice is
 * saved by `POST /api/pick` `{ table, picked: true, sync, keep: true }` (`mason add <table> --sync …`), the one writer of
 * the sources file; this module only says what each choice would mean:
 *
 * - each poll's cost on the database, for a table over BIG_TABLE_ROWS, in numbers (`pollLoad`, the estimate `mason add`
 *   prints in its words), which the page says in its own;
 * - the checks logical replication needs, in Mason's words: the table's own (a primary key, not REPLICA IDENTITY
 *   NOTHING: `unreplicableReason`, `mason add`'s refusal) and the database's — `readinessChecks`, the checks `mason
 *   start` holds a replicating sources file to (wal_level, the role, a free slot and WAL sender, a standby on 16+ with
 *   hot_standby_feedback, the WAL cap) — and the table in the publication Mason reads (`namedPublicationVerdict`, the
 *   run's own check of a named one; under Mason's own, whether Mason's database user owns the table: issue 1219). ONE
 *   reader of each: nothing here re-words or re-decides a check.
 *
 * READ-ONLY AND ON DEMAND: settings, the catalog and the statistics views — never a row of a table — over ONE
 * connection, closed when they are read (`sourceLiveVerdict` is given it), for one table or for every added table in
 * the same statements (the Sync for all tables, `/api/sync-all`: issue 1219). Never part of `/api/state`, which the
 * page polls: read when the choice opens, and again at save (`/api/pick` and `/api/sync-all` refuse what fails then).
 */
import type { PgConnection } from "../cdc/pg-wire.ts";
import type { SourceTable } from "./preflight.ts";
import { readServerFacts, readSlotFacts, type ProductionCheck } from "./replication-checks.ts";
import { checkState, readinessChecks, type ProjectReplication } from "./replication-mode.ts";
import { ownReaderFreed, publicationProblems } from "./source-check.ts";
import { pollLoad, unreplicableReason, type PollLoad, type PollMeasure } from "./source-edit.ts";
import { copiedColumns, effectiveSync, entryName, type SourceFile } from "./sources.ts";
import { namedPublicationVerdict, readNamedPublication } from "../duck/publication.ts";
import { BIG_TABLE_ROWS, parseSync, syncText } from "../lib/table-sync.ts";
import { withLocalSettings } from "../lib/local-settings.ts";

/** How long one of the checks' statements may run (`SET LOCAL statement_timeout` in their read-only transaction): they
 *  read settings and the catalog, milliseconds each, and one that hangs would hold every check queued behind it. */
export const LIVE_CHECKS_TIMEOUT_MS = 10_000;

/** The intervals the page offers a poll at: presets only, never a free interval (issue 840). */
export const POLL_PRESETS = ["5m", "15m", "1h", "1d"] as const;

/** One check of Live, as the page shows it: `refused` keeps Live from being chosen, `warn` is said and acknowledged
 *  before saving, `sql` is what the database's owner runs to fix it. */
export interface LiveCheck { name: string; state: "ok" | "warn" | "refused"; detail: string; sql?: string }

/** `GET /api/tables/<table>/sync`'s answer. */
export interface SyncChoice {
  table: string;
  /** its sync now, as the sources file says it (`effectiveSync`), or null for a table not added */
  sync: { value: string; from: "entry" | "file" | "default" } | null;
  /** THE SYNC FOR ALL TABLES (issue 1217): the file's top `sync:`, else `off` (`from: "default"`) — what the table
   *  follows with no `sync:` of its own, which the page offers as "Same as all tables" (saved as `sync: "default"`,
   *  `mason add <table> --sync default`). `cost`: a poll's cost on this table, for a table over BIG_TABLE_ROWS, as
   *  `polls[].cost`; null otherwise */
  default: { value: string; from: "file" | "default"; cost: PollLoad | null };
  /** the catalog's row estimate, or null */
  rows: number | null;
  /** each poll offered: its sync as the file writes it, its interval, and what it costs the database (`PollLoad`) — for
   *  a table over BIG_TABLE_ROWS (`bigRows`), null otherwise */
  polls: Array<{ sync: string; seconds: number; cost: PollLoad | null }>;
  /** the table is over BIG_TABLE_ROWS: a poll scans it whole, and the page asks before saving one */
  bigRows: boolean;
  /** Live: whether it may be chosen (no check refused), and every check. `name`: where a publication is what refuses it
   *  (issue 1247), whether the page may name one, or why not and what to change (src/cli/run-server.ts `nameOffer`) */
  live: { allowed: boolean; checks: LiveCheck[]; name?: { allowed: true } | { allowed: false; message: string; fix: string } };
}

const asLive = (c: ProductionCheck): LiveCheck => ({ name: c.name, state: checkState(c), detail: c.detail, ...(c.sql !== undefined ? { sql: c.sql } : {}) });

/** The table's own checks (pure, the catalog's): what `mason add --sync replication` refuses it by. */
export function tableLiveChecks(t: Pick<SourceTable, "key" | "replicaIdentity">): LiveCheck[] {
  const way = "poll it instead, or keep its sync off";
  const keyless = unreplicableReason(t, true)!;
  const nothing = t.replicaIdentity === "n" ? unreplicableReason(t, false) : null;
  return [
    t.key.length ? { name: "primary key", state: "ok", detail: t.key.join(", ") } : { name: "primary key", state: "refused", detail: `${keyless.replace(/:$/, "")} — ${way}` },
    nothing === null ? { name: "replica identity", state: "ok", detail: REPLICA_IDENTITY[t.replicaIdentity ?? "d"] ?? "DEFAULT (its primary key)" }
      : { name: "replica identity", state: "refused", detail: `${nothing} — ${way}` },
  ];
}
const REPLICA_IDENTITY: Record<string, string> = { d: "DEFAULT (its primary key)", f: "FULL", i: "an index", n: "NOTHING" };

/** One table whose logical replication is checked, and the columns its entry syncs — at a save, the entry the edit WILL
 *  write — which a named publication must carry, and no more. */
export interface LiveAsk { table: SourceTable; columns: readonly string[] }

/**
 * THE DATABASE'S CHECKS OF LOGICAL REPLICATION FOR SOME TABLES, read in ONE pass over one connection (issue 1219: the
 * Sync for all tables checks every added table at once). `database` is the database's own: `readinessChecks` (wal_level,
 * the role, a free slot and WAL sender, a standby, the WAL cap) and a named publication that cannot be read at all.
 * `tables`, keyed `schema.table`, is each table's against the publication Mason reads: a named one's gaps, or whether
 * Mason's database user owns it, which Mason's own publication needs. A table's own checks (its key, its replica
 * identity) are the catalog's: `tableLiveChecks`.
 */
export interface LiveVerdict { database: LiveCheck[]; tables: Map<string, LiveCheck[]> }

/** `streaming`: this run reads the slot now, so its reader and its WAL sender are this run's own, never "another reader"
 *  (`ownReaderFreed`). `shown`: the sources file as messages name it. */
interface LiveOptions { repl: ProjectReplication; streaming: boolean; shown: string }

/** What the page says of a table Mason's database user doesn't own, under Mason's own publication (issue 1219): Postgres
 *  lets only a table's owner add it to a publication. */
export const NOT_OWNER_WORDS = "Mason's database user doesn't own this table, so Mason can't add it to its own publication. " +
  "Create a publication as the table's owner, then name it at the top of the sources file.";

/**
 * THE CHECKS AS THE RUN READS THEM: `sourceLiveVerdict` with each statement held to `LIVE_CHECKS_TIMEOUT_MS`, the limit
 * LOCAL to one read-only transaction around them (`withLocalSettings`), never a session SET. A session SET stayed on a
 * pooler's server connection in transaction mode, and the application's next clients ran under it (issue 930). The
 * caller closes the connection after.
 */
export function boundedLiveChecks(pg: PgConnection, asked: readonly LiveAsk[], o: LiveOptions, log: (m: string) => void): Promise<LiveVerdict> {
  return withLocalSettings({ query: (sql) => pg.query(sql), settings: [["statement_timeout", LIVE_CHECKS_TIMEOUT_MS]],
    work: () => sourceLiveVerdict(pg, asked, o), answers: () => !pg.closed, log });
}

/**
 * THE DATABASE'S CHECKS FOR THESE TABLES, over the connection given, read-only: settings, the catalog and the statistics
 * views, never a row of a table. Every table is asked in the same statements: the settings once, the slot once, then one
 * read of the named publication, or one of who owns the tables under Mason's own.
 */
export async function sourceLiveVerdict(pg: PgConnection, asked: readonly LiveAsk[], o: LiveOptions): Promise<LiveVerdict> {
  const read = { server: await readServerFacts(pg), slot: await readSlotFacts(pg, o.repl.slot) };
  const facts = o.streaming ? ownReaderFreed(read.server, read.slot) : read;
  const database = readinessChecks(facts.server, o.repl.slot, facts.slot, o.repl).map(asLive);
  const tables = new Map<string, LiveCheck[]>();
  if (facts.server.standby && o.repl.owned) return { database, tables };   // its publication's refusal is above
  if (o.repl.owned) {
    const owned = await readOwned(pg, asked.map((a) => a.table));
    for (const { table: t } of asked) {
      const own = t.oid === undefined ? undefined : owned.get(t.oid);
      tables.set(t.source, [own === true ? { name: "publication", state: "ok", detail: `${o.repl.publication}, Mason's own: Mason adds ${entryName(t.source)} to it` }
        : own === false ? { name: "publication", state: "refused", detail: NOT_OWNER_WORDS }
        // fail closed: a table it could not find by its oid (made again since the catalog was read)
        : { name: "publication", state: "refused", detail: "Mason could not tell whether its database user owns this table, which Mason's own publication needs. Read the tables again and retry." }]);
    }
    return { database, tables };
  }
  const copied = asked.map(({ table: t, columns }) => { const keep = new Set(columns); return { source: t.source, columns: t.columns.filter((c) => keep.has(c.name)) }; });
  const verdict = namedPublicationVerdict(await readNamedPublication(pg, o.repl.publication, copied), copied);
  const said = (gaps: ReturnType<typeof publicationProblems>): LiveCheck[] => gaps.map((p) =>
    ({ name: "publication", state: "refused", detail: p.sql === null ? `${p.message} — ${p.fix}` : p.message, ...(p.sql !== null ? { sql: p.sql } : {}) }));
  // the publication cannot be read through at all (it does not exist, or does not publish every change): every table's
  if (verdict.refused !== null) {
    database.push(...said(publicationProblems(verdict, o.repl.publication, o.shown)));
    return { database, tables };
  }
  for (const { table: t } of asked) {
    const gap = verdict.tables.get(t.source);
    tables.set(t.source, gap === undefined ? [{ name: "publication", state: "ok", detail: `${o.repl.publication} carries ${entryName(t.source)}` }]
      : said(publicationProblems({ ...verdict, tables: new Map([[t.source, gap]]) }, o.repl.publication, o.shown)));
  }
  return { database, tables };
}

/**
 * WHETHER MASON'S DATABASE USER OWNS EACH TABLE, by its oid, in one statement of the catalog (issue 1219). Postgres adds
 * a table to a publication only for its owner (`CREATE PUBLICATION … FOR TABLE`, `ALTER PUBLICATION … SET TABLE`): a
 * member of the owning role, or a superuser. `pg_has_role(owner, 'USAGE')` answers exactly that. A table it does not
 * find is not in the answer: could not tell.
 */
async function readOwned(pg: PgConnection, tables: readonly SourceTable[]): Promise<Map<number, boolean>> {
  const oids = [...new Set(tables.map((t) => t.oid).filter((x): x is number => x !== undefined && Number.isSafeInteger(x) && x > 0))];
  if (!oids.length) return new Map();
  const text = (await pg.query(`SELECT coalesce(json_agg(json_build_array(c.oid, pg_has_role(c.relowner, 'USAGE'))), '[]')::text FROM pg_class c WHERE c.oid IN (${oids.join(", ")})`)).rows[0]?.[0];
  if (typeof text !== "string") throw new Error("the read of the tables' owners answered no value");
  return new Map((JSON.parse(text) as Array<[number, boolean]>).map(([oid, own]) => [Number(oid), own === true]));
}

/** One table's checks of the database, in a verdict's order: the database's, then its own against the publication. */
export const liveOf = (v: LiveVerdict, source: string): LiveCheck[] => [...v.database, ...(v.tables.get(source) ?? [])];

/** THE DATABASE'S CHECKS FOR ONE TABLE (`sourceLiveVerdict` asked of it alone): what the Sync choice shows, and what
 *  `/api/pick` reads again at a save. */
export async function sourceLiveChecks(pg: PgConnection, t: SourceTable, o: LiveOptions & { columns: readonly string[] }): Promise<LiveCheck[]> {
  return liveOf(await sourceLiveVerdict(pg, [{ table: t, columns: o.columns }], o), t.source);
}

/**
 * EVERY TABLE'S CHECKS FOR THE SYNC FOR ALL TABLES (issue 1219), as `planSyncForAll` reads them: the database's, and each
 * table's whole, its own (`tableLiveChecks`) then the database's for it. A table the catalog lacks is not in it.
 */
export function liveForAll(v: LiveVerdict, tables: readonly SourceTable[]): LiveVerdict {
  return { database: v.database, tables: new Map(tables.map((t) => [t.source, [...tableLiveChecks(t), ...(v.tables.get(t.source) ?? [])]])) };
}

/** The columns a table's entry in the file syncs (`copiedColumns`), every column for a table the file does not name:
 *  what the Sync choice checks a named publication against. A save checks the entry it will write instead. */
export function liveColumns(t: SourceTable, file: Pick<SourceFile, "tables"> | null): string[] {
  const entry = file?.tables.find((e) => e.table === t.source);
  return entry ? copiedColumns(t, entry) : t.columns.map((c) => c.name);
}

/** What the page offers for one table: its sync now, each poll's cost, and Live's checks (`database`: the database's,
 *  read by the caller — `sourceLiveChecks` — or why they could not be). */
export function syncChoice(t: SourceTable, file: SourceFile | null, measured: PollMeasure | null, database: readonly LiveCheck[]): SyncChoice {
  const entry = file?.tables.find((e) => e.table === t.source);
  const now = entry === undefined || file === null ? null : effectiveSync(file, entry);
  const bigRows = t.rows !== null && t.rows > BIG_TABLE_ROWS;
  const polls = POLL_PRESETS.map((every) => {
    const s = parseSync(`poll ${every}`);
    if ("problem" in s || s.mode !== "poll") throw new Error(`POLL_PRESETS holds ${every}, which is no poll: ${"problem" in s ? s.problem : s.mode}`);
    return { sync: syncText(s), seconds: s.seconds, cost: bigRows ? pollLoad(t, s, measured) : null };
  });
  const checks = [...tableLiveChecks(t), ...database];
  // the file's for all tables, as the table would follow it with no sync: of its own
  const all = effectiveSync(file ?? { sync: null }, undefined);
  const allCost = bigRows && all.sync.mode === "poll" ? pollLoad(t, all.sync, measured) : null;
  return { table: t.source, sync: now === null ? null : { value: syncText(now.sync), from: now.from },
    default: { value: syncText(all.sync), from: all.from === "file" ? "file" : "default", cost: allCost }, rows: t.rows, polls, bigRows,
    live: { allowed: checks.every((c) => c.state !== "refused"), checks } };
}
