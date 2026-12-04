/**
 * A TABLE RENAMED ON THE DATABASE WHILE ITS FIRST SYNC RUNS (issue 1199), against a real Postgres, at the sync's own level,
 * polled and streamed. The first sync's next chunk read a name that was no table: it failed with the engine's "does not
 * exist" and backed off as a failure, at least 5 minutes, so a table renamed back waited that long, said as failed. Now
 * the failure finds its name is no table, so the run reads the table's catalog and the sources file again, and holds its
 * entry (issue 1074) with the words of the hold. The held table is looked at again on the database at its poll's interval
 * (a replicated one every minute), and once it is back its first sync goes on from where it was, with every change made
 * meanwhile in it.
 *
 * The run's own reads of the sources file (src/cli/dev.ts `added`, at `onColumnsChanged` and `onHeldLook`) are played by
 * the test with the run's own `rereadSources`. The copy is held by the test (`heldCopy`), so the rename lands between two
 * of its chunks by construction, never by its size. With the table cut to 50 rows, it lands in the first sync's catch-up
 * poll instead, and the test still passes.
 *
 * A TABLE CHANGED UNDER A READ IS THE CHANGE'S, NEVER A FAILURE (issues 1216, 1241). A poll whose read met its table
 * renamed after the poll checked its name failed with "does not exist", said as `poll_failed`. And a catch-up that took
 * a table before its name was swapped with another's, and read again, failed against the table as the run had read it
 * again, and was backed off for 5 minutes, so the table served stale data for that time. The rename lands inside the
 * poll's read by a lock the test holds, never by timing. The catch-up's stale table is the one it took, handed to it
 * after the run has read the swap again: the window a real catch-up waits in (a writer's turn, a read of the source's
 * locks) cannot be held from outside.
 *
 * What it needs: IT_POSTGRES_URL (`wal_level = logical` for the streamed test), psql on PATH, and DuckDB's postgres
 * extension. It writes only inside databases it creates, `it_trename_<random>_*`, and drops them and its slots at the end.
 */
import { test, after } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { DuckStore } from "../../src/duck/store.ts";
import { Sync, type AddedTable } from "../../src/duck/sync.ts";
import type { SyncEventInput } from "../../src/duck/events.ts";
import { connectSource, parseSource, readTables, type Source, type SourceTable } from "../../src/cli/preflight.ts";
import { rereadSources, type ProjectSource, type RunSources, type SourceFile } from "../../src/cli/sources.ts";
import { heldCopy } from "./held-copy.ts";

const adminUrl = process.env.IT_POSTGRES_URL;
const skip = adminUrl ? false : "IT_POSTGRES_URL is not set";
const logical = adminUrl ? psql(adminUrl, "SHOW wal_level") === "logical" : false;
const tag = `it_trename_${process.pid}_${Math.floor(Math.random() * 1e6)}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "it-trename-"));
after(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  if (!adminUrl) return;
  // a database with a slot on it cannot be dropped: the slots first (each test's sync is stopped by then)
  if (logical) psql(adminUrl, `SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name LIKE '${tag}%' AND NOT active`);
  for (const db of psql(adminUrl, `SELECT datname FROM pg_database WHERE datname LIKE '${tag}%'`).split("\n").filter(Boolean)) psql(adminUrl, `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
});

