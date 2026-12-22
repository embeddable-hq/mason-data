/**
 * THE DUCKDB COPY KEPT CURRENT BY LOGICAL REPLICATION, AGAINST A REAL POSTGRES (src/duck/stream.ts, src/duck/sync.ts
 * replication mode; a table whose `sync:` is `replication` on Mason).
 *
 * DuckDB's `<schema>.<table>` must equal the source after every kind of change an app makes, as the stream brings it: an
 * insert, an update, a delete, a primary-key change, an UPDATE that leaves a large (TOASTed) value unchanged, a savepoint,
 * a transaction open while others commit, a TRUNCATE, a restart (the slot resumes; nothing is copied again), a table
 * added while streaming, a project that polled before (caught up by one poll, never copied again), and a switch of
 * publication with a transaction open across it (a slot made anew, caught up by one poll). Every type of
 * the copy arrives through the stream as the copy stores it: a table of them streamed is held equal, value for value,
 * to a fresh copy of it. A numeric wider than its synced DECIMAL column copies the table again, wider.
 *
 * What it needs: IT_POSTGRES_URL with wal_level = logical, psql on PATH, DuckDB's postgres extension. It writes only
 * inside databases it creates, `it_dstream_<random>*`, and drops them and its slots at the end.
 */
import { test, after, afterEach } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { DuckStore } from "../../src/duck/store.ts";
import { Sync, type AddedTable, type StreamStatus } from "../../src/duck/sync.ts";
import { parseLsn } from "../../src/cdc/pg-wire.ts";
import { connectSource, parseSource, readSourceFacts, type Source } from "../../src/cli/preflight.ts";
import { addedTables, entryName, newSourceText, readSource, sourcesDir, withTable, type ProjectSource } from "../../src/cli/sources.ts";
import { heldCopy } from "./held-copy.ts";

const adminUrl = process.env.IT_POSTGRES_URL;
const tag = `it_dstream_${process.pid}_${Math.floor(Math.random() * 1e6)}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "it-dstream-"));
const logical = adminUrl ? psql(adminUrl, "SHOW wal_level") === "logical" : false;
const skip = !adminUrl ? "IT_POSTGRES_URL is not set" : !logical ? "IT_POSTGRES_URL's server has no wal_level = logical" : false;

function psql(url: string, sql: string): string {
  const r = spawnSync("psql", ["-X", "-q", "-A", "-t", "-F", "\t", "-v", "ON_ERROR_STOP=1", url, "-c", sql], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`psql: ${r.stderr.trim()}\n  in: ${sql}`);
  return r.stdout.trim();
}
const urlOf = (db: string): string => { const u = new URL(adminUrl!); u.pathname = `/${db}`; return u.toString(); };

// A TEST LEAVES NO SLOT for the next one: CI's Postgres keeps max_replication_slots = 10, and this file's tests make
// more than that between them. After each, once its sync stopped and the walsender let go, its slots are dropped,
// VERIFIED gone
afterEach(async () => {
  if (!adminUrl || !logical) return;
  const held = (): string => psql(adminUrl, `SELECT count(*) FILTER (WHERE active) FROM pg_replication_slots WHERE slot_name LIKE '${tag}%'`);
  for (const until = Date.now() + 10_000; held() !== "0" && Date.now() < until;) await new Promise((r) => setTimeout(r, 100));
  psql(adminUrl, `SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name LIKE '${tag}%' AND NOT active`);
  assert.equal(psql(adminUrl, `SELECT string_agg(slot_name, ', ') FROM pg_replication_slots WHERE slot_name LIKE '${tag}%'`), "", "every slot a test made is dropped after it");
});

after(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  if (!adminUrl || !logical) return;
  // a database with a slot on it cannot be dropped: the slots first (each test's sync is stopped by then)
  psql(adminUrl, `SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name LIKE '${tag}%' AND NOT active`);
  for (const db of psql(adminUrl, `SELECT datname FROM pg_database WHERE datname LIKE '${tag}%'`).split("\n").filter(Boolean)) psql(adminUrl, `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
});

/** the source's tables as `mason start` reads them (preflight's catalog read), by name */
async function tablesOf(source: Source, names: readonly string[]): Promise<AddedTable[]> {
  const c = await connectSource(source);
  if ("failure" in c) throw new Error(c.failure.message);
  try {
    const facts = await readSourceFacts(c.pg);
    return names.map((n) => { const t = facts.tables.find((x) => x.source === n); if (!t) throw new Error(`no table ${n}`); return t; });
  } finally { c.pg.close(); }
}

const rowsOf = async (store: DuckStore, sql: string): Promise<string> =>
  ((await store.writer.runAndReadAll(sql)).getRowsJS() as unknown[][]).map((r) => r.map((x) => x === null ? "" : String(x)).join("\t")).join("\n").trimEnd();

test("the copy and the stream keep DuckDB equal to the source through every kind of change", { skip }, async () => {
  const db = `${tag}_a`, url = urlOf(db);
  psql(adminUrl!, `CREATE DATABASE ${db}`);
  // `big` is stored out of line and uncompressed: an UPDATE of another column sends it as unchanged TOAST
  psql(url, "CREATE TABLE items (id int PRIMARY KEY, v text, n numeric(10,2), meta jsonb, big text); ALTER TABLE items ALTER COLUMN big SET STORAGE EXTERNAL; " +
    "CREATE SCHEMA shop; CREATE TABLE shop.lines (order_id bigint, line int, qty int, PRIMARY KEY (order_id, line)); CREATE TABLE later (id int PRIMARY KEY, v text); " +
    "INSERT INTO items SELECT g, 'v' || g, g * 1.25, jsonb_build_object('g', g), repeat(md5(g::text), 200) FROM generate_series(1, 50) g; " +
    "INSERT INTO shop.lines SELECT g / 3, g % 3, g FROM generate_series(1, 30) g; INSERT INTO later VALUES (1, 'one')");
  const parsed = parseSource(url);
  if ("problem" in parsed) throw new Error(parsed.problem);
  const [ITEMS, LINES, LATER] = await tablesOf(parsed.source, ["public.items", "shop.lines", "public.later"]);
  const names = { slot: `${tag}_a`, publication: `${tag}_a`, owned: true };
  const logged: string[] = [];
  const file = path.join(dir, "a.db");
  let store = await DuckStore.open(file, (l) => logged.push(l));
  let sync = new Sync(store, parsed.source, db, (l) => logged.push(l), 1_000, "replication", names);
  const same = async (step: string): Promise<void> => {
    await sync.caughtUp();
    const said = `\n${logged.slice(-8).join("\n")}`;
    assert.equal(await rowsOf(store, "SELECT id, v, n::VARCHAR, meta::VARCHAR, md5(big) FROM public.items ORDER BY 1"),
      psql(url, "SELECT id, v, n::text, meta::text, md5(big) FROM items ORDER BY 1"), `items after ${step}${said}`);
    assert.equal(await rowsOf(store, "SELECT order_id, line, qty FROM shop.lines ORDER BY 1, 2"), psql(url, "SELECT order_id, line, qty FROM shop.lines ORDER BY 1, 2"), `shop.lines after ${step}${said}`);
  };
  try {
    await sync.open();
    sync.setTables([ITEMS!, LINES!]);
    await sync.once();
    await same("the first copy");
    // no index on a copy: every write below is by key without one
    assert.deepEqual(await rowsOf(store, "SELECT count(*) FROM duckdb_constraints() WHERE schema_name <> '_mason'"), "0", "no constraint on any copy");
    assert.equal(psql(url, `SELECT count(*) FROM pg_replication_slots WHERE slot_name = '${names.slot}'`), "1", "the slot is made");
    assert.equal(psql(url, `SELECT string_agg(schemaname || '.' || tablename, ',' ORDER BY 1) FROM pg_publication_tables WHERE pubname = '${names.publication}'`), "public.items,shop.lines");

    psql(url, "INSERT INTO items VALUES (51, 'new', 9.99, NULL, 'small'); UPDATE items SET v = 'changed', n = NULL WHERE id = 2; DELETE FROM items WHERE id = 3; " +
      "UPDATE shop.lines SET qty = -1 WHERE order_id = 1; DELETE FROM shop.lines WHERE order_id = 2");
    await same("an insert, an update to NULL, a delete");

    psql(url, "UPDATE items SET id = 1000 WHERE id = 4; UPDATE shop.lines SET line = 9 WHERE order_id = 3 AND line = 0");
    await same("a primary-key change");

    // the large value is not in the stream's update: DuckDB's row keeps it; a row DuckDB lacks reads it from the source
    psql(url, "UPDATE items SET v = 'toast kept' WHERE id = 5; BEGIN; DELETE FROM items WHERE id = 6; INSERT INTO items SELECT 6, 'back', 1, NULL, repeat('z', 9000); COMMIT; UPDATE items SET v = 'toast again' WHERE id = 6; " +
      // many rows carrying the same columns: one UPDATE for them all
      "UPDATE items SET v = 'toast kept ' || id WHERE id BETWEEN 11 AND 20");
    await same("an update that leaves a TOASTed value unchanged");

    psql(url, "BEGIN; INSERT INTO items VALUES (60, 'outer', 1, NULL, NULL); SAVEPOINT s; INSERT INTO items VALUES (61, 'savepoint', 2, NULL, NULL); ROLLBACK TO SAVEPOINT s; " +
      "INSERT INTO items VALUES (62, 'after the rollback', 3, NULL, NULL); COMMIT");
    await same("a savepoint rolled back");

    // a transaction open while others commit: it arrives at its commit, in commit order
    const open = spawn("psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1", url], { stdio: ["pipe", "ignore", "pipe"] });
    after(() => { if (open.exitCode === null) open.kill(); });
    open.stdin.write("BEGIN; INSERT INTO items VALUES (70, 'late', 7, NULL, NULL); UPDATE items SET v = 'late update' WHERE id = 10; SELECT pg_sleep(0);\n");
    await new Promise((r) => setTimeout(r, 500));
    psql(url, "INSERT INTO items VALUES (71, 'meanwhile', 8, NULL, NULL)");
    await same("a commit while a transaction is open");
    open.stdin.end("COMMIT;\n");
    await new Promise<void>((resolve, reject) => open.on("exit", (code) => code === 0 ? resolve() : reject(new Error(`psql exited ${code}`))));
    await same("its commit");

    psql(url, "TRUNCATE shop.lines; INSERT INTO shop.lines VALUES (7, 1, 70)");
    await same("a TRUNCATE and an insert after it");

    // A RESTART: the slot resumes where DuckDB's record says; nothing is copied or caught up again
    await sync.stop();
    await store.close();
    psql(url, "INSERT INTO items VALUES (80, 'while stopped', 8, NULL, NULL); DELETE FROM items WHERE id = 1; INSERT INTO shop.lines VALUES (5, 1, 1)");
    store = await DuckStore.open(file, (l) => logged.push(l));
    sync = new Sync(store, parsed.source, db, (l) => logged.push(l), 1_000, "replication", names);
    await sync.open();
    let before = logged.length;
    sync.setTables([ITEMS!, LINES!]);
    await sync.once();
    await same("a restart");
    assert.ok(!logged.slice(before).some((l) => /^(synced|caught up) /.test(l)), `nothing is copied or caught up at a restart:\n${logged.slice(before).join("\n")}`);

    // A TABLE ADDED while streaming: the publication carries it before it is copied, and its changes follow
    before = logged.length;
    sync.setTables([ITEMS!, LINES!, LATER!]);
    await sync.once();
    psql(url, "INSERT INTO later VALUES (2, 'two'); UPDATE items SET v = 'beside it' WHERE id = 7");
    await same("a table added");
    assert.equal(await rowsOf(store, "SELECT id, v FROM public.later ORDER BY 1"), psql(url, "SELECT id, v FROM later ORDER BY 1"));
    assert.ok(logged.slice(before).some((l) => /^re-pointed publication .* at public\.items, shop\.lines, public\.later: the tables whose sync is replication$/.test(l)), logged.slice(before).join("\n"));
    assert.deepEqual(sync.state().map((s) => [s.source, s.phase, s.error]), [["public.items", "copied", null], ["shop.lines", "copied", null], ["public.later", "copied", null]]);
  } finally {
    await sync.stop();
    await store.close();
  }
});

test("a project that polled is caught up by one poll when it starts replicating: nothing is copied again", { skip }, async () => {
  const db = `${tag}_b`, url = urlOf(db);
  psql(adminUrl!, `CREATE DATABASE ${db}`);
  psql(url, "CREATE TABLE t (id int PRIMARY KEY, v text); INSERT INTO t SELECT g, 'v' || g FROM generate_series(1, 20) g");
  const parsed = parseSource(url);
  if ("problem" in parsed) throw new Error(parsed.problem);
  const [T] = await tablesOf(parsed.source, ["public.t"]);
  const logged: string[] = [];
  const file = path.join(dir, "b.db");
  let store = await DuckStore.open(file, (l) => logged.push(l));
  let sync = new Sync(store, parsed.source, db, (l) => logged.push(l), 3_600_000, "poll");
  try {
    await sync.open();
    sync.setTables([T!]);
    await sync.once();
  } finally { await sync.stop(); await store.close(); }
  // changed while nothing reads it, before any slot exists: only a poll can see these
  psql(url, "UPDATE t SET v = 'before the slot' WHERE id = 1; DELETE FROM t WHERE id = 2; INSERT INTO t VALUES (21, 'new')");
  store = await DuckStore.open(file, (l) => logged.push(l));
  sync = new Sync(store, parsed.source, db, (l) => logged.push(l), 1_000, "replication", { slot: `${tag}_b`, publication: `${tag}_b`, owned: true });
  try {
    await sync.open();
    const before = logged.length;
    sync.setTables([T!]);
    await sync.once();
    await sync.caughtUp();
    assert.equal(await rowsOf(store, "SELECT id, v FROM public.t ORDER BY 1"), psql(url, "SELECT id, v FROM t ORDER BY 1"), logged.slice(before).join("\n"));
    assert.ok(logged.slice(before).some((l) => /^caught up public\.t by one poll after the slot was made: it joins the stream at [0-9A-F]+\/[0-9A-F]+, which carries what follows$/.test(l)), logged.slice(before).join("\n"));
    assert.ok(!logged.slice(before).some((l) => /^synced /.test(l)), "not copied again");
    psql(url, "UPDATE t SET v = 'streamed' WHERE id = 3");
    await sync.caughtUp();
    assert.equal(await rowsOf(store, "SELECT id, v FROM public.t ORDER BY 1"), psql(url, "SELECT id, v FROM t ORDER BY 1"));
  } finally { await sync.stop(); await store.close(); }
});

