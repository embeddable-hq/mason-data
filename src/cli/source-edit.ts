/**
 * `mason add` AND `mason remove`, CHECKED AND WRITTEN — ONE GRAMMAR AT EVERY ENTRANCE. The run's command server
 * (`POST /api/pick`, `/api/remove`, src/cli/run-server.ts: the commands with Mason up, and the web page) and the commands
 * themselves with Mason down (src/cli/commands.ts: the file is the list, so `mason init && mason add orders && mason
 * start` is a natural order) call these functions, so a refusal is worded ONCE and both entrances say it alike
 * (tests/cli-commands.test.ts holds the two equal). What differs is only what each does after: the run starts or drops the
 * copy and reads the file again; the command says the copy begins at `mason start`.
 *
 * Each takes the sources file as it is on disk now (`sourceToEdit`), the database's catalog as `readSourceFacts` reads it
 * (`EditCatalog`), and the request; it checks the entry and the file's other entries against the catalog (an edit is never
 * written over a file the next read would refuse), splices the one entry in or out (`withTable` / `withoutTable`: every
 * other byte as it was), writes the file, and answers what it did — or throws a `Refusal`, the sentence a command shows.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { Failure, FailureCode } from "./command.ts";
import type { SourceTable } from "./preflight.ts";
import type { LiveCheck, LiveVerdict } from "./sync-choice.ts";
import { addedTables, catalogTable, chooseColumns, clashReason, copiedColumns, declaredReferences, editProblem, effectiveSync, entryComments, entryFields, entryName, entryProblems, everyColumnLeavesOut, findEntry, noKeyReason, parseSourceText, sourceFailure, sourceFileNames, sourcesDir,
  referenceKey, referenceProblems, referenceValue, unaddableReason, usableUniqueKey, withEntrySync, withFilePublication, withFileSync, withoutTable, withReferences, withTable, type CatalogColumn, type CatalogTable, type EntryFields, type ProjectSource, type SourceFile,
  type Reference, type TableEntry, type WrittenEntry } from "./sources.ts";
import { BIG_TABLE_ROWS, COSTLY_POLL_ROWS, COSTLY_POLL_SECONDS, syncText, type AskedSync, type TableSync } from "../lib/table-sync.ts";
import { projectWriteRefusal } from "./project.ts";
import { DISK_SHORT, diskFit, diskShortWords, syncedEstimate, type DiskFit, type DiskRoom, type DiskUnknown } from "../duck/disk-fit.ts";
import { relationKey } from "../lib/relation-key.ts";
import { namingRefusal, publicationNameProblem } from "./publication-name.ts";

/** A refusal the command shows as it is; `failure` is how the web page says it (the CLI's Failure: why, fix, next), by
 *  default the message alone under the status's code; `extra`, keys its answer carries beside it (a table that likely
 *  won't fit: its numbers, `disk`). */
export class Refusal extends Error {
  readonly status: number;
  readonly failure: Failure;
  readonly extra: Record<string, unknown>;
  constructor(status: number, message: string, failure?: Failure, extra: Record<string, unknown> = {}) {
    super(message); this.status = status; this.failure = failure ?? { message, code: codeOf(status) }; this.extra = extra;
  }
}

/** The FAILURE_CODES code (src/cli/command.ts) of a refusal by its HTTP status. */
const codeOf = (status: number): FailureCode => status === 400 ? "usage" : status === 404 ? "not_found" : status >= 500 ? "failed" : "refused";

/** The sources file to edit: where it is, its text, what it says, and the file read as the run reads it (its URL resolved). */
export interface EditTarget { root: string; file: string; text: string; parsed: SourceFile; read: ProjectSource }

/** An entry as one line a person can write: its name and its keys as a flow map (JSON, which YAML reads). */
const entryLine = (e: TableEntry): string => `${e.name}: ${JSON.stringify(entryFields(e))}`;

/** The refusal of an edit `editProblem` finds wrong: the file named, nothing written, and what to write by hand. */
const uncheckedEdit = (root: string, file: string, what: string, byHand: string): Refusal =>
  new Refusal(409, `${path.relative(root, file) || file} could not be edited safely, so nothing was written: ${what}. Edit it by hand: ${byHand}`);

/**
 * EVERY EDIT IS READ BACK BEFORE IT IS WRITTEN (src/cli/sources.ts `editProblem`): the file as the edit would leave it
 * (`text`) must hold exactly the entries `expected`, its own keys as they were, and every comment it had but those of the
 * lines cut on purpose (`dropped`). Else nothing is written, and the edit is refused with what to write by hand
 * (`byHand`). An edit that cannot be checked never reports success.
 */
function writeChecked(at: EditTarget, text: string, expected: readonly TableEntry[], byHand: string, dropped: readonly string[] = [], top?: { sync?: TableSync; publication?: string }): void {
  const problem = editProblem({ text: at.text, parsed: at.parsed }, text, expected, dropped, top);
  if (problem !== null) throw uncheckedEdit(at.root, at.file, problem, byHand);
  fs.writeFileSync(at.file, text);
}

/**
 * THE RUN LEAVES OUT A SECRET-LOOKING COLUMN THAT ARRIVED (src/cli/dev.ts): `exclude:` written on each entry named, that
 * key's line alone (`withTable`), and the file read back before it is written (`editProblem`), every entry or none. The
 * refusal, or why the file cannot be read, is thrown: the run says it, and leaves the columns out for this run all the same.
 */
export function writeLeftOut(root: string, file: string, name: string, excludes: ReadonlyArray<{ table: string; exclude: string[] }>): void {
  const before = fs.readFileSync(file, "utf8");
  const parsed = parseSourceText(before, name, file);
  if ("problems" in parsed) throw new Error(`it cannot be edited: ${parsed.problems[0]!}`);
  let text = before;
  const expected = parsed.tables.map((e) => ((x) => x === undefined ? e : { ...e, exclude: x.exclude })(excludes.find((x) => x.table === e.table)));
  for (const x of excludes) {
    const e = expected.find((y) => y.table === x.table);
    if (e === undefined) throw new Error(`it names no table ${entryName(x.table)}`);
    const r = withTable(text, e);
    if ("problem" in r) throw new Error(`it cannot be edited: ${r.problem}`);
    text = r.text;
  }
  const problem = editProblem({ text: before, parsed }, text, expected);
  if (problem !== null) {
    throw uncheckedEdit(root, file, problem, expected.filter((e) => excludes.some((x) => x.table === e.table)).map((e) => `write ${entryLine(e)}`).join(", and "));
  }
  fs.writeFileSync(file, text);
}

/** The database an edit is checked against: its catalog (preflight.ts readSourceFacts) and its name; `measured`, with
 *  Mason up, what the run measured of a table (a poll's cost is estimated from it: `pollCost`). Whether a table can be
 *  replicated is its entry's sync and the catalog's (src/cli/sources.ts entryProblems), never the run's. */
