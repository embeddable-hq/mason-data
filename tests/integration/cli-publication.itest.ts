/**
 * `mason publication <name>` WHILE MASON RUNS (issue 1247): the line written in the sources file through the run, and
 * the run reads the publication from then on, with no restart. The slot made under Mason's own publication is dropped
 * with it, made anew under the one named, and the table caught up by one poll; a change written after streams through
 * the new one. The owner's publication is never dropped, `mason destroy` included.
 *
 * What it needs: IT_POSTGRES_URL (`wal_level = logical`), psql on PATH, and DuckDB's postgres extension. It writes only
 * inside a database it creates, `it_pubname_<random>`, drops it at the end, and runs `mason destroy` on its project.
 */
import { test, after } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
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

test("mason publication <name> with Mason up: written, and read at once — the slot made anew under it, the table caught up and streamed on; the owner's publication never dropped (issue 1247)", { skip, timeout: 600_000 }, async () => {
  const tag = `it_pubname_${process.pid}_${Math.floor(Math.random() * 1e6)}`;
  const dbUrl = (() => { const u = new URL(adminUrl!); u.pathname = `/${tag}`; return u.toString(); })();
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "it-pubname-")));
  const root = path.join(dir, "app"), home = path.join(dir, "home");
  fs.mkdirSync(root);
  fs.mkdirSync(home);
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: home, MASON_PG_PORT: String(await freePort()) };
  const mason = (...args: string[]): { status: number | null; out: string; json: Record<string, unknown> } => {
    const r = spawnSync(process.execPath, [MAIN, ...args], { cwd: root, env, encoding: "utf8", timeout: 300_000 });
    let json: Record<string, unknown> = {};
    if (args.includes("--json")) {
      try { json = JSON.parse(r.stdout) as Record<string, unknown>; } catch { throw new Error(`mason ${args.join(" ")}: not JSON (exit ${r.status}):\n${r.stdout}${r.stderr}`); }
    }
    return { status: r.status, out: r.stdout + r.stderr, json };
  };
  const ok = (r: ReturnType<typeof mason>, what: string): ReturnType<typeof mason> => { assert.equal(r.status, 0, `${what}:\n${r.out}`); return r; };
  after(() => {
    if (fs.existsSync(path.join(root, ".mason"))) {
      const s = spawnSync(process.execPath, [MAIN, "destroy", "--json"], { cwd: root, env, encoding: "utf8", timeout: 120_000 });
      if (s.status !== 0) console.error(`mason destroy at the end: ${s.stdout}${s.stderr}`);
    }
    psql(adminUrl!, `DROP DATABASE IF EXISTS ${tag} WITH (FORCE)`);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  });
  psql(adminUrl!, `CREATE DATABASE ${tag}`);
  psql(dbUrl, "CREATE TABLE items (id int PRIMARY KEY, v text); INSERT INTO items SELECT g, 'v' || g FROM generate_series(1, 20) g");
  ok(mason("init", dbUrl, "--json"), "mason init");
  const file = path.join(root, "mason", "sources", `${tag}.yml`);
  fs.writeFileSync(file, "kind: postgres\nurl: ${DATABASE_URL}\nsync: replication\ntables:\n  items: {}\n");
  ok(mason("start", "--json"), "mason start");
  ok(mason("wait", "--timeout", "180", "--json"), "mason wait");
  const api = ok(mason("user", "add", "it", "--json"), "mason user add").json.url as string;
  const served = (): string | null => {
    const r = spawnSync("psql", ["-X", "-q", "-A", "-t", "-F", "\t", "-v", "ON_ERROR_STOP=1", api, "-c", "SELECT id, v FROM public.items ORDER BY id"], { encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  const source = (): string => psql(dbUrl, "SELECT id, v FROM items ORDER BY id");
  const stream = (): { publication?: string; running?: boolean } => (mason("status", "--json").json.stream ?? {}) as { publication?: string; running?: boolean };
  const own = stream().publication;
  assert.ok(typeof own === "string" && own.length > 0, JSON.stringify(stream()));

  // the owner makes one on the database, and it is named while Mason runs
  const named = `${tag}_app`;
  psql(dbUrl, `CREATE PUBLICATION ${named} FOR TABLE items`);
  const listed = ok(mason("publication", "--json"), "mason publication").json as { publications: Array<{ name: string; carries: string[] }>; naming: { allowed: boolean } };
  assert.deepEqual(listed.publications.map((p) => [p.name, p.carries]), [[named, ["public.items"]]], "Mason's own is not offered");
  assert.equal(listed.naming.allowed, true);
  const saved = ok(mason("publication", named, "--json"), "mason publication <name>").json as { publication: string; already: boolean; check: { carries: string[]; lacks: unknown[] }; switch: { tables: Array<{ table: string }> } | null };
  assert.deepEqual([saved.publication, saved.already, saved.check.carries, saved.check.lacks], [named, false, ["public.items"], []]);
  assert.deepEqual(saved.switch?.tables.map((t) => t.table), ["items"], "what switching costs, said: the table read once whole");
  assert.match(fs.readFileSync(file, "utf8"), new RegExp(`^publication: ${named}$`, "m"));

  // read at once, with no restart: the stream is on the new publication, and a change written now arrives through it
  for (const end = Date.now() + 120_000; !(stream().publication === named && stream().running === true); await sleep(500)) {
    if (Date.now() > end) throw new Error(`the run never read ${named}: ${JSON.stringify(stream())}\n${ok(mason("logs", "-n", "60"), "mason logs").out}`);
  }
  psql(dbUrl, "INSERT INTO items VALUES (100, 'after the switch'); UPDATE items SET v = 'moved' WHERE id = 1; DELETE FROM items WHERE id = 2");
  for (const end = Date.now() + 120_000; served() !== source(); await sleep(500)) {
    if (Date.now() > end) throw new Error(`the change never arrived through ${named}:\nserved ${served()}\nsource ${source()}\n${ok(mason("logs", "-n", "60"), "mason logs").out}`);
  }
  assert.equal(psql(dbUrl, `SELECT count(*) FROM pg_publication WHERE pubname = '${own}'`), "0", "Mason's own publication is dropped with the switch");
  assert.equal(psql(dbUrl, "SELECT count(*) FROM pg_replication_slots"), "1", "one slot, the run's");
  ok(mason("destroy", "--json"), "mason destroy");
  assert.equal(psql(dbUrl, `SELECT count(*) FROM pg_publication WHERE pubname = '${named}'`), "1", "the owner's publication is never dropped");
  assert.equal(psql(dbUrl, "SELECT count(*) FROM pg_replication_slots"), "0", "the slot dropped by mason destroy");
});

test("a publication: line taken out by hand while Mason runs switches nothing: the run reads the named one, says the refusal, and the next start refuses the file as main did (the review of PR 1248)", { skip, timeout: 600_000 }, async () => {
  const tag = `it_pubkeep_${process.pid}_${Math.floor(Math.random() * 1e6)}`;
  const dbUrl = (() => { const u = new URL(adminUrl!); u.pathname = `/${tag}`; return u.toString(); })();
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "it-pubkeep-")));
  const root = path.join(dir, "app"), home = path.join(dir, "home");
  fs.mkdirSync(root);
  fs.mkdirSync(home);
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: home, MASON_PG_PORT: String(await freePort()) };
  const mason = (...args: string[]): { status: number | null; out: string; json: Record<string, unknown> } => {
    const r = spawnSync(process.execPath, [MAIN, ...args], { cwd: root, env, encoding: "utf8", timeout: 300_000 });
    let json: Record<string, unknown> = {};
    if (args.includes("--json")) {
      try { json = JSON.parse(r.stdout) as Record<string, unknown>; } catch { throw new Error(`mason ${args.join(" ")}: not JSON (exit ${r.status}):\n${r.stdout}${r.stderr}`); }
    }
    return { status: r.status, out: r.stdout + r.stderr, json };
  };
  const ok = (r: ReturnType<typeof mason>, what: string): ReturnType<typeof mason> => { assert.equal(r.status, 0, `${what}:\n${r.out}`); return r; };
  const named = `${tag}_app`;
  const file = path.join(root, "mason", "sources", `${tag}.yml`);
  const withLine = `kind: postgres\nurl: \${DATABASE_URL}\npublication: ${named}\nsync: replication\ntables:\n  items: {}\n`;
  after(() => {
    if (fs.existsSync(path.join(root, ".mason"))) {
      // the line written back, so the stop and the destroy read the file the run reads
      const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
      if (text !== null && !text.includes("publication:")) fs.writeFileSync(file, text.replace("sync: replication\n", `publication: ${named}\nsync: replication\n`));
      const s = spawnSync(process.execPath, [MAIN, "destroy", "--json"], { cwd: root, env, encoding: "utf8", timeout: 120_000 });
      if (s.status !== 0) console.error(`mason destroy at the end: ${s.stdout}${s.stderr}`);
    }
    psql(adminUrl!, `DROP DATABASE IF EXISTS ${tag} WITH (FORCE)`);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  });
  psql(adminUrl!, `CREATE DATABASE ${tag}`);
  psql(dbUrl, "CREATE TABLE items (id int PRIMARY KEY, v text); INSERT INTO items SELECT g, 'v' || g FROM generate_series(1, 20) g; " +
    "CREATE TABLE events (id int PRIMARY KEY, kind text); INSERT INTO events SELECT g, 'k' || g FROM generate_series(1, 5) g");
  psql(dbUrl, `CREATE PUBLICATION ${named} FOR TABLE items, events`);
  ok(mason("init", dbUrl, "--json"), "mason init");
  fs.writeFileSync(file, withLine);
  ok(mason("start", "--json"), "mason start");
  ok(mason("wait", "--timeout", "180", "--json"), "mason wait");
  const status = (): { stream: { publication?: string; running?: boolean }; warnings: string[] } => {
    const j = ok(mason("status", "--json"), "mason status").json;
    return { stream: (j.stream ?? {}) as { publication?: string; running?: boolean }, warnings: (j.warnings ?? []) as string[] };
  };
  assert.equal(status().stream.publication, named);
  const slot = (): string => psql(dbUrl, "SELECT slot_name FROM pg_replication_slots");
  const slotMade = slot();
  assert.notEqual(slotMade, "");

  // the line taken out by hand, PG_PUBLICATION unset, and the run reads the file again (an add)
  fs.writeFileSync(file, withLine.replace(`publication: ${named}\n`, ""));
  ok(mason("add", "events", "--sync", "replication", "--json"), "mason add events");
  ok(mason("wait", "--timeout", "180", "--json"), "mason wait");
  const now = status();
  assert.equal(now.stream.publication, named, "the run keeps reading the named publication");
  assert.ok(now.warnings.some((w) => w.includes(`reads publication ${named}`) && w.includes("does not name it") && w.includes(`write publication: ${named}`)),
    `the refusal is said among the warnings: ${JSON.stringify(now.warnings)}`);
  assert.equal(psql(dbUrl, "SELECT count(*) FROM pg_publication"), "1", "no publication of Mason's own was made");
  assert.equal(slot(), slotMade, "one slot, the run's");
  const logs = ok(mason("logs", "-n", "200"), "mason logs").out;
  assert.doesNotMatch(logs, /Mason reads its own|reading publication [^,\n]*, (Mason's own|read as it is)/, "no switch: the slot is neither dropped nor made again");
  // a change still streams through the named one
  psql(dbUrl, "INSERT INTO items VALUES (100, 'after the edit')");
  const api = ok(mason("user", "add", "it", "--json"), "mason user add").json.url as string;
  const served = (): string | null => {
    const r = spawnSync("psql", ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", api, "-c", "SELECT v FROM public.items WHERE id = 100"], { encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  for (const end = Date.now() + 120_000; served() !== "after the edit"; await sleep(500)) {
    if (Date.now() > end) throw new Error(`the change never arrived through ${named}: ${served()}\n${ok(mason("logs", "-n", "60"), "mason logs").out}`);
  }

  // the next start refuses the file, as main's did, nothing dropped or made
  ok(mason("stop", "--json"), "mason stop");
  const again = mason("start", "--json");
  assert.equal(again.status, 1, again.out);
  assert.match(again.out, new RegExp(`this project reads publication ${named}, and .* does not name it`));
  assert.equal(slot(), slotMade, "the slot is kept");
});
