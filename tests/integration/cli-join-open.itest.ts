/**
 * A TABLE THAT JOINS THE PUBLICATION WHILE A TRANSACTION THAT WROTE IT IS OPEN LOSES NONE OF ITS CHANGES (issue
 * 1212), end to end against a real Postgres, under `sync: replication`. Postgres publishes no change a transaction wrote
 * before the table joined the publication, even when the transaction commits after. The catch-up poll ran while that
 * transaction was open, so it could not see the change either. The row was lost for good, while `mason status` said the
 * table was synced and streamed.
 *
 * Now a table's catch-up covers it only once every transaction that held a write lock on it just after it joined has
 * ended, checked again on a schedule. Until then the table is never said to be current.
 *
 * Each case is a subtest of one project, run one after the other. A transaction is held open across the join by a psql
 * of its own, fed its statements one at a time: it inserts a row, the table joins, its first sync and its catch-up run,
 * then it inserts another row, updates one and commits.
 * - `o1`: added with `mason add o1 --sync replication` (its first sync, caught up before it is served).
 * - `p1`: added with `sync: off`, then switched with `mason add p1 --sync replication` (its catch-up alone).
 * - `d1`: replicated already, dropped and made again under its name (issue 1208's path), then written to.
 * - `n1`: with a named publication that does not carry it (its gap, said), added to it by its owner.
 * - `n2`: added to a named publication by its owner, and only then its entry by `mason add` (the review of PR 1215: no
 *   step of the run saw it join).
 * While the transaction is open, each says why it waits, on its line and in the stream's part, as a person and in --json.
 *
 * What it needs: IT_POSTGRES_URL (`wal_level = logical`), psql on PATH, and DuckDB's postgres extension. Each test
 * writes only inside a database it creates, `it_join_<own|named>_<random>`, drops it at the end, and runs `mason destroy` on its
 * project, so no replication slot is left behind.
 */
import { test, after } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";

const MAIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "cli", "main.ts");
const adminUrl = process.env.IT_POSTGRES_URL;
const logical = adminUrl ? psql(adminUrl, "SHOW wal_level") === "logical" : false;
const skip = !adminUrl ? "IT_POSTGRES_URL is not set" : !logical ? "IT_POSTGRES_URL's server has no wal_level = logical" : false;

function psql(url: string, sql: string): string {
  const r = spawnSync("psql", ["-X", "-q", "-A", "-t", "-F", "\t", "-v", "ON_ERROR_STOP=1", url, "-c", sql], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`psql: ${r.stderr.trim()}\n  in: ${sql}`);
  return r.stdout.trim();
}
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
    s.on("error", reject);
  });
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * A TRANSACTION HELD OPEN, fed one statement at a time on a psql of its own. `run` sends a statement and waits until the
 * database has run it: it echoes a marker after each, read back from psql's output.
 */