export interface EditCatalog { tables: readonly SourceTable[]; database: string; measured?: (table: string) => PollMeasure | null;
  /** the room on the disk the synced data is on, beside `table` (what the first syncs under way OTHER than its own still
   *  need), or why it cannot be read: what an add is held to before it is written (`diskCheck`). Absent: not checked */
  disk?: (table: string) => DiskRoom | { unknown: string } }

/** What a run measured of a table, for an estimate of its poll's cost (src/duck/sync.ts `Sync.measured`): its last
 *  poll's time, and one reader's rate at its copy (rows a second, the copy's rows over its time and readers) */
export interface PollMeasure { lastPollMs: number | null; copyRowsPerSecond: number | null }

/**
 * A SCAN'S RATE WHEN NOTHING OF THE TABLE IS MEASURED, rows a second on one backend: the test server's production
 * replica scanned a 22 M-row table in 12 s at every poll (docs/DESIGN.md "The poll") — an assumption, said as one.
 */
const ASSUMED_SCAN_ROWS_PER_SECOND = 1_800_000;

/**
 * WHAT A POLL OF A BIG TABLE WOULD COST THE DATABASE, estimated before it runs (issue 33: "a poll never takes more than
 * a fifth of the source's time" bounds the share, not the backend's seconds — a 200 M-row table set to poll 5m is
 * still a standing load): seconds a poll, from the best basis there is — its last poll, measured; else its copy's read
 * rate, a reader's (an upper bound: a poll sends only the changed rows); else the catalog's row estimate at an assumed
 * scan rate — and the basis said. Null for a table under `COSTLY_POLL_ROWS`, or set to poll every minute or slower.
 */
export function pollCost(t: Pick<SourceTable, "source" | "rows">, sync: TableSync, m: PollMeasure | null): string | null {
  if (sync.mode !== "poll" || sync.seconds >= COSTLY_POLL_SECONDS || t.rows === null || t.rows < COSTLY_POLL_ROWS) return null;
  return pollEstimate(t, sync, m);
}

/** What a poll of a table costs its database, in numbers (`pollLoad`): the CLI says it in its words (`pollEstimate`),
 *  the web page's Sync choice in the page's (src/web/pages/tables.js). */
export interface PollLoad {
  /** the catalog's row estimate */
  rows: number;
  /** about how long one poll's scan takes */
  scanSeconds: number;
  /** how often it polls at most: the interval, stretched so a poll waits four times its own time */
  everySeconds: number;
  /** how much of the time one backend of the database is busy with it, rounded */
  busyPercent: number;
  /** where `scanSeconds` comes from: its last poll, its first sync's read rate (an upper bound: a poll sends only the
   *  rows that changed), or an assumed scan rate (nothing measured yet) */
  basis: "measured" | "first-sync" | "assumed";
  /** the read rate of the basis, rows a second a reader; null for a measured poll */
  rowsPerSecond: number | null;
}

/**
 * THE ESTIMATE ITSELF, whatever the interval: `pollCost` says it only where `mason add` warns; the web page's Sync choice
 * says it for every poll of a table over BIG_TABLE_ROWS, before it is saved (src/cli/sync-choice.ts). Null for a table
 * whose rows are not known.
 */
export function pollLoad(t: Pick<SourceTable, "rows">, sync: Extract<TableSync, { mode: "poll" }>, m: PollMeasure | null): PollLoad | null {
  if (t.rows === null) return null;
  const [scanSeconds, basis, rowsPerSecond]: [number, PollLoad["basis"], number | null] = m?.lastPollMs != null ? [m.lastPollMs / 1000, "measured", null]
    : m?.copyRowsPerSecond ? [t.rows / m.copyRowsPerSecond, "first-sync", m.copyRowsPerSecond]
    : [t.rows / ASSUMED_SCAN_ROWS_PER_SECOND, "assumed", ASSUMED_SCAN_ROWS_PER_SECOND];
  const everySeconds = Math.max(sync.seconds, 4 * scanSeconds);
  return { rows: t.rows, scanSeconds, everySeconds, busyPercent: Math.round((scanSeconds / everySeconds) * 100), basis, rowsPerSecond };
}

/** `pollLoad` in the CLI's words (`mason add`'s warning). */
export function pollEstimate(t: Pick<SourceTable, "source" | "rows">, sync: Extract<TableSync, { mode: "poll" }>, m: PollMeasure | null): string | null {
  const l = pollLoad(t, sync, m);
  if (l === null) return null;
  const rows = l.rows.toLocaleString("en-US");
  const rate = Math.round(l.rowsPerSecond ?? 0).toLocaleString("en-US");
  const basis = l.basis === "measured" ? "its last poll, measured"
    : l.basis === "first-sync" ? `its first sync's read rate, ${rate} rows a second a reader (a poll sends only the rows that changed, so it is at most that)`
    : `the catalog's ${rows} rows at an assumed ${rate} rows a second of scan (nothing of it measured yet)`;
  const s = (x: number): string => x < 90 ? `${Math.round(x)} s` : x < 5400 ? `${Math.round(x / 60)} min` : `${(x / 3600).toFixed(1)} h`;
  return `${entryName(t.source)} has about ${rows} rows, and each poll scans it whole on your database: about ${s(l.scanSeconds)} a poll, from ${basis}. ` +
    `sync: ${syncText(sync)} is stretched to a poll every ${s(l.everySeconds)} at most (a poll waits four times its own time), one backend of your database ` +
    `busy ${l.busyPercent} % of the time — a longer interval (--sync "poll 1h"), or --sync replication (the change log), costs it less`;
}

/**
 * The project's sources file as it is on disk NOW, its text and what it says — or why it cannot be edited: its files are
 * read-only here (src/cli/project.ts `projectWriteRefusal`, the one authority, asked FIRST: nothing is read or checked
 * against the database for an edit that cannot be written), no folder, not exactly one file, a file with mistakes of its
 * own, a URL that cannot be resolved (`read`, the file read as the run reads it: src/cli/sources.ts readSource). An
 * `EditTarget` is made here alone, so every edit `addEntry` and `removeEntries` write has asked.
 */
