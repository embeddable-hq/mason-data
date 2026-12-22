/**
 * A LOOKUP BY A SCATTERED KEY THROUGH ITS SIDE TABLE (issue 1148; src/duck/key-lookup.ts). Each lookup is held to
 * Postgres (PGlite, the same rows) and to the plan that reads the side table, through every write that moves what the
 * side table covers: rows inserted, updated (a delete and an insert, as the sync writes them), deleted, a key deleted
 * and inserted again, the rows at the table's end deleted and their row ids given again after a checkpoint (to an
 * insert, and to an UPDATE DuckDB writes as a delete and an insert), a rebuild with such writes during it, and the
 * table replaced whole. And which tables get one: measured from their own row groups, never from the key's type.
 * And a write by key of at most 50 keys, through the stream's and the poll's own writes, finds the rows it replaces
 * through the side table (issue 1157), and one of 51 joins, the table equal to the rows expected after every write.
 *
 * The module is imported where it is used, not at the top, so this file loads with src/ as it was before it
 * (scripts/fails-without.ts), where these tests fail by name.
 */
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import pg from "pg";
import { PGlite } from "@electric-sql/pglite";
import { createHash } from "node:crypto";
import { DuckStore, MASON_SCHEMA } from "../src/duck/store.ts";
import { startPostgresApi, type PgApiServer } from "../src/api/postgres/server.ts";
import { mintToken, tokenProblem } from "../src/duck/token.ts";
import type { PgSchema } from "../src/api/postgres/schema.ts";
import { Sync, writeStaged, type AddedTable, type CopyState } from "../src/duck/sync.ts";
import { noCounts, type TableChanges } from "../src/duck/stream.ts";
import type { Source } from "../src/cli/preflight.ts";

type Lookup = typeof import("../src/duck/key-lookup.ts");
const API_KEY = "k".repeat(48);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "duck-key-lookup-"));
const truth = new PGlite();
let store: DuckStore;
let api: PgApiServer;
let client: pg.Client;
/** the tables whose side table is built, as the sync says them (`CopyState.lookup`) */
const built = new Map<string, string>();

const schema: PgSchema = {
  database: "app",
  tables: [
    { name: "orders", primaryKey: ["id"], joins: [], columns: [{ name: "id", type: "uuid" }, { name: "n", type: "int4" }, { name: "note", type: "text" }] },
    { name: "codes", primaryKey: ["code"], joins: [], columns: [{ name: "code", type: "text" }, { name: "n", type: "int4" }] },
    // the same names in other schemas (a bare name is the first schema's on the search path that holds one): `a.orders`
    // has a key of two columns, so no side table; `items` is in `public` without one and in `b` with one
    { name: "orders", schema: "a", primaryKey: ["id", "k"], joins: [], columns: [{ name: "id", type: "uuid" }, { name: "k", type: "int4" }, { name: "n", type: "int4" }] },
    { name: "items", primaryKey: ["id"], joins: [], columns: [{ name: "id", type: "uuid" }, { name: "n", type: "int4" }] },
    { name: "items", schema: "b", primaryKey: ["id"], joins: [], columns: [{ name: "id", type: "uuid" }, { name: "n", type: "int4" }] },
  ],
  views: [{ schema: "v", name: "items", definition: "SELECT items.id, items.n FROM public.items WHERE (items.n < 1000)" }],
};
/** three row groups and a part, so the table's end can be deleted whole */
const ROWS = 400_000;

/** a build begun as the sync begins one (`beginBuild`). The column is passed too: src/ before the swap recorded it
 *  read it here, so this file's tests run there (scripts/fails-without.ts) */
const begin = (l: Lookup, w: unknown, c: unknown, source: string, target: string, column: string): Promise<bigint> =>
  (l.beginBuild as unknown as (...a: unknown[]) => Promise<bigint>)(w, c, source, target, column);

async function lookup(): Promise<Lookup> {
  try { return await import("../src/duck/key-lookup.ts"); }
  catch (e) { assert.fail(`src/duck/key-lookup.ts does not load: there is no lookup by key through a side table (${(e as Error).message})`); }
}