test("every type arrives through the stream as the copy stores it; a numeric wider than its copy copies the table again", { skip }, async () => {
  const db = `${tag}_c`, url = urlOf(db);
  psql(adminUrl!, `CREATE DATABASE ${db}`);
  const cols = "id int PRIMARY KEY, i2 smallint, i8 bigint, n10 numeric(10,2), nu numeric, r real, d double precision, b boolean, t text, vc varchar(20), " +
    "c5 char(5), by bytea, dt date, ts timestamp, tz timestamptz, tm time, ttz timetz, iv interval, u uuid, j json, jb jsonb, ia int[], ta text[], " +
    "m mood, ip inet, jba jsonb[], pt point, bx box, mn money, mc macaddr, cda cidr[], rg int4range";
  psql(url, `CREATE TYPE mood AS ENUM ('sad', 'ok', 'happy'); CREATE TABLE typed (${cols})`);
  const row = (id: number): string => `(${id}, ${id}, ${id} * 10000000000, ${id}.25, ${id}.125, ${id}.5, ${id}.0625, ${id % 2 === 0}, 'a ''quoted'' ${id}', 'v${id}', ` +
    `'ab', '\\x00ff${id.toString(16).padStart(2, "0")}', '2026-01-${String(id % 28 + 1).padStart(2, "0")}', '2026-01-02 03:04:05.${id}', '2026-01-02 03:04:05.123456+02', ` +
    `'12:34:56', '12:34:56+05:30', '1 year 2 mons 3 days 04:05:06.789', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a${String(id).padStart(2, "0")}', ` +
    `'{"a": [1, 2], "b": "x"}', '{"b": "x", "a": [1, 2]}', '{1,NULL,${id}}', '{"a,b","with \\"quote\\"",NULL,""}', ` +
    `'${["sad", "ok", "happy"][id % 3]}', '10.0.0.${id}/24', ARRAY['{"k": 1}'::jsonb, NULL], '(${id},2.5)', '(1,1),(0,${id})', '${id}.50', '08:00:2b:01:02:${String(id).padStart(2, "0")}', ` +
    `'{10.0.0.0/8,NULL}', '[1,${id + 1})')`;
  // the first rows before the copy (they set an unconstrained numeric's scale), with the extremes a type has
  psql(url, `INSERT INTO typed VALUES ${[1, 2, 3].map(row).join(", ")}; ` +
    "INSERT INTO typed (id, r, d, dt, ts, tz, ta, ia) VALUES (4, 'NaN', '-Infinity', 'infinity', '-infinity', 'infinity', '{}', '{}'), (5, NULL, NULL, NULL, NULL, NULL, NULL, NULL)");
  const parsed = parseSource(url);
  if ("problem" in parsed) throw new Error(parsed.problem);
  const [TYPED] = await tablesOf(parsed.source, ["public.typed"]);
  const logged: string[] = [];
  const store = await DuckStore.open(path.join(dir, "c.db"), (l) => logged.push(l));
  const sync = new Sync(store, parsed.source, db, (l) => logged.push(l), 1_000, "replication", { slot: `${tag}_c`, publication: `${tag}_c`, owned: true });
  const fresh = async (): Promise<string> => {
    // a fresh copy of the table as it is now, in a file of its own: what the stream's rows must equal
    const f = path.join(dir, `c-copy-${Date.now()}.db`);
    const s2 = await DuckStore.open(f, () => undefined);
    const y = new Sync(s2, parsed.source, db, () => undefined, 3_600_000, "poll");
    try { await y.open(); y.setTables([TYPED!]); await y.once(); return await rowsOf(s2, "SELECT COLUMNS(*)::VARCHAR FROM public.typed ORDER BY id"); }
    finally { await y.stop(); await s2.close(); }
  };
  try {
    await sync.open();
    sync.setTables([TYPED!]);
    await sync.once();
    // every row now arrives by the stream: inserted, and the copied ones updated in every column
    psql(url, `INSERT INTO typed VALUES ${[11, 12, 13].map(row).join(", ")}; ` +
      `UPDATE typed SET (${cols.split(", ").slice(1).map((c) => c.split(" ")[0]).join(", ")}) = (SELECT ${cols.split(", ").slice(1).map((c) => `x.${c.split(" ")[0]}`).join(", ")} FROM typed x WHERE x.id = 12) WHERE id = 1; ` +
      "INSERT INTO typed (id, r, d, dt, ts, tz, ta, ia) VALUES (14, 'Infinity', 'NaN', '-infinity', 'infinity', '-infinity', '{}', '{{}}')");
    await sync.caughtUp();
    const streamed = await rowsOf(store, "SELECT COLUMNS(*)::VARCHAR FROM public.typed ORDER BY id");
    assert.equal(streamed.split("\n").length, 9);
    assert.equal(streamed, await fresh(), "the streamed rows equal a fresh copy, value for value");

    // more decimals than the copy's DECIMAL holds: the table is copied again, wider, and the stream goes on
    psql(url, "UPDATE typed SET nu = 1.123456 WHERE id = 2");
    // the stream stops on it, and the copy again runs as a pass of its own: waited for, then the stream again
    const until = Date.now() + 30_000;
    const recopied = (): boolean => { const w = logged.findIndex((x) => /wider than its synced DECIMAL column/.test(x)); return w >= 0 && logged.slice(w).some((l) => /^synced public\.typed/.test(l)); };
    while (!recopied() && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    await sync.caughtUp();
    assert.ok(logged.some((l) => l === "replication: public.typed has a numeric value wider than its synced DECIMAL column: it is read again whole, then streamed"), logged.slice(-10).join("\n"));
    assert.equal(await rowsOf(store, "SELECT nu::VARCHAR FROM public.typed WHERE id = 2"), "1.123456");
    psql(url, "UPDATE typed SET vc = 'still streamed' WHERE id = 3");
    await sync.caughtUp();
    assert.equal(await rowsOf(store, "SELECT vc FROM public.typed WHERE id = 3"), "still streamed");
  } finally { await sync.stop(); await store.close(); }
});

// A BULK CHANGE ON A BIG TABLE (a migration's UPDATE over tens of millions of rows, one Postgres
// transaction). The stream folded a whole transaction in Node's heap before applying it at its commit, and applied it
// in one DuckDB transaction; it is now applied in committed pieces of `PIECE_CHANGES`, its position recorded with the
// last. The sync runs in a process of its own (tests/integration/duck-stream-child.ts) under a V8 heap far below what
// the transaction's changes take folded: without the pieces it runs out of heap.
test("a transaction changing every row of a big table is applied in committed pieces, within a small heap", { skip }, async () => {
  const db = `${tag}_d`, url = urlOf(db);
  psql(adminUrl!, `CREATE DATABASE ${db}`);
  const ROWS = 600_000;
  psql(url, `CREATE TABLE bulk (id uuid PRIMARY KEY, n int); INSERT INTO bulk SELECT md5(g::text)::uuid, g FROM generate_series(1, ${ROWS}) g`);
  const parsed = parseSource(url);
  if ("problem" in parsed) throw new Error(parsed.problem);
  const [BULK] = await tablesOf(parsed.source, ["public.bulk"]);
  const args = {
    url, file: path.join(dir, "d.db"), memoryLimit: "256MB", slot: `${tag}_d`, publication: `${tag}_d`, table: BULK!,
    // ONE transaction: every row updated, a few deleted and inserted
    sql: "BEGIN; UPDATE bulk SET n = -n; DELETE FROM bulk WHERE n % 100 = 0; INSERT INTO bulk SELECT md5((-g)::text)::uuid, g FROM generate_series(1, 1000) g; COMMIT",
    checksum: "SELECT count(*), sum(n), sum(('0x' || substr(md5(id::VARCHAR), 1, 8))::UBIGINT) FROM public.bulk",
    // ITS COMPACTION CHECKED EVERY 3 S, so the table is compacted while the transaction arrives (issue 904: its changes
    // are kept aside meanwhile, and caughtUp resolved — the table said current — before they were applied, 1 run in 8
    // with the default first check at 60 s; every run with these)
    compact: { firstCheckMs: 3_000, checkMs: 3_000 },
  };
  const child = spawn(process.execPath, [`--max-old-space-size=${HEAP_MB}`, path.join(import.meta.dirname, "duck-stream-child.ts"), JSON.stringify(args)], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
  child.stderr.on("data", (d: Buffer) => { err += d.toString(); });
  const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
  assert.equal(code, 0, `the sync's process ended ${code} under a ${HEAP_MB} MB heap:\n${err.split("\n").filter((l) => /heap|memory|Error/i.test(l)).slice(0, 5).join("\n")}`);
  const r = JSON.parse(out.trim().split("\n").pop()!) as { checksum?: string; error?: string; logged: string[] };
  const said = r.logged.slice(-6).join("\n");
  assert.equal(r.error, undefined, said);
  assert.equal(r.checksum, psql(url, "SELECT count(*), sum(n), sum(('x' || substr(md5(id::text), 1, 8))::bit(32)::bigint) FROM bulk"), `DuckDB equals the source\n${said}`);
  assert.ok(r.logged.some((l) => /^replication: public\.bulk: 607,000 change\(s\) in one transaction, applied in 61 pieces$/.test(l)), said);
});
/** the sync's V8 heap in the bulk-change test: with the pieces it ran in 48 MB; without them, 607,000
 *  changes folded ran out of 96 */
const HEAP_MB = Number(process.env.IT_BULK_HEAP_MB ?? 96);

/** waits for `ok`, failing with what was logged after `ms` */
async function until(ok: () => boolean | Promise<boolean>, what: string, logged: readonly string[], ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!await ok()) {
    if (Date.now() > deadline) throw new Error(`${what}: not within ${ms} ms\n${logged.slice(-12).join("\n")}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

// A COPY RUNS BESIDE THE STREAM (adding a 195 M-row table stopped every other table's freshness, and
// held the slot's WAL, for the 35 minutes of its copy). While a large table copies, a change to a table already streamed
// is in DuckDB before the copy ends and the slot's confirmed position moves; the changes to the copying table committed
// after its snapshot are in it once it is caught up (one poll from that snapshot, the stream holding its changes
// meanwhile: src/duck/stream.ts "why replaying is safe"); and the stream is never stopped or started again.
test("a table copies beside the stream: the others stay current and the slot moves meanwhile, and what changed during the copy is in it once caught up", { skip }, async () => {
  const db = `${tag}_x`, url = urlOf(db);
  psql(adminUrl!, `CREATE DATABASE ${db}`);
  const ROWS = 400_000;
  // a store at the tests' memory limit: a copy of several seconds
  psql(url, `CREATE TABLE small (id int PRIMARY KEY, v text); INSERT INTO small VALUES (1, 'a'); ` +
    `CREATE TABLE big (id int PRIMARY KEY, v text); INSERT INTO big SELECT g, repeat(md5(g::text), 16) FROM generate_series(1, ${ROWS}) g ORDER BY (g::bigint * 7919) % ${ROWS}`);
  // big's rows older than every snapshot's xmin: the copy reads them (a copy keeps only rows written before its first
  // snapshot's xmin, src/duck/sync.ts copy), so its scan is in flight for seconds — another session's open transaction
  // on the shared test cluster would leave them all to the catch-up (duck-poll.itest.ts rowsOlderThanEverySnapshot)
  const deadline = Date.now() + 120_000;
  while (psql(url, "SELECT (SELECT max(xmin::text::bigint) FROM big) < pg_snapshot_xmin(pg_current_snapshot())::text::bigint") !== "t") {
    if (Date.now() > deadline) throw new Error("a transaction on the test cluster has been open since before big was written, for 2 minutes");
    await new Promise((r) => setTimeout(r, 200));
  }
  const parsed = parseSource(url);
  if ("problem" in parsed) throw new Error(parsed.problem);
  const [SMALL, BIG] = await tablesOf(parsed.source, ["public.small", "public.big"]);
  const names = { slot: `${tag}_x`, publication: `${tag}_x`, owned: true };
  const logged: string[] = [];
  const store = await DuckStore.open(path.join(dir, "x.db"), (l) => logged.push(l), { memoryLimit: "64MB" });
  // the copy's chunks are HELD inside their transactions (`heldCopy`) until the stream's work beside it is seen: the
  // copy's speed decides nothing here (strings stored ZSTD took this copy from seconds to 0.6 s, and the test raced)
  const big = heldCopy("public.big");
  const sync = new Sync(store, parsed.source, db, (l) => logged.push(l), 1_000, "replication", names, { onChunk: big.onChunk });
  // read on a connection of the test's own: the sync's writer may be inside a transaction
  const reader = await store.instance.connect();
  const read = async (sql: string): Promise<string> => ((await reader.runAndReadAll(sql)).getRowsJS() as unknown[][]).map((r) => r.map((x) => x === null ? "" : String(x)).join("\t")).join("\n");
  const flushed = (): bigint => BigInt(psql(url, `SELECT pg_wal_lsn_diff(confirmed_flush_lsn, '0/0')::bigint FROM pg_replication_slots WHERE slot_name = '${names.slot}'`));
  const sum = "count(*), count(DISTINCT id), sum(('x' || substr(md5(id::text || v), 1, 8))::bit(32)::bigint)";
  const duckSum = "count(*), count(DISTINCT id), sum(('0x' || substr(md5(id::VARCHAR || v), 1, 8))::UBIGINT)";
  try {
    await sync.open();
    sync.setTables([SMALL!]);
    await sync.once();
    await sync.caughtUp();
    const from = logged.length;
    void sync.setTables([SMALL!, BIG!]);
    // the copy's snapshot is pinned, so what changes now is after it, and its scan of several seconds is ahead
    await until(() => logged.slice(from).some((l) => /^syncing public\.big as of the source's snapshot /.test(l)), "big's snapshot pinned", logged);
    const before = flushed();
    psql(url, "INSERT INTO small VALUES (2, 'during the copy'); UPDATE big SET v = 'changed during its copy' WHERE id = 7; DELETE FROM big WHERE id = 8; INSERT INTO big VALUES (0, 'new during its copy')");
    await sync.caughtUp();
    const copied = logged.slice(from).some((l) => /^synced public\.big/.test(l));
    assert.equal(await read("SELECT id, v FROM public.small ORDER BY 1"), "1\ta\n2\tduring the copy", `small is current while big copies\n${logged.slice(from).join("\n")}`);
    assert.ok(!copied, `the change to small was in DuckDB BEFORE big's copy ended (the stream went on beside it)\n${logged.slice(from).join("\n")}`);
    assert.ok(flushed() > before, "the slot's confirmed position moved during the copy: it does not hold the database's WAL for it");
    assert.ok(logged.slice(from).some((l) => /^syncing public\.big: .*beside the stream, which goes on keeping the other tables current/.test(l)), "the copy's start says the stream goes on");

    big.release();
    await sync.once();
    await sync.caughtUp();
    assert.ok(logged.slice(from).some((l) => /^caught up public\.big by one poll after its whole read: it joins the stream at [0-9A-F]+\/[0-9A-F]+, which carries what follows$/.test(l)), logged.slice(from).join("\n"));
    assert.equal(await read(`SELECT ${duckSum} FROM public.big`), psql(url, `SELECT ${sum} FROM big`), `big equals the source once caught up\n${logged.slice(from).join("\n")}`);
    assert.equal(await read("SELECT id, v FROM public.big WHERE id IN (0, 7, 8) ORDER BY 1"), "0\tnew during its copy\n7\tchanged during its copy", "the changes made during its copy");
    // streamed from then on, and the stream started once in the whole run
    psql(url, "UPDATE big SET v = 'streamed after' WHERE id = 9; INSERT INTO small VALUES (3, 'c')");
    await sync.caughtUp();
    assert.equal(await read("SELECT v FROM public.big WHERE id = 9"), "streamed after");
    assert.equal(logged.filter((l) => /^streaming /.test(l)).length, 1, `the stream was never stopped and started again:\n${logged.filter((l) => /^streaming /.test(l)).join("\n")}`);
  } finally {
    big.release();
    reader.closeSync();
    await sync.stop();
    await store.close();
  }
});

// A PUBLICATION THE OPERATOR NAMED (`publication: <name>` in the sources file; src/duck/publication.ts)
// is read as it is: verified, never created, altered or dropped — on a read replica Mason could not make one, and on a
// customer's primary the one object Mason creates is its slot. A table it does not carry is refused on its own line, the
// stream going on for the others; no table replicated any more drops the slot alone.
test("a NAMED publication is read as it is, never altered: a table it lacks is refused with the way out, the others stream on; no table replicated drops only the slot", { skip }, async () => {
  const db = `${tag}_p`, url = urlOf(db);
  psql(adminUrl!, `CREATE DATABASE ${db}`);
  psql(url, "CREATE TABLE a (id int PRIMARY KEY, v text, extra text); CREATE TABLE b (id int PRIMARY KEY, v text); CREATE TABLE c (id int PRIMARY KEY, v text); " +
    "INSERT INTO a SELECT g, 'a' || g, 'x' FROM generate_series(1, 10) g; INSERT INTO b SELECT g, 'b' || g FROM generate_series(1, 10) g; INSERT INTO c VALUES (1, 'c1'); " +
    "CREATE PUBLICATION app_pub FOR TABLE a (id, v, extra), b WITH (publish = 'insert, update, delete')");
  // the publication's whole definition, its catalog rows' versions (xmin) included: an ALTER, even one to the same, moves them
  const definition = (): string => psql(url, "SELECT p.xmin, p.oid, p.pubname, p.puballtables, p.pubinsert, p.pubupdate, p.pubdelete, p.pubtruncate FROM pg_publication p WHERE pubname = 'app_pub'") +
    "\n" + psql(url, "SELECT r.xmin, r.prrelid::regclass, r.prattrs::text, pg_get_expr(r.prqual, r.prrelid) FROM pg_publication_rel r JOIN pg_publication p ON p.oid = r.prpubid WHERE p.pubname = 'app_pub' ORDER BY 2");
  const tables = (): string => psql(url, "SELECT schemaname, tablename, attnames::text, rowfilter FROM pg_publication_tables WHERE pubname = 'app_pub' ORDER BY 1, 2");
  const [defined, published] = [definition(), tables()];
  const parsed = parseSource(url);
  if ("problem" in parsed) throw new Error(parsed.problem);
  const [A, B, C] = await tablesOf(parsed.source, ["public.a", "public.b", "public.c"]);
  const logged: string[] = [];
  const store = await DuckStore.open(path.join(dir, "p.db"), (l) => logged.push(l));
  const repl = { slot: `${tag}_p`, publication: "app_pub", owned: false };
  const sync = new Sync(store, parsed.source, db, (l) => logged.push(l), 1_000, "replication", repl);
  const same = async (step: string): Promise<void> => {
    await sync.caughtUp();
    const said = `\n${logged.slice(-8).join("\n")}`;
    assert.equal(await rowsOf(store, "SELECT id, v, extra FROM public.a ORDER BY 1"), psql(url, "SELECT id, v, extra FROM a ORDER BY 1"), `a after ${step}${said}`);
    assert.equal(await rowsOf(store, "SELECT id, v FROM public.b ORDER BY 1"), psql(url, "SELECT id, v FROM b ORDER BY 1"), `b after ${step}${said}`);
  };
  try {
    await sync.open();
    sync.setTables([A!, B!]);
    await sync.once();
    await same("the first copy");
    assert.equal(definition(), defined, "no ALTER PUBLICATION ran at the first pass: the definition is byte-equal");
    assert.equal(psql(url, `SELECT count(*) FROM pg_replication_slots WHERE slot_name = '${repl.slot}'`), "1", "the slot is made");
    assert.equal(logged.filter((l) => /^publication app_pub does not publish truncate: a TRUNCATE on the database does not reach the synced data/.test(l)).length, 1, logged.join("\n"));
    // its column list on a carries every synced column: accepted, and what it costs the owner said once, with the way out
    // (issue 978: the database refuses DROP COLUMN of a listed column)
    assert.deepEqual(logged.filter((l) => l.startsWith("publication app_pub lists the columns of")), ["publication app_pub lists the columns of public.a. " +
      "While it does, your database refuses ALTER TABLE … DROP COLUMN of a listed column. Mason does not need the list: it drops the columns it does not sync as they arrive. " +
      "To name the table whole, run as its owner: BEGIN; ALTER PUBLICATION app_pub DROP TABLE public.a; ALTER PUBLICATION app_pub ADD TABLE public.a; COMMIT;"], logged.join("\n"));
    psql(url, "INSERT INTO a VALUES (11, 'new', 'y'); UPDATE b SET v = 'changed' WHERE id = 2; DELETE FROM a WHERE id = 3");
    await same("an insert, an update, a delete");

    // a table added while streaming that the publication does not carry: refused by name with the ADD TABLE its owner
    // runs, never altered in; the others go on streaming
    sync.setTables([A!, B!, C!]);
    await sync.once();
    const c = sync.state().find((s) => s.source === "public.c")!;
    assert.equal(c.phase, "failed");
    assert.match(c.error!, /^replication: publication app_pub does not carry what Mason's synced table holds\.\n\n {2}missing: public\.c \(read by Mason's sync\)\n/);
    assert.match(c.error!, /\n {2}ALTER PUBLICATION app_pub ADD TABLE\n {4}public\.c;\n\nFound: publication app_pub \(publish = 'insert, update, delete'\)\n {4}public\.a \(id, v, extra\),\n {4}public\.b \(id, v\)\n/);
    assert.match(c.error!, /never altering it/);
    // in one word, failed, and its line's reason gives the statement and the way that needs no publication (issue 254)
    const r = await import("../../src/cli/readiness.ts") as unknown as { syncStateOf: (c: unknown) => string };
    assert.equal(r.syncStateOf(c), "failed");
    assert.match(String((c.kept as { why: string | null }).why), /^publication app_pub does not carry what Mason's synced table holds\. — the database's owner runs ALTER PUBLICATION app_pub ADD TABLE public\.c; — or give its entry sync: poll <interval>/);
    assert.equal(await rowsOf(store, "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'c'"), "0", "not copied");
    psql(url, "UPDATE a SET v = 'beside the refusal' WHERE id = 4; INSERT INTO b VALUES (12, 'b12'); INSERT INTO c VALUES (2, 'c2')");
    await same("a refused table beside them");
    assert.deepEqual(sync.state().filter((s) => s.source !== "public.c").map((s) => [s.source, s.phase, s.error]), [["public.a", "copied", null], ["public.b", "copied", null]]);
  } finally { await sync.stop(); await store.close(); }

  assert.equal(definition(), defined, "no CREATE, ALTER or DROP PUBLICATION ran: the definition is byte-equal");
  assert.equal(tables(), published, "pg_publication_tables is unchanged");
  assert.ok(!logged.some((l) => /(made|re-pointed) publication/.test(l)), logged.join("\n"));

  // no table replicated any more (and mason destroy): the slot goes, verified; the publication is its owner's and stays as it was
  const { dropOwnReplication } = await import("../../src/cli/replication-mode.ts");
  assert.deepEqual(await dropOwnReplication(parsed.source, repl), [`replication slot ${repl.slot}`]);
  assert.equal(psql(url, `SELECT count(*) FROM pg_replication_slots WHERE slot_name = '${repl.slot}'`), "0");
  assert.equal(definition(), defined, "the publication is left as it was");
});