export function sourceToEdit(folder: string | null, root: string, read: () => ProjectSource | Failure, env: Readonly<Record<string, string | undefined>> = process.env): EditTarget {
  const readOnly = projectWriteRefusal(root, env);
  if (readOnly !== null) throw new Refusal(409, readOnly.message, readOnly);
  if (!folder) throw new Refusal(409, "choose the project's folder first");
  const names = sourceFileNames(folder);
  if (names.length !== 1) throw new Refusal(409, `${path.relative(root, sourcesDir(folder)) || sourcesDir(folder)}/ has ${names.length ? `${names.length} source files` : "no source file"}: one source per project for now`);
  const file = path.join(sourcesDir(folder), names[0]!);
  const text = fs.readFileSync(file, "utf8");
  const parsed = parseSourceText(text, names[0]!.replace(/\.ya?ml$/, ""), file);
  if ("problems" in parsed) {
    const f = sourceFailure(file, root, parsed.problems);
    throw new Refusal(409, `${f.message}${f.why ? `\n${f.why}` : ""} — fix it first`);
  }
  const r = read();
  if ("message" in r) throw new Refusal(409, `${r.message}${r.why ? `\n${r.why}` : ""} — fix it first`);
  return { root, file, text, parsed, read: r };
}

/** The file's other entries against the database: an edit is never written over a file the run would not take. */
function othersHold(at: EditTarget, db: EditCatalog, without: readonly string[], then: string): void {
  const others = { ...at.parsed, tables: at.parsed.tables.filter((e) => !without.includes(e.table)) };
  // (a reference to an edited table is held to the file as it will be written, by the edit itself)
  const held = addedTables(others, db.tables, db.database, at.root, without);
  if (!Array.isArray(held)) throw new Refusal(409, `${held.message}${held.why ? `\n${held.why}` : ""} — fix it first, then ${then}`);
}

/** What `mason add` did to one table: its entry in the sources file, and what the columns asked for left out. */
export interface PickResult {
  table: string;
  /** the sources file, absolute */
  file: string;
  /** the entry's key (`orders`, `billing.invoices`), and what it copies */
  entry: string; columns: string[] | null; exclude: string[]; key: string[] | null;
  /** the key's columns added to a --columns list (a synced table always has its key) */
  addedKey: string[];
  /** secret-looking columns every-column left out (sources.ts looksSecret) */
  skippedSecrets: string[];
  /** the file named it so already: nothing was written */
  already: boolean;
  /** how it is kept current after its first sync (src/lib/table-sync.ts syncText), and where that is said: its entry's
   *  own `sync:` (written by --sync, or `off` for a big table), the file's top `sync:`, or the default (`off`) */
  sync: { value: string; from: "entry" | "file" | "default" };
  /** the table is over BIG_TABLE_ROWS and the file's default polls: its entry was written `sync: off`, said */
  bigOff: boolean;
  /** the file's default is `replication` and the table cannot be replicated: its entry was written `sync: poll 5m`, and
   *  this is why (no primary key: a `--key` table; REPLICA IDENTITY NOTHING); null otherwise */
  notReplicated: string | null;
  /** a poll every so often of a table this big would cost the database this, estimated (`pollCost`); null otherwise */
  pollCost: string | null;
  /** whether its sync fits on disk (`diskCheck`): the estimate and the room, `fits` false when it was added anyway
   *  (`--yes`, the page's Add anyway); `unknown` when the free disk could not be read; null when nothing is synced whole
   *  (the file named it so already, or only its sync changed), or the room is not checked here */
  disk: DiskFit | DiskUnknown | null;
  /** the references it wrote (`references:`): the foreign keys the database declares out of this table, and into it
   *  from a table the file syncs already, each on the entry of the table that holds it */
  referencesWritten: ReferenceFact[];
  /** the foreign keys it did not write, and why: a table the file does not sync, a column it does not sync; and a
   *  reference this table's entry named before that no longer holds */
  referencesLeftOut: Array<ReferenceFact & { reason: string }>;
}

/** A foreign key as `mason add` says it: the table that holds it, its columns, and the table and columns it references
 *  (schema.table). */
export interface ReferenceFact { table: string; columns: string[]; references: string; targetColumns: string[] }

/**
 * WILL ITS SYNC FIT ON DISK (src/duck/disk-fit.ts, the one decision): the entry's columns estimated from the catalog,
 * against the room the entrance reads (`db.disk`). `resync`: the table is synced already and will be synced again
 * whole. Null when the entrance checks no room.
 */
export function diskCheck(db: EditCatalog, t: SourceTable, entry: Pick<WrittenEntry, "columns" | "exclude">, resync: boolean): DiskFit | DiskUnknown | null {
  if (db.disk === undefined) return null;
  const room = db.disk(t.source);
  if ("unknown" in room) return { table: t.source, unknown: room.unknown };
  return diskFit(t.source, syncedEstimate(t, entry.columns, entry.exclude), room, resync);
}

/** THE REFUSAL OF A TABLE THAT LIKELY WON'T FIT, nothing written: its words (src/duck/disk-fit.ts `diskShortWords`),
 *  code `disk_short`, and its numbers as the answer's `disk`. Each entrance says how to go ahead anyway. */
export function diskRefusal(f: DiskFit): Refusal {
  const w = diskShortWords(f);
  return new Refusal(409, w.message, { message: w.message, code: DISK_SHORT, why: w.why, fix: w.fix }, { disk: f });
}

/**
 * ADD A TABLE (`table`: schema.table): its entry in the sources file, written — after the last one, or in place of the
 * table's own (`withTable`): every other byte of the file as it was. `columns` are the ones asked (`["*"]`: every one);
 * `key` the columns a table with no primary key is copied by. The entry and the file's other entries must hold against
 * the database first: an edit is never written over a file the next read would refuse.
 *
 * ITS SYNC (`o.sync`, --sync): written on the entry as its own `sync:` — or, asked as `default` (`--sync default`, the
 * page's "Same as all tables"; issue 1217), its own `sync:` taken off, so it follows the file's; else an entry's own is kept; else a NEW entry
 * follows the file's default — unless the table is over `BIG_TABLE_ROWS` and that default polls, when the entry is
 * written `sync: off` and said (`bigOff`): a poll scans its table whole — or the default is `replication` and the table
 * cannot be (a `--key` table, REPLICA IDENTITY NOTHING), when it is written `sync: poll 5m` and said why (`notReplicated`;
 * an explicit `--sync replication` of such a table is refused, at its entry). `o.keep`: only the sync is asked of a table
 * already added (`mason add orders --sync "poll 30s"`), so its columns and key stay as they are, and only its `sync:`
 * line is written (`withEntrySync`: its comments too).
 */
