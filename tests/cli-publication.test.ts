/**
 * NAMING THE PUBLICATION LIVE READS, FROM THE WEB PAGE AND `mason publication` (issue 1247; src/cli/publication-name.ts,
 * src/cli/run-server.ts `/api/publication`, src/cli/publication.ts, src/web/pages/tables.js). Where Mason cannot make
 * its own publication (a standby, tables its user does not own), Live's checks offer to name one: the database's
 * publications listed, read-only, each with what it carries of the added tables and what it publishes; the CREATE
 * PUBLICATION for the added tables; a name saved as `publication: <name>` through the one writer of the sources file,
 * then checked again, each table it lacks said with its ALTER PUBLICATION … ADD TABLE. A `${NAME}` publication is left
 * as it is, and the page and the command say to change the variable. A typed name is untrusted: refused, nothing
 * written. Synthetic schemas only.
 */
import { test, after } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createRunServer, type RunContext } from "../src/cli/run-server.ts";
import { parseSource, type SourceTable } from "../src/cli/preflight.ts";
import { readSource } from "../src/cli/sources.ts";
import type { PgConnection } from "../src/cdc/pg-wire.ts";
import { DemoSource } from "../src/demo/source.ts";
import { matrixEnv, runMason } from "./cli-matrix.ts";

const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "web");
// imported when the tests run: at a commit without them the file still loads, and each test fails by name
const page = await import(path.join(WEB, "pages", "tables.js") as string).catch(() => ({})) as Record<string, (...a: unknown[]) => string>;
const sources = await import("../src/cli/sources.ts" as string) as Record<string, unknown>;

const col = (name: string, type = "text") => ({ name, type, notNull: false, comment: null });
const table = (o: Partial<SourceTable> & { table: string }): SourceTable => ({
  source: `public.${o.table}`, schema: "public", key: ["id"], rows: 3, bytes: 8192, comment: null,
  columns: [col("id", "bigint"), col("name")], foreignKeys: [], ...o,
});
const TABLES = [table({ table: "orders", oid: 16384, rows: 1_200_000, bytes: 512 * 1024 * 1024 }), table({ table: "events", oid: 16390 })];

// ------------------------------------------------------------------ the database's publications, over a fake connection

/** The database's publications as the catalog would answer: one carries orders, one is FOR ALL TABLES and publishes
 *  only inserts, and Mason's own (never offered). */