before(async () => {
  store = await DuckStore.open(path.join(dir, "duck.db"), () => undefined);
  const w = store.writer;
  // the synced orders also hold a list column the catalog does not show: an UPDATE of it is a delete and an insert
  await w.run("CREATE TABLE public.orders (id UUID NOT NULL, n INTEGER, note VARCHAR, tags VARCHAR[])");
  await w.run(`INSERT INTO public.orders SELECT md5(i::VARCHAR)::UUID, i, 'note ' || i, ['a'] FROM range(${ROWS}) r(i)`);
  await w.run(`CREATE TABLE public.codes (code VARCHAR NOT NULL, n INTEGER)`);
  await w.run(`INSERT INTO public.codes SELECT md5(i::VARCHAR), i FROM range(${ROWS}) r(i)`);
  await w.run("CREATE SCHEMA a");
  await w.run("CREATE TABLE a.orders (id UUID NOT NULL, k INTEGER NOT NULL, n INTEGER)");
  await w.run("INSERT INTO a.orders SELECT md5((i * 7)::VARCHAR)::UUID, 1, i + 1000 FROM range(1000) r(i)");
  await w.run("CREATE TABLE public.items (id UUID NOT NULL, n INTEGER)");
  await w.run("INSERT INTO public.items SELECT md5(i::VARCHAR)::UUID, i FROM range(2000) r(i) ORDER BY i");
  // in the other order, so a row id of one names another key's row in the other
  await w.run("CREATE SCHEMA b");
  await w.run("CREATE TABLE b.items (id UUID NOT NULL, n INTEGER)");
  await w.run("INSERT INTO b.items SELECT md5(i::VARCHAR)::UUID, -i FROM range(2000) r(i) ORDER BY i DESC");
  await w.run("CHECKPOINT");
  await truth.exec(`CREATE SCHEMA a; CREATE TABLE a.orders (id uuid, k integer, n integer, PRIMARY KEY (id, k));
    INSERT INTO a.orders SELECT md5((i * 7)::text)::uuid, 1, i + 1000 FROM generate_series(0, 999) i;
    CREATE TABLE items (id uuid PRIMARY KEY, n integer); INSERT INTO items SELECT md5(i::text)::uuid, i FROM generate_series(0, 1999) i;
    CREATE SCHEMA b; CREATE TABLE b.items (id uuid PRIMARY KEY, n integer); INSERT INTO b.items SELECT md5(i::text)::uuid, -i FROM generate_series(0, 1999) i;
    CREATE SCHEMA v; CREATE VIEW v.items AS SELECT items.id, items.n FROM public.items WHERE (items.n < 1000)`);
  await truth.exec(`CREATE TABLE orders (id uuid PRIMARY KEY, n integer, note text); CREATE TABLE codes (code text PRIMARY KEY, n integer)`);
  await truth.exec(`INSERT INTO orders SELECT md5(i::text)::uuid, i, 'note ' || i FROM generate_series(0, ${ROWS - 1}) i`);
  await truth.exec(`INSERT INTO codes SELECT md5(i::text), i FROM generate_series(0, ${ROWS - 1}) i`);
  const copies = (): CopyState[] => ["public.orders", "public.codes", "a.orders", "public.items", "b.items"].map((source) => ({ source, phase: "copied", rows: ROWS, bytes: null, seconds: null, copiedAt: null, error: null,
    ...(built.has(source) ? { lookup: { column: built.get(source)!, perKey: null, rowGroups: null, measuredAt: null, builtAt: null, seconds: null, entries: null } } : {}) }));
  api = await startPostgresApi({
    port: 0, host: "127.0.0.1", tls: null, database: "app", masonVersion: "test", product: "mason-data",
    authenticate: (password) => { const problem = tokenProblem(API_KEY, password); if (problem !== null) throw new Error(problem); return { filters: [], subject: undefined }; },
    schema: () => schema, record: () => undefined, log: () => undefined,
    duck: await store.listener(undefined, undefined, undefined, copies),
  });
  client = new pg.Client({ host: "127.0.0.1", port: api.port, database: "app", user: "mason", password: mintToken(API_KEY, 600).token });
  await client.connect();
});
after(async () => {
  await client.end();
  await api.close();
  await store.close();
  await truth.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const target = (source: string): string => source.split(".").map((p) => `"${p}"`).join(".");

/** a side table built for `source` over `column` as the sync builds it (src/duck/sync.ts `buildLookup`): begun on the
 *  writer's turn, filled on a connection of its own, swapped in. `during` runs between the fill's commit and the
 *  swap (no turn of the writer's holds them together): what the writer writes meanwhile */
async function build(source: string, column: string, during: () => Promise<void> = async () => undefined): Promise<void> {
  const l = await lookup();
  if (built.size === 0) await l.openLookups(store.writer);
  const c = await store.instance.connect();
  let open = false;
  try {
    open = true;
    await begin(l, store.writer, c, source, target(source), column);
    const entries = await l.fillBuilt(c, source, target(source), column, async (sql) => { await c.run(sql); });
    open = false;
    await during();
    assert.notEqual(await l.swapBuilt(store.writer, source, { column, seconds: 0, entries, spread: null }), null);
  } catch (e) { await l.abandonBuild(c, source, open); throw e; }
  finally { c.closeSync(); }
  built.set(source, column);
}

/** a write as the sync makes one, to both sides: in a transaction, what the side table covers lowered first */
async function write(source: string, duck: readonly string[], postgres: string): Promise<void> {
  const l = await lookup();
  const w = store.writer;
  await w.run("BEGIN TRANSACTION");
  try {
    await l.lowerCovered(w, source, target(source));
    for (const s of duck) await w.run(s);
    await w.run("COMMIT");
  } catch (e) { await w.run("ROLLBACK"); throw e; }
  if (postgres !== "") await truth.exec(postgres);
}

/** THE TABLE'S END DELETED, every row at or past row id `from`, on both sides (the same keys) */
async function deleteEnd(from: number): Promise<void> {
  const ids = ((await store.writer.runAndReadAll(`SELECT id::VARCHAR FROM public.orders WHERE rowid >= ${from}`)).getRowsJS() as Array<[string]>).map(([k]) => k);
  await write("public.orders", [`DELETE FROM public.orders WHERE rowid >= ${from}`], "");
  await truth.query("DELETE FROM orders WHERE id = ANY($1::uuid[])", [ids]);
}

const asText = Object.fromEntries([16, 20, 21, 23, 25, 114, 1043, 2950, 1009].map((o) => [o, (v: string) => v]));
/** `sql` answered by Mason and by Postgres alike, row for row; answers whether Mason routed it through a side table */
async function same(sql: string, values: unknown[] = []): Promise<boolean> {
  const m = await client.query({ text: sql, values, rowMode: "array", types: { getTypeParser: () => (v: string) => v } });
  const p = await truth.query(sql, values, { rowMode: "array", parsers: asText });
  assert.deepEqual(m.rows, p.rows, `${sql} ${JSON.stringify(values)}`);
  const plan = await client.query({ text: `EXPLAIN (VERBOSE, COSTS off) ${sql}`, values });
  const sent = (plan.rows as Array<{ "QUERY PLAN": string }>).map((x) => x["QUERY PLAN"]).find((l) => l.includes("Sent to the engine")) ?? "";
  return sent.includes("key_lookup:");
}
const key = (i: number): string => `md5('${i}')::uuid`;
async function uuidOf(i: number): Promise<string> { return (await truth.query<{ k: string }>(`SELECT ${key(i)}::text AS k`)).rows[0]!.k; }

/** the lookups every step below is held to: by a literal, a parameter, a list, the other side, an alias, inside a
 *  subquery — each routed — and shapes that are not routed */
async function lookups(keys: readonly string[]): Promise<void> {
  for (const k of keys) {
    assert.ok(await same(`SELECT id, n, note FROM orders WHERE id = '${k}'`), "a literal key is routed");
    assert.ok(await same(`SELECT id, n, note FROM orders WHERE id = $1`, [k]), "a parameter is routed");
    assert.ok(await same(`SELECT n FROM orders o WHERE '${k}' = o.id AND n >= 0`), "the key on the right, under an alias, beside another conjunct, is routed");
    assert.ok(await same(`SELECT count(*) FROM (SELECT n FROM orders WHERE id = $1::uuid) s`, [k]), "a lookup in a subquery is routed");
    assert.ok(await same(`WITH x AS (SELECT n, note FROM orders WHERE id = $1) SELECT * FROM x`, [k]), "a lookup in a WITH query is routed");
    assert.ok(await same(`SELECT n FROM orders WHERE id = $1 UNION ALL SELECT n FROM orders WHERE id = '${keys[0]}' ORDER BY 1`, [k]), "each arm of a UNION is routed");
  }
  assert.ok(await same(`SELECT id, n FROM orders WHERE id IN (${keys.map((k) => `'${k}'`).join(", ")}, '${keys[0]}') ORDER BY n`), "a list of keys is routed");
  assert.ok(!await same(`SELECT count(*) FROM orders WHERE id = md5(n::text)::uuid`), "a key compared with a column is not routed");
  assert.ok(!await same(`SELECT count(*) FROM orders WHERE id = '${keys[0]}' OR n = 3`), "a key under an OR is not routed");
  assert.ok(!await same(`WITH orders AS (SELECT * FROM codes) SELECT n FROM orders WHERE code = 'x'`), "a WITH query of the table's name is not the table");
  assert.ok(!await same(`WITH orders AS (SELECT id, n FROM orders WHERE n < 100) SELECT n FROM orders WHERE id = $1`, [keys[0]]), "a WITH query of the table's name, keyed as the table, is not the table");
  assert.ok(!await same(`WITH orders AS (SELECT id, n FROM orders WHERE n < 100) SELECT n FROM orders WHERE id = $1 UNION ALL SELECT 1`, [keys[0]]), "nor in a UNION's arm under it");
}

test("a lookup by a scattered key reads its side table and answers as Postgres, through every write", async () => {
  await build("public.orders", "id");
  const ks = await Promise.all([0, 7, 12345, 399_999].map(uuidOf));
  await lookups(ks);
  // INSERTED (the tail, past what the side table covers), UPDATED as the sync writes it (deleted, then inserted at the
  // table's end), DELETED, and a key DELETED AND INSERTED AGAIN
  const fresh = await uuidOf(ROWS + 1);
  await write("public.orders", [`INSERT INTO public.orders VALUES (${key(ROWS + 1)}, -1, 'fresh', ['a'])`], `INSERT INTO orders VALUES (${key(ROWS + 1)}, -1, 'fresh')`);
  await write("public.orders", [`DELETE FROM public.orders WHERE id = ${key(7)}`, `INSERT INTO public.orders VALUES (${key(7)}, 70, 'updated', ['a'])`], `UPDATE orders SET n = 70, note = 'updated' WHERE id = ${key(7)}`);
  await write("public.orders", [`DELETE FROM public.orders WHERE id = ${key(12345)}`], `DELETE FROM orders WHERE id = ${key(12345)}`);
  await write("public.orders", [`DELETE FROM public.orders WHERE id = ${key(0)}`], `DELETE FROM orders WHERE id = ${key(0)}`);
  await write("public.orders", [`INSERT INTO public.orders VALUES (${key(0)}, 1000, 'again', ['a'])`], `INSERT INTO orders VALUES (${key(0)}, 1000, 'again')`);
  await lookups([...ks, fresh]);
  // BUILT AGAIN, sorted: the entries of deleted rows gone, the tail in it
  await build("public.orders", "id");
  await lookups([...ks, fresh]);
});

test("a row id given again after the table's end was deleted is found, inserted or moved by an UPDATE, and during a build", async () => {
  const l = await lookup();
  const w = store.writer;
  if (!built.has("public.orders")) await build("public.orders", "id");
  const covered = async (): Promise<bigint> => (await w.runAndReadAll(`SELECT covered FROM ${l.lookupLedger()} WHERE source = 'public.orders'`)).getRowsJS()[0]![0] as bigint;
  const rowidOf = async (i: number): Promise<bigint> => (await w.runAndReadAll(`SELECT rowid FROM public.orders WHERE id = ${key(i)}`)).getRowsJS()[0]![0] as bigint;
  // THE TABLE'S END DELETED WHOLE (every row past its first two row groups), and a checkpoint drops it: the next rows
  // written take its row ids again, below what the side table covers
  const was = await covered();
  await deleteEnd(245760);
  await w.run("CHECKPOINT");
  await write("public.orders", [`INSERT INTO public.orders VALUES (${key(ROWS + 10)}, 10, 'reused', ['a']), (${key(ROWS + 11)}, 11, 'reused', ['a'])`],
    `INSERT INTO orders VALUES (${key(ROWS + 10)}, 10, 'reused'), (${key(ROWS + 11)}, 11, 'reused')`);
  const taken = await rowidOf(ROWS + 10);
  assert.ok(taken < was, `the insert took a row id the side table covered (${taken}, it covered ${was})`);
  assert.ok(await covered() <= taken, "what the side table covers was lowered below the row ids given again");
  await lookups(await Promise.all([ROWS + 10, ROWS + 11, 5].map(uuidOf)));
  // AN UPDATE OF THE LIST COLUMN moves its row to the table's end (a delete and an insert): after the end is deleted
  // again, to a row id given again
  await build("public.orders", "id");
  await deleteEnd(245760);
  await w.run("CHECKPOINT");
  const before5 = await rowidOf(5);
  await write("public.orders", [`UPDATE public.orders SET tags = ['b', 'c'] WHERE id = ${key(5)}`], "");
  const moved = await rowidOf(5);
  assert.ok(moved !== before5 && moved < await covered() + 1n + 245760n, `the UPDATE moved the row (${before5} to ${moved})`);
  await lookups(await Promise.all([5, 6].map(uuidOf)));
  // DURING A BUILD: its snapshot taken, then the end deleted and its row ids given again before its swap — the build
  // covers only what nothing given again contradicts
  await build("public.orders", "id", async () => {
    await deleteEnd(200000);
    await w.run("CHECKPOINT");
    await write("public.orders", [`INSERT INTO public.orders VALUES (${key(ROWS + 20)}, 20, 'during', ['a'])`], `INSERT INTO orders VALUES (${key(ROWS + 20)}, 20, 'during')`);
  });
  await lookups(await Promise.all([ROWS + 20, 5, 199_999].map(uuidOf)));
});

test("a table replaced whole is looked up in itself until its side table is built again", async () => {
  const l = await lookup();
  const w = store.writer;
  if (!built.has("public.orders")) await build("public.orders", "id");
  // the table written again in another order (a copy's or a compaction's swap): every row at another row id
  await w.run(`CREATE TABLE public.orders_next AS SELECT * FROM public.orders ORDER BY n DESC`);
  await w.run("BEGIN TRANSACTION");
  await w.run("DROP TABLE public.orders");
  await w.run("ALTER TABLE public.orders_next RENAME TO orders");
  await l.coverNothing(w, "public.orders");
  await w.run("COMMIT");
  const ks = await Promise.all([1, 2, 150_000, 199_998].map(uuidOf));
  // a plan made before the swap still routes: it reads the table itself whole (nothing is covered)
  await lookups(ks);
  await build("public.orders", "id");
  await lookups(ks);
});

test("a text key is routed by DuckDB's own equality", async () => {
  await build("public.codes", "code");
  const k = (await truth.query<{ k: string }>(`SELECT md5('777') AS k`)).rows[0]!.k;
  assert.ok(await same(`SELECT code, n FROM codes WHERE code = '${k}'`));
  assert.ok(await same(`SELECT code, n FROM codes WHERE code = $1`, [k]));
  assert.ok(await same(`SELECT code, n FROM codes WHERE code IN ('${k}', 'nope', '') ORDER BY n`));
  assert.ok(await same(`SELECT code, n FROM codes WHERE code = 'nope'`));
});

test("a table is given a side table by how scattered its key is in its row groups, never by its type", async () => {
  const l = await lookup();
  const w = store.writer;
  const n = 1_500_000;
  // a serial key appended in order; the same key after a heavy update load (rows in no order deleted and appended, as
  // the sync writes an update); a uuid
  await w.run(`CREATE TABLE public.serial_kept AS SELECT i AS id FROM range(${n}) r(i)`);
  await w.run(`CREATE TABLE public.serial_updated AS SELECT i AS id FROM range(${n}) r(i)`);
  await w.run("CHECKPOINT");
  for (let round = 0; round < 4; round++) {
    await w.run(`CREATE OR REPLACE TEMP TABLE moved AS SELECT id FROM public.serial_updated WHERE hash(id + ${round}) % 12 = 0`);
    await w.run("DELETE FROM public.serial_updated WHERE id IN (SELECT id FROM moved)");
    await w.run("INSERT INTO public.serial_updated SELECT id FROM moved ORDER BY hash(id)");
    await w.run("CHECKPOINT");
  }
  await w.run(`CREATE TABLE public.uuids AS SELECT md5(i::VARCHAR)::UUID AS id FROM range(${n}) r(i)`);
  await w.run("CHECKPOINT");
  const kept = await l.keySpread(w, "public", "serial_kept", "id", "BIGINT");
  const updated = await l.keySpread(w, "public", "serial_updated", "id", "BIGINT");
  const uuids = await l.keySpread(w, "public", "uuids", "id", "UUID");
  assert.ok(kept !== null && kept.perKey < 2, `an append-only serial key lies in one row group: ${JSON.stringify(kept)}`);
  assert.ok(!l.spreadWanted(kept));
  assert.ok(updated !== null && updated.perKey >= l.LOOKUP_MIN_ROW_GROUPS, `a heavily updated serial key is scattered: ${JSON.stringify(updated)}`);
  assert.ok(l.spreadWanted(updated));
  assert.ok(uuids !== null && uuids.perKey >= uuids.rowGroups - 1, `a uuid lies in every row group: ${JSON.stringify(uuids)}`);
  assert.ok(l.spreadWanted(uuids));
});

test("a table read through its view of its visible columns is routed as a derived table of them, under its name", async () => {
  const l = await lookup();
  const { parseSql } = await import("../src/api/postgres/parser.ts");
  const { deparseSync } = await import("pgsql-deparser");
  const w = store.writer;
  if (!built.has("public.orders")) await build("public.orders", "id");
  // the view a copy with a hidden column is read through by a `*` (src/duck/kept-route.ts VISIBLE_CATALOG), as made
  const db = (await w.runAndReadAll("SELECT current_database()")).getRowsJS()[0]![0] as string;
  await w.run("ATTACH IF NOT EXISTS ':memory:' AS __mason_visible");
  await w.run("CREATE SCHEMA IF NOT EXISTS __mason_visible.public");
  await w.run(`CREATE OR REPLACE VIEW __mason_visible.public.orders AS SELECT id, n, note FROM "${db}".public.orders`);
  const [a, b] = ((await w.runAndReadAll("SELECT id::VARCHAR FROM public.orders ORDER BY n LIMIT 2 OFFSET 100")).getRowsJS() as Array<[string]>).map(([k]) => k);
  const ctx = { lookups: new Map([["public.orders", { column: "id", columns: ["id", "n", "note"] }]]), relations: new Set(["public.orders"]), visible: "__mason_visible", own: "__mason_", parse: parseSql };
  for (const sql of [`SELECT * FROM __mason_visible.public.orders WHERE id = '${a}'`, `SELECT * FROM __mason_visible.public.orders WHERE n >= 0 AND id = '${a}'`,
    `SELECT o.n, o.note FROM __mason_visible.public.orders AS o WHERE o.id IN ('${a}', '${b}') AND o.n > 0 AND o.note IS NOT NULL ORDER BY o.n`]) {
    const tree = (await parseSql(sql)).stmts![0]!.stmt;
    assert.ok(await l.routeLookups(tree, ctx), `${sql}: routed`);
    const routed = deparseSync(tree as never, { pretty: false });
    assert.match(routed, /key_lookup:public\.orders/);
    assert.doesNotMatch(routed, /__mason_visible/, `${routed}: the view is read no more`);
    const rows = async (q: string): Promise<string> => JSON.stringify((await w.runAndReadAll(q)).getRowsJS(), (_k, v: unknown) => typeof v === "bigint" ? String(v) : v);
    assert.equal(await rows(routed), await rows(sql), routed);
    assert.notEqual(await rows(sql), "[]");
  }
  // a column named by the table's schema (which a derived table binds no more), and column aliases: left as they are
  for (const sql of [`SELECT public.orders.n FROM __mason_visible.public.orders WHERE id = '${a}'`, `SELECT x FROM __mason_visible.public.orders AS o(i, x) WHERE i = '${a}'`]) {
    assert.ok(!await l.routeLookups((await parseSql(sql)).stmts![0]!.stmt, ctx), `${sql}: not routed`);
  }
});

test("a bare name is the relation Postgres resolved it to, never the first schema whose table has a side table", async () => {
  await build("b.items", "id");
  if (!built.has("public.orders")) await build("public.orders", "id");
  const items = new Map(await Promise.all([10, 1500].map(async (i) => [i, `'${await uuidOf(i)}'`] as const)));
  const item = (i: number): string => items.get(i)!;
  const order = await uuidOf(700);
  const under = async (path: string, sql: string, values: unknown[] = []): Promise<boolean> => {
    await client.query(`SET search_path = ${path}`);
    await truth.query(`SET search_path = ${path}`);
    try { return await same(sql, values); }
    finally { await client.query("RESET search_path"); await truth.query("RESET search_path"); }
  };
  // the first schema's table has no side table, a later one's has
  for (const sql of [`SELECT id, n FROM items WHERE id = ${item(10)}`, `SELECT n FROM items WHERE id IN (${item(10)}, ${item(1500)}) ORDER BY n`]) {
    assert.ok(!await under("public, b", sql), `${sql}: public.items has no side table`);
    assert.ok(await under("b, public", sql), `${sql}: b.items has one`);
  }
  assert.ok(!await under("a, public", "SELECT count(*) FROM orders WHERE id = $1", [order]), "a.orders has no side table");
  assert.ok(!await under("a, public", `SELECT id, n FROM orders WHERE id IN ($1, '${await uuidOf(0)}')`, [order]), "nor by a list");
  assert.ok(await under("public, a", `SELECT id, n FROM orders WHERE id IN ($1, '${await uuidOf(0)}')`, [order]), "public.orders by a list");
  assert.ok(await under("public, a", "SELECT count(*) FROM orders WHERE id = $1", [order]), "public.orders has one");
  // a view of that name in an earlier schema
  assert.ok(!await under("v, b", `SELECT id, n FROM items WHERE id = ${item(10)}`), "v.items is a view");
  // qualified: the relation named, wherever the search path points
  assert.ok(await under("public", `SELECT id, n FROM b.items WHERE id = ${item(10)}`), "b.items, qualified");
  assert.ok(!await under("b", `SELECT id, n FROM public.items WHERE id = ${item(10)}`), "public.items, qualified");
  assert.ok(!await under("public", "SELECT count(*) FROM a.orders WHERE id = $1", [order]), "a.orders, qualified");
  assert.ok(!await under("public", `SELECT id, n FROM v.items WHERE id = ${item(10)}`), "v.items, qualified");
  // both of one name in the statement: the bare one is the search path's, and each is routed as it resolves
  assert.ok(await same(`SELECT n FROM b.items WHERE id = ${item(10)} UNION ALL SELECT n FROM public.items WHERE id = ${item(10)} ORDER BY 1`));
});

test("an empty table's side table is not due again at every check; one that covers none of its rows is", async () => {
  const l = await lookup();
  const w = store.writer;
  await w.run("CREATE TABLE public.empty_one (id UUID NOT NULL)");
  try {
    await build("public.empty_one", "id");
    assert.equal((await l.lookupTail(w, "public.empty_one", target("public.empty_one"), 0, 0))?.due, false, "empty: nothing to cover");
    await write("public.empty_one", ["INSERT INTO public.empty_one VALUES (md5('1')::UUID)"], "");
    assert.equal((await l.lookupTail(w, "public.empty_one", target("public.empty_one"), 1, 0.01))?.due, true, "a row it does not cover");
  } finally {
    await l.dropLookup(w, "public.empty_one");
    built.delete("public.empty_one");
    await w.run("DROP TABLE public.empty_one");
  }
});

// ------------------------------------------------------------------------- a write by key through the side table

/** the synced `public.w`: a uuid key, as `md5(i)` writes it in the engine */
const W_ROWS = 400_000;
const wKey = (i: number): string => { const h = createHash("md5").update(String(i)).digest("hex"); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`; };
const W_COLUMNS = [{ name: "id", type: "uuid", notNull: true, comment: null }, { name: "n", type: "integer", notNull: false, comment: null }, { name: "note", type: "text", notNull: false, comment: null }];
const W_TABLE: AddedTable = { source: "public.w", schema: "public", table: "w", key: ["id"], columns: W_COLUMNS, foreignKeys: [], bytes: 0, rows: W_ROWS, sync: { mode: "replication" } };
const W_TARGET = `"public"."w"`;
// a source nothing listens on: nothing here reads it
const nowhere = { url: "postgresql://x@127.0.0.1:1/x", remote: false, host: "127.0.0.1", port: 1, database: "x", user: "x", password: "", sslmode: "disable" } as unknown as Source;
type Row = [string, number, string];

test("a write by key of at most 50 keys finds its rows through the side table and one of 51 joins, under the stream and the poll, through inserts, updates, key changes, deletes, a rebuild and row ids given again", { timeout: 600_000 }, async () => {
  const l = await lookup();
  const ws = await DuckStore.open(path.join(dir, "writes.db"), () => undefined, { memoryLimit: "512MB" });
  const slot = { slot: "mason_w", publication: "mason_w", owned: true };
  const make = (): Sync => new Sync(ws, nowhere, "x", () => undefined, 3_600_000, "replication", slot, { compact: { firstCheckMs: 3_600_000 } });
  const w = ws.writer;
  const raw = { run: w.run.bind(w), runAndReadAll: w.runAndReadAll.bind(w) };
  let sync: Sync | null = null;
  try {
    const first = make();
    await first.open();
    await first.stop();
    // THE SYNCED TABLE, and the rows it must hold after every write: `public.expected`, written by plain SQL
    await raw.run("CREATE TABLE public.w (id UUID NOT NULL, n INTEGER, note VARCHAR)");
    await raw.run(`INSERT INTO public.w SELECT md5(i::VARCHAR)::UUID, i, 'row ' || i FROM range(${W_ROWS}) r(i)`);
    await raw.run("CREATE TABLE public.expected AS SELECT * FROM public.w");
    await raw.run(`INSERT INTO ${MASON_SCHEMA}.copy_state VALUES ('public.w', 'copied', ${W_ROWS}, 0, 1, now() - INTERVAL 2 HOUR, NULL, '${JSON.stringify(W_COLUMNS)}')`);
    await raw.run(`INSERT INTO ${MASON_SCHEMA}.poll_state (source, snapshot, polled_at, sync) VALUES ('public.w', '100:100:', now() - INTERVAL 1 HOUR, 'replication')`);
    await raw.run(`INSERT INTO ${MASON_SCHEMA}.stream_state VALUES ('mason_w', '0/10', now() - INTERVAL 30 MINUTE)`);
    await raw.run("CHECKPOINT");
    /** its side table built as the sync builds it; `during` runs between the fill's commit and the swap */
    const buildW = async (during: () => Promise<void> = async () => undefined): Promise<void> => {
      const c = await ws.instance.connect();
      let open = false;
      try {
        open = true;
        await begin(l, raw, c, "public.w", W_TARGET, "id");
        const entries = await l.fillBuilt(c, "public.w", W_TARGET, "id", async (sql) => { await c.run(sql); });
        open = false;
        await during();
        assert.notEqual(await l.swapBuilt(raw, "public.w", { column: "id", seconds: 0, entries, spread: null }), null);
      } catch (e) { await l.abandonBuild(c, "public.w", open); throw e; }
      finally { c.closeSync(); }
    };
    await l.openLookups(w);
    await buildW();
    // the sync, opened over the ledger: the table has a side table, so each write lowers what it covers
    sync = make();
    await sync.open();
    await sync.stop();
    await sync.setTables([W_TABLE]);
    const s = sync as unknown as { applyChanges: (b: Map<string, TableChanges>, from: "held") => Promise<void> };

    // EVERY STATEMENT THE WRITES SEND: whether a batch found its rows through the side table, or joined
    const sent: string[] = [];
    (w as { run: unknown }).run = async (sql: string, values?: never) => { sent.push(sql); return raw.run(sql, values); };
    (w as { runAndReadAll: unknown }).runAndReadAll = async (sql: string, values?: never) => { sent.push(sql); return raw.runAndReadAll(sql, values); };
    const one = async (sql: string): Promise<bigint> => (await raw.runAndReadAll(sql)).getRowsJS()[0]![0] as bigint;
    const covered = (): Promise<bigint> => one(`SELECT covered FROM ${l.lookupLedger()} WHERE source = 'public.w'`);
    const route = (keys: number, routed: boolean, what: string): void => {
      const side = sent.some((x) => x.includes(`"key_lookup:public.w"`) && x.includes(" UNION ALL "));
      const join = sent.some((x) => /^DELETE FROM "public"\."w" AS t USING /.test(x));
      assert.deepEqual({ side, join }, { side: routed, join: !routed }, `${what}: ${keys} key(s) ${routed ? "through the side table" : "by the join"}\n${sent.filter((x) => /DELETE|key_lookup/.test(x)).join("\n")}`);
    };
    const same = async (what: string): Promise<void> => {
      const r = (await raw.runAndReadAll(`SELECT (SELECT count(*) FROM public.w), (SELECT count(*) FROM public.expected), (SELECT count(*) FROM (SELECT * FROM public.w EXCEPT ALL SELECT * FROM public.expected)), ` +
        `(SELECT count(*) FROM (SELECT * FROM public.expected EXCEPT ALL SELECT * FROM public.w)), (SELECT count(DISTINCT id) FROM public.w)`)).getRowsJS()[0]!.map(Number);
      assert.deepEqual(r.slice(1), [r[0], 0, 0, r[0]], `${what}: [synced, expected, only synced, only expected, distinct keys] = ${r}`);
    };
    const values = (rows: readonly Row[]): string => rows.map(([k, n, note]) => `('${k}'::UUID, ${n}, '${note}')`).join(", ");
    const expect = async (gone: readonly string[], rows: readonly Row[]): Promise<number> => {
      const keys = [...gone, ...rows.map((r) => r[0])].map((k) => `'${k}'::UUID`).join(", ");
      const held = Number(await one(`SELECT count(*) FROM public.expected WHERE id IN (${keys})`));
      await raw.run(`DELETE FROM public.expected WHERE id IN (${keys})`);
      if (rows.length) await raw.run(`INSERT INTO public.expected VALUES ${values(rows)}`);
      return held;
    };
    /** a batch of the stream, applied by its own write (`applyChanges`): the keys deleted and the rows written */
    const stream = async (gone: readonly string[], rows: readonly Row[], routed: boolean, what: string): Promise<void> => {
      const keys: TableChanges["keys"] = new Map();
      for (const k of gone) keys.set(JSON.stringify([k]), { key: [k], change: { kind: "delete" } });
      for (const [k, n, note] of rows) keys.set(JSON.stringify([k]), { key: [k], change: { kind: "row", values: [k, String(n), note] } });
      const before = { rows: sync!.state()[0]!.rows!, count: Number(await one("SELECT count(*) FROM public.w")) };
      sent.length = 0;
      await s.applyChanges(new Map([["public.w", { stay: null, truncated: false, keys, counts: noCounts() }]]), "held");
      route(keys.size, routed, `the stream: ${what}`);
      await expect(gone, rows);
      await same(`the stream: ${what}`);
      // its count of the rows is the delete's own: what it says it removed, it removed
      assert.equal(sync!.state()[0]!.rows! - before.rows, Number(await one("SELECT count(*) FROM public.w")) - before.count, `the stream: ${what}: the rows it counted`);
    };
    /** a poll's changed rows, staged as the poll stages them and written by its own write (`writeStaged`) */
    const poll = async (rows: readonly Row[], routed: boolean, what: string): Promise<void> => {
      await raw.run("CREATE OR REPLACE TEMP TABLE _mason_polled_w (c0 UUID, c1 INTEGER, c2 VARCHAR)");
      await raw.run(`INSERT INTO _mason_polled_w VALUES ${values(rows)}`);
      sent.length = 0;
      await raw.run("BEGIN TRANSACTION");
      let updated: number;
      try {
        updated = await writeStaged(w, W_TABLE, W_TARGET, "temp.main._mason_polled_w", "", null, [], [], rows.length);
        await raw.run("COMMIT");
      } catch (e) { await raw.run("ROLLBACK"); throw e; }
      await raw.run("DROP TABLE _mason_polled_w");
      route(rows.length, routed, `the poll: ${what}`);
      assert.equal(updated, await expect([], rows), `the poll: ${what}: the rows it counted as updated`);
      await same(`the poll: ${what}`);
    };
    const row = (i: number, round: number): Row => [wKey(i), i * 10 + round, `round ${round} of ${i}`];
    const range = (from: number, n: number): number[] => Array.from({ length: n }, (_, j) => from + j);
    /** THE TABLE'S END DELETED, every row at or past row id `from` (the sync's deletes need no lowering), and a
     *  checkpoint that drops those row groups: the next row written takes a row id the side table covered */
    const deleteEnd = async (from: number): Promise<void> => {
      await raw.run(`DELETE FROM public.expected WHERE id IN (SELECT id FROM public.w WHERE rowid >= ${from})`);
      await raw.run(`DELETE FROM public.w WHERE rowid >= ${from}`);
      await raw.run("CHECKPOINT");
    };
    const rowidOf = (i: number): Promise<bigint> => one(`SELECT rowid FROM public.w WHERE id = '${wKey(i)}'`);

    // UPDATES of rows the side table covers: 1 key, 10, and 50 (and the rows of the first two, now in the tail)
    await stream([], [row(3, 1)], true, "an update of 1 key");
    await poll(range(10, 10).map((i) => row(i, 2)), true, "an update of 10 keys");
    // INSERTS, UPDATES (of covered rows and of the tail), DELETES and KEY CHANGES in one batch of 50 keys
    await stream([...range(200, 10), ...range(300, 5)].map(wKey),
      [...range(100, 15), 3, 10, 11, 12, 13, ...range(W_ROWS + 300, 5), ...range(W_ROWS + 1, 10)].map((i) => row(i, 3)), true, "50 keys: updates, deletes, key changes and new keys");
    // 51 KEYS: the join, as before
    await stream([], range(1000, 51).map((i) => row(i, 4)), false, "an update of 51 keys");
    await poll(range(1100, 51).map((i) => row(i, 5)), false, "an update of 51 keys");
    // 50 again, half in the tail the joins wrote
    await poll([...range(1000, 25), ...range(5000, 20), ...range(W_ROWS + 50, 5)].map((i) => row(i, 6)), true, "50 keys: the tail, covered rows and new keys");
    await stream(range(1100, 20).map(wKey), range(6000, 30).map((i) => row(i, 7)), true, "50 keys: deletes in the tail and updates");

    // THE SIDE TABLE BUILT AGAIN, a batch written between its fill and its swap
    await buildW(async () => {
      await stream([wKey(2005)], [...range(2000, 5), 1000, 1001, W_ROWS + 50].map((i) => row(i, 8)), true, "during a rebuild");
    });
    await stream([], [...range(2000, 5), 1000, W_ROWS + 50, W_ROWS + 1].map((i) => row(i, 9)), true, "after a rebuild, rows written during it");
    await poll([...range(2001, 3), 1001, 6000].map((i) => row(i, 10)), true, "after a rebuild");

    // ROW IDS GIVEN AGAIN, under the stream: the table's end deleted and dropped, then new rows take its row ids, below
    // what the side table covered; then a batch replaces them. A write that adds rows without lowering what the side
    // table covers first would leave each of them beside its new row
    let was = await covered();
    await deleteEnd(245_760);
    await stream([], range(W_ROWS + 1000, 5).map((i) => row(i, 11)), true, "new rows given row ids again");
    assert.ok(await rowidOf(W_ROWS + 1000) < was, `a new row took a row id the side table covered (${await rowidOf(W_ROWS + 1000)}, it covered ${was})`);
    await stream([wKey(W_ROWS + 1004)], range(W_ROWS + 1000, 4).map((i) => row(i, 12)), true, "rows given row ids again, replaced");
    await poll(range(W_ROWS + 1000, 3).map((i) => row(i, 13)), true, "rows given row ids again, replaced");
    // and under the poll
    await buildW();
    was = await covered();
    await deleteEnd(122_880);
    await poll(range(W_ROWS + 2000, 5).map((i) => row(i, 14)), true, "new rows given row ids again");
    assert.ok(await rowidOf(W_ROWS + 2000) < was, `a new row took a row id the side table covered (${await rowidOf(W_ROWS + 2000)}, it covered ${was})`);
    await poll(range(W_ROWS + 2000, 5).map((i) => row(i, 15)), true, "rows given row ids again, replaced");
    await stream([wKey(W_ROWS + 2004)], range(W_ROWS + 2000, 4).map((i) => row(i, 16)), true, "rows given row ids again, replaced");

    // A SIDE TABLE THAT COVERS NOTHING (the table replaced whole since its build): the join, as before
    await l.coverNothing(raw, "public.w");
    await stream([wKey(7)], [row(8, 17)], false, "a side table covering nothing");
    await poll([row(9, 18), row(W_ROWS + 3000, 18)], false, "a side table covering nothing");
  } finally {
    await sync?.stop();
    await ws.close();
  }
});

/** a column of a table synced by hand: its Postgres type (the sync's) and the engine's */
interface Col { name: string; type: string; duck: string }
/**
 * A TABLE SYNCED BY HAND, with a side table, opened under a real `Sync`, for the writes by key of issue 1157's review.
 * `public.expected` holds the rows it must hold, written by plain SQL. A row is its columns' texts as the source sends
 * them. Each write answers which way it found the rows it replaces: through the side table, or by the join.
 */
async function keyedTable(file: string, table: string, cols: readonly Col[], fill: string, key: string,
  opts: { builtOver?: string; beforeOpen?: (raw: { run: (sql: string) => Promise<unknown>; runAndReadAll: DuckStore["writer"]["runAndReadAll"] }) => Promise<void> } = {}) {
  const l = await lookup();
  const ws = await DuckStore.open(path.join(dir, file), () => undefined, { memoryLimit: "512MB" });
  const slot = { slot: `mason_${table}`, publication: `mason_${table}`, owned: true };
  const make = (): Sync => new Sync(ws, nowhere, "x", () => undefined, 3_600_000, "replication", slot, { compact: { firstCheckMs: 3_600_000 } });
  const w = ws.writer;
  const raw = { run: w.run.bind(w), runAndReadAll: w.runAndReadAll.bind(w) };
  const one = async (sql: string): Promise<unknown> => (await raw.runAndReadAll(sql)).getRowsJS()[0]![0];
  const source = `public.${table}`, target = `"public"."${table}"`;
  const columns = cols.map((c) => ({ name: c.name, type: c.type, notNull: true, comment: null }));
  const first = make();
  await first.open();
  await first.stop();
  await raw.run(`CREATE TABLE ${target} (${cols.map((c) => `${c.name} ${c.duck} NOT NULL`).join(", ")})`);
  await raw.run(`INSERT INTO ${target} ${fill}`);
  await raw.run(`CREATE TABLE public.expected AS SELECT * FROM ${target}`);
  const rows = Number(await one(`SELECT count(*) FROM ${target}`));
  const def = (k: string): AddedTable => ({ source, schema: "public", table, key: [k], columns, foreignKeys: [], bytes: 0, rows, sync: { mode: "replication" } });
  await raw.run(`INSERT INTO ${MASON_SCHEMA}.copy_state VALUES ('${source}', 'copied', ${rows}, 0, 1, now() - INTERVAL 2 HOUR, NULL, '${JSON.stringify(columns)}')`);
  await raw.run(`INSERT INTO ${MASON_SCHEMA}.poll_state (source, snapshot, polled_at, sync) VALUES ('${source}', '100:100:', now() - INTERVAL 1 HOUR, 'replication')`);
  await raw.run(`INSERT INTO ${MASON_SCHEMA}.stream_state VALUES ('${slot.slot}', '0/10', now() - INTERVAL 30 MINUTE)`);
  await raw.run("CHECKPOINT");
  await l.openLookups(w);
  /** its side table over `column`, built as the sync builds it; `during` runs between the fill's commit and the swap */
  const build = async (column: string, during: () => Promise<void> = async () => undefined): Promise<void> => {
    const c = await ws.instance.connect();
    let open = false;
    try {
      open = true;
      await begin(l, raw, c, source, target, column);
      const entries = await l.fillBuilt(c, source, target, column, async (sql) => { await c.run(sql); });
      open = false;
      await during();
      assert.notEqual(await l.swapBuilt(raw, source, { column, seconds: 0, entries, spread: null }), null);
    } catch (e) { await l.abandonBuild(c, source, open); throw e; }
    finally { c.closeSync(); }
  };
  await build(opts.builtOver ?? key);
  await opts.beforeOpen?.(raw);
  const sync = make();
  await sync.open();
  await sync.stop();
  let current = def(key);
  await sync.setTables([current]);
  const s = sync as unknown as { applyChanges: (b: Map<string, TableChanges>, from: "held") => Promise<void> };
  const sent: string[] = [];
  (w as { run: unknown }).run = async (sql: string, values?: never) => { sent.push(sql); return raw.run(sql, values); };
  (w as { runAndReadAll: unknown }).runAndReadAll = async (sql: string, values?: never) => { sent.push(sql); return raw.runAndReadAll(sql, values); };
  const how = (): { side: boolean; join: boolean } => ({ side: sent.some((x) => x.includes(`"key_lookup:${source}"`) && x.includes(" UNION ALL ")),
    join: sent.some((x) => x.startsWith(`DELETE FROM ${target} AS t USING `)) });
  const at = (k: string): number => cols.findIndex((c) => c.name === k);
  const cast = (text: string, i: number): string => `CAST('${text}' AS ${cols[i]!.duck})`;
  const same = async (what: string): Promise<void> => {
    const r = (await raw.runAndReadAll(`SELECT (SELECT count(*) FROM ${target}), (SELECT count(*) FROM public.expected), (SELECT count(*) FROM (SELECT * FROM ${target} EXCEPT ALL SELECT * FROM public.expected)), ` +
      `(SELECT count(*) FROM (SELECT * FROM public.expected EXCEPT ALL SELECT * FROM ${target})), (SELECT count(DISTINCT ${current.key[0]}) FROM ${target})`)).getRowsJS()[0]!.map(Number);
    assert.deepEqual(r.slice(1), [r[0], 0, 0, r[0]], `${what}: [synced, expected, only synced, only expected, distinct keys] = ${r}`);
  };
  /** the rows expected after a write of `rows` by the table's key now; answers how many of their keys it held */
  const expect = async (rows: ReadonlyArray<readonly string[]>): Promise<number> => {
    const k = at(current.key[0]!);
    const keys = rows.map((r) => cast(r[k]!, k)).join(", ");
    const held = Number(await one(`SELECT count(*) FROM public.expected WHERE ${current.key[0]} IN (${keys})`));
    await raw.run(`DELETE FROM public.expected WHERE ${current.key[0]} IN (${keys})`);
    await raw.run(`INSERT INTO public.expected VALUES ${rows.map((r) => `(${r.map(cast).join(", ")})`).join(", ")}`);
    return held;
  };
  return {
    l, raw, one, def, rows,
    build,
    /** the table's key now, as a sources file's `key:` or the database's primary key moved to another column says it */
    setKey: async (k: string): Promise<void> => { current = def(k); await sync.setTables([current]); },
    /** a batch of the stream writing `rows`, applied by its own write (`applyChanges`) */
    stream: async (rows: ReadonlyArray<readonly string[]>, what: string): Promise<{ side: boolean; join: boolean }> => {
      const keys: TableChanges["keys"] = new Map();
      const k = at(current.key[0]!);
      for (const r of rows) keys.set(JSON.stringify([r[k]]), { key: [r[k]!], change: { kind: "row", values: [...r] } });
      sent.length = 0;
      await s.applyChanges(new Map([[source, { stay: null, truncated: false, keys, counts: noCounts() }]]), "held");
      const route = how();
      await expect(rows);
      await same(`the stream: ${what}`);
      return route;
    },
    /** a poll's changed rows, staged as the poll stages them and written by its own write (`writeStaged`) */
    poll: async (rows: ReadonlyArray<readonly string[]>, what: string): Promise<{ side: boolean; join: boolean }> => {
      await raw.run(`CREATE OR REPLACE TEMP TABLE _mason_polled_k (${cols.map((c, i) => `c${i} ${c.duck}`).join(", ")})`);
      await raw.run(`INSERT INTO _mason_polled_k VALUES ${rows.map((r) => `(${r.map(cast).join(", ")})`).join(", ")}`);
      sent.length = 0;
      await raw.run("BEGIN TRANSACTION");
      let updated: number;
      try {
        updated = await writeStaged(w, current, target, "temp.main._mason_polled_k", "", null, [], [], rows.length);
        await raw.run("COMMIT");
      } catch (e) { await raw.run("ROLLBACK"); throw e; }
      await raw.run("DROP TABLE _mason_polled_k");
      const route = how();
      assert.equal(updated, await expect(rows), `the poll: ${what}: the rows it counted as updated`);
      await same(`the poll: ${what}`);
      return route;
    },
    /** the column the sync says the side table holds, which the listener routes a lookup by (`CopyState.lookup`) */
    routed: (): string | null => sync.state().find((x) => x.source === source)?.lookup?.column ?? null,
    /** whether the sync finds the side table due a build (`lookupDue`, as its check every 10 minutes asks) */
    due: async (): Promise<boolean> => {
      const c = await ws.instance.connect();
      try { return await (sync as unknown as { lookupDue: (c: unknown, t: AddedTable, rows: number) => Promise<boolean> }).lookupDue(c, current, rows); }
      finally { c.closeSync(); }
    },
    close: async (): Promise<void> => { await sync.stop(); await ws.close(); },
  };
}

test("a write by key through the side table compares only keys the engine reads back as they are stored: a timestamptz key, in a zone whose old offset has seconds", { timeout: 300_000 }, async () => {
  // keys scattered over seconds of January 1900, when Dublin was 25 minutes 21 seconds behind UTC (an offset the
  // engine's text writes in whole minutes), and over seconds of March 2024, in whole hours
  const at = (base: number, i: number): string => new Date(base + ((i * 7919) % 300_000) * 1000).toISOString().replace("T", " ").replace(".000Z", "+00");
  const old = Date.UTC(1900, 0, 1), recent = Date.UTC(2024, 2, 1);
  const t = await keyedTable("zone.db", "z", [{ name: "id", type: "timestamp with time zone", duck: "TIMESTAMPTZ" }, { name: "n", type: "integer", duck: "INTEGER" }],
    `SELECT TIMESTAMPTZ '1900-01-01 00:00:00+00' + to_seconds(((i * 7919) % 300000)::BIGINT), i FROM range(300000) r(i) UNION ALL ` +
    `SELECT TIMESTAMPTZ '2024-03-01 00:00:00+00' + to_seconds(((i * 7919) % 300000)::BIGINT), 1000000 + i FROM range(1000) r(i)`, "id");
  try {
    await t.raw.run("SET TimeZone = 'Europe/Dublin'");
    assert.equal(await t.one("SELECT current_setting('TimeZone')"), "Europe/Dublin");
    // the rows of n = 5, 6 and 7 updated (n = -n): each replaces its own row, and no other
    await t.stream([5, 6, 7].map((i) => [at(old, i), String(-i)]), "keys of 1900 in Dublin");
    await t.poll([8, 9, 10].map((i) => [at(old, i), String(-i)]), "keys of 1900 in Dublin");
    // keys whose offset is whole: still found through the side table
    assert.deepEqual(await t.stream([5, 6, 7].map((i) => [at(recent, i), String(-1000000 - i)]), "keys of 2024 in Dublin"), { side: true, join: false });
    assert.deepEqual(await t.poll([8, 9, 10].map((i) => [at(recent, i), String(-1000000 - i)]), "keys of 2024 in Dublin"), { side: true, join: false });
  } finally { await t.close(); }
});

test("a side table over a column that is no longer the table's key is searched by no write, and is built again over the key", { timeout: 300_000 }, async () => {
  const t = await keyedTable("moved.db", "m", [{ name: "id", type: "uuid", duck: "UUID" }, { name: "cu", type: "uuid", duck: "UUID" }, { name: "ci", type: "integer", duck: "INTEGER" },
    { name: "n", type: "integer", duck: "INTEGER" }], "SELECT md5(i::VARCHAR)::UUID, md5('c' || i::VARCHAR)::UUID, 1000000 + i, i FROM range(300000) r(i)", "id");
  const cu = async (i: number): Promise<string> => String(await t.one(`SELECT md5('c' || ${i}::VARCHAR)::UUID::VARCHAR`));
  const row = async (i: number, n: number): Promise<string[]> => [String(await t.one(`SELECT md5(${i}::VARCHAR)::UUID::VARCHAR`)), await cu(i), String(1000000 + i), String(n)];
  try {
    // THE KEY MOVED to an integer column (the side table is over `id`): the rows of n = 5, 6 and 7 updated by it
    await t.setKey("ci");
    assert.deepEqual(await t.stream(await Promise.all([5, 6, 7].map((i) => row(i, -i))), "the key moved to ci"), { side: false, join: true });
    assert.deepEqual(await t.poll(await Promise.all([8, 9, 10].map((i) => row(i, -i))), "the key moved to ci"), { side: false, join: true });
    // and to another uuid column, whose values cast to the side table's type and match none of its keys
    await t.setKey("cu");
    assert.deepEqual(await t.stream(await Promise.all([11, 12, 13].map((i) => row(i, -i))), "the key moved to cu"), { side: false, join: true });
    assert.deepEqual(await t.poll(await Promise.all([14, 15, 16].map((i) => row(i, -i))), "the key moved to cu"), { side: false, join: true });
    // the side table is due a build over the key, at once, not once its tail passes its share
    assert.equal(await t.due(), true, "a side table over another column than the key is due a build");
    // BUILT AGAIN over the key, a batch written between its fill and its swap: until the swap, the side table in place
    // is over `id`, whatever column the build began over
    await t.build("cu", async () => {
      assert.deepEqual(await t.stream(await Promise.all([17, 18, 19].map((i) => row(i, -i))), "during the build over cu"), { side: false, join: true });
    });
    assert.equal(await t.one(`SELECT built_column FROM ${t.l.lookupLedger()} WHERE source = 'public.m'`), "cu");
    assert.deepEqual(await t.stream(await Promise.all([20, 21, 22].map((i) => row(i, -i))), "after the build over cu"), { side: true, join: false });
    assert.deepEqual(await t.poll(await Promise.all([17, 23, 24].map((i) => row(i, -i))), "after the build over cu"), { side: true, join: false });
  } finally { await t.close(); }
});

test("a side table whose ledger an earlier Mason wrote is trusted by no write and no lookup until it is built again: its key_column named a build begun over another column, never swapped", { timeout: 300_000 }, async () => {
  // AS AN EARLIER MASON LEFT IT: the side table built over `id`, then the key moved to `cu` and a build over `cu` began
  // and ended before its swap (a stop, a crash, a failure). That Mason wrote `key_column = 'cu'` as the build began, and
  // nothing undid it, so its ledger names `cu` while the side table holds `id`'s values
  const t = await keyedTable("earlier.db", "e", [{ name: "id", type: "uuid", duck: "UUID" }, { name: "cu", type: "uuid", duck: "UUID" }, { name: "ci", type: "integer", duck: "INTEGER" },
    { name: "n", type: "integer", duck: "INTEGER" }], "SELECT md5(i::VARCHAR)::UUID, md5('c' || i::VARCHAR)::UUID, 1000000 + i, i FROM range(300000) r(i)", "cu", {
    builtOver: "id",
    beforeOpen: async (raw) => {
      const ledger = `${MASON_SCHEMA}.key_lookups`;
      const [covered, entries] = (await raw.runAndReadAll(`SELECT covered, entries FROM ${ledger} WHERE source = 'public.e'`)).getRowsJS()[0]!;
      await raw.run(`DROP TABLE ${ledger}`);
      await raw.run(`CREATE TABLE ${ledger} (source VARCHAR PRIMARY KEY, key_column VARCHAR, covered BIGINT, floor BIGINT, built_at TIMESTAMPTZ, build_seconds DOUBLE, entries BIGINT, spread DOUBLE, row_groups BIGINT)`);
      await raw.run(`INSERT INTO ${ledger} VALUES ('public.e', 'cu', ${covered}, NULL, now() - INTERVAL 1 HOUR, 1, ${entries}, NULL, NULL)`);
      await raw.run("CHECKPOINT");
    },
  });
  const row = async (i: number, n: number): Promise<string[]> => [String(await t.one(`SELECT md5(${i}::VARCHAR)::UUID::VARCHAR`)), String(await t.one(`SELECT md5('c' || ${i}::VARCHAR)::UUID::VARCHAR`)),
    String(1000000 + i), String(n)];
  try {
    // the rows of n = 5 to 34 updated by `cu`, under the stream and the poll: each replaces its own row, by the join
    assert.deepEqual(await t.stream(await Promise.all(Array.from({ length: 15 }, (_, j) => row(5 + j, -5 - j))), "updates by cu over an earlier Mason's ledger"), { side: false, join: true });
    assert.deepEqual(await t.poll(await Promise.all(Array.from({ length: 15 }, (_, j) => row(20 + j, -20 - j))), "updates by cu over an earlier Mason's ledger"), { side: false, join: true });
    // no lookup is routed through it: by `cu`, the listener would find no row
    assert.equal(t.routed(), null, "the side table an earlier Mason recorded names no column");
    // it is due a build at once, and once built over the key it is searched again
    assert.equal(await t.due(), true, "a side table that names no column is due a build");
    await t.build("cu");
    assert.equal(await t.one(`SELECT built_column FROM ${t.l.lookupLedger()} WHERE source = 'public.e'`), "cu");
    assert.deepEqual(await t.poll(await Promise.all([40, 41, 42].map((i) => row(i, -i))), "after the build over cu"), { side: true, join: false });
  } finally { await t.close(); }
});