export function addEntry(at: EditTarget, db: EditCatalog, table: string, columns: readonly string[] = ["*"], key: readonly string[] | null = null,
  o: { sync?: AskedSync; keep?: boolean; yes?: boolean } = {}): PickResult {
  const t = db.tables.find((x) => x.source === table);
  if (!t) throw new Refusal(404, `${table} is not a table of ${db.database} that this user can read`);
  const p = plannedEntry(at.parsed, db, t, columns, key, o, () => othersHold(at, db, [table], `add ${entryName(table)}`));
  const { entry, was, keep } = p;
  // its entry as it was but for its references, and its references as they were: each edited alone, so an entry that
  // stays keeps its every byte, its comments too (the review of PR 1145)
  const sameShape = was !== undefined && JSON.stringify([was.columns, was.exclude, was.key, was.sync]) === JSON.stringify([entry.columns, entry.exclude, entry.key, entry.sync]);
  const sameRefs = was !== undefined && JSON.stringify(was.references ?? []) === JSON.stringify(entry.references ?? []);
  const same = sameShape && sameRefs && p.others.length === 0;
  // WILL IT FIT ON DISK, before anything is written (issue 1075): a new table, or one whose columns or key change, is
  // synced whole; refused with the numbers unless the person goes ahead anyway (`o.yes`: --yes, the page's Add anyway)
  const whole = !same && !keep && (was === undefined || JSON.stringify([was.columns, was.exclude, was.key]) !== JSON.stringify([entry.columns, entry.exclude, entry.key]));
  const disk = whole ? diskCheck(db, t, entry, was !== undefined) : null;
  if (disk !== null && "fits" in disk && !disk.fits && o.yes !== true) throw diskRefusal(disk);
  if (!same) {
    let r: { text: string } | { problem: string } = sameShape ? { text: at.text } : keep ? withEntrySync(at.text, was!, entry.sync) : withTable(at.text, entry);
    // only its references changed: those lines alone
    if (sameShape && !sameRefs && !("problem" in r)) r = withReferences(r.text, was!, entry.references ?? []);
    // the references a table the file syncs already holds to this one, each on its own entry (its other lines as they were)
    for (const o of p.others) if (!("problem" in r)) r = withReferences(r.text, o.entry, o.references);
    if ("problem" in r) throw new Refusal(409, `${path.relative(at.root, at.file)} cannot be edited: ${r.problem}`);
    const mine: TableEntry = { name: entry.name, table, columns: entry.columns, exclude: entry.exclude, key: entry.key, sync: entry.sync, ...(entry.references?.length ? { references: entry.references } : {}) };
    const others = p.others.map((x) => ({ ...x.entry, references: x.references }));
    const expected = [...at.parsed.tables.filter((e) => e.table !== table).map((e) => others.find((x) => x.table === e.table) ?? e), mine];
    writeChecked(at, r.text, expected, [`write its entry as ${entryLine(mine)}`, ...others.map((x) => `on tables.${x.name}, write references: ${JSON.stringify(entryFields(x).references ?? {})}`)].join(", and "));
  }
  const eff = effectiveSync(at.parsed, entry);
  return { table, file: at.file, entry: entry.name, columns: entry.columns, exclude: entry.exclude, key: entry.key, addedKey: p.addedKey, skippedSecrets: p.skipped, already: same,
    sync: { value: syncText(eff.sync), from: eff.from }, bigOff: p.bigOff, notReplicated: p.notReplicated, pollCost: pollCost(t, eff.sync, db.measured?.(table) ?? null), disk,
    referencesWritten: p.referencesWritten, referencesLeftOut: p.referencesLeftOut };
}

/** The entry `mason add` decides for a table, before anything is written (`plannedEntry`). */
export interface PlannedEntry {
  entry: WrittenEntry & { sync: TableSync | null };
  /** the file's entry for the table before, and whether only its sync is asked (`o.keep`) */
  was: TableEntry | undefined; keep: boolean;
  /** the key's columns added to a --columns list; the secret-looking columns every-column left out (sources.ts chooseColumns) */
  addedKey: string[]; skipped: string[];
  bigOff: boolean; notReplicated: string | null;
  /** the entries the file syncs already that get a reference to this table, each with its references as they will be */
  others: Array<{ entry: TableEntry; references: Reference[] }>;
  referencesWritten: ReferenceFact[]; referencesLeftOut: Array<ReferenceFact & { reason: string }>;
}

/** A foreign key: its columns, and the table (schema.table) and columns it references. */
type Declared = { columns: string[]; target: string; targetColumns: string[] };

/**
 * THE REFERENCES `mason add` WRITES (issue 1143): the foreign keys the database declares out of the table added, and into
 * it from a table the file syncs already, each on the entry of the table that holds it — every one whose table and
 * columns both sides sync. The rest are said with why (`leftOut`). The references the entry named before are kept, unless
 * the entry as it will be no longer syncs what they name. `entry` is the table's entry as it will be, before its
 * references. A reference another entry holds to this table already, which the entry as it will be breaks, refuses the add.
 */