const PUBLICATIONS = [
  { name: "app_pub", all_tables: false, publish: ["insert", "update", "delete", "truncate"], tables: ["public.orders"] },
  { name: "inserts_only", all_tables: true, publish: ["insert"], tables: [] as string[] },
  { name: "mason_dev_app_app", all_tables: false, publish: ["insert", "update", "delete", "truncate"], tables: ["public.orders", "public.events"] },
];
/** Every statement the fake was sent: each must be a read. */
const sent: string[] = [];
const fakePg = { closed: false, query: async (sql: string) => {
  sent.push(sql);
  // the tables asked about: the statement's last IN list (the first is a relkind's)
  const asked = [...([...sql.matchAll(/IN \(('[^)]*)\)/g)].at(-1)?.[1] ?? "").matchAll(/'([^']+)'/g)].map((m) => m[1]!);
  if (sql.startsWith("SELECT current_setting('server_version_num')")) return { rows: [["160004"]] };
  if (sql.includes("'carries'")) {
    return { rows: [[JSON.stringify(PUBLICATIONS.map((p) => ({ name: p.name, all_tables: p.all_tables, publish: p.publish, carries: p.tables.filter((t) => asked.includes(t)) })))]] };
  }
  if (sql.startsWith("WITH pt AS")) {
    const name = /pubname = '([^']+)'/.exec(sql)![1]!;
    const p = PUBLICATIONS.find((x) => x.name === name);
    return { rows: [[JSON.stringify({ version: 160004, publication: p ? { all_tables: p.all_tables, publish: p.publish } : null, others: PUBLICATIONS.map((x) => x.name).filter((x) => x !== name),
      tables: TABLES.filter((t) => asked.includes(t.source)).map((t) => ({ t: t.source, columns: t.columns.map((c) => c.name), in_publication: p !== undefined && (p.all_tables || p.tables.includes(t.source)), published: null, row_filter: null })) })]] };
  }
  throw new Error(`a statement the offer does not send: ${sql}`);
} } as unknown as PgConnection;

// ------------------------------------------------------------------ the run's server, over real HTTP

const root = fs.mkdtempSync(path.join(os.tmpdir(), "publication-"));
const app = path.join(root, "app");
const folder = path.join(app, "mason");
const sourceFile = path.join(folder, "sources", "app.yml");
fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
fs.mkdirSync(path.join(app, ".mason"), { mode: 0o700 });
const URL_TEXT = "postgres://me@localhost:5432/app";
const FILE_TEXT = `kind: postgres\nurl: ${URL_TEXT}\n# the tables, kept current by the stream\ntables:\n  orders:\n    sync: replication\n  events: {}\n`;
fs.writeFileSync(sourceFile, FILE_TEXT);
const parsed = parseSource(URL_TEXT);
assert.ok("source" in parsed);
// the variables the file's ${NAME} reads (the test's own: the run would read .env and the shell)
let fileEnv: Record<string, string> = {};
const readFile = () => { const r = readSource(folder, app, fileEnv); assert.ok(!("message" in r), JSON.stringify(r)); return r; };
// a standby: Mason's own publication cannot be made there (src/cli/replication-checks.ts' words, shortened)
const STANDBY = [{ name: "standby", state: "ok", detail: "a standby on 16: it decodes" },
  { name: "publication", state: "refused", detail: "the database is a read replica, and Mason cannot make its own publication there" }];
let databaseChecks: Array<{ name: string; state: string; detail: string }> = STANDBY;
let changed = 0;
let replication: { slot: string; publication: string; owned: boolean } | null = null;
const ctx = {
  page: true, users: { file: path.join(app, ".mason", "users.json"), apiKey: "k".repeat(48), database: "app", postgresUrl: "postgresql://127.0.0.1:5433/app" },
  source: parsed.source, facts: () => ({ version: 160004, versionText: "16.4", standby: true, tables: TABLES, systemIdentifier: null }), warnings: [],
  replication: () => replication, port: 0, token: "t0ken-of-this-run",
  folder: () => folder, root: app, home: path.join(app, ".mason"), version: "9.9.9", startedAt: Date.now(),
  sources: () => ({ file: readFile(), problem: null }), sourcesChanged: () => { changed++; }, log: () => undefined,
  readSource: () => readFile(), runUrl: URL_TEXT,
  listener: { openSessions: () => ({ open: 0, byClient: [] }) },
  logs: { capacity: 1, recent: () => [] },
  duck: { copies: () => [], file: path.join(app, ".mason", "duck.db"), stream: async () => null, disk: () => ({ path: root, freeBytes: null, projectedBytes: null }), requests: { days: 7 }, restarts: () => [] },
  liveChecks: async (asked: ReadonlyArray<{ table: SourceTable }>) => ({ database: databaseChecks, tables: new Map(asked.map((a) => [a.table.source, []])) }),
  publications: { project: "app", read: <T>(work: (c: PgConnection) => Promise<T>) => work(fakePg) },
} as unknown as RunContext;
const server = createRunServer(ctx);
const listening = new Promise<void>((r) => server.listen(0, "127.0.0.1", () => { ctx.port = (server.address() as { port: number }).port; r(); }));
after(() => { server.close(); fs.rmSync(root, { recursive: true, force: true }); });

async function call(method: string, p: string, body?: unknown): Promise<{ status: number; json: Record<string, any> }> {
  await listening;
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Host: `127.0.0.1:${ctx.port}`, Cookie: `mason_dev_${ctx.port}=t0ken-of-this-run` };
    if (method !== "GET") headers.Origin = `http://127.0.0.1:${ctx.port}`;
    const text = body === undefined ? undefined : JSON.stringify(body);
    if (text) headers["Content-Type"] = "application/json";
    const req = http.request({ host: "127.0.0.1", port: ctx.port, method, path: p, headers }, (res) => {
      let t = "";
      res.on("data", (b: Buffer) => { t += b.toString(); });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, json: t ? JSON.parse(t) : {} }));
    });
    req.on("error", reject);
    req.end(text);
  });
}
/** Each test starts from the file as written, a standby, and no run streaming. */
function fresh(text = FILE_TEXT, env: Record<string, string> = {}): void {
  fs.writeFileSync(sourceFile, text);
  fileEnv = env; databaseChecks = STANDBY; replication = null; changed = 0; sent.length = 0;
}