class OpenTransaction {
  private readonly p: ChildProcessWithoutNullStreams;
  private out = "";
  private n = 0;
  constructor(url: string) {
    this.p = spawn("psql", ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", url], { stdio: "pipe" });
    this.p.stdout.on("data", (d: Buffer) => { this.out += d.toString(); });
    this.p.stderr.on("data", (d: Buffer) => { this.out += d.toString(); });
  }
  async run(sql: string): Promise<void> {
    const marker = `done_${++this.n}`;
    this.p.stdin.write(`${sql};\nSELECT '${marker}';\n`);
    for (const end = Date.now() + 30_000; !this.out.includes(marker); await sleep(50)) {
      if (Date.now() > end || this.p.exitCode !== null) throw new Error(`the open transaction did not run ${sql}:\n${this.out}`);
    }
  }
  async end(): Promise<void> {
    this.p.stdin.end();
    for (const end = Date.now() + 30_000; this.p.exitCode === null; await sleep(50)) if (Date.now() > end) { this.p.kill(); throw new Error(`psql did not end:\n${this.out}`); }
    assert.equal(this.p.exitCode, 0, this.out);
  }
}

interface Ran { status: number | null; stdout: string; stderr: string; json: Record<string, unknown> }
/** a table's line in `mason status --json`: its error, its state in one word, its part in the stream, what its catch-up
 *  waits for there (`catchUp.waits`, phase `waits`) and on its own line (`kept.waits`), and its line as a person reads it */
interface Line { error: string | null; state: string | undefined; stream: string | undefined; phase: string | undefined; waits: string | undefined; kept: string | undefined; text?: string }

/** how long a case may take to settle: the run's look at a table's name (30 s), a whole read, and the join's checks */
const SETTLE_MS = 150_000;

async function project(publication: "own" | "named") {
  const tag = `it_join_${publication}_${process.pid}_${Math.floor(Math.random() * 1e6)}`;
  const dbUrl = (() => { const u = new URL(adminUrl!); u.pathname = `/${tag}`; return u.toString(); })();
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "it-join-")));
  const root = path.join(dir, "app"), home = path.join(dir, "home");
  fs.mkdirSync(root);
  fs.mkdirSync(home);
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: home, MASON_PG_PORT: String(await freePort()) };
  const mason = (...args: string[]): Ran => {
    const r = spawnSync(process.execPath, [MAIN, ...args], { cwd: root, env, encoding: "utf8", timeout: 300_000 });
    let json: Record<string, unknown> = {};
    if (args.includes("--json")) {
      try { json = JSON.parse(r.stdout) as Record<string, unknown>; } catch { throw new Error(`mason ${args.join(" ")}: not JSON (exit ${r.status}):\n${r.stdout}${r.stderr}`); }
    }
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, json };
  };
  const ok = (r: Ran, what: string): Ran => { assert.equal(r.status, 0, `${what}:\n${r.stdout}${r.stderr}`); return r; };
  after(() => {
    // the run and its slot first: a slot left behind holds the database's WAL for ever
    if (fs.existsSync(path.join(root, ".mason"))) {
      const s = spawnSync(process.execPath, [MAIN, "destroy", "--json"], { cwd: root, env, encoding: "utf8", timeout: 120_000 });
      if (s.status !== 0) console.error(`mason destroy at the end: ${s.stdout}${s.stderr}`);
    }
    psql(adminUrl!, `DROP DATABASE IF EXISTS ${tag} WITH (FORCE)`);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  });
  psql(adminUrl!, `CREATE DATABASE ${tag}`);
  psql(dbUrl, ["a0", "o1", "p1", "d1", "n1", "n2"].map((n) => `CREATE TABLE ${n} (id int PRIMARY KEY, v text); INSERT INTO ${n} VALUES (100, '${n} 100')`).join("; "));
  const pub = `${tag}_pub`;
  if (publication === "named") psql(dbUrl, `CREATE PUBLICATION ${pub} FOR TABLE a0`);
  ok(mason("init", dbUrl, "--json"), "mason init");
  const file = path.join(root, "mason", "sources", `${tag}.yml`);
  // a0 keeps the stream up from the start, so each case joins a publication and a slot that already exist. A named
  // publication carries a0 alone: n1 is its gap until its owner adds it
  fs.writeFileSync(file, publication === "own" ? `kind: postgres\nurl: \${DATABASE_URL}\nsync: replication\ntables:\n  a0: {}\n  d1: {}\n  p1: { sync: "off" }\n`
    : `kind: postgres\nurl: \${DATABASE_URL}\nsync: replication\npublication: ${pub}\ntables:\n  a0: {}\n  n1: {}\n`);
  ok(mason("start", "--json"), "mason start");
  ok(mason("wait", "a0", "--timeout", "180", "--json"), "mason wait");
  const api = ok(mason("user", "add", "it", "--json"), "mason user add").json.url as string;

  /** a table's rows as the Postgres API serves them, and as the source holds them */
  const served = (n: string): string | null => {
    const r = spawnSync("psql", ["-X", "-q", "-A", "-t", "-F", "\t", "-v", "ON_ERROR_STOP=1", api, "-c", `SELECT id, v FROM public.${n} ORDER BY id`], { encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  const source = (n: string): string => psql(dbUrl, `SELECT id, v FROM ${n} ORDER BY id`);
  const line = (n: string): Line => {
    const j = mason("status", "--json").json;
    const row = (j.tables as Array<{ table: string; error: string | null; sync?: { state: string }; kept?: { waits?: string } }> | undefined)?.find((x) => x.table === `public.${n}`);
    const stream = (j.stream as { tables?: Array<{ table: string; state: string; catchUp?: { phase: string; waits?: string } }> } | undefined)?.tables?.find((x) => x.table === `public.${n}`);
    return { error: row?.error ?? null, state: row?.sync?.state, stream: stream?.state, phase: stream?.catchUp?.phase, waits: stream?.catchUp?.waits, kept: row?.kept?.waits };
  };
  const said = (l: Line): boolean => l.state === "synced" && l.stream === "streamed";
  /** WHY IT WAITS, said while the transaction is open: in the stream's part (`--json`), on the table's own line, and in
   *  what a person reads (both of mason status's lines), never "waiting its turn" */
  const saysItWaits = (n: string, l: Line): void => {
    const words = /^a transaction that writes it is open on the database, and Postgres never publishes what a transaction wrote before its table was added to the publication: it is caught up by one poll once it ends/;
    assert.equal(l.phase, "waits", `${n}: ${JSON.stringify(l)}`);
    assert.match(l.waits ?? "", words, `${n}: ${JSON.stringify(l)}`);
    assert.match(l.kept ?? "", words, `${n}: ${JSON.stringify(l)}`);
    assert.doesNotMatch(l.text ?? "", /waiting its turn/, `${n}:\n${l.text}`);
    assert.equal((l.text ?? "").split("a transaction that writes it is open on the database").length - 1, 2, `${n}: its table line and its stream line:\n${l.text}`);
  };
  /** until `n` is current, and at every look before, never said current while it serves other rows than the source's */
  const settles = async (n: string, what: string): Promise<void> => {
    await sleep(3_000);
    for (const end = Date.now() + SETTLE_MS; Date.now() < end; await sleep(1_000)) {
      const l = line(n), rows = served(n), want = source(n);
      if (rows === want && l.error === null && said(l)) return;
      assert.ok(rows === want || !said(l), `${what}: said current while it serves other rows: ${JSON.stringify(l)}\nserved:\n${rows}\nsource:\n${want}`);
    }
    throw new Error(`${what}: never current: ${JSON.stringify(line(n))}\nserved:\n${served(n)}\nsource:\n${source(n)}`);
  };
  /**
   * THE JOIN, AND EVERYTHING THAT FOLLOWS IT, WHILE THE TRANSACTION IS OPEN: until `n` serves `rows` (its first sync or
   * its catch-up is in), and then for `quietMs` more, in which a catch-up at main has said it current. Never said current
   * meanwhile with the rows the open transaction will commit missing — which is what it would be at main, and is the
   * assertion that fails there once the transaction commits (`settles`).
   */
  const joined = async (n: string, rows: RegExp, what: string, quietMs = 8_000): Promise<Line> => {
    for (const end = Date.now() + SETTLE_MS; !rows.test(served(n) ?? ""); await sleep(500)) {
      if (Date.now() > end) throw new Error(`${what}: never served ${rows}: ${JSON.stringify(line(n))}\nserved:\n${served(n)}`);
    }
    await sleep(quietMs);
    // and its lines as a person reads them, once
    return { ...line(n), text: mason("status").stdout.split("\n").filter((x) => x.includes(`public.${n}`)).join("\n") };
  };
  return { dbUrl, pub, served, source, line, said, saysItWaits, settles, joined, mason, ok };
}

/** a write lock on `n` held by another session: the open transaction's insert has run */
function writeLockHeld(dbUrl: string, n: string): boolean {
  return psql(dbUrl, `SELECT count(*) FROM pg_locks WHERE relation = '${n}'::regclass AND mode = 'RowExclusiveLock' AND granted`) !== "0";
}

test("sync: replication, Mason's own publication — a table that joins it while a transaction that wrote it is open loses none of that transaction's changes, and is never said current without them (issue 1212)", { skip, timeout: 1_800_000 }, async (t) => {
  const p = await project("own");

  await t.test("o1: mason add o1 --sync replication while a transaction that inserted into it is open", async () => {
    const tx = new OpenTransaction(p.dbUrl);
    await tx.run("BEGIN");
    await tx.run("INSERT INTO o1 VALUES (500, 'o1 500 before the join')");
    assert.ok(writeLockHeld(p.dbUrl, "o1"));
    p.ok(p.mason("add", "o1", "--sync", "replication", "--json"), "mason add o1");
    // its first sync and its catch-up run while the transaction is open: 100 alone is committed
    const l = await p.joined("o1", /^100\to1 100$/, "o1 synced");
    await tx.run("INSERT INTO o1 VALUES (501, 'o1 501 after the join')");
    await tx.run("UPDATE o1 SET v = 'o1 100 updated' WHERE id = 100");
    await tx.run("COMMIT");
    await tx.end();
    await p.settles("o1", "o1");
    assert.equal(p.served("o1"), "100\to1 100 updated\n500\to1 500 before the join\n501\to1 501 after the join");
    // and while the transaction was open it was never said current: what it wrote before the join was not in
    assert.ok(!p.said(l), `o1 was said current while a transaction that wrote it before it joined was open: ${JSON.stringify(l)}`);
    p.saysItWaits("o1", l);
  });

  await t.test("p1: switched from sync: off to replication while a transaction that inserted into it is open", async () => {
    const tx = new OpenTransaction(p.dbUrl);
    await tx.run("BEGIN");
    await tx.run("INSERT INTO p1 VALUES (500, 'p1 500 before the join')");
    p.ok(p.mason("add", "p1", "--sync", "replication", "--json"), "mason add p1 --sync replication");
    const l = await p.joined("p1", /^100\tp1 100$/, "p1 switched");
    await tx.run("INSERT INTO p1 VALUES (501, 'p1 501 after the join')");
    await tx.run("UPDATE p1 SET v = 'p1 100 updated' WHERE id = 100");
    await tx.run("COMMIT");
    await tx.end();
    await p.settles("p1", "p1");
    assert.equal(p.served("p1"), "100\tp1 100 updated\n500\tp1 500 before the join\n501\tp1 501 after the join");
    // and while the transaction was open it was never said current: what it wrote before the join was not in
    assert.ok(!p.said(l), `p1 was said current while a transaction that wrote it before it joined was open: ${JSON.stringify(l)}`);
    p.saysItWaits("p1", l);
  });

  await t.test("d1: dropped and made again under its name, then written to by a transaction open across its join", async () => {
    psql(p.dbUrl, "BEGIN; DROP TABLE d1; CREATE TABLE d1 (id int PRIMARY KEY, v text); INSERT INTO d1 VALUES (200, 'new d1 200'); COMMIT");
    const tx = new OpenTransaction(p.dbUrl);
    await tx.run("BEGIN");
    await tx.run("INSERT INTO d1 VALUES (500, 'd1 500 before the join')");
    // the run looks at the table's name (mason status asks it to, at most every 5 s), and syncs the new table whole
    const l = await p.joined("d1", /^200\tnew d1 200$/, "d1 made again");
    await tx.run("INSERT INTO d1 VALUES (501, 'd1 501 after the join')");
    await tx.run("UPDATE d1 SET v = 'new d1 200 updated' WHERE id = 200");
    await tx.run("COMMIT");
    await tx.end();
    await p.settles("d1", "d1");
    assert.equal(p.served("d1"), "200\tnew d1 200 updated\n500\td1 500 before the join\n501\td1 501 after the join");
    // and while the transaction was open it was never said current: what it wrote before the join was not in
    assert.ok(!p.said(l), `d1 was said current while a transaction that wrote it before it joined was open: ${JSON.stringify(l)}`);
    p.saysItWaits("d1", l);
  });

  // and nothing else was disturbed: the table that was there from the start is current
  await p.settles("a0", "a0");
});

test("sync: replication, a named publication — a table its owner adds to it while a transaction that wrote the table is open loses none of that transaction's changes (issue 1212)", { skip, timeout: 1_800_000 }, async (t) => {
  const p = await project("named");

  await t.test("n1: said as the publication's gap, then added to it by its owner while a transaction that inserted into it is open", async () => {
    await sleep(3_000);
    const gap = p.line("n1");
    assert.ok(gap.error !== null && gap.error.replace(/\s+/g, " ").includes(`ALTER PUBLICATION ${p.pub} ADD TABLE public.n1;`), JSON.stringify(gap));
    const tx = new OpenTransaction(p.dbUrl);
    await tx.run("BEGIN");
    await tx.run("INSERT INTO n1 VALUES (500, 'n1 500 before the join')");
    psql(p.dbUrl, `ALTER PUBLICATION ${p.pub} ADD TABLE n1`);
    // its first change in the publication kicks a pass, as for any gap: the run sees the publication carry it
    psql(p.dbUrl, "INSERT INTO n1 VALUES (600, 'n1 600 after the join')");
    const l = await p.joined("n1", /^100\tn1 100\n600\tn1 600 after the join$/, "n1 in the publication");
    await tx.run("INSERT INTO n1 VALUES (501, 'n1 501 after the join')");
    await tx.run("UPDATE n1 SET v = 'n1 100 updated' WHERE id = 100");
    await tx.run("COMMIT");
    await tx.end();
    await p.settles("n1", "n1");
    assert.equal(p.served("n1"), "100\tn1 100 updated\n500\tn1 500 before the join\n501\tn1 501 after the join\n600\tn1 600 after the join");
    // and while the transaction was open it was never said current: what it wrote before the join was not in
    assert.ok(!p.said(l), `n1 was said current while a transaction that wrote it before it joined was open: ${JSON.stringify(l)}`);
    p.saysItWaits("n1", l);
  });

  // THE REVIEW OF PR 1215: the owner adds the table to the publication while the transaction is open, and only then is
  // its entry added. No publication step of the run sees it join: the catch-up reads the table's writers all the same
  await t.test("n2: added to the publication by its owner while a transaction that inserted into it is open, then mason add n2", async () => {
    const tx = new OpenTransaction(p.dbUrl);
    await tx.run("BEGIN");
    await tx.run("INSERT INTO n2 VALUES (500, 'n2 500 before the join')");
    psql(p.dbUrl, `ALTER PUBLICATION ${p.pub} ADD TABLE n2`);
    p.ok(p.mason("add", "n2", "--sync", "replication", "--json"), "mason add n2");
    const l = await p.joined("n2", /^100\tn2 100$/, "n2 synced");
    await tx.run("INSERT INTO n2 VALUES (501, 'n2 501 after the join')");
    await tx.run("UPDATE n2 SET v = 'n2 100 updated' WHERE id = 100");
    await tx.run("COMMIT");
    await tx.end();
    await p.settles("n2", "n2");
    assert.equal(p.served("n2"), "100\tn2 100 updated\n500\tn2 500 before the join\n501\tn2 501 after the join");
    assert.ok(!p.said(l), `n2 was said current while a transaction that wrote it before it joined was open: ${JSON.stringify(l)}`);
    p.saysItWaits("n2", l);
  });

  await p.settles("a0", "a0");
});