function plannedReferences(file: SourceFile, db: EditCatalog, t: SourceTable, entry: WrittenEntry & { sync: TableSync | null }, was: TableEntry | undefined):
  Pick<PlannedEntry, "others" | "referencesWritten" | "referencesLeftOut"> & { own: Reference[]; after: TableEntry[] } {
  const table = t.source;
  const self: TableEntry = { name: entry.name, table, columns: entry.columns, exclude: entry.exclude, key: entry.key, sync: entry.sync };
  const entries = [...file.tables.filter((e) => e.table !== table), self];
  const tableOf = (x: string): SourceTable | undefined => x === table ? t : db.tables.find((y) => y.source === x);
  const written: ReferenceFact[] = [];
  const leftOut: Array<ReferenceFact & { reason: string }> = [];
  const fact = (holder: string, d: Declared): ReferenceFact => ({ table: holder, columns: d.columns, references: d.target, targetColumns: d.targetColumns });
  const are = (xs: readonly string[]): string => xs.length === 1 ? "is" : "are";
  // why `d` cannot be a reference on `he` (its table `ht`) beside `have`: a reason, "already" when it is one, or null
  const why = (he: TableEntry, ht: SourceTable, d: Declared, have: readonly Reference[], declared: boolean): string | null => {
    if (declared && [...d.columns, ...d.targetColumns].some((c) => c === "" || c.trim() !== c || /[.,()]/.test(c))) {
      return "a name in it holds a dot, a comma or a parenthesis, which a reference cannot be written with";
    }
    const same = have.find((r) => JSON.stringify(r.columns) === JSON.stringify(d.columns));
    if (same !== undefined) {
      return same.table === d.target && JSON.stringify(same.targetColumns) === JSON.stringify(d.targetColumns) ? "already"
        : `${referenceKey(same)} references ${referenceValue(same)} already, as the file says`;
    }
    const te = entries.find((e) => e.table === d.target);
    if (te === undefined) return `${entryName(d.target)} is not in the sources file: mason add ${entryName(d.target)} syncs it and writes this reference`;
    const own = copiedColumns(ht, he).filter((c) => d.columns.includes(c));
    const notOwn = d.columns.filter((c) => !own.includes(c));
    if (notOwn.length) return `${entryName(ht.source)}.${notOwn.join(`, ${entryName(ht.source)}.`)} ${are(notOwn)} not synced`;
    const tt = tableOf(d.target);
    if (tt === undefined) return `${d.target} is not a table of ${db.database} that this user can read`;
    const theirs = copiedColumns(tt, te);
    const notTheirs = d.targetColumns.filter((c) => !theirs.includes(c));
    if (notTheirs.length) return `${entryName(d.target)}.${notTheirs.join(`, ${entryName(d.target)}.`)} ${are(notTheirs)} not synced`;
    return null;
  };
  const ref = (d: Declared): Reference => ({ columns: d.columns, to: entries.find((e) => e.table === d.target)!.name, table: d.target, targetColumns: d.targetColumns });
  // its own: what it named before that still holds, then what the database declares
  const own: Reference[] = [];
  for (const r of was?.references ?? []) {
    const d = { columns: r.columns, target: r.table, targetColumns: r.targetColumns };
    const w = why(self, t, d, own, false);
    if (w === null) own.push(r);
    else if (w !== "already") leftOut.push({ ...fact(table, d), reason: w });
  }
  for (const d of declaredReferences(t)) {
    const w = why(self, t, d, own, true);
    if (w === "already") continue;
    // (said once: the entry named it before, and the database declares it)
    const said = leftOut.some((x) => JSON.stringify([x.columns, x.references, x.targetColumns]) === JSON.stringify([d.columns, d.target, d.targetColumns]));
    if (w !== null) { if (!said) leftOut.push({ ...fact(table, d), reason: w }); continue; }
    own.push(ref(d));
    written.push(fact(table, d));
  }
  // into it, from the tables the file syncs already
  const others: PlannedEntry["others"] = [];
  for (const o of file.tables) {
    const ot = o.table === table ? undefined : db.tables.find((x) => x.source === o.table);
    if (ot === undefined) continue;
    const have = [...(o.references ?? [])];
    let added = false;
    for (const d of declaredReferences(ot).filter((x) => x.target === table)) {
      const w = why(o, ot, d, have, true);
      if (w === "already") continue;
      if (w !== null) { leftOut.push({ ...fact(o.table, d), reason: w }); continue; }
      have.push(ref(d));
      written.push(fact(o.table, d));
      added = true;
    }
    if (added) others.push({ entry: o, references: have });
  }
  const after = entries.map((e) => e === self ? { ...self, ...(own.length ? { references: own } : {}) }
    : ((x) => x === undefined ? e : { ...e, references: x.references })(others.find((x) => x.entry === e)));
  // a reference another entry held to it already, which the entry as it will be breaks (a column it no longer syncs)
  const broken = after.filter((e) => e.table !== table).flatMap((e) => {
    const et = db.tables.find((x) => x.source === e.table);
    return et === undefined ? [] : referenceProblems(et, e, db.tables, after, after.map((x) => x.table).filter((x) => x !== table));
  });
  if (broken.length) throw new Refusal(409, `${table} cannot be added as asked: ${broken.join("; ")}`);
  return { own, after, others, referencesWritten: written, referencesLeftOut: leftOut };
}

/**
 * WHAT `mason add` WRITES FOR A TABLE, DECIDED IN ONE PLACE (issue 794: `mason tables --json` gives the same entry, so a
 * tool that writes the sources file itself writes what `mason add` would): the columns (`chooseColumns`), the key, its
 * sync, and every check of the entry against the database — or the `Refusal` `mason add` says. Nothing is written.
 * `others` checks the file's other entries (`othersHold`), at the point `mason add` always has: after the columns, before
 * the sync is checked.
 */
export function plannedEntry(file: SourceFile, db: EditCatalog, t: SourceTable, columns: readonly string[] = ["*"], key: readonly string[] | null = null,
  o: { sync?: AskedSync; keep?: boolean } = {}, others: () => void = () => {}): PlannedEntry {
  const table = t.source;
  if (key !== null && t.key.length) throw new Refusal(400, `${table} has a primary key (${t.key.join(", ")}), which Mason keys it by: leave --key out`);
  const was = file.tables.find((e) => e.table === table);
  // a table not added that row-level security hides, said in a table's words (`unaddableReason`); an added one's entry
  // in the file's, by entryProblems below
  if (was === undefined && t.rowSecurityHidesFrom !== undefined) throw new Refusal(409, `${table} cannot be added: ${unaddableReason(t, key)}`);
  const keep = o.keep === true && was !== undefined;
  // only its sync asked of a table added with its key: (`mason add <table> --sync …`, the web page's Sync choice): its
  // entry's key stands, checked with the entry below — never "cannot be added" (issue 840)
  if (key === null && !t.key.length && !(keep && was.key !== null)) throw new Refusal(409, `${table} cannot be added: ${noKeyReason(t)}`);
  const chosen = keep ? { columns: was.columns, exclude: was.exclude, addedKey: [], skipped: [] } : chooseColumns(t, columns, key);
  if ("problem" in chosen) throw new Refusal(400, chosen.problem);
  others();
  // NAMES THE SYNCED DATA TAKES FOR ONE (issue 1019; src/lib/relation-key.ts): said in the command's words, before the
  // entry's own check says them in the file's. A table beside one the file syncs whose name differs only in case
  const twin = file.tables.find((e) => e.table !== table && relationKey(e.table) === relationKey(table));
  if (twin !== undefined) {
    throw new Refusal(409, `${table} cannot be added: its name differs from ${twin.table} only in case, and the file syncs ${twin.table} already (tables.${twin.name}). ` +
      `The synced data cannot hold both. mason remove ${twin.name} first to sync ${table} instead`);
  }
  // columns whose names differ only in case, with the --columns that syncs the rest
  const clash = keep ? null : clashReason(t, chosen, key);
  if (clash !== null) throw new Refusal(409, `${table} cannot be added: ${clash}`);
  // its own sync: asked, else the one its entry has, else none (the file's) — but a new big table under a polling default
  const fileSync = effectiveSync(file, undefined).sync;
  const bigOff = o.sync === undefined && was === undefined && fileSync.mode === "poll" && t.rows !== null && t.rows > BIG_TABLE_ROWS;
  // a table logical replication cannot keep, under a file whose default is replication: polled, said (never refused for
  // the default it did not choose; its own --sync replication is refused at its entry, below)
  const unreplicable = unreplicableReason(t, keep ? was.key !== null : key !== null);
  const notReplicated = o.sync === undefined && (was?.sync ?? null) === null && fileSync.mode === "replication" ? unreplicable : null;
  // --sync replication asked of one: refused with the COMMAND to run (the person is at it), its own flags kept — the
  // file's words are for an entry written by hand (src/cli/sources.ts entryProblems)
  // So is --sync default under a file whose sync: is replication (issue 1217): the person asked for the file's sync, and
  // it cannot keep this table. Its own sync: stays as it was, and the refusal says the line that polls it
  const followsReplication = o.sync?.mode === "default" && fileSync.mode === "replication";
  if ((o.sync?.mode === "replication" || followsReplication) && unreplicable !== null) {
    const rest = columns.filter((c) => c !== "*");
    const flags = keep ? "" : `${columns.includes("*") ? (rest.length ? ` --include ${rest.join(",")}` : "") : ` --columns ${rest.join(",")}`}${key !== null ? ` --key ${key.join(",")}` : ""}`;
    throw new Refusal(400, `${table} cannot be kept current by logical replication${followsReplication ? ", the sync the sources file sets for all tables" : ""}: ` +
      `${unreplicable} — mason add ${entryName(table)}${flags} --sync "poll 5m" polls it instead`);
  }
  // --sync default: no sync: of its own, whatever it had, so it follows the file's (issue 1217); else the one asked,
  // else its own, else none — but a new big table under a polling default, or one replication cannot keep under a
  // replicating default
  const sync: TableSync | null = o.sync?.mode === "default" ? null
    : o.sync ?? was?.sync ?? (bigOff ? { mode: "off" } : notReplicated !== null ? { mode: "poll", every: "5m", seconds: 300 } : null);
  const bare = { name: was?.name ?? entryName(table), table, columns: chosen.columns, exclude: chosen.exclude, key: keep ? was.key : key === null ? null : [...key], sync };
  // its references (issue 1143): only its sync asked, they stay as they are; else the foreign keys the database declares
  const refs = keep ? { own: was.references ?? [], after: [...file.tables.filter((e) => e.table !== table), { ...bare, ...(was.references ? { references: was.references } : {}) }],
    others: [], referencesWritten: [], referencesLeftOut: [] } : plannedReferences(file, db, t, bare, was);
  const entry = { ...bare, ...(refs.own.length ? { references: refs.own } : {}) };
  // the entry itself, as the run will read it: a --key that does not tell the rows apart is refused here, not at the copy
  const own = entryProblems(t, entry, db.tables, db.database, effectiveSync(file, entry).sync, refs.after);
  if (own.length) throw new Refusal(400, own.join("; "));
  return { entry, was, keep, addedKey: chosen.addedKey, skipped: chosen.skipped, bigOff, notReplicated,
    others: refs.others, referencesWritten: refs.referencesWritten, referencesLeftOut: refs.referencesLeftOut };
}