test("a standby source with no publication named: Live's checks offer to name one, the database's publications are listed, and saving one writes publication: <name>", async () => {
  fresh();
  // the offer, under the table's Live checks and under the sync for all tables'
  const choice = await call("GET", "/api/tables/public.orders/sync");
  assert.equal(choice.status, 200, JSON.stringify(choice.json));
  assert.equal(choice.json.live.allowed, false);
  assert.deepEqual(choice.json.live.name, { allowed: true }, "a publication is what refuses Live: the page may name one");
  const all = await call("GET", "/api/sync-all");
  assert.equal(all.status, 200, JSON.stringify(all.json));
  assert.deepEqual(all.json.live.name, { allowed: true });

  // the list: each publication but Mason's own, what it carries of the added tables, what it publishes
  const offer = await call("GET", "/api/publication");
  assert.equal(offer.status, 200, JSON.stringify(offer.json));
  assert.deepEqual(offer.json.publications, [
    { name: "app_pub", allTables: false, publish: ["insert", "update", "delete", "truncate"], publishesChanges: true, carries: ["public.orders"] },
    { name: "inserts_only", allTables: true, publish: ["insert"], publishesChanges: false, carries: ["public.orders", "public.events"] },
  ]);
  assert.deepEqual(offer.json.tables, ["public.orders", "public.events"]);
  assert.deepEqual(offer.json.naming, { allowed: true });
  assert.equal(offer.json.now, null);
  // the CREATE PUBLICATION its owner runs: the check's own Expected block (src/duck/publication.ts), never a second writer
  assert.equal(offer.json.create.name, "mason_app");
  assert.match(offer.json.create.sql, /^CREATE PUBLICATION mason_app FOR TABLE public\.events, public\.orders WITH \(publish = 'insert, update, delete'\);$/);
  for (const sql of sent) assert.match(sql, /^(SELECT|WITH pt AS)/, "a read of the catalog, nothing written");

  // saved: the line written above tables:, every other byte (the comment too) as it was, the run told, checked again
  const saved = await call("POST", "/api/publication", { name: "app_pub" });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.equal(fs.readFileSync(sourceFile, "utf8"), FILE_TEXT.replace("# the tables", "publication: app_pub\n# the tables"));
  assert.equal(changed, 1, "the run reads the file again");
  assert.deepEqual([saved.json.saved.publication, saved.json.saved.already], ["app_pub", false]);
  assert.deepEqual(saved.json.check.carries, ["public.orders"]);
  assert.equal(saved.json.switch, null, "no slot streams yet: nothing switches");

  // the same name again: nothing written, said
  const again = await call("POST", "/api/publication", { name: "app_pub" });
  assert.equal(again.json.saved.already, true);
  assert.equal(changed, 2);
  const now = await call("GET", "/api/publication");
  assert.deepEqual(now.json.now, { name: "app_pub", from: "file" });
});

test("a named publication missing some added tables: each one listed with the ALTER PUBLICATION … ADD TABLE its owner runs", async () => {
  fresh();
  const r = await call("GET", "/api/publication?name=app_pub");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.check.refused, null);
  assert.deepEqual(r.json.check.carries, ["public.orders"]);
  assert.equal(r.json.check.lacks.length, 1, JSON.stringify(r.json.check));
  assert.equal(r.json.check.lacks[0].table, "public.events");
  assert.match(r.json.check.lacks[0].sql, /^ALTER PUBLICATION app_pub ADD TABLE public\.events;$/);
  assert.equal(fs.readFileSync(sourceFile, "utf8"), FILE_TEXT, "a check writes nothing");

  // one that does not exist yet: the CREATE PUBLICATION, and the name can still be saved
  const none = await call("GET", "/api/publication?name=mason_app");
  assert.equal(none.json.check.exists, false);
  assert.match(none.json.check.refused.sql, /^CREATE PUBLICATION mason_app FOR TABLE public\.events, public\.orders/);

  // a run that streams through Mason's own already: what switching costs, said before it is saved, with each table's size
  replication = { slot: "mason_dev_app_app", publication: "mason_dev_app_app", owned: true };
  const priced = await call("GET", "/api/publication?name=app_pub");
  assert.match(priced.json.switch.why, /slot/);
  assert.deepEqual(priced.json.switch.tables, [{ table: "orders", rows: 1_200_000, bytes: 512 * 1024 * 1024 }]);
});