// ISSUE 893: a start that reads another publication than the run before it (Mason's own → a named one, a named one →
// Mason's own, one named → another) on the SAME slot resumed from the slot's acknowledged position with the new
// publication. A transaction open while that publication was created, committed after, was decoded through a catalog
// that had no such publication: Postgres 18's pgoutput skipped its changes with only a WARNING (rows lost silently), and
// Postgres 16's failed the stream, which never advanced. Each switch below is made exactly so — the start's own step
// (`staleReplication`, `dropOwnReplication`, src/cli/dev.ts) between the two runs — and the rows must arrive.
test("a switch of publication on a running project, with a transaction open across it, loses no row and the stream goes on: the slot is made anew and the tables caught up by one poll", { skip }, async () => {
  const db = `${tag}_ps`, url = urlOf(db);
  psql(adminUrl!, `CREATE DATABASE ${db}`);
  psql(url, "CREATE TABLE items (id int PRIMARY KEY, v text); INSERT INTO items SELECT g, 'v' || g FROM generate_series(1, 20) g");
  const parsed = parseSource(url);
  if ("problem" in parsed) throw new Error(parsed.problem);
  const [ITEMS] = await tablesOf(parsed.source, ["public.items"]);
  const { dropOwnReplication, staleReplication } = await import("../../src/cli/replication-mode.ts");
  const slot = `${tag}_ps`;
  const own = { slot, publication: `${tag}_ps_own`, owned: true };
  const named1 = { slot, publication: `${tag}_ps_app`, owned: false };
  const named2 = { slot, publication: `${tag}_ps_other`, owned: false };
  const logged: string[] = [];
  const file = path.join(dir, "ps.db");
  const items = (): string => psql(url, "SELECT id, v FROM items ORDER BY 1");
  let next = 100;
  /** a run reading `repl`; `during` runs while its first pass does; `expect` what it must have said: the slot made anew and
   *  the table caught up (a switch), or the catch-up alone (a start after a run that died once its slot was made) */
  const run = async (repl: typeof own, step: string, o: { during?: () => Promise<void>; expect?: "made" | "caught up" } = {}): Promise<void> => {
    const { during, expect } = o;
    const store = await DuckStore.open(file, (l) => logged.push(l));
    const sync = new Sync(store, parsed.source, db, (l) => logged.push(l), 1_000, "replication", repl);
    const before = logged.length;
    try {
      await sync.open();
      sync.setTables([ITEMS!]);
      const pass = sync.once();
      if (during) await during();
      await pass;
      await sync.caughtUp(20_000).catch((e: unknown) => { throw new Error(`${step}: ${(e as Error).message}\n${logged.slice(before).join("\n")}`); });
      assert.equal(await rowsOf(store, "SELECT id, v FROM public.items ORDER BY 1"), items(), `items after ${step}\n${logged.slice(before).join("\n")}`);
      // and the stream goes on past it
      const said = step.replace(/'/g, "''");
      psql(url, `INSERT INTO items VALUES (${next++}, 'after ${said}'); UPDATE items SET v = 'moved by ${said}' WHERE id = 1`);
      await sync.caughtUp(20_000);
      assert.equal(await rowsOf(store, "SELECT id, v FROM public.items ORDER BY 1"), items(), `items streamed after ${step}\n${logged.slice(before).join("\n")}`);
      if (expect !== undefined) {
        const lines = logged.slice(before);
        assert.ok(!lines.some((l) => /^synced /.test(l)), `not copied again at ${step}:\n${lines.join("\n")}`);
        // the slot is made anew under the new publication, and the table caught up by one poll before it streams
        if (expect === "made") assert.ok(lines.some((l) => l.startsWith(`made replication slot ${repl.slot} at `)), `the slot is made anew at ${step}:\n${lines.join("\n")}`);
        assert.ok(lines.some((l) => /^caught up public\.items by one poll after the slot was made: it joins the stream at /.test(l)), `caught up by one poll at ${step}:\n${lines.join("\n")}`);
      }
    } finally { await sync.stop(); await store.close(); }
  };
  /** the switch from `was` to `now`, as a start makes it: a write transaction is open while the new publication is made
   *  (by its owner, or by Mason's run for its own) and commits once the run reading it is up */
  const switchTo = async (was: typeof own, now: typeof own, create: string | null, step: string, died = false): Promise<void> => {
    const open = spawn("psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1", url], { stdio: ["pipe", "ignore", "pipe"] });
    after(() => { if (open.exitCode === null) open.kill(); });
    let err = "";
    open.stderr.on("data", (d: Buffer) => { err += d.toString(); });
    const exited = new Promise<void>((resolve, reject) => open.on("exit", (code) => code === 0 ? resolve() : reject(new Error(`psql exited ${code}: ${err}`))));
    const a = next++, b = next++;
    const said = step.replace(/'/g, "''");
    open.stdin.write(`BEGIN; INSERT INTO items VALUES (${a}, 'open across ${said}'); UPDATE items SET v = 'updated across ${said}' WHERE id = 2; DELETE FROM items WHERE id = ${10 + a % 7}; SELECT pg_sleep(0);\n`);
    // its changes are written (and its xid taken) before the publication exists
    for (const until = Date.now() + 10_000; psql(url, `SELECT count(*) FROM pg_stat_activity WHERE datname = '${db}' AND backend_xid IS NOT NULL AND state = 'idle in transaction'`) === "0";) {
      if (Date.now() > until) throw new Error(`the open transaction never took its xid: ${psql(url, `SELECT string_agg(state || ' ' || coalesce(backend_xid::text, '-') || ' ' || query, '; ') FROM pg_stat_activity WHERE datname = '${db}'`)}; psql said ${err}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    if (create !== null) psql(url, create);
    // THE START'S STEP (src/cli/dev.ts): what the record names and this start no longer reads goes, verified. Before
    // issue 893 the start passed a `what` beside it (Mason's own publication alone, the slot kept): handed on when there
    // is one, so this test runs the start of either
    const stale = staleReplication(was, now);
    const drop = dropOwnReplication as (...a: unknown[]) => Promise<string[]>;
    if (stale !== null) await drop(parsed.source, stale.drop, null, (stale as { what?: unknown }).what);
    // the run is up and reading (or waiting on the slot it makes for the transaction to end): the transaction commits
    const commit = async (): Promise<void> => {
      await new Promise((r) => setTimeout(r, 1_500));
      open.stdin.end(`INSERT INTO items VALUES (${b}, 'last of ${said}'); COMMIT;\n`);
      await exited;
    };
    if (!died) { await run(now, step, { during: commit, expect: "made" }); return; }
    // THE RUN DIES THE MOMENT ITS SLOT IS MADE (the review of PR 897: a kill -9 there, its catch-up marks not yet
    // written, left the next start streaming the new slot as the old one, the transaction's changes lost for good): the
    // run's own hook told of the slot made is where it stops: the sync is stopped there, at once, and nothing after it runs
    const store = await DuckStore.open(file, (l) => logged.push(l));
    let stopping: Promise<void> | null = null;
    const sync: Sync = new Sync(store, parsed.source, db, (l) => logged.push(l), 1_000, "replication", now, {
      onReplication: (made) => { if (made) { stopping = sync.stop(); throw new Error("the run died once its slot was made"); } } });
    const before = logged.length;
    try {
      await sync.open();
      sync.setTables([ITEMS!]);
      const pass = sync.once().catch((e: unknown) => e);
      await commit();
      await pass;
      await stopping;
      assert.ok(!logged.slice(before).some((l) => /^caught up /.test(l)), `the run that died caught nothing up:\n${logged.slice(before).join("\n")}`);
      assert.ok(logged.slice(before).some((l) => l.startsWith(`made replication slot ${now.slot} at `)), `the slot was made before the run died:\n${logged.slice(before).join("\n")}`);
    } finally { await sync.stop(); await store.close(); }
    // started again: the slot is there, of the name the record knows — and the table is still caught up by one poll
    await run(now, `${step}, started again after the run died`, { expect: "caught up" });
  };
  await run(own, "the first sync");
  await switchTo(own, named1, `CREATE PUBLICATION ${named1.publication} FOR TABLE items`, "Mason's own → a named one");
  assert.equal(psql(url, `SELECT count(*) FROM pg_publication WHERE pubname = '${own.publication}'`), "0", "Mason's own publication is dropped with the switch");
  await switchTo(named1, named2, `CREATE PUBLICATION ${named2.publication} FOR TABLE items`, "a named one → another");
  await switchTo(named2, own, null, "a named one → Mason's own");
  // the same switch, with the run dying the moment its new slot is made: the next start still catches the table up
  await switchTo(own, named1, null, "Mason's own → a named one, the run dying once its slot is made", true);
  await switchTo(named1, named2, null, "a named one → another, the run dying once its slot is made", true);
  await switchTo(named2, own, null, "a named one → Mason's own, the run dying once its slot is made", true);
  // the named ones are their owner's: never dropped
  assert.equal(psql(url, `SELECT string_agg(pubname, ',' ORDER BY pubname) FROM pg_publication`), [named1.publication, own.publication, named2.publication].sort().join(","));
  assert.equal(psql(url, `SELECT count(*) FROM pg_replication_slots WHERE slot_name LIKE '${tag}_ps%'`), "1", "one slot, the run's: the one before is gone");
});

// ISSUE 1247: A PUBLICATION NAMED WHILE THE RUN IS UP (from the web page, or `mason publication`) is read at once, with
// no restart, as a start reads it (`staleReplication`, issue 893): the slot made under the one read before is dropped,
// with Mason's own publication when that was it, made anew under the new one, and each replicated table caught up by one
// poll. A transaction open across the switch loses nothing, and the stream goes on. The owner's publication is never
// dropped.
test("a publication named while the run is up is read at once: the slot made anew, the table caught up by one poll, a transaction open across it lost nothing (issue 1247)", { skip }, async () => {
  const db = `${tag}_live`, url = urlOf(db);
  psql(adminUrl!, `CREATE DATABASE ${db}`);
  psql(url, "CREATE TABLE items (id int PRIMARY KEY, v text); INSERT INTO items SELECT g, 'v' || g FROM generate_series(1, 20) g");
  const parsed = parseSource(url);
  if ("problem" in parsed) throw new Error(parsed.problem);
  const [ITEMS] = await tablesOf(parsed.source, ["public.items"]);
  const slot = `${tag}_live`;
  const own = { slot, publication: `${tag}_live_own`, owned: true };
  const named = { slot, publication: `${tag}_live_app`, owned: false };
  const logged: string[] = [];
  const recorded: boolean[] = [];
  const store = await DuckStore.open(path.join(dir, "live.db"), (l) => logged.push(l));
  const sync = new Sync(store, parsed.source, db, (l) => logged.push(l), 1_000, "replication", own, { onReplication: (made) => recorded.push(made) });
  const items = (): string => psql(url, "SELECT id, v FROM items ORDER BY 1");
  const equal = async (step: string, from: number): Promise<void> => {
    await sync.caughtUp(20_000).catch((e: unknown) => { throw new Error(`${step}: ${(e as Error).message}\n${logged.slice(from).join("\n")}`); });
    assert.equal(await rowsOf(store, "SELECT id, v FROM public.items ORDER BY 1"), items(), `items ${step}\n${logged.slice(from).join("\n")}`);
  };
  const said = async (line: RegExp, from: number, step: string): Promise<void> => {
    for (const until = Date.now() + 30_000; !logged.slice(from).some((l) => line.test(l));) {
      if (Date.now() > until) throw new Error(`${step}: never said ${line}:\n${logged.slice(from).join("\n")}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  let next = 100;
  /** the switch to `now` on the running sync, with a write transaction open across it, committed once it waits */
  const switchTo = async (now: typeof own, create: string | null, step: string): Promise<void> => {
    const from = logged.length;
    const open = spawn("psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1", url], { stdio: ["pipe", "ignore", "pipe"] });
    after(() => { if (open.exitCode === null) open.kill(); });
    let err = "";
    open.stderr.on("data", (d: Buffer) => { err += d.toString(); });
    const exited = new Promise<void>((resolve, reject) => open.on("exit", (code) => code === 0 ? resolve() : reject(new Error(`psql exited ${code}: ${err}`))));
    const a = next++, b = next++;
    open.stdin.write(`BEGIN; INSERT INTO items VALUES (${a}, 'open across ${step}'); UPDATE items SET v = 'updated across ${step}' WHERE id = 2; DELETE FROM items WHERE id = ${3 + a % 7}; SELECT pg_sleep(0);\n`);
    for (const until = Date.now() + 10_000; psql(url, `SELECT count(*) FROM pg_stat_activity WHERE datname = '${db}' AND backend_xid IS NOT NULL AND state = 'idle in transaction'`) === "0";) {
      if (Date.now() > until) throw new Error(`the open transaction never took its xid; psql said ${err}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    if (create !== null) psql(url, create);
    sync.usePublication(now);
    await new Promise((r) => setTimeout(r, 1_500));
    open.stdin.end(`INSERT INTO items VALUES (${b}, 'last of ${step}'); COMMIT;\n`);
    await exited;
    await said(new RegExp(`^reading publication ${now.publication}`), from, step);
    await equal(`after ${step}`, from);
    const lines = logged.slice(from);
    assert.ok(!lines.some((l) => /^synced /.test(l)), `not synced again whole at ${step}:\n${lines.join("\n")}`);
    assert.ok(lines.some((l) => l.startsWith(`made replication slot ${slot} at `)), `the slot is made anew at ${step}:\n${lines.join("\n")}`);
    assert.ok(lines.some((l) => /^caught up public\.items by one poll after the slot was made/.test(l)), `caught up by one poll at ${step}:\n${lines.join("\n")}`);
    // and the stream goes on past it
    psql(url, `INSERT INTO items VALUES (${next++}, 'after ${step}'); UPDATE items SET v = 'moved by ${step}' WHERE id = 1`);
    await equal(`streamed after ${step}`, from);
  };
  try {
    await sync.open();
    sync.setTables([ITEMS!]);
    await sync.once();
    await equal("after the first sync", 0);
    assert.deepEqual(recorded, [true]);
    await switchTo(named, `CREATE PUBLICATION ${named.publication} FOR TABLE items`, "own to named");
    assert.equal(psql(url, `SELECT count(*) FROM pg_publication WHERE pubname = '${own.publication}'`), "0", "Mason's own publication is dropped with the switch");
    assert.deepEqual(recorded, [true, false, true], "the run records the slot dropped, then made under the new one");
    // the same name again: nothing to do
    const before = logged.length;
    sync.usePublication(named);
    await sync.once();
    assert.ok(!logged.slice(before).some((l) => /slot/.test(l)), logged.slice(before).join("\n"));
    await switchTo(own, null, "named to own");
    assert.equal(psql(url, `SELECT count(*) FROM pg_publication WHERE pubname = '${named.publication}'`), "1", "the owner's publication is never dropped");
    assert.equal(psql(url, `SELECT count(*) FROM pg_replication_slots WHERE slot_name LIKE '${tag}_live%'`), "1", "one slot, the run's");
  } finally { await sync.stop(); await store.close(); }
});

// THE SECOND REVIEW OF PR 897: a slot made again while a table's copy and catch-up run beside it, with a transaction
// open across the slot's creation. Marked behind before the slot existed, the table's catch-up — queued behind its copy,
// polling while CREATE_REPLICATION_SLOT waited on the transaction — took that mark and ended it: the transaction then
// committed before the slot's start, and its insert, update and delete reached neither the poll nor the stream. No
// catch-up whose poll may precede the slot counts as the slot's: the table is caught up again once the slot exists.
// (Since issue 1212 a catch-up also waits for the transactions that write its table, so big's waits for the transaction
// too: its whole read's poll runs while the slot waits, and covers nothing.)
test("a slot made again while a table's catch-up runs beside it, a transaction open across the slot's creation: caught up again once the slot exists, nothing lost", { skip }, async () => {
  const db = `${tag}_sr`, url = urlOf(db);
  psql(adminUrl!, `CREATE DATABASE ${db}`);
  psql(url, "CREATE TABLE items (id int PRIMARY KEY, v text); INSERT INTO items SELECT g, 'v' || g FROM generate_series(1, 20) g; " +
    "CREATE TABLE big (id int PRIMARY KEY, v text, w text); INSERT INTO big SELECT g, 'b' || g, md5(g::text) FROM generate_series(1, 50) g");
  const parsed = parseSource(url);
  if ("problem" in parsed) throw new Error(parsed.problem);
  const [ITEMS, BIG] = await tablesOf(parsed.source, ["public.items", "public.big"]);
  const repl = { slot: `${tag}_sr`, publication: `${tag}_sr`, owned: true };
  const logged: string[] = [];
  const store = await DuckStore.open(path.join(dir, "sr.db"), (l) => logged.push(l));
  const copy = heldCopy("public.big", false);
  const sync = new Sync(store, parsed.source, db, (l) => logged.push(l), 1_000, "replication", repl, { onChunk: copy.onChunk });
  const open = spawn("psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1", url], { stdio: ["pipe", "ignore", "pipe"] });
  after(() => { if (open.exitCode === null) open.kill(); });
  let err = "";
  open.stderr.on("data", (d: Buffer) => { err += d.toString(); });
  const exited = new Promise<void>((resolve, reject) => open.on("exit", (code) => code === 0 ? resolve() : reject(new Error(`psql exited ${code}: ${err}`))));
  const until = async (what: string, f: () => boolean, from: number): Promise<void> => {
    for (const end = Date.now() + 60_000; !f(); await new Promise((r) => setTimeout(r, 50))) if (Date.now() > end) throw new Error(`${what} did not happen in 60 s:\n${logged.slice(from).join("\n")}`);
  };
  try {
    await sync.open();
    sync.setTables([ITEMS!, BIG!]);
    await sync.once();
    await sync.caughtUp();
    // big read again whole (a column left out), its copy held until the slot's creation waits
    const from = logged.length;
    copy.hold();
    void sync.setTables([ITEMS!, { ...BIG!, columns: BIG!.columns.filter((c) => c.name !== "w") }]);
    sync.kick();
    await until("big's copy held", () => copy.held(), from);
    // T: open across the slot's creation
    open.stdin.write("BEGIN; INSERT INTO big VALUES (-1, 'T insert', 'x'); UPDATE big SET v = 'T updated' WHERE id = 5; DELETE FROM big WHERE id = 6; " +
      "INSERT INTO items VALUES (-1, 'T'); UPDATE items SET v = 'T updated' WHERE id = 2;\n");
    for (const end = Date.now() + 10_000; psql(url, `SELECT count(*) FROM pg_stat_activity WHERE datname = '${db}' AND backend_xid IS NOT NULL AND state = 'idle in transaction'`) === "0";) {
      if (Date.now() > end) throw new Error(`the open transaction never took its xid; psql said ${err}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    // the slot dropped under the run (an invalidation, an operator's drop), then a pass makes it again
    for (let i = 0; psql(adminUrl!, `SELECT count(*) FROM pg_replication_slots WHERE slot_name = '${repl.slot}'`) !== "0"; i++) {
      psql(adminUrl!, `SELECT pg_terminate_backend(active_pid) FROM pg_replication_slots WHERE slot_name = '${repl.slot}' AND active`);
      psql(adminUrl!, `SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = '${repl.slot}' AND NOT active`);
      if (i > 200) throw new Error("the slot could not be dropped");
      await new Promise((r) => setTimeout(r, 50));
    }
    sync.kick();
    await until("CREATE_REPLICATION_SLOT waiting on the open transaction", () =>
      psql(adminUrl!, `SELECT count(*) FROM pg_stat_activity WHERE datname = '${db}' AND backend_type = 'walsender' AND query LIKE 'CREATE_REPLICATION_SLOT%'`) !== "0", from);
    // big's copy and its catch-up poll run while the slot waits: before the transaction commits. Since issue 1212 that
    // poll covers nothing while T, which writes big, is open: big is swapped in still behind, and its catch-up waits
    // for T, said, before it polls again
    copy.release();
    await until("big's catch-up waiting for T while the slot waits", () => logged.slice(from).some((l) => l.startsWith("public.big: a transaction that writes it is open on the database")), from);
    assert.ok(!logged.slice(from).some((l) => l.startsWith("made replication slot")), `the slot is not made yet:\n${logged.slice(from).join("\n")}`);
    open.stdin.end("COMMIT;\n");
    await exited;
    await until("the slot made", () => logged.slice(from).some((l) => l.startsWith(`made replication slot ${repl.slot} at `)), from);
    await sync.caughtUp(30_000);
    const said = `\n${logged.slice(from).join("\n")}`;
    assert.equal(await rowsOf(store, "SELECT id, v FROM public.big ORDER BY 1"), psql(url, "SELECT id, v FROM big ORDER BY 1"), `big after the slot was made again${said}`);
    assert.equal(await rowsOf(store, "SELECT id, v FROM public.items ORDER BY 1"), psql(url, "SELECT id, v FROM items ORDER BY 1"), `items after the slot was made again${said}`);
    // and the stream goes on past it
    psql(url, "INSERT INTO big VALUES (-2, 'after', 'y'); UPDATE items SET v = 'after' WHERE id = 3");
    await sync.caughtUp(30_000);
    assert.equal(await rowsOf(store, "SELECT id, v FROM public.big ORDER BY 1"), psql(url, "SELECT id, v FROM big ORDER BY 1"), `big streamed after${said}`);
    assert.equal(await rowsOf(store, "SELECT id, v FROM public.items ORDER BY 1"), psql(url, "SELECT id, v FROM items ORDER BY 1"), `items streamed after${said}`);
  } finally {
    copy.release();
    await sync.stop();
    await store.close();
  }
});

// THE THIRD REVIEW OF PR 897: the marks written again once a slot made anew exists failed (one throw injected into that
// write), and the flag that keeps a catch-up from ending a mark while a slot is made stayed set for the rest of the run:
// the table's catch-up polled the whole table again and again and never joined the stream. The flag clears whatever
// happens, the failure is said, and the table is caught up once and streamed.
test("a slot made again whose tables' marks cannot be written again once it exists: said, and the tables are still caught up once and streamed", { skip }, async () => {
  const db = `${tag}_rm`, url = urlOf(db);
  psql(adminUrl!, `CREATE DATABASE ${db}`);
  psql(url, "CREATE TABLE items (id int PRIMARY KEY, v text); INSERT INTO items SELECT g, 'v' || g FROM generate_series(1, 20) g");
  const parsed = parseSource(url);
  if ("problem" in parsed) throw new Error(parsed.problem);
  const [ITEMS] = await tablesOf(parsed.source, ["public.items"]);
  const repl = { slot: `${tag}_rm`, publication: `${tag}_rm`, owned: true };
  const logged: string[] = [];
  const store = await DuckStore.open(path.join(dir, "rm.db"), (l) => logged.push(l));
  const sync = new Sync(store, parsed.source, db, (l) => logged.push(l), 1_000, "replication", repl);
  const writer = store.writer as unknown as { run: (sql: string, params?: unknown) => Promise<unknown> };
  const run = writer.run.bind(writer);
  try {
    await sync.open();
    sync.setTables([ITEMS!]);
    await sync.once();
    await sync.caughtUp();
    // the slot dropped under the run; changes made while there is none, which only the catch-up can read
    const from = logged.length;
    for (let i = 0; psql(adminUrl!, `SELECT count(*) FROM pg_replication_slots WHERE slot_name = '${repl.slot}'`) !== "0"; i++) {
      psql(adminUrl!, `SELECT pg_terminate_backend(active_pid) FROM pg_replication_slots WHERE slot_name = '${repl.slot}' AND active`);
      psql(adminUrl!, `SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = '${repl.slot}' AND NOT active`);
      if (i > 200) throw new Error("the slot could not be dropped");
      await new Promise((r) => setTimeout(r, 50));
    }
    psql(url, "INSERT INTO items VALUES (-1, 'no slot'); UPDATE items SET v = 'no slot' WHERE id = 2; DELETE FROM items WHERE id = 3");
    // the slot's record is written twice when it is made again: before the slot, then once it exists — the second fails
    let records = 0;
    writer.run = (sql: string, params?: unknown) => {
      if (sql.startsWith(`INSERT OR REPLACE INTO _mason.stream_state VALUES ($1, '0/0'`) && ++records === 2) return Promise.reject(new Error("the re-mark failed (injected by the test)"));
      return run(sql, params);
    };
    sync.kick();
    for (const end = Date.now() + 60_000; records < 2; await new Promise((r) => setTimeout(r, 50))) if (Date.now() > end) throw new Error(`the slot was not made again:\n${logged.slice(from).join("\n")}`);
    writer.run = run;
    await sync.caughtUp(30_000).catch((e: unknown) => { throw new Error(`${(e as Error).message}\n${logged.slice(from).join("\n")}`); });
    const said = `\n${logged.slice(from).join("\n")}`;
    assert.equal((sync as unknown as { makingSlot: boolean }).makingSlot, false, `the flag is cleared${said}`);
    assert.equal(await rowsOf(store, "SELECT id, v FROM public.items ORDER BY 1"), psql(url, "SELECT id, v FROM items ORDER BY 1"), `items after the slot was made again${said}`);
    assert.ok(logged.slice(from).some((l) => l.startsWith(`replication slot ${repl.slot}: its tables' catch-ups could not be recorded again after it was made`)), `the failure is said${said}`);
    // caught up ONCE, then streamed
    psql(url, "INSERT INTO items VALUES (-2, 'streamed'); UPDATE items SET v = 'streamed' WHERE id = 4");
    await sync.caughtUp(30_000);
    assert.equal(await rowsOf(store, "SELECT id, v FROM public.items ORDER BY 1"), psql(url, "SELECT id, v FROM items ORDER BY 1"), `items streamed after${said}`);
    assert.equal(logged.slice(from).filter((l) => /^poll: /.test(l)).length, 1, `one catch-up poll, never polled again and again${said}`);
  } finally {
    writer.run = run;
    await sync.stop();
    await store.close();
  }
});

// ISSUE 908: the stream's restart and the next pass shared one timer, and a kick clears the pass's timer. A slot dropped
// under the run fails the stream, which waits before it starts again; a kick inside that wait ran a pass that made the
// slot again but could not start the stream yet (too soon), and nothing was left to start it later. The replicated
// tables then stayed as they were for the rest of the run. Here the kick lands inside the wait on purpose: the stream
// must start again by itself, say it is not running meanwhile, and bring the changes made after it.
test("a slot dropped under the run, with a pass kicked while the stream waits to start again: the stream starts again and later changes arrive", { skip }, async () => {
  const db = `${tag}_kw`, url = urlOf(db);
  psql(adminUrl!, `CREATE DATABASE ${db}`);
  psql(url, "CREATE TABLE items (id int PRIMARY KEY, v text); INSERT INTO items SELECT g, 'v' || g FROM generate_series(1, 20) g");
  const parsed = parseSource(url);
  if ("problem" in parsed) throw new Error(parsed.problem);
  const [ITEMS] = await tablesOf(parsed.source, ["public.items"]);
  const repl = { slot: `${tag}_kw`, publication: `${tag}_kw`, owned: true };
  const logged: string[] = [];
  const store = await DuckStore.open(path.join(dir, "kw.db"), (l) => logged.push(l));
  // a 4 s interval: the stream's first restart waits 4 s, so the pass kicked below ends well inside that wait
  const sync = new Sync(store, parsed.source, db, (l) => logged.push(l), 4_000, "replication", repl);
  const until = async (what: string, f: () => boolean, from: number, ms = 60_000): Promise<void> => {
    for (const end = Date.now() + ms; !f(); await new Promise((r) => setTimeout(r, 50))) if (Date.now() > end) throw new Error(`${what} did not happen in ${ms / 1000} s:\n${logged.slice(from).join("\n")}`);
  };
  try {
    await sync.open();
    sync.setTables([ITEMS!]);
    await sync.once();
    await sync.caughtUp();
    const from = logged.length;
    for (let i = 0; psql(adminUrl!, `SELECT count(*) FROM pg_replication_slots WHERE slot_name = '${repl.slot}'`) !== "0"; i++) {
      psql(adminUrl!, `SELECT pg_terminate_backend(active_pid) FROM pg_replication_slots WHERE slot_name = '${repl.slot}' AND active`);
      psql(adminUrl!, `SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = '${repl.slot}' AND NOT active`);
      if (i > 200) throw new Error("the slot could not be dropped");
      await new Promise((r) => setTimeout(r, 50));
    }
    await until("the stream's failure", () => logged.slice(from).some((l) => l.includes("the stream starts again in")), from);
    const failedAt = Date.now();
    // the kick lands inside the stream's wait: its pass makes the slot again, too soon to start the stream
    sync.kick();
    await until("the slot made again", () => logged.slice(from).some((l) => l.startsWith(`made replication slot ${repl.slot} at `)), from);
    while ((sync as unknown as { running: Promise<void> | null }).running !== null) await (sync as unknown as { running: Promise<void> }).running;
    const down = await sync.streamStatus();
    const said = (): string => `\n${logged.slice(from).join("\n")}`;
    assert.ok(Date.now() - failedAt < 3_500, `the kicked pass ended inside the stream's wait, so the test drives the case it names${said()}`);
    // mason status says the stream is not running, and why (src/cli/commands.ts renders `failure` as "not running: …")
    assert.equal(down?.running, false, `the stream is not running inside its wait${said()}`);
    assert.ok(down?.failure !== null && down?.failure !== undefined, `its failure and restart time are said while it waits${said()}`);
    // changes made while it is down, then the stream starts again by itself and brings them, and those after
    psql(url, "INSERT INTO items VALUES (-1, 'while down'); UPDATE items SET v = 'while down' WHERE id = 2; DELETE FROM items WHERE id = 3");
    await until("the stream running again", () => (sync as unknown as { stream: unknown }).stream !== null, from, 30_000);
    await sync.caughtUp(30_000);
    assert.equal(await rowsOf(store, "SELECT id, v FROM public.items ORDER BY 1"), psql(url, "SELECT id, v FROM items ORDER BY 1"), `items after the stream started again${said()}`);
    psql(url, "INSERT INTO items VALUES (-2, 'streamed'); UPDATE items SET v = 'streamed' WHERE id = 4");
    await sync.caughtUp(30_000);
    assert.equal(await rowsOf(store, "SELECT id, v FROM public.items ORDER BY 1"), psql(url, "SELECT id, v FROM items ORDER BY 1"), `items streamed after${said()}`);
    assert.equal((await sync.streamStatus())?.running, true, `the stream runs${said()}`);
  } finally {
    await sync.stop();
    await store.close();
  }
});

test("a named publication that cannot carry the copy is refused in the developer's words with the way out: a narrower column list, no delete, a typo", { skip }, async () => {
  const db = `${tag}_q`, url = urlOf(db);
  psql(adminUrl!, `CREATE DATABASE ${db}`);
  psql(url, "CREATE TABLE a (id int PRIMARY KEY, v text, extra text); CREATE TABLE b (id int PRIMARY KEY, v text); " +
    "INSERT INTO a VALUES (1, 'a', 'x'); INSERT INTO b VALUES (1, 'b'); " +
    "CREATE PUBLICATION narrow FOR TABLE a (id, v), b; CREATE PUBLICATION nodel FOR TABLE a, b WITH (publish = 'insert, update'); CREATE PUBLICATION everything FOR ALL TABLES");
  const parsed = parseSource(url);
  if ("problem" in parsed) throw new Error(parsed.problem);
  const [A, B] = await tablesOf(parsed.source, ["public.a", "public.b"]);
  const run = async (publication: string, slot: string): Promise<{ states: ReturnType<Sync["state"]>; logged: string[] }> => {
    const logged: string[] = [];
    const store = await DuckStore.open(path.join(dir, `q-${slot}.db`), (l) => logged.push(l));
    const sync = new Sync(store, parsed.source, db, (l) => logged.push(l), 1_000, "replication", { slot: `${tag}_${slot}`, publication, owned: false });
    try {
      await sync.open(); sync.setTables([A!, B!]); await sync.once();
      // a refused run has no stream to wait for
      if (sync.state().some((s) => s.phase === "copied")) await sync.caughtUp();
      return { states: sync.state(), logged };
    }
    finally { await sync.stop(); await store.close(); }
  };
  const before = psql(url, "SELECT pubname, xmin FROM pg_publication ORDER BY 1") + psql(url, "SELECT prpubid, prrelid, xmin FROM pg_publication_rel ORDER BY 1, 2");

  // a column list without a copied column: that table is refused, naming the column, with the statements that widen it
  const narrow = await run("narrow", "q1");
  const a = narrow.states.find((s) => s.source === "public.a")!;
  assert.equal(a.phase, "failed");
  assert.match(a.error!, /\n {2}missing: public\.a columns extra \(read by Mason's sync\)\n/);
  assert.match(a.error!, /\n {2}BEGIN;\n {2}ALTER PUBLICATION narrow DROP TABLE public\.a;\n {2}ALTER PUBLICATION narrow ADD TABLE\n {4}public\.a;\n {2}COMMIT;\n/);
  assert.deepEqual(narrow.states.filter((s) => s.source === "public.b").map((s) => [s.phase, s.error]), [["copied", null]], "the other table is copied and streamed");

  // no delete published: the run is refused by name before any slot is made
  const nodel = await run("nodel", "q2");
  for (const s of nodel.states) {
    assert.equal(s.phase, "failed");
    assert.match(s.error!, /^replication: publication nodel does not carry what Mason's synced table holds\./);
    assert.match(s.error!, /it publishes insert, update; the change reader needs insert, update and delete/);
    assert.match(s.error!, /\n {2}ALTER PUBLICATION nodel SET \(publish = 'insert, update, delete'\);\n/);
  }
  assert.equal(psql(url, `SELECT count(*) FROM pg_replication_slots WHERE slot_name = '${tag}_q2'`), "0", "refused before the slot");

  // a publication that does not exist: refused, listing the database's publications (a typo)
  const typo = await run("narow", "q3");
  assert.match(typo.states[0]!.error!, /Found: no publication named narow\. Publications on this database: everything, narrow, nodel\./);

  // FOR ALL TABLES carries every table
  const all = await run("everything", "q4");
  assert.deepEqual(all.states.map((s) => [s.source, s.phase, s.error]), [["public.a", "copied", null], ["public.b", "copied", null]], all.logged.join("\n"));
  assert.equal(psql(url, "SELECT pubname, xmin FROM pg_publication ORDER BY 1") + psql(url, "SELECT prpubid, prrelid, xmin FROM pg_publication_rel ORDER BY 1, 2"), before, "no publication was altered");
});

// THE STREAM IS VISIBLE WHILE IT RUNS (the test server's first replication run printed one stream line in 35 minutes,
// "streaming no table yet … applied through 0/0", and mason status showed no position, lag or count). A table's join is
// said with the position it joins at, and its leaving with why; the stream's state (what mason status and wait render)
// moves with each change, its lag right after one is the change's age, and its counts are the changes made; a periodic
// line says what moved, and nothing while idle.
test("the stream says where it is: a table joins and leaves on a line with its position, and its state counts what it applied", { skip }, async () => {
  const db = `${tag}_v`, url = urlOf(db);
  psql(adminUrl!, `CREATE DATABASE ${db}`);
  psql(url, "CREATE TABLE a (id int PRIMARY KEY, v text); INSERT INTO a SELECT g, 'a' || g FROM generate_series(1, 10) g; " +
    "CREATE TABLE b (id int PRIMARY KEY, v text); INSERT INTO b SELECT g, 'b' || g FROM generate_series(1, 5) g");
  const parsed = parseSource(url);
  if ("problem" in parsed) throw new Error(parsed.problem);
  const [A, B] = await tablesOf(parsed.source, ["public.a", "public.b"]);
  const logged: string[] = [];
  const events: Array<{ kind: string; table: string | null; message: string }> = [];
  const store = await DuckStore.open(path.join(dir, "v.db"), (l) => logged.push(l));
  const sync = new Sync(store, parsed.source, db, (l) => logged.push(l), 1_000, "replication", { slot: `${tag}_v`, publication: `${tag}_v`, owned: true },
    { streamReportMs: 300, onEvent: (e) => { events.push(e); } });
  const status = async (): Promise<StreamStatus> => { const s = await sync.streamStatus(); assert.ok(s !== null, "replication mode has a stream status"); return s; };
  const table = (s: StreamStatus, source: string): StreamStatus["tables"][number] => s.tables.find((t) => t.table === source)!;
  const LSN = "[0-9A-F]+\\/[0-9A-F]+";
  try {
    await sync.open();
    sync.setTables([A!]);
    await sync.once();
    await sync.caughtUp();
    // THE JOIN, after the catch-up, with the position it joins at
    assert.ok(logged.some((l) => new RegExp(`^caught up public\\.a by one poll after its whole read: it joins the stream at ${LSN}, which carries what follows$`).test(l)), logged.join("\n"));
    const s0 = await status();
    assert.equal(s0.running, true);
    assert.deepEqual([table(s0, "public.a").state, table(s0, "public.a").applied], ["streamed", { inserts: 0, updates: 0, deletes: 0, truncates: 0 }]);
    assert.ok("lsn" in s0.database, `the database's position is read: ${JSON.stringify(s0.database)}`);
    // the WAL the slot holds, read on the same connection: a number and Postgres's status, never a 0 for unknown
    assert.ok("walHeldBytes" in s0.slotWal && s0.slotWal.walHeldBytes >= 0 && s0.slotWal.walStatus !== null && s0.slot === `${tag}_v`, `the slot's WAL is read: ${JSON.stringify(s0.slotWal)}`);

    // THE CHANGES MADE are what the state counts, the position moves, and the lag right after them is their age
    psql(url, "INSERT INTO a VALUES (11, 'x'), (12, 'y'), (13, 'z'); UPDATE a SET v = 'changed' WHERE id IN (1, 2); DELETE FROM a WHERE id = 3");
    await sync.caughtUp();
    const s1 = await status();
    assert.deepEqual(table(s1, "public.a").applied, { inserts: 3, updates: 2, deletes: 1, truncates: 0 }, "the changes made, as the database made them");
    assert.ok(parseLsn(s1.position) > parseLsn(s0.position), `the position moved: ${s0.position} → ${s1.position}`);
    assert.ok(parseLsn(s1.applied) > parseLsn(s0.applied), `the position applied (_mason.stream_state) moved: ${s0.applied} → ${s1.applied}`);
    assert.ok(s1.lastBatch !== null && s1.lag.seconds !== null && s1.lag.seconds < 3, `the newest change applied is seconds old: ${JSON.stringify(s1.lag)}`);
    assert.ok(Date.parse(s1.lastBatch.appliedAt) >= Date.parse(s1.lastBatch.committedAt), "applied after its commit");
    assert.equal(typeof s1.lag.bytes, "number");

    // THE PERIODIC LINE says what moved since the last one, and nothing while idle
    await until(() => logged.some((l) => new RegExp(`^replication: applied through ${LSN} · in the last [\\d.]+ s: public\\.a 3 added, 2 updated, 1 deleted · [\\d,]+ bytes behind the database; the newest change applied was committed`).test(l)),
      "the periodic line", logged, 5_000);
    // and ONE scheduled-sync event a table for it (src/duck/events.ts `streamed`), never one a batch
    assert.deepEqual(events.filter((e) => e.kind === "streamed").map((e) => `${e.table} ${e.message.replace(/in the last [\d.]+ s$/, "in the last # s")}`),
      ["public.a streamed 3 added, 2 updated, 1 deleted in the last # s"], JSON.stringify(events));
    const idleFrom = logged.length, idleEvents = events.length;
    await new Promise((r) => setTimeout(r, 1_200));
    assert.deepEqual(logged.slice(idleFrom).filter((l) => /^replication: applied through /.test(l)), [], "silent while idle");
    assert.deepEqual(events.slice(idleEvents).filter((e) => e.kind === "streamed"), [], "no streamed event while idle");

    // AN IDLE HEALTHY STREAM IS NEVER BEHIND (issue 254): the keepalive it asks for every 10 s says it has everything,
    // so its synced data's age (kept.syncedAt) stays far under what a streamed table promises — sampled over 25 s
    const r = await import("../../src/cli/readiness.ts") as unknown as { tableSync: (c: unknown, now: number) => { state: string; asOf: string | null; promisedSeconds: number | null } };
    let oldest = 0;
    for (let i = 0; i < 25; i++) {
      const now = Date.now(), a = sync.state().find((x) => x.source === "public.a")!, facts = r.tableSync(a, now);
      assert.equal(facts.state, "synced", `idle ${i} s: ${JSON.stringify(facts)}`);
      oldest = Math.max(oldest, (now - Date.parse(facts.asOf!)) / 1000);
      await new Promise((res) => setTimeout(res, 1_000));
    }
    assert.ok(oldest < 15, `an idle stream says it has everything at least every 10 s: the oldest age seen was ${oldest} s`);
    assert.equal(r.tableSync(sync.state().find((x) => x.source === "public.a")!, Date.now()).promisedSeconds, 120);

    // A TABLE ADDED joins after its catch-up; a TRUNCATE is counted
    sync.setTables([A!, B!]);
    await sync.once();
    await sync.caughtUp();
    assert.ok(logged.some((l) => new RegExp(`^caught up public\\.b by one poll after its whole read: it joins the stream at ${LSN}, which carries what follows$`).test(l)), logged.join("\n"));
    psql(url, "TRUNCATE b; INSERT INTO b VALUES (1, 'again')");
    await sync.caughtUp();
    assert.deepEqual(table(await status(), "public.b").applied, { inserts: 1, updates: 0, deletes: 0, truncates: 1 });

    // A TABLE REMOVED leaves the stream, said with why
    const from = logged.length;
    sync.setTables([B!]);
    await sync.once();
    assert.ok(logged.slice(from).some((l) => new RegExp(`^public\\.a leaves the stream at ${LSN}: it is no longer added`).test(l)), logged.slice(from).join("\n"));
    assert.deepEqual((await status()).tables.map((t) => [t.table, t.state]), [["public.b", "streamed"]]);
    assert.equal(logged.filter((l) => / (joins|leaves) the stream /.test(l)).length, 3, `a line per join and leave, never per batch:\n${logged.join("\n")}`);
  } finally {
    await sync.stop();
    await store.close();
  }
});

/** The tables `pick` wrote, set as a run sets them after `mason add`: each entry confirmed, written against the columns
 *  as they are now, so a column an earlier pick left out is synced again (src/duck/column-identity.ts) */
const setPicked = (sync: Sync, tables: AddedTable[]): Promise<void> => sync.setTables(tables, { confirmed: tables.map((t) => ({ table: t.source, shape: t.shape })) });

/**
 * THE PROJECT AFTER `mason add <table> --columns …` (null: every column): its sources file written as the CLI writes it
 * (one entry per table, spliced in) and read back as `mason start` reads it (`readSource`, then `addedTables`).
 */
async function pick(source: Source, folder: string, picks: ReadonlyArray<readonly [string, readonly string[] | null] | readonly [string, null, readonly string[]]>): Promise<AddedTable[]> {
  const c = await connectSource(source);
  if ("failure" in c) throw new Error(c.failure.message);
  let facts;
  try { facts = await readSourceFacts(c.pg); } finally { c.pg.close(); }
  // every table this file streams is replicated: the file's top sync: says so (a polled or off table is written so)
  let text = newSourceText(source.url, [], { mode: "replication" });
  // [table, columns] syncs those (null: every column); [table, null, exclude] every column but those
  for (const [n, cols, exclude] of picks) {
    const r = withTable(text, { name: entryName(n), table: n, columns: cols === null ? null : [...cols], exclude: exclude === undefined ? [] : [...exclude], key: null });
    if ("problem" in r) throw new Error(r.problem);
    text = r.text;
  }
  fs.rmSync(sourcesDir(folder), { recursive: true, force: true });
  fs.mkdirSync(sourcesDir(folder), { recursive: true });
  fs.writeFileSync(path.join(sourcesDir(folder), "app.yml"), text);
  const read = readSource(folder, folder, {});
  if (!("tables" in read)) throw new Error(read.message);
  const added = addedTables(read as ProjectSource, facts.tables, source.database, folder);
  if (!Array.isArray(added)) throw new Error(`${added.message}\n${added.why ?? ""}`);
  return added;
}

// A STREAM CHANGE IS WRITTEN AS THE COPY'S COLUMNS, NEVER THE PUBLICATION'S OR THE SOURCES FILE'S OF THE MOMENT (the
// box: a column was removed from a streamed table's entry in the sources file and restored while its re-copy ran; the changes held during the
// catch-up were written naming a column the new copy did not have — `Binder Error: Referenced column … not found` — and
// the table was then neither streamed nor copied again, for good). A publication carrying every column streams a table
// whose entry copies fewer: the copy's own column list decides every write. And an entry that changed while its table was
// copied is copied again at once, never left for a pass that may not come (replication runs one only when kicked).
test("a table's columns changed in the sources file while its table copies: copied again at once; narrowed, every change is written as the copy's columns", { skip }, async () => {
  const db = `${tag}_n`, url = urlOf(db);
  psql(adminUrl!, `CREATE DATABASE ${db}`);
  // its size decides nothing: each step that must land WHILE a copy runs holds that copy (`hold` below); `big` out of
  // line: an UPDATE of another column leaves it unchanged-TOAST in the stream. The publication carries EVERY column,
  // whatever the sources file copies
  const ROWS = 20_000;
  psql(url, "CREATE TABLE t (id int PRIMARY KEY, v text, big text, dropme text); ALTER TABLE t ALTER COLUMN big SET STORAGE EXTERNAL; CREATE TABLE stop_writing (x int); " +
    `INSERT INTO t SELECT g, repeat(md5(g::text), 16), CASE WHEN g <= 20 THEN repeat(md5(g::text), 200) END, 'd' || g FROM generate_series(1, ${ROWS}) g ORDER BY (g::bigint * 7919) % ${ROWS}; ` +
    "CREATE PUBLICATION every_column FOR TABLE t");
  const parsed = parseSource(url);
  if ("problem" in parsed) throw new Error(parsed.problem);
  const folder = path.join(dir, "n-project");
  const FULL = ["id", "v", "big", "dropme"], NARROW = ["id", "v", "big"];
  const logged: string[] = [];
  const store = await DuckStore.open(path.join(dir, "n.db"), (l) => logged.push(l), { memoryLimit: "64MB" });
  // A COPY HELD BY THE TEST (`heldCopy`, armed only when a step needs it): from `copyOfT.hold()` to `copyOfT.release()`
  // every chunk of public.t's copy waits inside its transaction, so what the test does meanwhile lands DURING the copy
  // whatever the machine's speed (a narrowed copy that ended first left the restored entry nothing to copy again)
  const copyOfT = heldCopy("public.t", false);
  const sync = new Sync(store, parsed.source, db, (l) => logged.push(l), 1_000, "replication", { slot: `${tag}_n`, publication: "every_column", owned: false }, { onChunk: copyOfT.onChunk });
  const reader = await store.instance.connect();
  const read = async (sql: string): Promise<string> => ((await reader.runAndReadAll(sql)).getRowsJS() as unknown[][]).map((r) => r.map((x) => x === null ? "" : String(x)).join("\t")).join("\n");
  const since = (from: number, re: RegExp): number => logged.slice(from).filter((l) => re.test(l)).length;
  // the source projected to the columns the sources file copies, against DuckDB's copy (which holds no other)
  const same = async (cols: readonly string[], step: string, from: number): Promise<void> => {
    await sync.caughtUp();
    const list = cols.map((c) => c === "id" ? c : `coalesce(md5(${c}), '-')`).join(", ");
    assert.equal(await read(`SELECT column_name FROM information_schema.columns WHERE table_catalog = current_database() AND table_schema = 'public' AND table_name = 't' ORDER BY ordinal_position`), cols.join("\n"), `the copy holds the sources file's columns, no other (${step})`);
    assert.equal(await read(`SELECT count(*), count(DISTINCT id) FROM public.t`), psql(url, "SELECT count(*), count(DISTINCT id) FROM t"), `${step}\n${logged.slice(from).join("\n")}`);
    // the rows the changes touched, by key: each one DuckDB and the source disagree on, both ways
    const where = `id <= 40 OR id > ${ROWS} OR v LIKE 'changed%' OR v LIKE 'trickle%'`;
    const duck = (await read(`SELECT ${list} FROM public.t WHERE ${where} ORDER BY id`)).split("\n"), pg = psql(url, `SELECT ${list} FROM t WHERE ${where} ORDER BY id`).split("\n");
    assert.deepEqual({ onlyInDuckDB: duck.filter((l) => !pg.includes(l)), onlyInTheSource: pg.filter((l) => !duck.includes(l)) }, { onlyInDuckDB: [], onlyInTheSource: [] }, `${step}\n${logged.slice(from).join("\n")}`);
  };
  // the app writing all along: one committed UPDATE every 50 ms (so some are held while a catch-up polls), until told
  const trickle = spawn("psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1", url, "-c",
    `DO $$ BEGIN FOR i IN 1..2400 LOOP EXIT WHEN EXISTS (SELECT 1 FROM stop_writing); UPDATE t SET v = 'trickle ' || i, dropme = 'td ' || i WHERE id = 21 + (i * 7919) % ${ROWS - 21}; COMMIT; PERFORM pg_sleep(0.05); END LOOP; END $$`],
    { stdio: ["ignore", "ignore", "pipe"] });
  const trickled = new Promise<void>((resolve, reject) => trickle.on("exit", (code) => code === 0 ? resolve() : reject(new Error(`the writing app exited ${code}`))));
  after(() => { if (trickle.exitCode === null) trickle.kill(); });
  try {
    await sync.open();
    void setPicked(sync, await pick(parsed.source, folder, [["public.t", FULL]]));
    await sync.once();
    await sync.caughtUp();

    // THE TEST SERVER'S SEQUENCE: a column removed from the sources file, and restored while the narrowed copy runs
    let from = logged.length;
    copyOfT.hold();
    void setPicked(sync, await pick(parsed.source, folder, [["public.t", NARROW]]));
    await until(copyOfT.held, "the narrowed copy held in its chunks", logged);
    // restored while the narrowed copy is held: it cannot have ended first
    void setPicked(sync, await pick(parsed.source, folder, [["public.t", FULL]]));
    copyOfT.release();
    await until(() => since(from, /^caught up public\.t by one poll after its whole read/) > 0, "copied again and caught up", logged, 120_000);
    assert.equal(since(from, /^synced public\.t:/), 2, `the narrowed copy, then the restored one at once\n${logged.slice(from).join("\n")}`);
    assert.equal(since(from, /could not be applied|failed/), 0, logged.slice(from).join("\n"));
    psql(url, "INSERT INTO stop_writing VALUES (1)");
    await trickled;
    await same(FULL, "a column removed and restored while its table copied", from);

    // NARROWED, under a publication that still sends the column: what changes during the copy, and after it
    from = logged.length;
    copyOfT.hold();
    void setPicked(sync, await pick(parsed.source, folder, [["public.t", NARROW]]));
    // the narrowed copy's snapshot is pinned and its chunks wait: the changes below are made DURING it
    await until(copyOfT.held, "the narrowed copy held in its chunks", logged);
    const changes = (n: number): string => `INSERT INTO t VALUES (${ROWS + n}, 'new ${n}', NULL, 'dn'); ` +
      // one touching only the column the copy lacks, one leaving the TOASTed value unchanged, a delete
      `UPDATE t SET dropme = 'only the dropped column ${n}' WHERE id = ${n}; UPDATE t SET v = 'changed ${n}' WHERE id = ${n + 1}; DELETE FROM t WHERE id = ${n + 2}`;
    psql(url, changes(3));
    copyOfT.release();
    await until(() => since(from, /^caught up public\.t by one poll after its whole read/) > 0, "the narrowed copy caught up", logged, 120_000);
    await same(NARROW, "narrowed, the changes during its copy caught up", from);
    psql(url, changes(7));
    await same(NARROW, "narrowed, the next batch", from);
    assert.equal(since(from, /could not be applied|failed/), 0, logged.slice(from).join("\n"));
  } finally {
    // first: a stop interrupts DuckDB's statements, never the test's hold
    copyOfT.release();
    // a test that failed early stops the writing app too; its own exit code is that failure's to explain, not this one's
    if (trickle.exitCode === null) { psql(url, "INSERT INTO stop_writing VALUES (1)"); await trickled.catch((e: unknown) => { console.error(`the writing app: ${String(e)}`); }); }
    reader.closeSync();
    await sync.stop();
    await store.close();
  }
});

// A BATCH HOLDS A TABLE'S CHANGES OF ONE STAY IN THE STREAM (`StreamedTable.stay`): a stay ends when the table leaves it or
// its copy is swapped, and what it decoded is covered by the copy and the catch-up that follow. A batch decoded across a
// swap was told apart by the columns of its FIRST change alone, so with two copies inside one flush (a sources file edited
// and restored; CI, 0.2 s each) each order was a failure of its own:
//   - the columns the first change had, the copy's again by the flush: its rows, in two shapes, failed the held
//     changes' apply (`VALUES lists must all be the same length`), and the table waited out a 5-minute back-off;
//   - the columns of a copy gone by the flush: the whole batch dropped, the changes made after the catch-up's poll with it;
//   - the same columns, a change the stream passed over between: an old change replayed over the poll that read a newer.
// Each order forced here: the flush held open, the sync stopped at the swap and after the catch-up's poll, so what is
// written lands between them whatever the machine's speed.
test("a batch open across a table's copies keeps only what it decoded since the last: no two shapes, no change lost, none replayed over a newer poll", { skip }, async () => {
  const db = `${tag}_stay`, url = urlOf(db);
  psql(adminUrl!, `CREATE DATABASE ${db}`);
  psql(url, "CREATE TABLE t (id int PRIMARY KEY, v text, dropme text); INSERT INTO t SELECT g, 'v' || g, 'd' || g FROM generate_series(1, 50) g; CREATE PUBLICATION every_column FOR TABLE t");
  const parsed = parseSource(url);
  if ("problem" in parsed) throw new Error(parsed.problem);
  const folder = path.join(dir, "stay-project");
  const FULL = ["id", "v", "dropme"], NARROW = ["id", "v"];
  const logged: string[] = [];
  const store = await DuckStore.open(path.join(dir, "stay.db"), (l) => logged.push(l));
  const copyOfT = heldCopy("public.t", false);
  const sync = new Sync(store, parsed.source, db, (l) => logged.push(l), 1_000, "replication", { slot: `${tag}_stay`, publication: "every_column", owned: false }, { onChunk: copyOfT.onChunk });
  const reader = await store.instance.connect();
  const read = async (sql: string): Promise<string> => ((await reader.runAndReadAll(sql)).getRowsJS() as unknown[][]).map((r) => r.map(String).join("\t")).join("\n");
  const since = (from: number, re: RegExp): number => logged.slice(from).filter((l) => re.test(l)).length;
  // A PLACE THE SYNC STOPS AT once armed, until the test lets it go
  interface Stop { reached: boolean; go: () => void; released: Promise<void> }
  const armed = new Map<string, Stop>(), every: Stop[] = [];
  const arm = (place: string): Stop => {
    let go!: () => void;
    const released = new Promise<void>((r) => { go = r; });
    const s: Stop = { reached: false, go, released };
    armed.set(place, s); every.push(s);
    return s;
  };
  const pass = async (place: string): Promise<void> => {
    const s = armed.get(place);
    if (s === undefined) return;
    armed.delete(place);
    s.reached = true;
    await s.released;
  };
  const hooks = sync as unknown as { swap: (...a: unknown[]) => Promise<void>; poll: (...a: unknown[]) => Promise<unknown>; applyStreamed: (...a: unknown[]) => Promise<void>;
    stream: { flushMs: number; target: { tables: () => unknown } } | null };
  const swap = hooks.swap.bind(sync), poll = hooks.poll.bind(sync), applyStreamed = hooks.applyStreamed.bind(sync);
  hooks.swap = async (...a) => { await swap(...a); await pass("swap"); };
  hooks.poll = async (...a) => { const found = await poll(...a); await pass("poll"); return found; };
  let asked = 0, applied = 0, decoded = 0;
  hooks.applyStreamed = async (...a) => { asked++; await applyStreamed(...a); applied++; };
  const NEVER = 3_600_000;
  // written, and decoded by the stream (it reads the tables at each change): one in the batch held open
  const write = async (sql: string): Promise<void> => {
    const n = decoded;
    psql(url, sql);
    await until(() => decoded > n, `the stream decoded ${sql}`, logged, 20_000);
  };
  // the batch applied at this commit, or a keepalive before it (then this change is the next batch's): on the writer's
  // turn the sync is stopped on, it is only asked for, ahead of the catch-up
  const flushAt = async (sql: string, reached: () => boolean): Promise<void> => {
    hooks.stream!.flushMs = 0;
    psql(url, sql);
    await until(reached, "the batch handed over", logged, 20_000);
    hooks.stream!.flushMs = NEVER;
  };
  const set = async (columns: readonly string[]): Promise<void> => { void setPicked(sync, await pick(parsed.source, folder, [["public.t", columns]])); };
  // the narrowed copy held; its columns restored, so the table is back in the stream until that copy's swap
  const narrowedThenRestored = async (from: number): Promise<void> => {
    copyOfT.hold();
    await set(NARROW);
    await until(copyOfT.held, "the narrowed copy held in its chunks", logged);
    await set(FULL);
    await until(() => since(from, /^public\.t joins the stream/) > 0, "the table back in the stream", logged, 20_000);
  };
  const caughtUpAndEqual = async (from: number, step: string): Promise<void> => {
    await until(() => since(from, /^caught up public\.t by one poll after its whole read/) > 0, `${step}: caught up`, logged, 20_000);
    hooks.stream!.flushMs = 500;
    await sync.caughtUp();
    hooks.stream!.flushMs = NEVER;
    assert.equal(await read("SELECT id, v, dropme FROM public.t ORDER BY id"), psql(url, "SELECT id, v, dropme FROM t ORDER BY id"), `${step}\n${logged.slice(from).join("\n")}`);
    assert.equal(since(from, /could not be applied|failed/), 0, logged.slice(from).join("\n"));
  };
  try {
    await sync.open();
    await set(FULL);
    await sync.once();
    await sync.caughtUp();
    hooks.stream!.flushMs = NEVER;
    const target = hooks.stream!.target, tables = target.tables.bind(target);
    target.tables = () => { decoded++; return tables(); };

    // ROWS OF TWO SHAPES: a change of each of three stays in one batch, the first's columns the copy's again by the flush
    let from = logged.length;
    await narrowedThenRestored(from);
    await write("UPDATE t SET v = 'in the stay before the narrowed swap' WHERE id = 1");
    const narrowed = arm("swap");
    copyOfT.release();
    await until(() => narrowed.reached, "the narrowed copy's swap", logged);
    await write("UPDATE t SET v = 'between the two swaps' WHERE id = 2");
    const restored = arm("swap");
    narrowed.go();
    await until(() => restored.reached, "the restored copy's swap", logged);
    await write("UPDATE t SET v = 'after the last swap' WHERE id = 3");
    let n = asked;
    await flushAt("UPDATE t SET v = 'the flush' WHERE id = 4", () => asked > n);
    restored.go();
    await caughtUpAndEqual(from, "a batch of three stays");

    // A CHANGE LOST: the batch's first change of a copy gone by the flush, one made after the catch-up's poll behind it
    from = logged.length;
    await narrowedThenRestored(from);
    const swapped = arm("swap");
    copyOfT.release();
    await until(() => swapped.reached, "the narrowed copy's swap", logged);
    await write("UPDATE t SET v = 'between the swaps, once more' WHERE id = 5");
    const polled = arm("poll");
    swapped.go();
    await until(() => polled.reached, "the catch-up's poll", logged);
    await write("UPDATE t SET v = 'after the catch-up''s poll' WHERE id = 6");
    n = applied;
    await flushAt("UPDATE t SET v = 'the flush, once more' WHERE id = 7", () => applied > n);
    polled.go();
    await caughtUpAndEqual(from, "a change made after the catch-up's poll");

    // A CHANGE REPLAYED OVER A NEWER ONE: same columns, and the key changed again while the stream passed the table over
    from = logged.length;
    await narrowedThenRestored(from);
    await write("UPDATE t SET v = 'older' WHERE id = 8");
    const first = arm("swap");
    copyOfT.release();
    await until(() => first.reached, "the narrowed copy's swap", logged);
    copyOfT.hold();
    first.go();
    await until(copyOfT.held, "the restored copy held in its chunks", logged);
    await write("UPDATE t SET v = 'newer' WHERE id = 8");
    const last = arm("swap");
    copyOfT.release();
    await until(() => last.reached, "the restored copy's swap", logged);
    n = asked;
    await flushAt("UPDATE t SET v = 'the flush, a last time' WHERE id = 9", () => asked > n);
    last.go();
    await caughtUpAndEqual(from, "an old change, the same columns");
  } finally {
    // first: a stop interrupts DuckDB's statements, never the test's stops
    copyOfT.release();
    for (const s of every) s.go();
    reader.closeSync();
    await sync.stop();
    await store.close();
  }
});

// A RELATION THAT NO LONGER CARRIES A COLUMN THE COPY HOLDS (a DDL on the database while Mason streams) refuses THAT
// table by name, with the way out, and the other tables stream on; the sources file narrowed to what the table has copies it
// again at once. The stream used to read the missing column from the source, which failed the whole stream.
test("a column dropped on the database while streaming refuses that table by name with the way out; the others stream on", { skip }, async () => {
  const db = `${tag}_k`, url = urlOf(db);
  psql(adminUrl!, `CREATE DATABASE ${db}`);
  psql(url, "CREATE TABLE a (id int PRIMARY KEY, v text, x text); CREATE TABLE b (id int PRIMARY KEY, v text); " +
    "INSERT INTO a SELECT g, 'a' || g, 'x' || g FROM generate_series(1, 10) g; INSERT INTO b SELECT g, 'b' || g FROM generate_series(1, 10) g; " +
    "CREATE PUBLICATION app_pub FOR TABLE a, b");
  const parsed = parseSource(url);
  if ("problem" in parsed) throw new Error(parsed.problem);
  const folder = path.join(dir, "k-project");
  const logged: string[] = [];
  const store = await DuckStore.open(path.join(dir, "k.db"), (l) => logged.push(l));
  const sync = new Sync(store, parsed.source, db, (l) => logged.push(l), 1_000, "replication", { slot: `${tag}_k`, publication: "app_pub", owned: false });
  const reader = await store.instance.connect();
  const read = async (sql: string): Promise<string> => ((await reader.runAndReadAll(sql)).getRowsJS() as unknown[][]).map((r) => r.map((x) => x === null ? "" : String(x)).join("\t")).join("\n");
  try {
    await sync.open();
    void setPicked(sync, await pick(parsed.source, folder, [["public.a", null], ["public.b", null]]));
    await sync.once();
    await sync.caughtUp();
    const from = logged.length;
    psql(url, "ALTER TABLE a DROP COLUMN x; INSERT INTO a VALUES (11, 'after the drop'); INSERT INTO b VALUES (11, 'b after the drop')");
    // the other table streams on
    await until(async () => await read("SELECT v FROM public.b WHERE id = 11") === "b after the drop", "b is current", logged, 20_000);
    const refused = logged.slice(from).filter((l) => l.startsWith("public.a: replication: the stream no longer carries"));
    assert.equal(refused.length, 1, logged.slice(from).join("\n"));
    assert.match(refused[0]!, /^public\.a: replication: the stream no longer carries public\.a's x, which its synced table holds \(a column dropped or renamed on the database, or app_pub's column list narrowed\), so its changes are not applied\. It is synced again whole once its columns are read again: at the next start, or at a mason add of it\. If app_pub lists its columns, publish it again \(ALTER PUBLICATION app_pub …\)\. Until then it is caught up by one poll again after \d\d:\d\d UTC \(failure 1 in a row\), or at once when Mason starts again or its columns or key change$/);
    assert.doesNotMatch(refused[0]!, /remove x from its columns|--columns/, "never a way out that narrows an every-column entry (issue 977)");
    assert.ok(logged.slice(from).some((l) => /^public\.a leaves the stream at /.test(l)), logged.slice(from).join("\n"));
    // mason status: its error, and its catch-up's next attempt
    assert.equal(sync.state().find((x) => x.source === "public.a")?.error, refused[0]!.slice("public.a: ".length));
    const a = (await sync.streamStatus())!.tables.find((x) => x.table === "public.a")!;
    assert.equal(a.state, "catching-up");
    assert.match(a.why ?? "", /^caught up by one poll after the stream stopped carrying x — its last catch-up failed, tried again after \d\d:\d\d UTC$/);
    assert.match(a.catchUp?.retryAt ?? "", /^\d{4}-\d\d-\d\dT/);
    psql(url, "INSERT INTO b VALUES (12, 'b still')");
    await until(async () => await read("SELECT v FROM public.b WHERE id = 12") === "b still", "b stays current", logged, 20_000);

    // THE WAY OUT: the sources file without x — copied again at once, caught up, streamed
    void setPicked(sync, await pick(parsed.source, folder, [["public.a", ["id", "v"]], ["public.b", null]]));
    await until(() => logged.slice(from).some((l) => /^caught up public\.a by one poll after its whole read/.test(l)), "a copied again and caught up", logged, 60_000);
    psql(url, "UPDATE a SET v = 'streamed again' WHERE id = 1");
    await sync.caughtUp();
    assert.equal(await read("SELECT id, v FROM public.a ORDER BY id"), psql(url, "SELECT id, v FROM a ORDER BY id"));
    assert.equal(sync.state().find((x) => x.source === "public.a")?.error, null);
  } finally {
    reader.closeSync();
    await sync.stop();
    await store.close();
  }
});

// A PRIMARY KEY DROPPED ON THE DATABASE UNDER THE STREAM (issue 1062): every change is written by key, so a duplicate's
// INSERT replaced the synced row it shared a key with, and the synced table served one row where the database held two.
// Each replica identity a table can have, and the key dropped and a duplicate inserted in one transaction: the table
// leaves the stream with its synced data as it was, says why with the way out, and is caught up by one poll once the key
// is back. A table whose key a unique index still keeps apart, and a table beside them, stream on.
test("a primary key dropped on the database under the stream never loses a synced row: that table is refused until the key is back, then caught up; the others stream on", { skip }, async () => {
  const db = `${tag}_pk`, url = urlOf(db);
  psql(adminUrl!, `CREATE DATABASE ${db}`);
  const tables = ["d", "f", "i", "s", "u", "b"];
  psql(url, tables.map((t) => `CREATE TABLE ${t} (id int ${t === "u" ? "NOT NULL " : ""}PRIMARY KEY, v text, code text); ` +
    `INSERT INTO ${t} SELECT g, 'v' || g, 'c' || g FROM generate_series(1, 5) g;`).join(" ") +
    // f: every column its identity. i: a unique index on another column its identity. u: a unique index on its key too
    " ALTER TABLE f REPLICA IDENTITY FULL; CREATE UNIQUE INDEX i_code ON i (code); ALTER TABLE i ALTER code SET NOT NULL; ALTER TABLE i REPLICA IDENTITY USING INDEX i_code;" +
    " CREATE UNIQUE INDEX u_id ON u (id); CREATE PUBLICATION app_pub FOR TABLE " + tables.join(", "));
  const parsed = parseSource(url);
  if ("problem" in parsed) throw new Error(parsed.problem);
  const folder = path.join(dir, "pk-project");
  const logged: string[] = [];
  const store = await DuckStore.open(path.join(dir, "pk.db"), (l) => logged.push(l));
  const sync = new Sync(store, parsed.source, db, (l) => logged.push(l), 1_000, "replication", { slot: `${tag}_pk`, publication: "app_pub", owned: false }, { keyRetryMs: 1_000 });
  const reader = await store.instance.connect();
  const read = async (sql: string): Promise<string> => ((await reader.runAndReadAll(sql)).getRowsJS() as unknown[][]).map((r) => r.map((x) => x === null ? "" : String(x)).join("\t")).join("\n");
  // b's 100,000 bulk rows (below) by their count, every other row by its values
  const same = async (t: string): Promise<boolean> =>
    await read(`SELECT id, v, code FROM public.${t} WHERE id < 100 ORDER BY ALL`) === psql(url, `SELECT id, v, code FROM ${t} WHERE id < 100 ORDER BY 1, 2, 3`) &&
    await read(`SELECT count(*) FROM public.${t}`) === psql(url, `SELECT count(*) FROM ${t}`);
  try {
    await sync.open();
    void setPicked(sync, await pick(parsed.source, folder, tables.map((t) => [`public.${t}`, null] as const)));
    await sync.once();
    await sync.caughtUp();
    const from = logged.length;
    // each in a transaction of its own: the key dropped, then a row sharing a key with a synced one
    for (const t of ["d", "f", "i", "u"]) {
      psql(url, `ALTER TABLE ${t} DROP CONSTRAINT ${t}_pkey`);
      psql(url, `INSERT INTO ${t} VALUES (${t === "u" ? 6 : 3}, 'twin', 'x3')`);
    }
    // in ONE transaction (psql -c runs its statements as one)
    psql(url, "ALTER TABLE s DROP CONSTRAINT s_pkey; INSERT INTO s VALUES (3, 'twin', 'x3')");
    psql(url, "INSERT INTO b VALUES (6, 'after the drops', 'c6')");
    // b's insert came last: once it is applied, the stream has passed every change above
    await until(async () => await read("SELECT v FROM public.b WHERE id = 6") === "after the drops", "b is current", logged, 30_000);
    // every case at once: the synced row sharing the duplicate's key is kept (the database holds both), no row lost or added
    const held: Record<string, string> = {};
    for (const t of ["d", "f", "i", "s"]) held[t] = `${await read(`SELECT id, v FROM public.${t} WHERE id = 3 ORDER BY v`)} · ${await read(`SELECT count(*) FROM public.${t}`)} rows`;
    assert.deepEqual(held, { d: "3\tv3 · 5 rows", f: "3\tv3 · 5 rows", i: "3\tv3 · 5 rows", s: "3\tv3 · 5 rows" }, `no synced row is lost\n${logged.slice(from).join("\n")}`);
    // u's key is still kept apart by its unique index: it streams on, never refused
    assert.ok(await same("u"), `u streams on\n${logged.slice(from).join("\n")}`);
    const refused = (t: string): string[] => logged.slice(from).filter((l) => l.startsWith(`public.${t}: replication: `) && l.includes("primary key"));
    for (const t of ["d", "f", "i", "s"]) assert.equal(refused(t).length, 1, `${t} is refused once, said\n${logged.slice(from).join("\n")}`);
    assert.deepEqual(refused("u"), []);
    assert.deepEqual(refused("b"), []);
    // in the developer's words, with the way out (Postgres 18 drops the NOT NULL the key implied; 16 keeps it)
    const tail = " Mason does not apply its changes until that is fixed, so that no synced row is lost, and its synced data serves as it was. Ask the database's owner to restore the primary key";
    const again = " It is caught up by one poll once the key holds again\\. Mason asks the database again every 1 s\\.$";
    const words = (t: string, way: string): RegExp => new RegExp(`^public\\.${t}: replication: \\S+app\\.yml: tables\\.${t}: public\\.${t} no longer has its primary key \\(id\\) on the database, so two of its rows can share it\\.` +
      `( id can be NULL in public\\.${t} now, and rows with NULL there cannot be told apart\\.)?${tail.replace(/[.()]/g, "\\$&")}${way}\\.${again}`);
    for (const t of ["d", "f", "s"]) assert.match(refused(t)[0]!, words(t, ""));
    assert.match(refused("i")[0]!, words("i", ", or poll it by one of its unique indexes: set its entry's sync: to poll <interval> and its key: to \\[code\\]"));
    assert.ok(logged.slice(from).some((l) => /^public\.d leaves the stream at /.test(l)), logged.slice(from).join("\n"));
    // mason status: its error, and its catch-up waiting for the key
    // (the stream's words, or by now its catch-up's, refused for the same reason: it asks every second here)
    assert.match(sync.state().find((x) => x.source === "public.d")?.error ?? "", /tables\.d: public\.d no longer has its primary key \(id\) on the database/);
    const d = (await sync.streamStatus())!.tables.find((x) => x.table === "public.d")!;
    assert.equal(d.state, "catching-up");
    assert.match(d.why ?? "", /^caught up by one poll after the database stopped keeping its rows apart by its key/);
    // its catch-up asks for the key and is refused, reading nothing, until the key is back
    await until(() => logged.slice(from).some((l) => /^public\.d: its catch-up (waits for its key|poll failed) \(the synced data serves as it was; Mason asks the database again every 1 s, and catches it up by one poll once the key holds\): .*no longer has its primary key/.test(l)), "d's catch-up is refused for its key", logged, 30_000);
    // asked every second here, and said ONCE while its words stay the same: never a line and an event at every ask
    await new Promise((r) => setTimeout(r, 3_500));
    assert.equal(logged.slice(from).filter((l) => l.startsWith("public.d: its catch-up waits for its key")).length, 1, logged.slice(from).join("\n"));
    assert.equal(await read("SELECT id, v FROM public.d WHERE id = 3"), "3\tv3");
    // a change while it is refused: its catch-up reads it
    psql(url, "INSERT INTO d VALUES (7, 'while refused', 'c7')");

    // THE WAY OUT: the duplicate gone and the key restored (a table with no identity takes no DELETE: FULL for it), in
    // ONE transaction that first writes 100,000 rows of b, so the stream decodes it for seconds after it commits while
    // the catch-ups, asked every second, already see the key back. The DELETE of a duplicate is a delete of its key:
    // held or streamed from before the stream passed this transaction, it removed the synced row sharing the key
    psql(url, "INSERT INTO b SELECT g, 'bulk', 'c' || g FROM generate_series(100, 100099) g; " + ["d", "f", "i", "s"].map((t) =>
      `ALTER TABLE ${t} REPLICA IDENTITY FULL; DELETE FROM ${t} WHERE v = 'twin'; ALTER TABLE ${t} ADD PRIMARY KEY (id); ` +
      `ALTER TABLE ${t} REPLICA IDENTITY ${t === "f" ? "FULL" : t === "i" ? "USING INDEX i_code" : "DEFAULT"};`).join(" "));
    const caught = (t: string): boolean => logged.slice(from).some((l) => l.startsWith(`caught up public.${t} by one poll after the database stopped keeping its rows apart by its key`));
    await until(() => ["d", "f", "i", "s"].every(caught), "every refused table caught up, said", logged, 60_000);
    // the stream past the restoring transaction (b's 100,000 rows in), so its every change was held, streamed or skipped
    await until(async () => await read("SELECT count(*) FROM public.b") === psql(url, "SELECT count(*) FROM b"), "the stream passed the transaction that restored the keys", logged, 60_000);
    await sync.caughtUp();
    const kept: Record<string, string> = {};
    for (const t of ["d", "f", "i", "s"]) kept[t] = await read(`SELECT string_agg(id || ' ' || v, ', ' ORDER BY id) FROM public.${t}`);
    assert.deepEqual(kept, Object.fromEntries(["d", "f", "i", "s"].map((t) => [t, psql(url, `SELECT string_agg(id || ' ' || v, ', ' ORDER BY id) FROM ${t}`)])),
      `once caught up, each equals the database: the restoring transaction's DELETE of the duplicate never removes the row sharing its key\n${logged.slice(from).join("\n")}`);
    for (const t of ["d", "f", "i", "s"]) assert.ok(await same(t), `${t} equals the database once caught up`);
    assert.equal(await read("SELECT v FROM public.d WHERE id = 7"), "while refused", "the change made while it was refused is read by its catch-up");
    // and streamed again (u, with no replica identity now, takes no UPDATE on the database)
    psql(url, tables.filter((t) => t !== "u").map((t) => `UPDATE ${t} SET v = 'streamed again' WHERE id = 1;`).join(" "));
    await sync.caughtUp();
    await until(async () => (await Promise.all(tables.map(same))).every(Boolean), "every table streamed again", logged, 30_000);
    for (const t of tables) assert.equal(sync.state().find((x) => x.source === `public.${t}`)?.error, null, t);
  } finally {
    reader.closeSync();
    await sync.stop();
    await store.close();
  }
});

// THE KEY'S RETURN THE STREAM MUST NOT RACE (the review of PR 1068). An asynchronous commit (`synchronous_commit = off`)
// is visible to another session before its WAL is written, so a catch-up that waited only for the WRITE position held
// the restoring transaction's DELETE of the duplicate, a delete of its key, and lost the synced row. Its catch-up is held
// here just before it reads the key, so the restore commits asynchronously right before that read. A key dropped and
// restored in one transaction under the default identity is shown gone by its relation message, though the catalog
// holds it by then. A DEFERRABLE primary key, never Postgres's identity, looks the same and is never refused.
test("a key restored with synchronous_commit = off, or dropped and restored in one transaction, never loses a synced row; a DEFERRABLE primary key streams on", { skip }, async () => {
  const db = `${tag}_pa`, url = urlOf(db);
  psql(adminUrl!, `CREATE DATABASE ${db}`);
  psql(url, ["a", "g"].map((t) => `CREATE TABLE ${t} (id int PRIMARY KEY, v text); INSERT INTO ${t} SELECT g, 'v' || g FROM generate_series(1, 5) g;`).join(" ") +
    " CREATE TABLE df (id int PRIMARY KEY DEFERRABLE, v text); INSERT INTO df SELECT g, 'v' || g FROM generate_series(1, 5) g; CREATE PUBLICATION app_pub FOR TABLE a, g, df");
  const parsed = parseSource(url);
  if ("problem" in parsed) throw new Error(parsed.problem);
  const folder = path.join(dir, "pa-project");
  const logged: string[] = [];
  const store = await DuckStore.open(path.join(dir, "pa.db"), (l) => logged.push(l));
  // a catch-up of a key-refused table waits here, once armed, until the test lets it read the key
  let hold: { entered: () => void; go: Promise<void> } | null = null;
  const sync = new Sync(store, parsed.source, db, (l) => logged.push(l), 1_000, "replication", { slot: `${tag}_pa`, publication: "app_pub", owned: false },
    { keyRetryMs: 300, onKeyBack: async () => { const h = hold; if (h === null) return; hold = null; h.entered(); await h.go; } });
  const reader = await store.instance.connect();
  const read = async (sql: string): Promise<string> => ((await reader.runAndReadAll(sql)).getRowsJS() as unknown[][]).map((r) => r.map((x) => x === null ? "" : String(x)).join("\t")).join("\n");
  const rows = (t: string): Promise<string> => read(`SELECT string_agg(id || ' ' || v, ', ' ORDER BY id) FROM public.${t}`);
  const dbRows = (t: string): string => psql(url, `SELECT string_agg(id || ' ' || v, ', ' ORDER BY id) FROM ${t}`);
  const c = await connectSource(parsed.source);
  if ("failure" in c) throw new Error(c.failure.message);
  const caught = (t: string): number => logged.filter((l) => l.startsWith(`caught up public.${t} by one poll after the database stopped keeping its rows apart by its key`)).length;
  try {
    await sync.open();
    void setPicked(sync, await pick(parsed.source, folder, [["public.a", null], ["public.g", null], ["public.df", null]]));
    await sync.once();
    await sync.caughtUp();
    const from = logged.length;

    // A DEFERRABLE primary key: no column flagged, yet its key holds. Streamed, never refused
    psql(url, "INSERT INTO df VALUES (6, 'deferred')");
    await until(async () => await rows("df") === dbRows("df"), "df streams on", logged, 20_000);

    // THE KEY DROPPED AND RESTORED IN ONE TRANSACTION, under the default identity (the duplicate deleted under FULL)
    psql(url, "ALTER TABLE g DROP CONSTRAINT g_pkey; INSERT INTO g VALUES (3, 'twin'); ALTER TABLE g REPLICA IDENTITY FULL; DELETE FROM g WHERE v = 'twin'; " +
      "ALTER TABLE g ADD PRIMARY KEY (id); ALTER TABLE g REPLICA IDENTITY DEFAULT");
    // a row of df after it: once it is in, the stream has passed g's transaction
    psql(url, "INSERT INTO df VALUES (7, 'after g')");
    await until(async () => await rows("df") === dbRows("df"), "the stream passed g's transaction", logged, 20_000);
    assert.equal(await rows("g"), dbRows("g"), `g keeps the row its duplicate shared a key with\n${logged.slice(from).join("\n")}`);
    await until(() => caught("g") === 1, "g refused, then caught up", logged, 30_000);
    await sync.caughtUp();
    assert.equal(await rows("g"), dbRows("g"), `g equals the database once caught up\n${logged.slice(from).join("\n")}`);
    assert.ok(logged.slice(from).some((l) => /^public\.g: replication: \S+app\.yml: tables\.g: public\.g had no primary key \(id\) on the database when some of its changes were written, so two of its rows could share it then, though it is back now\. /.test(l)), logged.slice(from).join("\n"));
    assert.ok(!logged.slice(from).some((l) => l.startsWith("public.df: replication: ")), `df is never refused\n${logged.slice(from).join("\n")}`);

    // THE KEY'S RETURN COMMITTED ASYNCHRONOUSLY, just before the catch-up reads it: six times, as the commit's WAL may
    // still be written before that read (with the write position, one cycle in three or so lost the row)
    for (let cycle = 1; cycle <= 6; cycle++) {
      let entered!: () => void, go!: () => void;
      const reached = new Promise<void>((r) => { entered = r; });
      hold = { entered, go: new Promise<void>((r) => { go = r; }) };
      try {
        psql(url, "ALTER TABLE a DROP CONSTRAINT a_pkey");
        psql(url, "INSERT INTO a VALUES (3, 'twin')");
        await Promise.race([reached, new Promise((_, no) => setTimeout(() => no(new Error(`cycle ${cycle}: a's catch-up never reached its key\n${logged.slice(-12).join("\n")}`)), 30_000))]);
        // the stream current with what the database has WRITTEN, so a position read now that stops there is passed at
        // once, before the asynchronous commit below reaches the stream (the review's losing runs; its runs whose
        // stream was behind stayed equal)
        const written = parseLsn(psql(url, "SELECT pg_current_wal_lsn()"));
        await until(async () => {
          (sync as unknown as { stream: { poke(): void } | null }).stream?.poke();
          return parseLsn((await sync.streamStatus({ refresh: false }))!.position) >= written;
        }, `cycle ${cycle}: the stream current`, logged, 20_000);
        await c.pg.query("SET synchronous_commit = off; BEGIN; ALTER TABLE a REPLICA IDENTITY FULL; DELETE FROM a WHERE v = 'twin'; ALTER TABLE a ADD PRIMARY KEY (id); " +
          "ALTER TABLE a REPLICA IDENTITY DEFAULT; COMMIT");
      } finally { go(); }
      await until(() => caught("a") === cycle, `cycle ${cycle}: a caught up`, logged, 30_000);
      await sync.caughtUp();
      assert.equal(await rows("a"), dbRows("a"), `cycle ${cycle}: a keeps the row its duplicate shared a key with\n${logged.slice(from).join("\n")}`);
    }
    for (const t of ["a", "g", "df"]) assert.equal(sync.state().find((x) => x.source === `public.${t}`)?.error, null, t);
  } finally {
    hold = null;
    c.pg.close();
    reader.closeSync();
    await sync.stop();
    await store.close();
  }
});

// MASON'S OWN PUBLICATION NAMES EACH TABLE WHOLE (issue 978; docs/DESIGN.md "Mason's own publication names each table
// whole"): a column list on it made the database refuse the application's own `ALTER TABLE … DROP COLUMN` ("publication …
// depends on column") and hid every column added later. So it carries every column of every replicated table, an entry
// with `exclude:` or `columns:` included, and the columns the synced table does not hold are dropped as they arrive
// (`projectTuple`): through an insert, an update, an unchanged-TOAST value, an old key and a delete, never reaching the
// synced data, the request log or a log line.
const SECRET = "tok-978-";
/** every text value Mason holds, in every table of its own file (the synced data, `_mason`'s ledgers, the request log
 *  and the sync's events), that carries the excluded column's marker: none may */
async function secretsHeld(read: (sql: string) => Promise<string>): Promise<string[]> {
  const columns = (await read("SELECT schema_name, table_name, column_name FROM duckdb_columns() WHERE database_name = current_database() AND data_type IN ('VARCHAR', 'JSON', 'BLOB') ORDER BY ALL"))
    .split("\n").filter(Boolean).map((l) => l.split("\t") as [string, string, string]);
  assert.ok(columns.length > 0, "the scan reads something");
  const q = (s: string): string => `"${s.replace(/"/g, '""')}"`;
  const found: string[] = [];
  for (const [s, t, c] of columns) {
    const n = await read(`SELECT count(*) FROM ${q(s)}.${q(t)} WHERE CAST(${q(c)} AS VARCHAR) LIKE '%${SECRET}%'`);
    if (n !== "0") found.push(`${s}.${t}.${c}: ${n}`);
  }
  return found;
}

test("Mason's own publication names each table whole: the database's DROP COLUMN succeeds, of a synced, an excluded or an unsynced column, and an excluded column's values cross the stream and are dropped", { skip }, async () => {
  const db = `${tag}_w`, url = urlOf(db);
  psql(adminUrl!, `CREATE DATABASE ${db}`);
  // excl's api_token is stored out of line: an UPDATE of another column sends it as unchanged TOAST; excl_full's
  // identity is FULL, so an update's and a delete's old row carries its api_token
  psql(url, "CREATE TABLE whole_t (id int PRIMARY KEY, a text, gone text); " +
    "CREATE TABLE excl (id int PRIMARY KEY, a text, b text, api_token text); ALTER TABLE excl ALTER COLUMN api_token SET STORAGE EXTERNAL; " +
    "CREATE TABLE excl_full (id int PRIMARY KEY, a text, api_token text); ALTER TABLE excl_full REPLICA IDENTITY FULL; " +
    "CREATE TABLE cols (id int PRIMARY KEY, a text, b text, c text); " +
    "INSERT INTO whole_t SELECT g, 'a' || g, 'g' || g FROM generate_series(1, 20) g; " +
    `INSERT INTO excl SELECT g, 'a' || g, 'b' || g, CASE WHEN g = 20 THEN NULL ELSE '${SECRET}' || repeat(md5(g::text), 100) END FROM generate_series(1, 20) g; ` +
    `INSERT INTO excl_full SELECT g, 'a' || g, '${SECRET}' || g FROM generate_series(1, 20) g; ` +
    "INSERT INTO cols SELECT g, 'a' || g, 'b' || g, 'c' || g FROM generate_series(1, 20) g");
  const parsed = parseSource(url);
  if ("problem" in parsed) throw new Error(parsed.problem);
  const folder = path.join(dir, "w-project");
  const names = { slot: `${tag}_w`, publication: `${tag}_w`, owned: true };
  const logged: string[] = [];
  const store = await DuckStore.open(path.join(dir, "w.db"), (l) => logged.push(l));
  const sync = new Sync(store, parsed.source, db, (l) => logged.push(l), 1_000, "replication", names);
  const reader = await store.instance.connect();
  const read = async (sql: string): Promise<string> => ((await reader.runAndReadAll(sql)).getRowsJS() as unknown[][]).map((r) => r.map((x) => x === null ? "" : String(x)).join("\t")).join("\n");
  // each table's synced columns, and DuckDB's copy against the source projected to them (it holds no other)
  let synced: Record<string, string[]> = { whole_t: ["id", "a", "gone"], excl: ["id", "a", "b"], excl_full: ["id", "a"], cols: ["id", "a"] };
  const same = async (step: string, from: number): Promise<void> => {
    await sync.caughtUp();
    const said = `\n${logged.slice(from).join("\n")}`;
    for (const [t, cols] of Object.entries(synced)) {
      assert.equal(await read(`SELECT column_name FROM information_schema.columns WHERE table_catalog = current_database() AND table_schema = 'public' AND table_name = '${t}' ORDER BY ordinal_position`),
        cols.join("\n"), `${t} holds its synced columns, no other (${step})${said}`);
      assert.equal(await read(`SELECT ${cols.join(", ")} FROM public.${t} ORDER BY id`), psql(url, `SELECT ${cols.join(", ")} FROM ${t} ORDER BY id`), `${t} after ${step}${said}`);
    }
  };
  const ALL = (): Array<readonly [string, readonly string[] | null] | readonly [string, null, readonly string[]]> =>
    [["public.whole_t", null], ["public.excl", null, ["api_token"]], ["public.excl_full", null, ["api_token"]], ["public.cols", ["id", "a"]]];
  const refusedSince = (from: number, table: string): string[] => logged.slice(from).filter((l) => l.startsWith(`public.${table}: replication: the stream no longer carries`));
  try {
    await sync.open();
    void setPicked(sync, await pick(parsed.source, folder, ALL()));
    await sync.once();
    let from = 0;
    await same("the first sync", from);

    // EVERY TABLE WHOLE: no column list, an excluded column's table and a columns: entry's included
    assert.equal(psql(url, `SELECT string_agg(r.prrelid::regclass || ' ' || coalesce(r.prattrs::text, 'whole'), ', ' ORDER BY r.prrelid::regclass::text) FROM pg_publication_rel r JOIN pg_publication p ON p.oid = r.prpubid WHERE p.pubname = '${names.publication}'`),
      "cols whole, excl whole, excl_full whole, whole_t whole");
    assert.equal(psql(url, `SELECT string_agg(tablename || ' ' || attnames::text, ', ' ORDER BY tablename) FROM pg_publication_tables WHERE pubname = '${names.publication}'`),
      "cols {id,a,b,c}, excl {id,a,b,api_token}, excl_full {id,a,api_token}, whole_t {id,a,gone}", "every column crosses the stream");

    // EVERY KIND OF CHANGE, each carrying an excluded or unsynced value: an insert, an update of a synced column (excl's
    // api_token unchanged TOAST), an update of the excluded or unsynced column alone, a key change (the old key), a delete
    from = logged.length;
    psql(url, `INSERT INTO excl VALUES (21, 'new', 'b21', '${SECRET}' || repeat('x', 9000)), (22, 'new null', 'b22', NULL); ` +
      "UPDATE excl SET a = 'toast kept' WHERE id = 1; " +
      `UPDATE excl SET api_token = '${SECRET}rotated' WHERE id = 2; ` +
      "UPDATE excl SET id = 1000 WHERE id = 3; DELETE FROM excl WHERE id = 4; " +
      `INSERT INTO excl_full VALUES (21, 'new', '${SECRET}21'); UPDATE excl_full SET a = 'changed' WHERE id = 1; UPDATE excl_full SET api_token = '${SECRET}rotated' WHERE id = 2; ` +
      "UPDATE excl_full SET id = 1000 WHERE id = 3; DELETE FROM excl_full WHERE id = 4; " +
      "INSERT INTO cols VALUES (21, 'a21', 'b21', 'c21'); UPDATE cols SET c = 'only c' WHERE id = 1; UPDATE cols SET a = 'changed', b = 'b changed' WHERE id = 2; " +
      "UPDATE cols SET id = 1000 WHERE id = 3; DELETE FROM cols WHERE id = 4; " +
      "INSERT INTO whole_t VALUES (21, 'a21', 'g21'); UPDATE whole_t SET gone = 'changed' WHERE id = 1; DELETE FROM whole_t WHERE id = 2");
    await same("every kind of change", from);
    assert.deepEqual(await secretsHeld(read), [], "no excluded value is held anywhere in Mason's file");

    // THE DATABASE'S OWN DROP COLUMN, of an excluded column and of a column a columns: entry does not sync: it succeeds
    // (Postgres refused it while the publication listed the column), and the tables stream on, never refused
    from = logged.length;
    psql(url, "ALTER TABLE excl DROP COLUMN api_token; ALTER TABLE excl_full DROP COLUMN api_token; ALTER TABLE cols DROP COLUMN c");
    psql(url, "INSERT INTO excl VALUES (30, 'after the drop', 'b30'); UPDATE excl SET a = 'after' WHERE id = 5; DELETE FROM excl WHERE id = 6; " +
      "INSERT INTO excl_full VALUES (30, 'after the drop'); UPDATE excl_full SET a = 'after' WHERE id = 5; DELETE FROM excl_full WHERE id = 6; " +
      "INSERT INTO cols VALUES (30, 'after the drop', 'b30'); UPDATE cols SET a = 'after' WHERE id = 5; DELETE FROM cols WHERE id = 6");
    await same("an excluded and an unsynced column dropped on the database", from);
    for (const t of ["excl", "excl_full", "cols"]) {
      assert.deepEqual(refusedSince(from, t), [], `${t} streams on`);
      assert.ok(!logged.slice(from).some((l) => l.startsWith(`public.${t} leaves the stream`)), `${t} never left the stream\n${logged.slice(from).join("\n")}`);
    }

    // A SYNCED COLUMN DROPPED: it succeeds on the database too. The table is handled as a column the stream stops
    // carrying always was (or synced again on its own, once Mason picks a column change up), never a stuck stream:
    // the other tables stream on, and the entry without the column is synced again and streamed
    from = logged.length;
    psql(url, "ALTER TABLE whole_t DROP COLUMN gone; ALTER TABLE excl DROP COLUMN b; ALTER TABLE cols DROP COLUMN b, DROP COLUMN a");
    psql(url, "INSERT INTO whole_t VALUES (40, 'after'); INSERT INTO excl VALUES (40, 'after'); INSERT INTO excl_full VALUES (40, 'beside them'); INSERT INTO cols VALUES (40)");
    await until(async () => await read("SELECT a FROM public.excl_full WHERE id = 40") === "beside them", "excl_full streams on beside the dropped columns", logged, 20_000);
    void setPicked(sync, await pick(parsed.source, folder, [["public.whole_t", null], ["public.excl", ["id", "a"]], ["public.excl_full", null], ["public.cols", ["id"]]]));
    synced = { whole_t: ["id", "a"], excl: ["id", "a"], excl_full: ["id", "a"], cols: ["id"] };
    await until(() => sync.state().every((s) => s.phase === "copied" && s.error === null) && ["whole_t", "excl", "cols"].every((t) =>
      logged.slice(from).some((l) => l.startsWith(`caught up public.${t} by one poll after its whole read`))), "each table synced again without its dropped columns", logged, 60_000);
    psql(url, "INSERT INTO whole_t VALUES (41, 'streamed'); UPDATE excl SET a = 'streamed' WHERE id = 7; DELETE FROM cols WHERE id = 7; UPDATE excl_full SET a = 'streamed' WHERE id = 7");
    await same("synced columns dropped on the database, the entries narrowed", from);
    assert.deepEqual(sync.state().map((s) => [s.source, s.phase, s.error]).sort(), [["public.cols", "copied", null], ["public.excl", "copied", null], ["public.excl_full", "copied", null], ["public.whole_t", "copied", null]]);
    assert.deepEqual(await secretsHeld(read), [], "no excluded value is held anywhere in Mason's file");
  } finally {
    reader.closeSync();
    await sync.stop();
    await store.close();
  }
  assert.deepEqual(logged.filter((l) => l.includes(SECRET)), [], "no log line carries an excluded value");
});

// A ROW READ AGAIN FROM THE DATABASE FOR ITS GENERATED COLUMN (issue 1081): Postgres sends no generated column (before 18,
// and by default after), so the stream reads such a row again by its key and its columns' names. Columns that swap names
// after the stream was sent the update, and before it is applied, send no relation message: the read named them, and
// served the excluded column's values as `a`. The batch is stopped on the writer's turn while the swap commits.
test("a row read again for its generated column, after its columns swapped names under the stream, never carries the excluded column's values", { skip }, async () => {
  const db = `${tag}_gen`, url = urlOf(db);
  psql(adminUrl!, `CREATE DATABASE ${db}`);
  psql(url, "CREATE TABLE t (id int PRIMARY KEY, a text, c text, b text, g text GENERATED ALWAYS AS (b || '_g') STORED); " +
    `INSERT INTO t (id, a, c, b) SELECT g, 'a' || g, '${SECRET}' || g, 'b' || g FROM generate_series(1, 4) g`);
  const parsed = parseSource(url);
  if ("problem" in parsed) throw new Error(parsed.problem);
  const folder = path.join(dir, "gen-project");
  const names = { slot: `${tag}_gen`, publication: `${tag}_gen`, owned: true };
  const logged: string[] = [];
  const store = await DuckStore.open(path.join(dir, "gen.db"), (l) => logged.push(l));
  const sync = new Sync(store, parsed.source, db, (l) => logged.push(l), 1_000, "replication", names);
  const reader = await store.instance.connect();
  const read = async (sql: string): Promise<string> => ((await reader.runAndReadAll(sql)).getRowsJS() as unknown[][]).map((r) => r.map((x) => x === null ? "" : String(x)).join("\t")).join("\n");
  // the stream's batch of t stopped on the writer's turn, once, until the test lets it go
  const hooks = sync as unknown as { applyStreamed: (batch: ReadonlyMap<string, unknown>, ...a: unknown[]) => Promise<void> };
  const applyStreamed = hooks.applyStreamed.bind(sync);
  let gate: Promise<void> | null = null, reached = false;
  hooks.applyStreamed = async (batch, ...a) => {
    if (gate !== null && batch.has("public.t")) { reached = true; const g = gate; gate = null; await g; }
    await applyStreamed(batch, ...a);
  };
  let go = (): void => undefined;
  try {
    await sync.open();
    void setPicked(sync, await pick(parsed.source, folder, [["public.t", null, ["c"]]]));
    await sync.once();
    await sync.caughtUp();
    assert.equal(await read("SELECT id, a, b, g FROM public.t WHERE id = 1"), "1\ta1\tb1\tb1_g");
    gate = new Promise<void>((r) => { go = r; });
    psql(url, "UPDATE t SET b = b || '!'");
    await until(() => reached, "the stream's batch of t on the writer's turn", logged, 20_000);
    // sent, and not yet applied: the columns swap names, and no relation message follows
    psql(url, "BEGIN; ALTER TABLE t RENAME a TO tmp; ALTER TABLE t RENAME c TO a; ALTER TABLE t RENAME tmp TO c; COMMIT");
    go();
    for (const end = Date.now() + 8_000; Date.now() < end; await new Promise((r) => setTimeout(r, 250))) {
      assert.ok(!(await read("SELECT * FROM public.t")).includes(SECRET), `the excluded values never reach the synced data\n${logged.join("\n")}`);
    }
    assert.ok(logged.some((l) => /^public\.t: replication: public\.t: its columns were renamed on the database while its changes were applied/.test(l)), `said\n${logged.join("\n")}`);
  } finally {
    go();
    reader.closeSync();
    await sync.stop();
    await store.close();
  }
});

// A PUBLICATION AN EARLIER MASON MADE WITH COLUMN LISTS is re-pointed to whole tables at the next pass, ONCE: at a
// restart (the stream resuming over changes made while it was stopped, decoded with the list) and while streaming, with
// the application writing all along. What the stream sees when the publication's columns change is a new relation
// message, wider: the columns the synced table lacks are dropped as they arrive, and no change is lost or misapplied.
test("a publication an earlier Mason made with column lists is named whole at the next pass, once, while the application writes and the stream goes on", { skip }, async () => {
  const db = `${tag}_u`, url = urlOf(db);
  psql(adminUrl!, `CREATE DATABASE ${db}`);
  psql(url, "CREATE TABLE t (id int PRIMARY KEY, a text, secret text); CREATE TABLE stop_writing (x int); " +
    `INSERT INTO t SELECT g, 'a' || g, '${SECRET}' || g FROM generate_series(1, 200) g`);
  const parsed = parseSource(url);
  if ("problem" in parsed) throw new Error(parsed.problem);
  const folder = path.join(dir, "u-project");
  const names = { slot: `${tag}_u`, publication: `${tag}_u`, owned: true };
  const logged: string[] = [];
  const file = path.join(dir, "u.db");
  let store = await DuckStore.open(file, (l) => logged.push(l));
  let sync = new Sync(store, parsed.source, db, (l) => logged.push(l), 1_000, "replication", names);
  const T = async (): Promise<AddedTable[]> => pick(parsed.source, folder, [["public.t", null, ["secret"]]]);
  const listed = (): string => psql(url, `SELECT coalesce(r.prattrs::text, 'whole') FROM pg_publication_rel r JOIN pg_publication p ON p.oid = r.prpubid WHERE p.pubname = '${names.publication}'`);
  // as an earlier Mason left it: the table's synced columns listed
  const asEarlierMasonMadeIt = (): void => { psql(url, `ALTER PUBLICATION ${names.publication} SET TABLE t (id, a)`); assert.equal(listed(), "1 2"); };
  const repointed = (from: number): string[] => logged.slice(from).filter((l) => l.startsWith(`re-pointed publication ${names.publication} `));
  const same = async (step: string, from: number): Promise<void> => {
    await sync.caughtUp();
    const reader = await store.instance.connect();
    try {
      const duck = ((await reader.runAndReadAll("SELECT id, a FROM public.t ORDER BY id")).getRowsJS() as unknown[][]).map((r) => r.map(String).join("\t")).join("\n");
      assert.equal(duck, psql(url, "SELECT id, a FROM t ORDER BY id"), `${step}\n${logged.slice(from).join("\n")}`);
    } finally { reader.closeSync(); }
  };
  // the application writing all along, one committed change every 20 ms, until told
  const writing = (): Promise<void> => {
    psql(url, "TRUNCATE stop_writing");
    const app = spawn("psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1", url, "-c",
      `DO $$ BEGIN FOR i IN 1..3000 LOOP EXIT WHEN EXISTS (SELECT 1 FROM stop_writing); UPDATE t SET a = 'app ' || i, secret = '${SECRET}' || i WHERE id = 1 + i % 200; ` +
      `IF i % 7 = 0 THEN INSERT INTO t VALUES (1000 + i, 'new ' || i, '${SECRET}new') ON CONFLICT (id) DO UPDATE SET a = excluded.a || ' again'; END IF; COMMIT; PERFORM pg_sleep(0.02); END LOOP; END $$`], { stdio: ["ignore", "ignore", "pipe"] });
    after(() => { if (app.exitCode === null) app.kill(); });
    let err = "";
    app.stderr.on("data", (d: Buffer) => { err += d.toString(); });
    return new Promise<void>((resolve, reject) => app.on("exit", (code) => code === 0 ? resolve() : reject(new Error(`the writing app exited ${code}: ${err}`))));
  };
  try {
    await sync.open();
    void setPicked(sync, await T());
    await sync.once();
    await same("the first sync", 0);
    assert.equal(listed(), "whole");

    // AT A RESTART: an earlier Mason's list, changes made while it was stopped, the application writing as it starts
    await sync.stop();
    await store.close();
    asEarlierMasonMadeIt();
    psql(url, `UPDATE t SET a = 'while stopped', secret = '${SECRET}stopped' WHERE id <= 10; DELETE FROM t WHERE id = 11; INSERT INTO t VALUES (500, 'while stopped', '${SECRET}500')`);
    let from = logged.length;
    let app = writing();
    store = await DuckStore.open(file, (l) => logged.push(l));
    sync = new Sync(store, parsed.source, db, (l) => logged.push(l), 1_000, "replication", names);
    await sync.open();
    void setPicked(sync, await T());
    await sync.once();
    assert.equal(listed(), "whole", "named whole at the first pass");
    assert.deepEqual(repointed(from).map((l) => l.replace(/ at public\.t: .*?, each/, " …, each")),
      [`re-pointed publication ${names.publication} …, each named whole (an earlier Mason listed the columns of public.t, which made the database refuse ALTER TABLE … DROP COLUMN of them; the columns Mason does not sync now arrive and are dropped, never stored)`],
      logged.slice(from).join("\n"));
    await new Promise((r) => setTimeout(r, 500));
    psql(url, "INSERT INTO stop_writing VALUES (1)");
    await app;
    await same("a restart that named the publication's table whole", from);
    assert.ok(!logged.slice(from).some((l) => /^(synced|caught up) /.test(l)), `nothing synced again:\n${logged.slice(from).join("\n")}`);
    // once: the next pass finds it whole and leaves it
    from = logged.length;
    await sync.once();
    assert.deepEqual(repointed(from), [], "re-pointed once");

    // WHILE STREAMING: the same list, named whole at the next pass while the application writes
    asEarlierMasonMadeIt();
    from = logged.length;
    app = writing();
    await new Promise((r) => setTimeout(r, 300));
    await sync.once();
    assert.equal(listed(), "whole");
    assert.equal(repointed(from).length, 1, logged.slice(from).join("\n"));
    await new Promise((r) => setTimeout(r, 500));
    psql(url, "INSERT INTO stop_writing VALUES (1)");
    await app;
    await same("named whole while streaming", from);
    assert.ok(!logged.slice(from).some((l) => /^(synced|caught up) |no longer carries|leaves the stream/.test(l)), `the stream went on:\n${logged.slice(from).join("\n")}`);
    // and the application's migration now runs
    psql(url, "ALTER TABLE t DROP COLUMN secret; INSERT INTO t VALUES (9999, 'after the drop')");
    await same("the excluded column dropped on the database", from);
  } finally {
    await sync.stop();
    await store.close();
  }
  assert.deepEqual(logged.filter((l) => l.includes(SECRET)), [], "no log line carries an excluded value");
});

// EACH TABLE KEPT CURRENT AS ITS SYNC SAYS, ONE PROJECT (issue 33, PR 2): `off`, `poll <interval>` and `replication` side
// by side — the stream through the project's one slot and its own publication, which carries the replicated tables
// alone; the polled table polled beside the stream; the off one read only when asked.
const cols2 = [{ name: "id", type: "integer", notNull: true, comment: null }, { name: "v", type: "text", notNull: false, comment: null }];
const tableOf = (name: string, sync: AddedTable["sync"]): AddedTable =>
  ({ source: `public.${name}`, schema: "public", table: name, key: ["id"], bytes: 0, rows: null, foreignKeys: [], columns: cols2, ...(sync ? { sync } : {}) });
const OFF = { mode: "off" } as const;
const REPL = { mode: "replication" } as const;
const POLL = (every: string, seconds: number) => ({ mode: "poll", every, seconds }) as const;
const keptOf = (sync: Sync, source: string) => sync.state().find((s) => s.source === source)?.kept;
/** copied, caught up and kept as its sync says: a polled or off table with nothing pending, a replicated one streamed */
const settled = (sync: Sync, sources: readonly string[]) => () => sources.every((s) => {
  const k = keptOf(sync, s);
  return k?.by === "poll" ? k.pending === undefined && k.syncedAt !== null : k?.by === "replication" && k.state === "streamed";
});
const carried = (url: string, pub: string): string => psql(url, `SELECT string_agg(schemaname || '.' || tablename, ',' ORDER BY 1) FROM pg_publication_tables WHERE pubname = '${pub}'`);
const slotThere = (url: string, slot: string): boolean => psql(url, `SELECT count(*) FROM pg_replication_slots WHERE slot_name = '${slot}'`) === "1";
const pubThere = (url: string, pub: string): boolean => psql(url, `SELECT count(*) FROM pg_publication WHERE pubname = '${pub}'`) === "1";
/** the polls of `source` the log says ran after `from` (each poll's line names the tables it read) */
const pollsOf = (logged: readonly string[], from: number, source: string): number => logged.slice(from).filter((l) => l.startsWith("poll: ") && l.includes(` ${source} `)).length;

test("a mixed project: an off table unchanged, a poll 1s table polled beside the stream, two replicated tables streamed; the publication carries those two alone", { skip }, async () => {
  const db = `${tag}_mx`, url = urlOf(db);
  psql(adminUrl!, `CREATE DATABASE ${db}`);
  psql(url, ["manual", "polled", "ra", "rb"].map((t) => `CREATE TABLE ${t} (id int PRIMARY KEY, v text); INSERT INTO ${t} SELECT g, '${t}' || g FROM generate_series(1, 5) g;`).join(" "));
  const parsed = parseSource(url);
  if ("problem" in parsed) throw new Error(parsed.problem);
  const names = { slot: `${tag}_mx`, publication: `${tag}_mx`, owned: true };
  const logged: string[] = [];
  const store = await DuckStore.open(path.join(dir, "mx.db"), (l) => logged.push(l));
  // the run's own mode is the poll's: each table names its own sync, the replicated ones through `names`
  const sync = new Sync(store, parsed.source, db, (l) => logged.push(l), 1_000, "poll", names);
  const all = ["public.manual", "public.polled", "public.ra", "public.rb"];
  const same = async (t: string): Promise<boolean> => await rowsOf(store, `SELECT id, v FROM public.${t} ORDER BY 1`) === psql(url, `SELECT id, v FROM ${t} ORDER BY 1`);
  try {
    await sync.open();
    await sync.setTables([tableOf("manual", OFF), tableOf("polled", POLL("1s", 1)), tableOf("ra", REPL), tableOf("rb", REPL)]);
    sync.start();
    await until(settled(sync, all), "every table copied, caught up and kept as its sync says", logged);
    assert.equal(carried(url, names.publication), "public.ra,public.rb", "Mason's own publication carries the replicated tables alone");
    assert.ok(slotThere(url, names.slot));
    assert.equal(sync.streams(), true);
    // the stream's status names the replicated tables alone; each table's kept is its own sync's
    assert.deepEqual((await sync.streamStatus())!.tables.map((t) => [t.table, t.state]), [["public.ra", "streamed"], ["public.rb", "streamed"]]);
    assert.deepEqual(all.map((s) => keptOf(sync, s)?.by), ["poll", "poll", "replication", "replication"]);
    const manualSynced = (keptOf(sync, "public.manual") as { syncedAt: string }).syncedAt;

    // an INSERT, an UPDATE and a DELETE on each kind
    psql(url, ["manual", "polled", "ra", "rb"].map((t) => `INSERT INTO ${t} VALUES (6, 'new'); UPDATE ${t} SET v = 'changed' WHERE id = 2; DELETE FROM ${t} WHERE id = 3;`).join(" "));
    await sync.caughtUp();
    assert.ok(await same("ra") && await same("rb"), "the replicated tables streamed");
    await until(() => same("polled"), "the poll 1s table polled beside the stream", logged, 10_000);
    // the off table: as its copy left it, though every other kind moved
    assert.equal(await rowsOf(store, "SELECT id, v FROM public.manual ORDER BY 1"), ["1\tmanual1", "2\tmanual2", "3\tmanual3", "4\tmanual4", "5\tmanual5"].join("\n"), "an off table does not change");
    assert.equal((keptOf(sync, "public.manual") as { syncedAt: string }).syncedAt, manualSynced);
    // a replicated table is polled once, by its catch-up after its copy; the stream keeps it current from then on
    assert.deepEqual([pollsOf(logged, 0, "public.ra"), pollsOf(logged, 0, "public.rb")], [1, 1], logged.join("\n"));
    // a replicated table's kept: the stream's position, and its copy's age
    const ra = keptOf(sync, "public.ra");
    assert.ok(ra?.by === "replication" && /^[0-9A-F]+\/[0-9A-F]+$/.test(ra.position) && ra.syncedAt !== null && ra.notRunning === null, JSON.stringify(ra));

    // mason sync: the off table polled, the replicated one answered with the stream's position
    const asked = await sync.pollNow(["public.manual", "public.ra"]);
    assert.deepEqual(asked.tables.map((t) => [t.table, t.rows]), [["public.manual", 5]]);
    assert.deepEqual(asked.streamed?.map((t) => [t.table, t.state]), [["public.ra", "streamed"]]);
    assert.ok(await same("manual"), "mason sync syncs the off table");
  } finally { await sync.stop(); await store.close(); }
});

// A CHANGE OF A TABLE'S SYNC KEEPS ITS COPY in every direction, caught up by ONE poll, never copied again — live
// (`setTables`, as mason add --sync does) and by hand while Mason is down (the ledger's record of its sync). The slot is
// dropped, VERIFIED gone, when the last replicated table leaves, and made again when one returns.
test("a switch in each direction keeps the copy, caught up by one poll; the slot goes with the last replicated table and comes back with the next", { skip }, async () => {
  const db = `${tag}_sw`, url = urlOf(db);
  psql(adminUrl!, `CREATE DATABASE ${db}`);
  psql(url, "CREATE TABLE a (id int PRIMARY KEY, v text); CREATE TABLE b (id int PRIMARY KEY, v text); " +
    "INSERT INTO a SELECT g, 'a' || g FROM generate_series(1, 20) g; INSERT INTO b SELECT g, 'b' || g FROM generate_series(1, 20) g");
  const parsed = parseSource(url);
  if ("problem" in parsed) throw new Error(parsed.problem);
  const names = { slot: `${tag}_sw`, publication: `${tag}_sw`, owned: true };
  const logged: string[] = [];
  const recorded: boolean[] = [];
  const file = path.join(dir, "sw.db");
  let store = await DuckStore.open(file, (l) => logged.push(l));
  const open = (): Sync => new Sync(store, parsed.source, db, (l) => logged.push(l), 1_000, "poll", names, { onReplication: (made) => recorded.push(made) });
  let sync = open();
  const same = async (t: string): Promise<boolean> => await rowsOf(store, `SELECT id, v FROM public.${t} ORDER BY 1`) === psql(url, `SELECT id, v FROM ${t} ORDER BY 1`);
  const copiedAt = (t: string): string | null => sync.state().find((s) => s.source === `public.${t}`)!.copiedAt;
  const both = ["public.a", "public.b"];
  /** one switch: the change on the source first, the new syncs, then the copy equal to the source after exactly ONE poll
   *  of each switched table and no copy */
  const switched = async (syncs: Record<"a" | "b", AddedTable["sync"]>, changed: readonly ("a" | "b")[], step: string): Promise<void> => {
    const copies = [copiedAt("a"), copiedAt("b")];
    psql(url, changed.map((t) => `UPDATE ${t} SET v = '${step}' WHERE id = 1; INSERT INTO ${t} VALUES ((SELECT max(id) + 1 FROM ${t}), '${step}'); DELETE FROM ${t} WHERE id = (SELECT min(id) + 1 FROM ${t});`).join(" "));
    const from = logged.length;
    await sync.setTables([tableOf("a", syncs.a), tableOf("b", syncs.b)]);
    // the stream may apply the step's changes before a table leaves it, so equal is not yet caught up: its poll is awaited
    await until(async () => settled(sync, both)() && changed.every((t) => pollsOf(logged, from, `public.${t}`) > 0) && await same("a") && await same("b"),
      `${step}: both caught up and kept as their syncs say`, logged, 20_000);
    for (const t of changed) assert.equal(pollsOf(logged, from, `public.${t}`), 1, `${step}: ${t} caught up by exactly one poll\n${logged.slice(from).join("\n")}`);
    assert.deepEqual([copiedAt("a"), copiedAt("b")], copies, `${step}: never copied again`);
    assert.equal(logged.slice(from).filter((l) => /^synced public\./.test(l)).length, 0, `${step}: nothing copied\n${logged.slice(from).join("\n")}`);
  };
  try {
    await sync.open();
    await sync.setTables([tableOf("a", POLL("1h", 3600)), tableOf("b", REPL)]);
    sync.start();
    await until(settled(sync, both), "both copied and caught up", logged);
    assert.equal(carried(url, names.publication), "public.b");
    assert.deepEqual(recorded, [true], "the slot's making is told to the run, which records it");

    // poll → replication and replication → poll at once: the publication follows, verified
    await switched({ a: REPL, b: POLL("1h", 3600) }, ["a", "b"], "a in, b out");
    assert.equal(carried(url, names.publication), "public.a", "the publication carries the replicated table alone after the change");
    assert.ok(logged.includes("public.a: sync: poll 1h → replication: its synced data is kept, and caught up by one poll now, then streamed"), logged.join("\n"));
    assert.ok(logged.some((l) => /^public\.b leaves the stream at [0-9A-F]+\/[0-9A-F]+: its sync is poll 1h now, so it is caught up by one poll from its watermark, then polled$/.test(l)), logged.join("\n"));
    psql(url, "UPDATE a SET v = 'streamed' WHERE id = 5");
    await sync.caughtUp();
    assert.ok(await same("a"), "a is streamed");

    // replication → off, the last replicated table: the slot and Mason's own publication dropped, verified gone
    await switched({ a: OFF, b: POLL("1h", 3600) }, ["a"], "a off");
    await until(() => !slotThere(url, names.slot) && !pubThere(url, names.publication), "the slot and the publication gone", logged, 20_000);
    assert.equal(sync.streams(), false);
    assert.equal(await sync.streamStatus(), null);
    assert.ok(logged.some((l) => l === `no table's sync is replication now: dropped replication slot ${names.slot} and publication ${names.publication} from ${db}, verified gone (the slot held the database's WAL) — a table set to sync: replication makes the slot again`), logged.join("\n"));
    assert.deepEqual(recorded, [true, false]);

    // off → replication: the slot made again, the table caught up under it and streamed
    await switched({ a: REPL, b: POLL("1h", 3600) }, ["a"], "a back");
    assert.ok(slotThere(url, names.slot), "the slot is there again");
    assert.equal(carried(url, names.publication), "public.a");
    assert.deepEqual(recorded, [true, false, true]);
    psql(url, "UPDATE a SET v = 'streamed again' WHERE id = 6");
    await sync.caughtUp();
    assert.ok(await same("a"));
  } finally { await sync.stop(); await store.close(); }

  // BY HAND, while Mason is down: a replication → poll, b poll → replication — each caught up at the start
  psql(url, "UPDATE a SET v = 'while down' WHERE id = 7; UPDATE b SET v = 'while down' WHERE id = 7; INSERT INTO a VALUES (100, 'down'); INSERT INTO b VALUES (100, 'down')");
  store = await DuckStore.open(file, (l) => logged.push(l));
  sync = open();
  try {
    await sync.open();
    const from = logged.length;
    await sync.setTables([tableOf("a", POLL("1h", 3600)), tableOf("b", REPL)]);
    const copies = [copiedAt("a"), copiedAt("b")];
    assert.ok(copies.every((c) => c !== null), "both copies kept across the restart");
    sync.start();
    await until(async () => settled(sync, both)() && both.every((t) => pollsOf(logged, from, t) > 0) && await same("a") && await same("b"), "both caught up at the start", logged, 30_000);
    for (const t of both) assert.equal(pollsOf(logged, from, t), 1, `${t} caught up by exactly one poll at the start\n${logged.slice(from).join("\n")}`);
    assert.ok(logged.slice(from).includes("public.a: sync: replication → poll 1h: its synced data is kept, and caught up by one poll now"), logged.slice(from).join("\n"));
    assert.ok(logged.slice(from).includes("public.b: sync: poll 1h → replication: its synced data is kept, and caught up by one poll now, then streamed"), logged.slice(from).join("\n"));
    assert.deepEqual([copiedAt("a"), copiedAt("b")], copies, "never copied again");
    assert.equal(carried(url, names.publication), "public.b");
    psql(url, "UPDATE b SET v = 'streamed after the restart' WHERE id = 8");
    await sync.caughtUp();
    assert.ok(await same("b"));
  } finally { await sync.stop(); await store.close(); }
});

test("a named publication is never altered by a sync change: a replicated table it lacks is refused with its ADD TABLE line, the polled table beside it goes on", { skip }, async () => {
  const db = `${tag}_np`, url = urlOf(db);
  psql(adminUrl!, `CREATE DATABASE ${db}`);
  psql(url, "CREATE TABLE a (id int PRIMARY KEY, v text); CREATE TABLE b (id int PRIMARY KEY, v text); CREATE TABLE c (id int PRIMARY KEY, v text); " +
    "INSERT INTO a SELECT g, 'a' || g FROM generate_series(1, 5) g; INSERT INTO b SELECT g, 'b' || g FROM generate_series(1, 5) g; INSERT INTO c SELECT g, 'c' || g FROM generate_series(1, 5) g; " +
    "CREATE PUBLICATION owners_pub FOR TABLE a");
  const definition = (): string => psql(url, "SELECT p.xmin, p.oid FROM pg_publication p WHERE pubname = 'owners_pub'") + "\n" + carried(url, "owners_pub");
  const defined = definition();
  const parsed = parseSource(url);
  if ("problem" in parsed) throw new Error(parsed.problem);
  const logged: string[] = [];
  const store = await DuckStore.open(path.join(dir, "np.db"), (l) => logged.push(l));
  const sync = new Sync(store, parsed.source, db, (l) => logged.push(l), 1_000, "poll", { slot: `${tag}_np`, publication: "owners_pub", owned: false });
  const same = async (t: string): Promise<boolean> => await rowsOf(store, `SELECT id, v FROM public.${t} ORDER BY 1`) === psql(url, `SELECT id, v FROM ${t} ORDER BY 1`);
  try {
    await sync.open();
    await sync.setTables([tableOf("a", REPL), tableOf("b", REPL), tableOf("c", POLL("1s", 1))]);
    sync.start();
    await until(() => sync.state().find((s) => s.source === "public.b")?.error?.startsWith("replication: ") === true && settled(sync, ["public.a", "public.c"])(), "b refused, a and c kept", logged);
    const b = sync.state().find((s) => s.source === "public.b")!;
    assert.match(b.error!, /^replication: publication owners_pub does not carry what Mason's synced table holds\.\n/);
    assert.match(b.error!, /\n {2}ALTER PUBLICATION owners_pub ADD TABLE\n {4}public\.b;\n/);
    assert.match(b.error!, /give the table's entry sync: poll <interval> in the sources file/);
    // left out: failed on its own row, and mason wait is not ready (issue 100)
    const r = await import("../../src/cli/readiness.ts") as unknown as { tableSync: (c: unknown, now: number) => { state: string };
      readiness: (s: unknown) => { ready: boolean; failed: string[] } };
    assert.deepEqual([(b.kept as { state: string }).state, r.tableSync(b, Date.now()).state], ["left-out", "failed"]);
    const ready = r.readiness({ tables: [{ table: "public.b", added: true, error: b.error, copy: { phase: "done", rowsCopied: 1, updatedAt: "" }, sync: r.tableSync(b, Date.now()) }] });
    assert.equal(ready.ready, false);
    assert.match(ready.failed[0]!, /^public\.b: replication: publication owners_pub does not carry/);
    psql(url, "UPDATE a SET v = 'streamed' WHERE id = 1; UPDATE c SET v = 'polled' WHERE id = 1");
    await sync.caughtUp();
    assert.ok(await same("a"), "the carried table streams on");
    await until(() => same("c"), "the polled table polled on", logged, 10_000);
  } finally { await sync.stop(); await store.close(); }
  assert.equal(definition(), defined, "the named publication is never altered: byte-equal, its catalog row's version included");
});

test("REPLICA IDENTITY NOTHING under sync: replication is refused at the file's read, with the line to write, and by the run should it change after", { skip }, async () => {
  const db = `${tag}_ri`, url = urlOf(db);
  psql(adminUrl!, `CREATE DATABASE ${db}`);
  psql(url, "CREATE TABLE a (id int PRIMARY KEY, v text); CREATE TABLE n (id int PRIMARY KEY, v text); ALTER TABLE n REPLICA IDENTITY NOTHING; " +
    "INSERT INTO a SELECT g, 'a' || g FROM generate_series(1, 5) g; INSERT INTO n SELECT g, 'n' || g FROM generate_series(1, 5) g");
  const parsed = parseSource(url);
  if ("problem" in parsed) throw new Error(parsed.problem);
  const [A, N] = await tablesOf(parsed.source, ["public.a", "public.n"]);
  assert.deepEqual([A!.replicaIdentity, N!.replicaIdentity], ["d", "n"], "the catalog read says each table's replica identity");
  // at the file's read: one report, the line to write
  const { parseSourceText } = await import("../../src/cli/sources.ts");
  const file = parseSourceText("kind: postgres\nurl: x\nsync: replication\ntables:\n  a: {}\n  n: {}\n", "app", "/p/mason/sources/app.yml");
  if ("problems" in file) throw new Error(file.problems.join("; "));
  const refused = addedTables(file, [A!, N!] as unknown as Parameters<typeof addedTables>[1], db, "/p");
  assert.ok(!Array.isArray(refused));
  assert.equal(refused.message, "mason/sources/app.yml: tables.n: public.n has REPLICA IDENTITY NOTHING, and a publication carrying it would make your app's own UPDATEs and DELETEs on it fail (sync: replication) — " +
    "give its entry sync: poll <interval> (poll 5m), or sync: off; or ALTER TABLE public.n REPLICA IDENTITY DEFAULT on the database");
  // by the run: an identity changed after the start refuses the replicated tables, by name, and the polled one goes on
  const logged: string[] = [];
  const store = await DuckStore.open(path.join(dir, "ri.db"), (l) => logged.push(l));
  const sync = new Sync(store, parsed.source, db, (l) => logged.push(l), 1_000, "poll", { slot: `${tag}_ri`, publication: `${tag}_ri`, owned: true });
  try {
    await sync.open();
    await sync.setTables([{ ...N!, sync: REPL }, { ...A!, sync: POLL("1s", 1) }]);
    sync.start();
    await until(() => (sync.state().find((s) => s.source === "public.n")?.error ?? "").includes("REPLICA IDENTITY NOTHING") && settled(sync, ["public.a"])(), "n refused, a polled", logged);
    assert.match(sync.state().find((s) => s.source === "public.n")!.error!, /^replication: public\.n has REPLICA IDENTITY NOTHING: .* Give its entry sync: poll <interval> \(poll 5m\) in the sources file/);
    assert.equal(psql(url, `SELECT count(*) FROM pg_publication WHERE pubname = '${tag}_ri'`), "0", "no publication carries it");
    psql(url, "UPDATE a SET v = 'polled' WHERE id = 1");
    await until(async () => await rowsOf(store, "SELECT v FROM public.a WHERE id = 1") === "polled", "the polled table polled on", logged, 10_000);
  } finally { await sync.stop(); await store.close(); }
});