/** Why logical replication cannot keep a table, in `mason add`'s words, or null: synced by a `key:` (`keyed`: it has no
 *  primary key), or REPLICA IDENTITY NOTHING. The web page's Sync choice says the same (src/cli/sync-choice.ts). */
export function unreplicableReason(t: Pick<SourceTable, "replicaIdentity">, keyed: boolean): string | null {
  return keyed ? "it has no primary key, so logical replication cannot apply its changes by its key:"
    : t.replicaIdentity === "n" ? "it has REPLICA IDENTITY NOTHING, and a publication carrying it would make your app's own UPDATEs and DELETEs on it fail" : null;
}

/** A table as `mason tables` lists it: the catalog's and the sources file's facts (sources.ts `catalogTable`), each
 *  column's `secret`, and its `entry` in the sources file's keys. */
export interface ListedTable extends Omit<CatalogTable, "columns"> {
  columns: Array<CatalogColumn & {
    /** it looks like a secret (sources.ts looksSecret) and `mason add` leaves it out of the entry (`exclude:`) unless
     *  named (`--include`); false for a key column, which is always synced */
    secret: boolean }>;
  /** its entry as the sources file's `tables:` map holds it, `{ <name>: {} | { columns | exclude, key, sync } }` (sources.ts
   *  `entryFields`): an added table's as the file says it; else what `mason add <table>` writes — with the `--key` its
   *  `reason` names when it has no primary key —; null when `mason add` would refuse it (`reason` says why) */
  entry: Record<string, EntryFields> | null;
}

/**
 * THE DATABASE'S TABLES AS `mason tables` LISTS THEM, from a catalog already read (`readSourceFacts`) and the sources
 * file — no read of its own, so `mason doctor` can list what it read too. A table not added gets the entry `mason add
 * <table>` writes, decided by `plannedEntry` (never a second copy of its rule), and its refusal as its `reason`: a
 * table's own reason (row-level security, no primary key) keeps `unaddableReason`'s words, the run's state's too (the entry then carries the `--key` they name, a unique index over NOT NULL
 * columns, when it has one). The file's other entries are not checked here (`mason add` refuses while one fails).
 */
export function listTables(file: SourceFile, db: EditCatalog): ListedTable[] {
  return db.tables.map((t) => {
    const was = file.tables.find((e) => e.table === t.source);
    const catalog = catalogTable(t, was);
    let entry: WrittenEntry | null = was ?? null, reason = catalog.reason;
    if (was === undefined) {
      const key = t.key.length ? null : usableUniqueKey(t)?.columns ?? null;
      try { entry = plannedEntry(file, db, t, ["*"], key).entry; }
      catch (e) {
        // a refusal is the table's answer, said as mason add says it; anything else is a bug, and goes on up
        if (!(e instanceof Refusal)) throw e;
        entry = null;
        // the table's own reason (`unaddableReason`, the run's state's too: row-level security, no primary key) stands;
        // refused with the --key a no-key reason names, for something else, both said: the --key alone would not do
        reason = reason === null ? e.message : key !== null && t.rowSecurityHidesFrom === undefined ? `${reason}; with it, ${e.message}` : reason;
      }
    }
    // the columns every-column leaves out, by the same rule against the key it is synced by (sources.ts everyColumnLeavesOut)
    const skipped = everyColumnLeavesOut(t, entry?.key ?? null);
    return { ...catalog, reason, columns: catalog.columns.map((c) => ({ ...c, secret: skipped.includes(c.name) })),
      entry: entry === null ? null : { [entry.name]: entryFields(entry) } };
  });
}

/** What `mason remove` did: the tables (schema.table) whose entries it cut, the sources file, absolute, and the
 *  references the entries that stay held to them, taken out with them. */
export interface RemoveResult { removed: string[]; file: string; referencesRemoved: ReferenceFact[] }

/**
 * REMOVE TABLES from the sources file: each one's entry cut (`withoutTable`), every other byte of the file as it was. A
 * name the file does not have is refused with the closest one it has; the entries that stay must hold against the
 * database — else the run's re-read refuses the file, keeps the removed table and goes on copying it while the command
 * said "Removed". A reference an entry that stays holds to a removed table is taken out of it (`withReferences`), and
 * said: the file never names a table it does not sync.
 */
