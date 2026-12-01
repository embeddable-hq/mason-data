/**
 * THE READ OF A TABLE'S WRITERS TAKES NO LOCK ON IT OR ON ITS PARTITIONS (issue 1212; src/duck/publication.ts
 * `writersSql`), against a real Postgres. A catch-up of a replicated table reads which transactions hold a write lock on
 * it before it polls. The review of PR 1215 found that `pg_partition_tree` takes `AccessShareLock` on every partition,
 * so a `TRUNCATE` held open on one blocked the read, and the pass behind it. Here the read runs under a short
 * `lock_timeout` while a `TRUNCATE` of a nested partition and an `INSERT` into a plain table are held open: it answers
 * at once, and names both transactions, each under its own table.
 *
 * What it needs: IT_POSTGRES_URL and psql on PATH. It writes only inside a database it creates, `it_writers_<random>`,
 * and drops it at the end.
 */
import { test, after } from "node:test";
import * as assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { writersOf, writersSql } from "../../src/duck/publication.ts";

const adminUrl = process.env.IT_POSTGRES_URL;
const skip = !adminUrl ? "IT_POSTGRES_URL is not set" : false;

function psql(url: string, sql: string): string {
  const r = spawnSync("psql", ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", url, "-c", sql], { encoding: "utf8", timeout: 30_000 });
  if (r.status !== 0) throw new Error(`psql: ${r.stderr.trim()}\n  in: ${sql}`);
  return r.stdout.trim();
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** a transaction held open on a psql of its own, until `end` */
function held(url: string, sql: string): { p: ChildProcessWithoutNullStreams; end: () => void } {
  const p = spawn("psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1", url], { stdio: "pipe" });
  p.stdin.write(`BEGIN; ${sql};\n`);
  return { p, end: () => { p.stdin.write("COMMIT;\n"); p.stdin.end(); } };
}

test("the read of a table's writers answers at once with a TRUNCATE held open on a nested partition, naming it, and takes no lock on a table", { skip, timeout: 120_000 }, async () => {
  const tag = `it_writers_${process.pid}_${Math.floor(Math.random() * 1e6)}`;
  const url = (() => { const u = new URL(adminUrl!); u.pathname = `/${tag}`; return u.toString(); })();
  psql(adminUrl!, `CREATE DATABASE ${tag}`);
  after(() => { psql(adminUrl!, `DROP DATABASE IF EXISTS ${tag} WITH (FORCE)`); });
  psql(url, "CREATE TABLE plain (id int PRIMARY KEY); CREATE TABLE parted (id int PRIMARY KEY) PARTITION BY RANGE (id); " +
    "CREATE TABLE parted_a PARTITION OF parted FOR VALUES FROM (0) TO (1000) PARTITION BY RANGE (id); " +
    "CREATE TABLE parted_a1 PARTITION OF parted_a FOR VALUES FROM (0) TO (500); CREATE TABLE parted_a2 PARTITION OF parted_a FOR VALUES FROM (500) TO (1000)");
  const truncate = held(url, "TRUNCATE parted_a2");
  const insert = held(url, "INSERT INTO plain VALUES (1)");
  try {
    // both held: an AccessExclusiveLock on parted_a2, a RowExclusiveLock on plain
    for (const end = Date.now() + 20_000; psql(url, "SELECT count(*) FROM pg_locks WHERE relation IN ('parted_a2'::regclass, 'plain'::regclass) AND granted AND mode IN ('AccessExclusiveLock', 'RowExclusiveLock')") !== "2"; await sleep(100)) {
      if (Date.now() > end) throw new Error("the two transactions never held their locks");
    }
    const xidOf = (rel: string): string => psql(url, `SELECT DISTINCT x.transactionid FROM pg_locks r JOIN pg_locks x ON x.virtualtransaction = r.virtualtransaction AND x.locktype = 'transactionid' WHERE r.relation = '${rel}'::regclass AND r.granted`);
    const read = (name: string): string[] => {
      const started = Date.now();
      // a lock the read waited on fails it here, in 0.5 s, rather than waiting for the TRUNCATE to end
      const text = psql(url, `SET lock_timeout = '500ms'; ${writersSql(name)}`);
      assert.ok(Date.now() - started < 10_000, `${name}: answered at once`);
      return writersOf(text, 0).xids;
    };
    assert.deepEqual(read('"public"."parted"'), [xidOf("parted_a2")], "the partitioned table's writers: the TRUNCATE of its nested partition");
    assert.deepEqual(read('"public"."plain"'), [xidOf("plain")], "the plain table's writer");
    assert.deepEqual(read('"public"."missing"'), [], "a name that is no table: none");
  } finally {
    truncate.end();
    insert.end();
  }
});