function psql(url: string, sql: string): string {
  const r = spawnSync("psql", ["-X", "-q", "-A", "-t", "-F", "\t", "-v", "ON_ERROR_STOP=1", url, "-c", sql], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`psql: ${r.stderr.trim()}\n  in: ${sql}`);
  return r.stdout.trim();
}
/** psql without blocking this process: the RENAME waits for the lock the held chunk's read holds until it commits */
function psqlLater(url: string, sql: string): Promise<void> {
  const child = spawn("psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1", url, "-c", sql], { stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  child.stderr.setEncoding("utf8").on("data", (d: string) => { err += d; });
  return new Promise((resolve, reject) => child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`psql: ${err.trim()}\n  in: ${sql}`))));
}
/** until the database says a statement of `url`'s database waits on a lock */
async function waitingOnLock(url: string): Promise<void> {
  const db = new URL(url).pathname.slice(1);
  for (const end = Date.now() + 30_000; Date.now() < end;) {
    if (psql(adminUrl!, `SELECT count(*) FROM pg_stat_activity WHERE datname = '${db}' AND wait_event_type = 'Lock'`) !== "0") return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("the RENAME never waited on the held chunk's lock");
}
async function until(what: string, ok: () => Promise<boolean> | boolean, logged: string[], ms = 120_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > deadline) throw new Error(`waited ${ms / 1000} s for ${what}:\n${logged.slice(-30).join("\n")}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

/**
 * THE RUN'S OWN READ OF THE SOURCES FILE, played by the test (src/cli/dev.ts `added`): the catalog by the run's own reader,
 * the file read against it by the run's own `rereadSources`, so an entry the catalog refuses is held as the run took it
 * before (issue 1074), and the tables set with it. One entry of every column a table, at the given sync.
 */
function runOf(source: Source, url: string, names: readonly string[], sync: SourceFile["sync"]) {
  const file: ProjectSource = { name: "app", file: path.join(dir, "app.yml"), kind: "postgres", url: { env: "DATABASE_URL" }, database: null, sync, publication: null,
    tables: names.map((n) => ({ name: n, table: `public.${n}`, columns: null, exclude: [], key: null, sync: null })), resolved: url, from: "the test", publicationName: null };
  let sources: RunSources = { file, tables: [], problem: null };
  return async (s: Sync): Promise<void> => {
    const c = await connectSource(source);
    if ("failure" in c) throw new Error(c.failure.message);
    let catalog: SourceTable[];
    try { catalog = await readTables(c.pg); } finally { c.pg.close(); }
    const r = rereadSources(sources, file, url, catalog, source.database, dir);
    if (r.problem !== null) throw new Error(r.problem);
    sources = r;
    await s.setTables(r.tables, { held: new Map((r.refused ?? []).filter((x) => x.held).map((x) => [x.table, x.text])) });
  };
}

async function renamedDuringFirstSync(mode: "poll" | "replication"): Promise<void> {
  const db = `${tag}_${mode}`;
  const url = (() => { const u = new URL(adminUrl!); u.pathname = `/${db}`; return u.toString(); })();
  psql(adminUrl!, `CREATE DATABASE ${db}`);
  psql(url, "CREATE TABLE first (id int PRIMARY KEY, v text); INSERT INTO first SELECT g, 'v' || g FROM generate_series(1, 200000) g; ANALYZE first");
  const parsed = parseSource(url);
  if ("problem" in parsed) throw new Error(parsed.problem);
  const source = parsed.source;
  const syncOf: SourceFile["sync"] = mode === "poll" ? { mode: "poll", every: "1s", seconds: 1 } : { mode: "replication" };
  const logged: string[] = [];
  const store = await DuckStore.open(path.join(dir, `${mode}.db`), (l) => logged.push(l));
  const held = heldCopy("public.first");
  let sync: Sync | null = null;
  // the run's read of the file, at a table's columns changed and at a held table's look (src/cli/dev.ts)
  const read = runOf(source, url, ["first"], syncOf);
  const onColumnsChanged = (): Promise<void> => read(sync!);
  const onHeldLook = async (): Promise<boolean> => { await read(sync!); return true; };
  sync = new Sync(store, source, source.database, (l) => { logged.push(l); if (process.env.IT_DEBUG) console.error(`${new Date().toISOString()} ${l.slice(0, 300)}`); }, 3_600_000, mode,
    mode === "replication" ? { slot: db, publication: db, owned: true } : null, { copyChunkRows: 2_000, copyParallel: 1, onChunk: held.onChunk, onColumnsChanged, onHeldLook });
  // a connection of the test's own: a read on the writer's would land inside whatever transaction a writer's turn has open there (a swap's), and fail it
  const reader = await store.instance.connect();
  const line = (): string => sync!.state().find((s) => s.source === "public.first")?.error ?? "";
  const served = async (): Promise<string> => {
    try { return JSON.stringify((await reader.runAndReadAll("SELECT count(*), sum(id), max(v) FILTER (WHERE id > 200000) FROM public.first")).getRowsJS()[0]!.map(String)); }
    catch (e) { if (e instanceof Error) return e.message; throw e; }
  };
  const sourceNow = (): string => JSON.stringify(psql(url, "SELECT count(*), sum(id), max(v) FILTER (WHERE id > 200000) FROM first").split("\t"));
  try {
    await sync.open();
    await read(sync);
    sync.start();
    await until("the first sync held in its chunks", held.held, logged);
    // renamed between two chunks, and written to while away
    const renamed = psqlLater(url, "ALTER TABLE first RENAME TO first_away; INSERT INTO first_away VALUES (200001, 'while away'); UPDATE first_away SET v = 'updated away' WHERE id = 7; DELETE FROM first_away WHERE id = 9");
    await waitingOnLock(url);
    held.release();
    await renamed;
    await until("the table held, said on its line", () => /^public\.first is not synced: app\.yml: tables\.first: \S+ has no table public\.first this user can read — did you mean `first_away`\? Mason holds the table /.test(line()), logged);
    assert.ok(logged.some((l) => l === "public.first: it was renamed on the database, and is public.first_away now: its catalog is read again, and the sources file names it as public.first, so it is held, its synced data served as it was, until it is public.first again"), logged.join("\n"));
    assert.ok(logged.filter((l) => l.startsWith("sync of public.first failed")).length <= 1, `its first sync failed at most once, at the chunk that met the rename:\n${logged.join("\n")}`);
    // back under its name: the first sync goes on, and holds every change made while it was away
    psql(url, "ALTER TABLE first_away RENAME TO first; INSERT INTO first VALUES (200002, 'after it was back')");
    // (its first sync is done once a query can read it: `copied` only then)
    await until("synced, every change in it", async () => await served() === sourceNow() && line() === "" && sync!.state().find((s) => s.source === "public.first")?.phase === "copied", logged);
    assert.equal(String((await reader.runAndReadAll("SELECT v FROM public.first WHERE id = 7")).getRowsJS()[0]?.[0]), "updated away");
    assert.equal((await reader.runAndReadAll("SELECT count(*) FROM public.first WHERE id = 9")).getRowsJS()[0]?.[0], 0n);
  } finally { held.release(); reader.closeSync(); await sync.stop(); await store.close(); }
}

test("a table renamed while its first sync is polled: held by its entry while it is away, never backed off, and synced with every change once it is back", { skip, timeout: 600_000 }, () => renamedDuringFirstSync("poll"));
test("a table renamed while its first sync is streamed: held by its entry while it is away, never backed off, and synced with every change once it is back", { skip: skip || (!logical && "IT_POSTGRES_URL's server has no wal_level = logical"), timeout: 600_000 }, () => renamedDuringFirstSync("replication"));

/** the Sync's own parts a test drives where no outside step reaches the window (issue 1241: a catch-up holding a table
 *  taken before the run read its catalog again) */
interface SyncParts {
  tables: Map<string, AddedTable>;
  behind: Map<string, { why: string }>;
  retries: Map<string, { failures: number; at: number }>;
  reshapedTo: Map<string, string>;
  queued: Map<string, unknown>;
  rebuilding: Promise<void> | null;
  running: Promise<void> | null;
  onWriter<T>(f: () => Promise<T>): Promise<T>;
  attach(): Promise<void>;
  detach(): Promise<void>;
  catchUp(t: AddedTable): Promise<"copy again" | null>;
  pollScheduled(kept: readonly AddedTable[]): Promise<boolean>;
}

/** a database of its own, its tables made, and a Sync of the given tables at `poll <seconds>s`, its events and lines kept */
async function syncOver(name: string, sql: string, names: readonly string[], seconds: number) {
  const db = `${tag}_${name}`;
  const url = (() => { const u = new URL(adminUrl!); u.pathname = `/${db}`; return u.toString(); })();
  psql(adminUrl!, `CREATE DATABASE ${db}`);
  psql(url, sql);
  const parsed = parseSource(url);
  if ("problem" in parsed) throw new Error(parsed.problem);
  const source = parsed.source;
  const logged: string[] = [];
  const events: SyncEventInput[] = [];
  const store = await DuckStore.open(path.join(dir, `${name}.db`), (l) => logged.push(l));
  let sync: Sync | null = null;
  const read = runOf(source, url, names, { mode: "poll", every: `${seconds}s`, seconds });
  sync = new Sync(store, source, source.database, (l) => { logged.push(l); if (process.env.IT_DEBUG) console.error(`${new Date().toISOString()} ${l.slice(0, 300)}`); }, seconds * 1000, "poll", null,
    { onColumnsChanged: () => read(sync!), onHeldLook: async () => { await read(sync!); return true; }, onEvent: (e) => { events.push(e); } });
  const reader = await store.instance.connect();
  const served = async (t: string): Promise<string> => {
    try { return JSON.stringify((await reader.runAndReadAll(`SELECT count(*), sum(id), string_agg(v, ',' ORDER BY id) FROM public.${t}`)).getRowsJS()[0]!.map(String)); }
    catch (e) { if (e instanceof Error) return e.message; throw e; }
  };
  const sourceNow = (t: string): string => JSON.stringify(psql(url, `SELECT count(*), sum(id), string_agg(v, ',' ORDER BY id) FROM ${t}`).split("\t"));
  const line = (t: string): string => sync!.state().find((s) => s.source === `public.${t}`)?.error ?? "";
  const close = async (): Promise<void> => { reader.closeSync(); await sync!.stop(); await store.close(); };
  return { url, sync, read, logged, events, served, sourceNow, line, close };
}

test("a poll whose read meets its table renamed after its name was checked is held, never a failed poll (issue 1216)", { skip, timeout: 600_000 }, async () => {
  const r = await syncOver("underpoll", "CREATE TABLE ev (id int PRIMARY KEY, v text); INSERT INTO ev SELECT g, 'ev' || g FROM generate_series(1, 5) g", ["ev"], 1);
  // the rename, made and not committed: the poll checks the name (the catalog's committed rows) and its read then waits
  // on the rename's lock, which ends in the rename's commit
  const renaming = spawn("psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1", r.url], { stdio: ["pipe", "ignore", "pipe"] });
  let err = "";
  renaming.stderr.setEncoding("utf8").on("data", (d: string) => { err += d; });
  const renamed = new Promise<void>((resolve, reject) => renaming.on("close", (code) => code === 0 ? resolve() : reject(new Error(`psql: ${err.trim()}`))));
  try {
    await r.sync.open();
    await r.read(r.sync);
    r.sync.start();
    await until("ev synced and polled", async () => r.line("ev") === "" && await r.served("ev") === r.sourceNow("ev") && r.events.some((e) => e.kind === "polled" && e.table === "public.ev"), r.logged);
    renaming.stdin.write("BEGIN; ALTER TABLE ev RENAME TO ev_away; INSERT INTO ev_away VALUES (100, 'while away');\n");
    await waitingOnLock(r.url);
    renaming.stdin.end("COMMIT;\n");
    await renamed;
    await until("ev held, said on its line", () => /^public\.ev is not synced: app\.yml: tables\.ev: \S+ has no table public\.ev this user can read/.test(r.line("ev")), r.logged);
    assert.deepEqual(r.events.filter((e) => e.kind === "poll_failed"), [], `the poll that met the rename is no failed poll:\n${r.logged.join("\n")}`);
    assert.ok(r.logged.some((l) => /^public\.ev: its poll stopped: its table changed on the database under its read, .*does not exist/s.test(l)), `the poll that met the rename says why in the log:\n${r.logged.join("\n")}`);
    // back under its name: caught up, the change made while away in it
    psql(r.url, "ALTER TABLE ev_away RENAME TO ev");
    await until("ev caught up once back", async () => r.line("ev") === "" && await r.served("ev") === r.sourceNow("ev"), r.logged);
  } finally {
    if (renaming.exitCode === null) renaming.kill();
    await r.close();
  }
});

test("a catch-up that took a table before its name was swapped with another's and read again is planned again, never failed or backed off (issue 1241)", { skip, timeout: 600_000 }, async () => {
  const r = await syncOver("swapped", "CREATE TABLE sa (id int PRIMARY KEY, v text); INSERT INTO sa SELECT g, 'sa' || g FROM generate_series(1, 3) g; " +
    "CREATE TABLE sb (id int PRIMARY KEY, v text); INSERT INTO sb SELECT g, 'sb' || g FROM generate_series(1, 4) g", ["sa", "sb"], 3600);
  const parts = r.sync as unknown as SyncParts;
  // nothing of the run's own in flight: a pass, or a rebuild on the connection the catch-up reads on
  const settled = (): boolean => parts.running === null && parts.rebuilding === null && parts.queued.size === 0;
  try {
    await r.sync.open();
    await r.read(r.sync);
    r.sync.start();
    await until("sa and sb synced", async () => r.line("sa") === "" && r.line("sb") === "" && await r.served("sa") === r.sourceNow("sa") && await r.served("sb") === r.sourceNow("sb") && settled(), r.logged);
    // the table a catch-up takes, as the run has it before the swap
    const taken = parts.tables.get("public.sb")!;
    psql(r.url, "BEGIN; ALTER TABLE sa RENAME TO s_tmp; ALTER TABLE sb RENAME TO sa; ALTER TABLE s_tmp RENAME TO sb; COMMIT; INSERT INTO sb VALUES (50, 'sb after the swap')");
    // the run finds sb is another table now, and reads it again (a sync by hand checks it first), then syncs it whole
    await assert.rejects(r.sync.pollNow(["public.sb"]), /public\.sb is being read again whole/);
    assert.notEqual(parts.tables.get("public.sb")!.oid, taken.oid, "the run took the other table as public.sb");
    await until("sa and sb synced again whole, as the tables of their names", async () => r.line("sa") === "" && r.line("sb") === "" && await r.served("sa") === r.sourceNow("sa") && await r.served("sb") === r.sourceNow("sb") && settled(), r.logged);
    // a catch-up and a scheduled poll that took the table before the swap, as one that waited out the read again: the
    // shape now read again already (the whole sync's own poll since forgot it), and the run's table that shape's
    // (issue 1241's state). Planned again from the table as it is now
    parts.reshapedTo.set("public.sb", parts.tables.get("public.sb")!.shape!);
    parts.behind.set("public.sb", { why: "the test's" });
    await parts.onWriter(() => parts.attach());
    try {
      assert.equal(await parts.catchUp(taken), null);
      assert.equal(await parts.pollScheduled([taken]), true);
    } finally { await parts.onWriter(() => parts.detach()); }
    parts.behind.delete("public.sb");
    assert.deepEqual(r.events.filter((e) => e.table === "public.sb" && /_failed$/.test(e.kind)), [], `no failure of public.sb:\n${r.logged.join("\n")}`);
    assert.equal(parts.retries.get("public.sb"), undefined, `public.sb is not backed off:\n${r.logged.join("\n")}`);
    assert.equal(r.line("sb"), "", "public.sb says no error");
    assert.equal(await r.served("sb"), r.sourceNow("sb"));
  } finally { await r.close(); }
});