export function removeEntries(at: EditTarget, db: EditCatalog, names: readonly string[]): RemoveResult {
  const entries = names.map((n) => {
    const e = findEntry(at.parsed, n);
    if ("problem" in e) throw new Refusal(e.usage ? 400 : 404, e.problem);
    return e;
  });
  const gone = entries.map((e) => e.table);
  othersHold(at, db, gone, `remove ${names.join(" ")}`);
  const cant = (problem: string): Refusal => new Refusal(409, `${path.relative(at.root, at.file)} cannot be edited: ${problem}`);
  let out = at.text;
  const referencesRemoved: ReferenceFact[] = [];
  for (const o of at.parsed.tables) {
    const cut = (o.references ?? []).filter((r) => gone.includes(r.table));
    if (gone.includes(o.table) || !cut.length) continue;
    const r = withReferences(out, o, (o.references ?? []).filter((x) => !gone.includes(x.table)));
    if ("problem" in r) throw cant(r.problem);
    out = r.text;
    referencesRemoved.push(...cut.map((x) => ({ table: o.table, columns: x.columns, references: x.table, targetColumns: x.targetColumns })));
  }
  // the comments of a removed entry's own lines go with it, on purpose; every other comment must stay
  const dropped: string[] = [];
  for (const e of entries) {
    dropped.push(...entryComments(out, e.table));
    const r = withoutTable(out, e.table);
    if (r === null) continue;
    if ("problem" in r) throw cant(r.problem);
    out = r.text;
  }
  const expected = at.parsed.tables.filter((e) => !gone.includes(e.table)).map((e) => {
    const kept = (e.references ?? []).filter((x) => !gone.includes(x.table));
    const { references: _was, ...rest } = e;
    return kept.length ? { ...rest, references: kept } : rest;
  });
  writeChecked(at, out, expected, `delete the entries of ${entries.map((e) => `tables.${e.name}`).join(", ")}` +
    (referencesRemoved.length ? `, and the references to ${entries.length === 1 ? "it" : "them"} in ${[...new Set(referencesRemoved.map((x) => `tables.${entryName(x.table)}.references`))].join(", ")}` : ""), dropped);
  return { removed: [...new Set(gone)], file: at.file, referencesRemoved };
}

// ------------------------------------------------------------------ the sync for all tables (issue 1218)

/** A table the sync for all tables would change, or a big table it would poll, as the web page lists it before saving. */
export interface SyncForAllTable {
  table: string;
  /** its sync now and after the save, as the file writes it, and where each comes from (`effectiveSync`) */
  now: { value: string; from: "entry" | "file" | "default" };
  after: { value: string; from: "entry" | "file" | "default" };
  /** the catalog's row estimate and size, or null */
  rows: number | null; bytes: number | null;
  /** over BIG_TABLE_ROWS, and the new sync would poll it: it keeps its sync unless it is ticked (`big`) */
  big: boolean;
  /** a big table not ticked, or a table that can't use Live (`cannotLive`): it keeps its sync, written on its own entry;
   *  its `after` is its `now` */
  kept: boolean;
  /** LIVE FOR ALL TABLES (issue 1219): the checks that keep this table from logical replication, each with its reason and
   *  the SQL that fixes it where there is one (a named publication's `ALTER PUBLICATION … ADD TABLE …`); null for a table
   *  that can use it, or that Live does not reach */
  cannotLive: LiveCheck[] | null;
  /** what a poll at the new interval costs the database, for a big table (`pollLoad`), else null */
  cost: PollLoad | null;
  /** WHAT IT READS RIGHT AWAY: a table whose sync changes is read once at once, a scan of the whole table on the database
   *  (src/duck/sync.ts: a changed sync is caught up by one poll) — its rows and how long that scan takes (`pollLoad`'s
   *  `rows`, `scanSeconds` and `basis`); null for a table whose sync does not change, or whose rows are not known */
  firstPoll: PollLoad | null;
}

/** What setting the sync for all tables does (`GET /api/sync-all`, before saving; `POST /api/sync-all`, saved). */
export interface SyncForAll {
  /** the sync asked, as the file writes it, and the file's top `sync:` now (`from: default`: none written, so off) */
  sync: string;
  now: { value: string; from: "file" | "default" };
  /** the tables with a `sync:` of their own (they keep it unless `switchOwn`) */
  own: string[];
  switchOwn: boolean;
  /** every table whose sync changes, and every big table the sync asked would poll (ticked or kept) */
  tables: SyncForAllTable[];
  /** how many tables' sync changes */
  changed: number;
  /** Live for all tables: the database's own checks, its warnings among them (the WAL cap); null for Off or a poll */
  live: LiveCheck[] | null;
  /** the file says so already: nothing is written */
  already: boolean;
  /** the sources file, absolute */
  file: string;
}

/** A poll's whole-table scan, whatever the interval: what reading a table once costs (`firstPoll`). */
const ONE_SCAN: Extract<TableSync, { mode: "poll" }> = { mode: "poll", every: "1d", seconds: 86_400 };

/** What the sync for all tables is asked to be: the sync, whether the tables with their own switch too, the big tables
 *  ticked, and for Live every table's checks (`liveForAll`, src/cli/sync-choice.ts), read before. */
export interface SyncForAllAsk { sync: TableSync; switchOwn: boolean; big: readonly string[]; live?: LiveVerdict }

/**
 * THE SYNC FOR ALL TABLES, PLANNED (issue 1218): the file's top `sync:` set to `o.sync`, and what that does to each table,
 * decided in ONE place for the page's list and the write. A table with a `sync:` of its own keeps it, unless `o.switchOwn`
 * takes it off. A table over BIG_TABLE_ROWS that the new sync would poll keeps the sync it has, written on its own entry,
 * unless `o.big` names it — as `mason add` writes `sync: off` for a big table under a polling file: a poll scans the
 * whole table on the database each time.
 *
 * LIVE (issue 1219): a table the switch would put on logical replication is held to its checks (`o.live`, read in one
 * pass). One that can't use Live keeps the sync it has, written on its own entry, so nothing about it changes silently
 * and nothing starts a scan nobody asked for; its reasons are listed (`cannotLive`). A database check that refuses Live
 * refuses the whole switch, unless no table would switch.
 */