test("a ${NAME} publication: the page does not offer to change it, says to change the variable, and a save is refused with nothing written", async () => {
  const text = FILE_TEXT.replace("# the tables", "publication: ${APP_PUB}\n# the tables");
  fresh(text, { APP_PUB: "app_pub" });
  databaseChecks = [...STANDBY.slice(0, 1), { name: "publication", state: "refused", detail: "app_pub lacks public.events" }];
  const choice = await call("GET", "/api/tables/public.orders/sync");
  assert.equal(choice.json.live.name.allowed, false);
  assert.match(choice.json.live.name.message, /reads the publication's name from the variable APP_PUB \(publication: \$\{APP_PUB\}\)/);
  assert.match(choice.json.live.name.fix, /^set APP_PUB to the publication's name where Mason runs/);
  const offer = await call("GET", "/api/publication");
  assert.equal(offer.json.naming.allowed, false);
  const saved = await call("POST", "/api/publication", { name: "app_pub" });
  assert.equal(saved.status, 409, JSON.stringify(saved.json));
  assert.match(saved.json.failure.message, /variable APP_PUB/);
  assert.equal(fs.readFileSync(sourceFile, "utf8"), text, "the line left as it is");
  assert.equal(changed, 0);

  // the page writes the reason in place of the offer
  assert.equal(typeof page.nameOfferLine, "function", "src/web/pages/tables.js exports nameOfferLine");
  const html = page.nameOfferLine!(choice.json.live.name, "public.orders");
  assert.doesNotMatch(html, /Name a publication/);
  assert.match(html, /You can&#39;t name a publication here: the sources file reads the publication&#39;s name from the variable APP_PUB|You can't name a publication here/);
});

test("a name typed is untrusted: empty, spaced, a line break, a $, too long or Mason's own is refused, and nothing is written", async () => {
  fresh();
  for (const [name, words] of [
    ["", /its name is empty/], [" app_pub", /no space before or after it/], ["app\npub", /no control character or line break/],
    ["a${X}", /holds a \$/], ["p".repeat(64), /longer than 63 bytes/], ["mason_dev_app_app", /Mason's own publication/],
  ] as const) {
    const r = await call("POST", "/api/publication", { name });
    assert.equal(r.status, 400, `${JSON.stringify(name)}: ${JSON.stringify(r.json)}`);
    assert.match(r.json.failure.message, words);
    assert.equal(r.json.failure.code, "usage");
  }
  assert.equal((await call("GET", `/api/publication?name=${encodeURIComponent("a$b")}`)).status, 400);
  assert.equal(fs.readFileSync(sourceFile, "utf8"), FILE_TEXT);
  assert.equal(changed, 0);
  // a name the file must quote is written quoted, and read back as the same name
  const odd = await call("POST", "/api/publication", { name: "Shop Pub: 2" });
  assert.equal(odd.status, 200, JSON.stringify(odd.json));
  assert.match(fs.readFileSync(sourceFile, "utf8"), /^publication: "Shop Pub: 2"$/m);
  assert.deepEqual(readFile().publication, { literal: "Shop Pub: 2" });
});

test("withFilePublication: replaces the line where it is, or writes it above tables:, every other byte kept", () => {
  assert.equal(typeof sources.withFilePublication, "function", "src/cli/sources.ts exports withFilePublication");
  const w = sources.withFilePublication as (t: string, n: string) => { text: string } | { problem: string };
  assert.deepEqual(w("kind: postgres\npublication: null # Mason's own\ntables: {}\n", "app_pub"), { text: "kind: postgres\npublication: app_pub # Mason's own\ntables: {}\n" });
  assert.deepEqual(w("kind: postgres\r\ntables: {}\r\n", "yes"), { text: "kind: postgres\r\npublication: \"yes\"\r\ntables: {}\r\n" });
});

test("the page: the offer's button under Live's checks, the publications to choose from with the CREATE PUBLICATION, and each table a name lacks with its ALTER", async () => {
  fresh();
  for (const f of ["renderNamePublication", "publicationCheckHtml", "renderSyncChoice"]) assert.equal(typeof page[f], "function", `src/web/pages/tables.js exports ${f}`);
  const choice = (await call("GET", "/api/tables/public.orders/sync")).json;
  const t = { table: "public.orders", rows: 1_200_000, sync: { value: "replication" } };
  const html = page.renderSyncChoice!(t, choice);
  assert.match(html, /data-name-publication="public\.orders"[^>]*>Name a publication…<\/button>/);

  const offer = (await call("GET", "/api/publication")).json;
  const chooser = page.renderNamePublication!(offer, null, {});
  assert.match(chooser, /value="app_pub" checked>/);
  assert.match(chooser, /Carries 1 of the 2 tables added\. Publishes insert, update, delete and truncate\./);
  assert.match(chooser, /For all tables\. Publishes insert\./);
  assert.match(chooser, /Live needs insert, update and delete\./);
  assert.match(chooser, /<pre class="sql"><code>CREATE PUBLICATION mason_app FOR TABLE public\.events, public\.orders/);
  assert.match(chooser, /name="typed"/);
  assert.doesNotMatch(chooser, /\bcop(y|ied|ies|ying)\b/i);

  const review = (await call("GET", "/api/publication?name=app_pub")).json;
  const reviewed = page.renderNamePublication!(offer, review, { step: "review" });
  assert.match(reviewed, /app_pub carries 1 of the 2 tables added\. Live can&#39;t read this one until its owner adds it:|app_pub carries 1 of the 2 tables added\. Live can't read this one until its owner adds it:/);
  assert.match(reviewed, /<code>ALTER PUBLICATION app_pub ADD TABLE public\.events;<\/code>/);
  assert.match(reviewed, />Save</);
  assert.doesNotMatch(reviewed, /\bcop(y|ied|ies|ying)\b/i);
});

// ------------------------------------------------------------------ mason publication, as a person and with --json

/** A database of its own (the demo's server, hosted here), with two tables, one publication carrying one of them. */
let db: Promise<{ url: string; close: () => Promise<void> }> | null = null;
const opened: Array<() => Promise<void>> = [];
after(async () => { for (const close of opened) await close(); });
function database(): NonNullable<typeof db> {
  db ??= (async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "publication-db-"));
    const source = await DemoSource.open({ dir, port: 0, log: () => {} });
    opened.push(async () => { await source.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const c = new pg.Client({ connectionString: source.url });
    await c.connect();
    try { await c.query("CREATE TABLE pub_a (id bigint PRIMARY KEY, v text); CREATE TABLE pub_b (id bigint PRIMARY KEY, v text); CREATE PUBLICATION app_pub FOR TABLE pub_a"); }
    finally { await c.end(); }
    return { url: source.url, close: async () => undefined };
  })();
  return db;
}
/** A project of its own on that database (no run), its sources file `text` with `url:` filled in. */
function project(url: string, text: string): { app: string; file: string } {
  const r = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "publication-cli-")));
  opened.push(async () => fs.rmSync(r, { recursive: true, force: true }));
  const a = path.join(r, "app");
  const file = path.join(a, "mason", "sources", "app.yml");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(path.join(a, ".mason"), { mode: 0o700 });
  fs.writeFileSync(path.join(a, ".mason", "config.json"), JSON.stringify({ name: "app", folder: "mason", remote: false, apiKey: "k".repeat(48), sourceServer: null, running: null, lastRun: null }), { mode: 0o600 });
  fs.writeFileSync(file, text.replace("URL", url));
  return { app: a, file };
}
const CLI_FILE = "kind: postgres\nurl: URL\ntables:\n  pub_a:\n    sync: replication\n  pub_b: {}\n";

test("mason publication with Mason stopped: lists the database's publications and the CREATE PUBLICATION; with a name, writes the line and says each table it lacks with its ALTER", async () => {
  const { url } = await database();
  const p = project(url, CLI_FILE);
  const list = await runMason(p.app, ["publication", "--json"], matrixEnv());
  assert.equal(list.code, 0, list.stdout + list.stderr);
  const o = JSON.parse(list.stdout) as { publications: Array<{ name: string; carries: string[]; publishesChanges: boolean }>; create: { sql: string }; naming: unknown; next: Array<{ command: string }> };
  assert.deepEqual(o.publications.map((x) => [x.name, x.carries, x.publishesChanges]), [["app_pub", ["public.pub_a"], true]]);
  assert.match(o.create.sql, /^CREATE PUBLICATION mason_app FOR TABLE public\.pub_a, public\.pub_b WITH \(publish = 'insert, update, delete'\);$/);
  assert.deepEqual(o.naming, { allowed: true });
  assert.equal(o.next[0]!.command, "mason publication <name>");
  assert.equal(fs.readFileSync(p.file, "utf8"), CLI_FILE.replace("URL", url), "a list writes nothing");

  const human = await runMason(p.app, ["publication"], matrixEnv());
  assert.equal(human.code, 0, human.stdout + human.stderr);
  assert.match(human.stdout, /^The database's publications \(1\):\n  app_pub   carries 1 of the 2 added tables · publishes insert, update, delete, truncate\n/);
  assert.match(human.stdout, /\n  CREATE PUBLICATION mason_app FOR TABLE public\.pub_a, public\.pub_b/);

  const named = await runMason(p.app, ["publication", "app_pub", "--json"], matrixEnv());
  assert.equal(named.code, 0, named.stdout + named.stderr);
  const n = JSON.parse(named.stdout) as { publication: string; already: boolean; check: { carries: string[]; lacks: Array<{ table: string; sql: string }> }; next: Array<{ command: string }> };
  assert.deepEqual([n.publication, n.already, n.check.carries], ["app_pub", false, ["public.pub_a"]]);
  assert.deepEqual(n.check.lacks.map((x) => [x.table, x.sql]), [["public.pub_b", "ALTER PUBLICATION app_pub ADD TABLE public.pub_b;"]]);
  assert.deepEqual(n.next.map((x) => x.command), ["mason publication app_pub", "mason start"]);
  assert.equal(fs.readFileSync(p.file, "utf8"), CLI_FILE.replace("URL", url).replace("tables:", "publication: app_pub\ntables:"));

  // a name the file must not take: refused, exit 2, nothing written
  const bad = await runMason(p.app, ["publication", "a$b", "--json"], matrixEnv());
  assert.equal(bad.code, 2, bad.stdout + bad.stderr);
  assert.match((JSON.parse(bad.stdout) as { error: { message: string } }).error.message, /holds a \$/);
  assert.match(fs.readFileSync(p.file, "utf8"), /^publication: app_pub$/m);
});

test("mason publication over a ${NAME} publication: refused with the page's words, the line left as it is", async () => {
  const { url } = await database();
  const text = CLI_FILE.replace("tables:", "publication: ${APP_PUB}\ntables:");
  const p = project(url, text);
  const r = await runMason(p.app, ["publication", "app_pub"], matrixEnv({ APP_PUB: "app_pub" }));
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /mason publication: the sources file reads the publication's name from the variable APP_PUB \(publication: \$\{APP_PUB\}\), so Mason leaves that line as it is/);
  assert.match(r.stderr, /set APP_PUB to the publication's name where Mason runs/);
  assert.equal(fs.readFileSync(p.file, "utf8"), text.replace("URL", url));
  // the list says so too, and offers no name to write
  const list = JSON.parse((await runMason(p.app, ["publication", "--json"], matrixEnv({ APP_PUB: "app_pub" }))).stdout) as { naming: { allowed: boolean; message: string }; now: unknown };
  assert.equal(list.naming.allowed, false);
  assert.deepEqual(list.now, { name: "app_pub", from: "file" });
});

test("mason publication with Mason up: the run's answer, the same as the page's", async () => {
  fresh();
  await listening;
  fs.writeFileSync(path.join(app, ".mason", "config.json"), JSON.stringify({ name: "app", folder: "mason", remote: false, apiKey: "k".repeat(48), sourceServer: null,
    running: { pid: process.pid, controlUrl: `http://127.0.0.1:${ctx.port}`, token: ctx.token, postgresUrl: "postgresql://127.0.0.1:1/app", postgresListener: { host: "127.0.0.1", tls: null } },
    lastRun: null }), { mode: 0o600 });
  const list = await runMason(app, ["publication", "--json"], matrixEnv());
  assert.equal(list.code, 0, list.stdout + list.stderr);
  assert.deepEqual((JSON.parse(list.stdout) as { publications: Array<{ name: string }> }).publications.map((x) => x.name), ["app_pub", "inserts_only"]);
  const named = await runMason(app, ["publication", "app_pub"], matrixEnv());
  assert.equal(named.code, 0, named.stdout + named.stderr);
  assert.match(named.stdout, /^Named publication app_pub in .*app\.yml\.\n  It carries 1 of the 2 added tables\.\n\n  public\.events: .*\n    ALTER PUBLICATION app_pub ADD TABLE public\.events;\n/);
  assert.match(fs.readFileSync(sourceFile, "utf8"), /^publication: app_pub$/m);
  assert.equal(changed, 1, "the run read the file again");
});