export function planSyncForAll(file: SourceFile, db: Pick<EditCatalog, "tables" | "measured">, o: SyncForAllAsk):
  { plan: Omit<SyncForAll, "already" | "file">; entries: TableEntry[] } {
  const unknown = o.big.filter((t) => !file.tables.some((e) => e.table === t));
  if (unknown.length) throw new Refusal(400, `big names ${unknown.join(", ")}, which the sources file does not sync`);
  const top = effectiveSync(file, undefined);
  const after: SourceFile = { ...file, sync: o.sync };
  const tables: SyncForAllTable[] = [];
  // how many tables the switch would put on logical replication, before their own checks
  let intoLive = 0;
  const entries = file.tables.map((e) => {
    const t = db.tables.find((x) => x.source === e.table);
    const now = effectiveSync(file, e);
    // its own sync: taken off when asked (`switchOwn`), else as it is
    const next = { ...e, sync: e.sync !== null && o.switchOwn ? null : e.sync };
    let then = effectiveSync(after, next);
    const changes = syncText(then.sync) !== syncText(now.sync);
    const big = changes && then.sync.mode === "poll" && t !== undefined && t.rows !== null && t.rows > BIG_TABLE_ROWS;
    // into Live: the checks this table fails, else none (fail closed: a table not checked, or not on the database, can't)
    const cannotLive = changes && then.sync.mode === "replication" ? liveRefused(t, o.live?.tables.get(e.table)) : null;
    if (cannotLive !== null) intoLive++;
    const kept = (big && !o.big.includes(e.table)) || (cannotLive !== null && cannotLive.length > 0);
    // a big table not ticked, or one that can't use Live, keeps the sync it has, on its own entry (nothing written when
    // it is its own already)
    const written = kept ? { ...e, sync: now.sync } : next;
    if (kept) then = effectiveSync(after, written);
    const measured = db.measured?.(e.table) ?? null;
    if (changes || big) {
      tables.push({ table: e.table, now: { value: syncText(now.sync), from: now.from }, after: { value: syncText(then.sync), from: then.from },
        rows: t?.rows ?? null, bytes: t?.bytes ?? null, big, kept, cannotLive: cannotLive?.length ? cannotLive : null,
        cost: big && o.sync.mode === "poll" && t !== undefined ? pollLoad(t, o.sync, measured) : null,
        firstPoll: !kept && t !== undefined ? pollLoad(t, ONE_SCAN, measured) : null });
    }
    return written;
  });
  const live = o.sync.mode === "replication" ? o.live?.database ?? [NOT_CHECKED] : null;
  const refused = (live ?? []).filter((c) => c.state === "refused");
  if (intoLive > 0 && refused.length) throw new Refusal(409, LIVE_REFUSED, { message: LIVE_REFUSED, code: "refused",
    why: refused.map((c) => `${c.name}: ${c.detail}${c.sql ? ` (${c.sql})` : ""}`).join("\n"),
    fix: "fix the database as said, then choose Live again; or choose Off or a poll for all tables, which needs none of this" });
  return { plan: { sync: syncText(o.sync), now: { value: syncText(top.sync), from: top.from === "file" ? "file" : "default" },
    own: file.tables.filter((e) => e.sync !== null).map((e) => e.table), switchOwn: o.switchOwn, tables, changed: tables.filter((x) => !x.kept).length, live }, entries };
}

/** Live for all tables when the database refuses it: no table can be kept current by logical replication. */
const LIVE_REFUSED = "the database can't keep tables current by logical replication, so Live can't be the sync for all tables";
/** A check not read: what Live is then, refused (fail closed). */
const NOT_CHECKED: LiveCheck = { name: "database", state: "refused", detail: "the database's checks for logical replication were not read" };

/** The checks that keep a table from Live (`checks`: its own and the database's for it, `liveForAll`), none when it can
 *  use it. A table the database lacks, or whose checks were not read, can't (fail closed). */
function liveRefused(t: SourceTable | undefined, checks: readonly LiveCheck[] | undefined): LiveCheck[] {
  if (t === undefined) return [{ name: "table", state: "refused", detail: "Mason can't find this table on the database now" }];
  return (checks ?? [NOT_CHECKED]).filter((c) => c.state === "refused");
}

/**
 * THE SYNC FOR ALL TABLES, WRITTEN: the file's top `sync:` (`withFileSync`) and each entry `planSyncForAll` changes — its
 * own `sync:` taken off, or a kept big table's written — each line alone, every other byte as it was, read back before
 * it is written (`writeChecked`). The one writer of the sources file, as `addEntry` is: a project whose files are
 * read-only is refused before (`sourceToEdit`).
 */
export function setSyncForAll(at: EditTarget, db: EditCatalog, o: SyncForAllAsk): SyncForAll {
  othersHold(at, db, [], "set the sync for all tables");
  const { plan, entries } = planSyncForAll(at.parsed, db, o);
  const changedEntries = entries.filter((e, i) => JSON.stringify(e.sync) !== JSON.stringify(at.parsed.tables[i]!.sync));
  const already = at.parsed.sync !== null && syncText(at.parsed.sync) === plan.sync && changedEntries.length === 0;
  if (!already) {
    let r: { text: string } | { problem: string } = withFileSync(at.text, o.sync);
    for (const e of changedEntries) if (!("problem" in r)) r = withEntrySync(r.text, e, e.sync);
    if ("problem" in r) throw new Refusal(409, `${path.relative(at.root, at.file)} cannot be edited: ${r.problem}`);
    writeChecked(at, r.text, entries, [`write sync: ${plan.sync} at the top`, ...changedEntries.map((e) => `write its entry as ${entryLine(e)}`)].join(", and "), [], { sync: o.sync });
  }
  return { ...plan, already, file: at.file };
}

/** What naming a publication wrote: its name, the sources file, and whether the file named it so already. */
export interface PublicationSet { publication: string; file: string; already: boolean }

/**
 * THE PUBLICATION NAMED AT THE TOP OF THE SOURCES FILE (issue 1247: the web page and `mason publication`), through the
 * one writer: `publication: <name>` set, every other byte as it was, read back before it is written. Refused, nothing
 * written: a name the sources file could not read as one (`publicationNameProblem`), and a file whose publication is read
 * from a variable, or that names none while PG_PUBLICATION is set (`namingRefusal`): the variable is changed instead.
 * `publication: null` (Mason's own, on purpose) is replaced, as a literal name is.
 */
export function setPublication(at: EditTarget, name: string, own: string, env: Readonly<Record<string, string | undefined>>): PublicationSet {
  const problem = publicationNameProblem(name, own);
  if (problem !== null) throw new Refusal(400, problem, { message: problem, code: "usage", fix: "name a publication the tables' owner made, or one they are about to make" });
  const refused = namingRefusal(at.parsed, env);
  if (refused !== null) throw new Refusal(409, refused.message, { message: refused.message, code: "refused", fix: refused.fix });
  const was = at.parsed.publication;
  if (was !== null && "literal" in was && was.literal === name) return { publication: name, file: at.file, already: true };
  const r = withFilePublication(at.text, name);
  if ("problem" in r) throw new Refusal(409, `${path.relative(at.root, at.file)} cannot be edited: ${r.problem}`);
  writeChecked(at, r.text, at.parsed.tables, `write publication: ${JSON.stringify(name)} at the top`, [], { publication: name });
  return { publication: name, file: at.file, already: false };
}
