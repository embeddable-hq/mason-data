/**
 * A TABLE'S SYNC CHOICE ON THE SERVER (issue 840; src/cli/sync-choice.ts, src/cli/run-server.ts): what the web page
 * reads when a table's Sync choice opens — `GET /api/tables/<table>/sync`, behind the run's guard: each poll's cost, the
 * table's sync now, and Live's checks, the table's own and the database's (`replicationChecks`, the checks `mason
 * start` holds a replicating file to), each failing one named with its fix; the database's read over ONE connection
 * that reads settings and the catalog, never a row; one check at a time for the run — and `/api/pick` reading them
 * AGAIN at save, so a database that changed in between is refused, the file untouched.
 */
import { test, after } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { createRunServer, type RunContext } from "../src/cli/run-server.ts";
import { parseSource, type SourceTable } from "../src/cli/preflight.ts";
import { readSource } from "../src/cli/sources.ts";
import type { PgConnection } from "../src/cdc/pg-wire.ts";
// imported when the tests run: at a commit without the module the file still loads, and each test fails by name
const choice = await import("../src/cli/sync-choice.ts" as string).catch(() => ({})) as Partial<typeof import("../src/cli/sync-choice.ts")>;
type LiveCheck = { name: string; state: "ok" | "warn" | "refused"; detail: string; sql?: string };

const col = (name: string, type = "text") => ({ name, type, notNull: false, comment: null });
const table = (o: Partial<SourceTable> & { table: string }): SourceTable => ({
  source: `public.${o.table}`, schema: "public", key: ["id"], rows: 3, bytes: 8192, comment: null,
  columns: [col("id", "bigint"), col("name")], foreignKeys: [], ...o,
});
const TABLES = [table({ table: "orders", oid: 16384 }), table({ table: "events", rows: 40_000_000 }), table({ table: "logs", key: [], columns: [{ ...col("id", "bigint"), notNull: true }, col("name")], uniqueKeys: [{ name: "logs_id_key", columns: ["id"], constraint: true, nullsNotDistinct: false }] }), table({ table: "audit", replicaIdentity: "n" }),
  table({ table: "orders2", columns: [col("id", "bigint"), col("status"), col("amount", "numeric")] })];

// ------------------------------------------------------------------ the database's checks, over a fake connection

/** The server's settings as SERVER_FACTS_SQL answers them (src/cli/replication-checks.ts), a passing primary by default. */
const FACTS = { version: 160004, version_text: "16.4", standby: false, user: "mason_reader", wal_level: "logical", slot_wal_keep_mb: 4096,
  max_slots: 10, slots_used: 2, max_senders: 10, senders_used: 2, superuser: false, replication: true, rds: null, cloud_sql: false,
  hot_standby_feedback: true, idle_in_transaction_ms: 0, statement_timeout_ms: 0 };
/** A connection that answers the checks' statements and records each one sent (every statement, as text). `owns`:
 *  whether Mason's database user owns each table it is asked about, by oid (each one it asks, by default). */
function fakePg(facts: Record<string, unknown>, slot: string[] | null = null, owns: ((oid: number) => boolean | undefined) = () => true): { pg: PgConnection; sent: string[] } {
  const sent: string[] = [];
  const pg = { query: async (sql: string) => {
    sent.push(sql);
    if (sql.includes("relowner")) {
      const oids = [...(/c\.oid IN \(([\d, ]+)\)/.exec(sql)?.[1] ?? "").matchAll(/\d+/g)].map((m) => Number(m[0]));
      return { rows: [[JSON.stringify(oids.flatMap((o) => owns(o) === undefined ? [] : [[o, owns(o)]]))]] };
    }
    if (sql.includes("json_build_object")) return { rows: [[JSON.stringify({ ...FACTS, ...facts })]] };
    if (sql.includes("pg_stat_wal")) return { rows: [["1000000", "100"]] };
    if (sql.includes("pg_replication_slots")) return { rows: slot ? [slot] : [] };
    throw new Error(`a statement the checks do not send: ${sql}`);
  } } as unknown as PgConnection;
  return { pg, sent };
}
const OWN = { slot: "mason_app_app", publication: "mason_app_app", owned: true };
const live = async (facts: Record<string, unknown>, o: { slot?: string[] | null; streaming?: boolean } = {}): Promise<{ checks: LiveCheck[]; sent: string[] }> => {
  assert.equal(typeof choice.sourceLiveChecks, "function", "src/cli/sync-choice.ts exports sourceLiveChecks");
  const f = fakePg(facts, o.slot ?? null);
  return { checks: await choice.sourceLiveChecks!(f.pg, TABLES[0]!, { repl: OWN, streaming: o.streaming ?? false, columns: ["id", "name"], shown: "mason/sources/app.yml" }), sent: f.sent };
};
const refusedNames = (checks: LiveCheck[]): string[] => checks.filter((c) => c.state === "refused").map((c) => c.name);

test("Live's checks of the database: each failing one named in mason start's words with its fix — wal_level, no REPLICATION, no free slot, a standby before 16 — and none when they pass", async () => {
  const pass = await live({});
  assert.deepEqual(refusedNames(pass.checks), [], JSON.stringify(pass.checks));
  assert.deepEqual(pass.checks.map((c) => c.name), ["wal_level", "replication role", "slot", "wal senders", "WAL cap", "publication"]);
  assert.match(pass.checks.at(-1)!.detail, /mason_app_app, Mason's own: Mason adds orders to it/);

  const wal = await live({ wal_level: "replica" });
  assert.deepEqual(refusedNames(wal.checks), ["wal_level"]);
  assert.match(wal.checks[0]!.detail, /^replica: logical replication needs logical\. To fix: set wal_level = logical/);

  const role = await live({ replication: false });
  assert.deepEqual(refusedNames(role.checks), ["replication role"]);
  const r = role.checks.find((c) => c.name === "replication role")!;
  assert.equal(r.detail, "mason_reader may not open a replication connection");
  assert.equal(r.sql, "ALTER ROLE mason_reader WITH REPLICATION;", "the SQL that fixes it");

  const slots = await live({ slots_used: 10 });
  assert.deepEqual(refusedNames(slots.checks), ["slot"]);
  assert.match(slots.checks.find((c) => c.name === "slot")!.detail, /^every replication slot is taken \(10 of max_replication_slots 10\): raise max_replication_slots/);

  const senders = await live({ senders_used: 10 });
  assert.deepEqual(refusedNames(senders.checks), ["wal senders"]);

  const old = await live({ standby: true, version: 150004, version_text: "15.4" });
  assert.ok(refusedNames(old.checks).includes("standby"), JSON.stringify(old.checks));
  assert.match(old.checks.find((c) => c.name === "standby")!.detail, /logical decoding on a standby needs Postgres 16/);
  // a standby on 16 decodes, but takes no CREATE PUBLICATION: Mason's own cannot be made there
  const standby16 = await live({ standby: true });
  assert.deepEqual(refusedNames(standby16.checks), ["publication"]);
  const noFeedback = await live({ standby: true, hot_standby_feedback: false });
  assert.equal(noFeedback.checks.find((c) => c.name === "standby")!.state, "warn", "hot_standby_feedback off: said, and acknowledged");
});

test("Live's checks: no WAL cap is a warning, never a refusal; the slot this run reads is its own, another reader's refuses", async () => {
  const uncapped = await live({ slot_wal_keep_mb: -1 });
  assert.deepEqual(refusedNames(uncapped.checks), []);
  const cap = uncapped.checks.find((c) => c.name === "WAL cap")!;
  assert.equal(cap.state, "warn");
  assert.match(cap.detail, /^max_slot_wal_keep_size is unlimited: while Mason is stopped its slot holds every byte of WAL/);
  assert.match(cap.sql ?? "", /^ALTER SYSTEM SET max_slot_wal_keep_size = '\d+GB';/);
  const held = ["true", "4242", "reserved", "pgoutput"];
  assert.deepEqual(refusedNames((await live({ senders_used: 10 }, { slot: held, streaming: true })).checks), [], "this run's own reader and WAL sender");
  assert.deepEqual(refusedNames((await live({}, { slot: held, streaming: false })).checks), ["slot"], "a reader that is not this run's");
});

test("Live's checks read settings and the catalog alone: never a row of the table, and nothing written", async () => {
  const { sent } = await live({});
  // the settings, the WAL rate, the slot, and who owns the table (Mason's own publication needs its owner: issue 1219)
  assert.ok(sent.length >= 3 && sent.length <= 4, sent.join("\n"));
  for (const sql of sent) {
    assert.match(sql.trim(), /^SELECT /, "a read");
    for (const m of sql.matchAll(/\bFROM\s+(?!now\(\))([a-z_."]+)/gi)) assert.match(m[1]!, /^pg_/, `reads ${m[1]}: only the catalog and the statistics views`);
    assert.doesNotMatch(sql, /orders/, "the table is named nowhere");
  }
});

test("Live's checks as the run reads them: their limit SET LOCAL in one read-only transaction, never a session SET, ended on every way out (issue 930)", async () => {
  assert.equal(typeof choice.boundedLiveChecks, "function", "src/cli/sync-choice.ts exports boundedLiveChecks, the checks as the run reads them");
  /** the fake connection, its transaction statements answered too, and one statement made to fail */
  const wrapped = (failing: RegExp | null) => {
    const f = fakePg({});
    const pg = { closed: false, query: async (sql: string) => {
      if (/^(BEGIN READ ONLY|SET LOCAL statement_timeout = \d+|COMMIT|ROLLBACK)$/.test(sql)) { f.sent.push(sql); return { rows: [] }; }
      if (failing?.test(sql)) { f.sent.push(sql); throw new Error("canceling statement due to statement timeout"); }
      return f.pg.query(sql);
    } } as unknown as PgConnection;
    return { pg, sent: f.sent };
  };
  const ok = wrapped(null);
  const checks = await choice.boundedLiveChecks!(ok.pg, [{ table: TABLES[0]!, columns: ["id", "name"] }], { repl: OWN, streaming: false, shown: "mason/sources/app.yml" }, () => undefined);
  assert.deepEqual(refusedNames(choice.liveOf!(checks, "public.orders")), []);
  assert.deepEqual([ok.sent.slice(0, 2), ok.sent.at(-1)], [["BEGIN READ ONLY", `SET LOCAL statement_timeout = ${choice.LIVE_CHECKS_TIMEOUT_MS}`], "COMMIT"], ok.sent.join("\n"));
  assert.ok(!ok.sent.some((s) => /^SET (?!LOCAL)/i.test(s)), "no session SET");

  // a check that times out: the transaction rolled back, the error the caller's (src/cli/dev.ts says it as a refused check)
  const slow = wrapped(/pg_replication_slots/);
  await assert.rejects(choice.boundedLiveChecks!(slow.pg, [{ table: TABLES[0]!, columns: ["id", "name"] }], { repl: OWN, streaming: false, shown: "mason/sources/app.yml" }, () => undefined),
    /statement timeout/);
  assert.equal(slow.sent.at(-1), "ROLLBACK", slow.sent.join("\n"));
  assert.ok(!slow.sent.includes("COMMIT"));
});

test("the table's own checks: no primary key and REPLICA IDENTITY NOTHING refuse Live, in mason add's words", () => {
  assert.equal(typeof choice.tableLiveChecks, "function", "src/cli/sync-choice.ts exports tableLiveChecks");
  assert.deepEqual(choice.tableLiveChecks!(TABLES[0]!).map((c) => c.state), ["ok", "ok"]);
  const [key] = choice.tableLiveChecks!(TABLES[2]!);
  assert.deepEqual([key!.name, key!.state], ["primary key", "refused"]);
  assert.equal(key!.detail, "it has no primary key, so logical replication cannot apply its changes by its key — poll it instead, or keep its sync off");
  const [, identity] = choice.tableLiveChecks!(TABLES[3]!);
  assert.deepEqual([identity!.name, identity!.state], ["replica identity", "refused"]);
  assert.match(identity!.detail, /REPLICA IDENTITY NOTHING, and a publication carrying it would make your app's own UPDATEs and DELETEs on it fail/);
});

// ------------------------------------------------------------------ the endpoint and the save, over real HTTP

const root = fs.mkdtempSync(path.join(os.tmpdir(), "sync-choice-"));
const folder = path.join(root, "app", "mason");
const sourceFile = path.join(folder, "sources", "app.yml");
fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
const FILE_TEXT = "kind: postgres\nurl: postgres://me@localhost:5432/app\ntables:\n  orders: {}\n  events: {}\n  logs:\n    key: [id]\n  audit: {}\n";
fs.writeFileSync(sourceFile, FILE_TEXT);
const parsed = parseSource("postgres://me@localhost:5432/app");
assert.ok("source" in parsed);
// no top-level await from here on: a test the runner meets after one has run is never run
const readFile = () => { const r = readSource(folder, path.join(root, "app"), {}); assert.ok(!("message" in r), JSON.stringify(r)); return r; };
// the database's checks as the run would read them (src/cli/dev.ts liveChecks): what a test says, each call counted, and
// how many run at once
let databaseChecks: LiveCheck[] = [{ name: "wal_level", state: "ok", detail: "logical" }];
// each table's own checks against the publication, as the run would read them (none: it passes)
const tableChecks = new Map<string, LiveCheck[]>();
let checking = 0, mostAtOnce = 0, checked = 0;
// the columns each check of the database was asked to hold a named publication to, in order
const checkedColumns: Array<readonly string[] | undefined> = [];
const ctx = {
  page: true, users: { file: path.join(root, "users.json"), apiKey: "k".repeat(48), database: "app", postgresUrl: "postgresql://127.0.0.1:5433/app" },
  source: parsed.source, facts: () => ({ version: 160000, versionText: "16", standby: false, tables: TABLES, systemIdentifier: null }), warnings: [],
  replication: () => null, port: 0, token: "t0ken-of-this-run",
  folder: () => folder, root: path.join(root, "app"), home: path.join(root, "app", ".mason"), version: "9.9.9", startedAt: Date.now(),
  sources: () => ({ file: readFile(), problem: null }), sourcesChanged: () => undefined, log: () => undefined,
  readSource: () => readFile(), runUrl: "postgres://me@localhost:5432/app",
  listener: { openSessions: () => ({ open: 0, byClient: [] }) },
  logs: { capacity: 1, recent: () => [] },
  duck: { copies: () => [], file: path.join(root, "duck.db"), stream: async () => null, disk: () => ({ path: root, freeBytes: null, projectedBytes: null }), requests: { days: 7 }, restarts: () => [] },
  liveChecks: async (asked: ReadonlyArray<{ table: SourceTable; columns: readonly string[] }>) => {
    for (const a of asked) checkedColumns.push(a.columns);
    checking++; checked++; mostAtOnce = Math.max(mostAtOnce, checking);
    await new Promise((r) => setTimeout(r, 20));
    checking--;
    return { database: databaseChecks, tables: new Map(asked.map((a) => [a.table.source, tableChecks.get(a.table.source) ?? []])) };
  },
} as unknown as RunContext;
const server = createRunServer(ctx);
const listening = new Promise<void>((r) => server.listen(0, "127.0.0.1", () => { ctx.port = (server.address() as { port: number }).port; r(); }));
after(() => { server.close(); fs.rmSync(root, { recursive: true, force: true }); });

async function call(method: string, p: string, o: { cookie?: string | null; body?: unknown } = {}): Promise<{ status: number; text: string }> {
  await listening;
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Host: `127.0.0.1:${ctx.port}` };
    const cookie = o.cookie === undefined ? `mason_dev_${ctx.port}=t0ken-of-this-run` : o.cookie;
    if (cookie) headers.Cookie = cookie;
    if (method !== "GET") headers.Origin = `http://127.0.0.1:${ctx.port}`;
    const body = o.body === undefined ? undefined : JSON.stringify(o.body);
    if (body) headers["Content-Type"] = "application/json";
    const req = http.request({ host: "127.0.0.1", port: ctx.port, method, path: p, headers }, (res) => {
      let text = "";
      res.on("data", (b: Buffer) => { text += b.toString(); });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}
const syncOf = async (t: string) => { const r = await call("GET", `/api/tables/${encodeURIComponent(t)}/sync`); assert.equal(r.status, 200, r.text); return JSON.parse(r.text); };
const save = (t: string, sync: string) => call("POST", "/api/pick", { body: { table: t, picked: true, sync, keep: true } });

test("GET /api/tables/<table>/sync: behind the run's guard — no cookie, a wrong one, refused, nothing read of the database", async () => {
  const before = checked;
  assert.equal((await call("GET", "/api/tables/public.orders/sync", { cookie: null })).status, 403);
  assert.equal((await call("GET", "/api/tables/public.orders/sync", { cookie: `mason_dev_${ctx.port}=another` })).status, 403);
  assert.equal(checked, before, "a refused request never reaches the database");
  const missing = await call("GET", "/api/tables/public.nope/sync");
  assert.equal(missing.status, 404);
  assert.match(JSON.parse(missing.text).failure.message, /no table "public\.nope"/);
});

test("GET /api/tables/<table>/sync: its sync now (off, the default), the polls offered with a big table's cost, and Live's checks — allowed only when every one passes", async () => {
  const orders = await syncOf("public.orders");
  assert.deepEqual(orders.sync, { value: "off", from: "default" }, "a newly added table is off: nothing turns on load by itself");
  assert.deepEqual(orders.polls.map((p: { sync: string; seconds: number; cost: unknown }) => [p.sync, p.seconds, p.cost]),
    [["poll 5m", 300, null], ["poll 15m", 900, null], ["poll 1h", 3600, null], ["poll 1d", 86_400, null]], "presets only; a small table's poll costs nothing worth asking");
  assert.equal(orders.bigRows, false);
  assert.deepEqual(orders.live.checks.map((c: LiveCheck) => [c.name, c.state]), [["primary key", "ok"], ["replica identity", "ok"], ["wal_level", "ok"]]);
  assert.equal(orders.live.allowed, true);
  assert.doesNotMatch(JSON.stringify(orders), /localhost|me@|5432/, "never the database's address or user");

  const events = await syncOf("public.events");
  assert.equal(events.bigRows, true);
  // a big table's cost, before it is saved: numbers, which the page says in its own words (never the CLI's flags)
  for (const p of events.polls) {
    assert.equal(p.cost.rows, 40_000_000, p.sync);
    assert.ok(p.cost.scanSeconds > 0 && p.cost.everySeconds >= p.seconds, p.sync);
    assert.equal(p.cost.everySeconds, Math.max(p.seconds, 4 * p.cost.scanSeconds), `${p.sync}: a poll waits four times its own time`);
    assert.equal(p.cost.busyPercent, Math.round((p.cost.scanSeconds / p.cost.everySeconds) * 100), p.sync);
    assert.ok(["measured", "first-sync", "assumed"].includes(p.cost.basis), p.sync);
  }
  assert.doesNotMatch(JSON.stringify(events.polls), /--sync/, "no flag of the CLI in what the page says");

  const logs = await syncOf("public.logs");
  assert.equal(logs.live.allowed, false, "no primary key");
  assert.equal(logs.live.checks[0].name, "primary key");

  databaseChecks = [{ name: "wal_level", state: "refused", detail: "replica: logical replication needs logical. To fix: …" }, { name: "WAL cap", state: "warn", detail: "max_slot_wal_keep_size is unlimited" }];
  const refused = await syncOf("public.orders");
  assert.equal(refused.live.allowed, false);
  databaseChecks = [{ name: "WAL cap", state: "warn", detail: "max_slot_wal_keep_size is unlimited" }];
  assert.equal((await syncOf("public.orders")).live.allowed, true, "a warning refuses nothing");
  databaseChecks = [{ name: "wal_level", state: "ok", detail: "logical" }];
});

test("the database's checks run one at a time for the whole run, whoever asks", async () => {
  mostAtOnce = 0;
  await Promise.all(["public.orders", "public.events", "public.orders", "public.audit"].map((t) => syncOf(t)));
  assert.equal(mostAtOnce, 1);
});

test("a run that cannot read the database's checks refuses Live: fail closed", async () => {
  const hook = ctx.liveChecks;
  delete ctx.liveChecks;
  try {
    const r = await syncOf("public.orders");
    assert.equal(r.live.allowed, false);
    assert.equal(r.live.checks.at(-1).name, "database");
  } finally { ctx.liveChecks = hook!; }
});

test("each choice saved by POST /api/pick with keep: only the entry's sync: line written; Off, a poll, Live", async () => {
  for (const [sync, line] of [["poll 5m", "  orders:\n    sync: poll 5m\n"], ["poll 1d", "  orders:\n    sync: poll 1d\n"], ["replication", "  orders:\n    sync: replication\n"], ["off", "  orders:\n    sync: off\n"]] as const) {
    const r = await save("public.orders", sync);
    assert.equal(r.status, 200, r.text);
    assert.equal(JSON.parse(r.text).sync.value, sync);
    const text = fs.readFileSync(sourceFile, "utf8");
    assert.ok(text.includes(line), `${sync}:\n${text}`);
    assert.ok(text.includes("  logs:\n    key: [id]\n"), "every other entry as it was");
  }
  // a table added with its key: (no primary key) is polled or turned off like any other, its key kept
  const keyed = await save("public.logs", "poll 1h");
  assert.equal(keyed.status, 200, keyed.text);
  assert.ok(fs.readFileSync(sourceFile, "utf8").includes("  logs:\n    key: [id]\n    sync: poll 1h\n"), fs.readFileSync(sourceFile, "utf8"));
  fs.writeFileSync(sourceFile, FILE_TEXT);
});

test("Same as all tables (issue 1217): the choice says the sync for all tables; saved as sync: \"default\" it takes the entry's own sync: off, and the table follows the file's as that changes — Off saved on its own stays when it changes", async () => {
  const top = (sync: string | null) => FILE_TEXT.replace("tables:\n", `${sync === null ? "" : `sync: ${sync}\n`}tables:\n`);
  try {
    fs.writeFileSync(sourceFile, top("poll 1h").replace("  orders: {}\n", "  orders:\n    sync: poll 5m\n"));
    const before = await syncOf("public.orders");
    assert.deepEqual([before.sync, before.default], [{ value: "poll 5m", from: "entry" }, { value: "poll 1h", from: "file", cost: null }]);
    // a big table under a polling file: that poll's cost, as each preset's
    const big = (await syncOf("public.events")).default;
    assert.equal(big.value, "poll 1h");
    assert.equal(big.cost.rows, 40_000_000);
    assert.equal(big.cost.everySeconds, Math.max(3600, 4 * big.cost.scanSeconds));
    // saved: its own sync: line taken off, the rest as it was
    const r = await save("public.orders", "default");
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(JSON.parse(r.text).sync, { value: "poll 1h", from: "file" });
    assert.equal(fs.readFileSync(sourceFile, "utf8"), top("poll 1h"));
    assert.deepEqual((await syncOf("public.orders")).sync, { value: "poll 1h", from: "file" });
    // the state says it has no sync: of its own, beside the sync for all tables
    const state = JSON.parse((await call("GET", "/api/state")).text) as { source: { sync: unknown }; tables: Array<{ table: string; entry?: { sync?: unknown } }> };
    assert.deepEqual(state.source.sync, { default: "poll 1h", written: true, own: 0 });
    assert.equal(state.tables.find((t) => t.table === "public.orders")!.entry!.sync, null);
    // the file's changes: the table follows it, to off when the file writes none
    fs.writeFileSync(sourceFile, top("poll 15m"));
    assert.deepEqual((await syncOf("public.orders")).sync, { value: "poll 15m", from: "file" });
    fs.writeFileSync(sourceFile, top(null));
    assert.deepEqual([(await syncOf("public.orders")).sync, (await syncOf("public.orders")).default], [{ value: "off", from: "default" }, { value: "off", from: "default", cost: null }]);
    // OFF ON ITS OWN pins it: sync: off on its entry, off whatever the file's sync: becomes
    fs.writeFileSync(sourceFile, top("poll 1h"));
    assert.equal((await save("public.orders", "off")).status, 200);
    assert.ok(fs.readFileSync(sourceFile, "utf8").includes("  orders:\n    sync: off\n"), fs.readFileSync(sourceFile, "utf8"));
    fs.writeFileSync(sourceFile, fs.readFileSync(sourceFile, "utf8").replace("sync: poll 1h\n", "sync: poll 5m\n"));
    assert.deepEqual((await syncOf("public.orders")).sync, { value: "off", from: "entry" });
    const s2 = JSON.parse((await call("GET", "/api/state")).text) as { tables: Array<{ table: string; entry?: { sync?: unknown } }> };
    assert.equal(s2.tables.find((t) => t.table === "public.orders")!.entry!.sync, "off");
    // a wrong sync names default among the forms
    const wrong = await save("public.orders", "defualt");
    assert.equal(wrong.status, 400);
    assert.match(JSON.parse(wrong.text).failure.message, /defualt is not a sync — did you mean `default`\? Write default \(the file's, for all tables\), off, poll <interval>/);
  } finally { fs.writeFileSync(sourceFile, FILE_TEXT); }
});

test("Same as all tables under a file whose sync: is replication reads the database's checks again at save, as Live does: one that fails is refused, the file untouched (issue 1217)", async () => {
  // the tables replication cannot keep (logs: a key:, audit: REPLICA IDENTITY NOTHING) polled on their own entries
  const text = FILE_TEXT.replace("tables:\n", "sync: replication\ntables:\n").replace("  orders: {}\n", "  orders:\n    sync: poll 5m\n")
    .replace("    key: [id]\n", "    key: [id]\n    sync: poll 5m\n").replace("  audit: {}\n", "  audit:\n    sync: poll 5m\n");
  try {
    fs.writeFileSync(sourceFile, text);
    databaseChecks = [{ name: "replication role", state: "refused", detail: "mason_reader may not open a replication connection", sql: "ALTER ROLE mason_reader WITH REPLICATION;" }];
    const before = checked;
    const r = await save("public.orders", "default");
    assert.equal(r.status, 409, r.text);
    assert.equal(checked, before + 1, "read again at save");
    assert.equal(JSON.parse(r.text).failure.message, "orders cannot be kept current by logical replication from app: replication role");
    assert.equal(fs.readFileSync(sourceFile, "utf8"), text, "nothing written");
    // the table's own refusal is mason add's, naming the sync for all tables
    const keyless = await call("POST", "/api/pick", { body: { table: "public.logs", picked: true, sync: "default", keep: true } });
    assert.equal(keyless.status, 400, keyless.text);
    assert.match(JSON.parse(keyless.text).failure.message, /^public\.logs cannot be kept current by logical replication, the sync the sources file sets for all tables: it has no primary key/);
    databaseChecks = [{ name: "wal_level", state: "ok", detail: "logical" }];
    assert.equal((await save("public.orders", "default")).status, 200);
    assert.ok(fs.readFileSync(sourceFile, "utf8").includes("  orders: {}\n"));
  } finally { databaseChecks = [{ name: "wal_level", state: "ok", detail: "logical" }]; fs.writeFileSync(sourceFile, FILE_TEXT); }
});

test("saving Live reads the database's checks AGAIN: one that fails since the choice opened is refused in mason start's words, the file untouched", async () => {
  assert.equal((await syncOf("public.orders")).live.allowed, true, "Live allowed when the choice opened");
  try {
    databaseChecks = [{ name: "replication role", state: "refused", detail: "mason_reader may not open a replication connection", sql: "ALTER ROLE mason_reader WITH REPLICATION;" }];
    const before = checked;
    const r = await save("public.orders", "replication");
    assert.equal(r.status, 409);
    assert.equal(checked, before + 1, "read again at save");
    const f = JSON.parse(r.text).failure;
    assert.equal(f.message, "orders cannot be kept current by logical replication from app: replication role");
    assert.equal(f.why, "replication role: mason_reader may not open a replication connection (ALTER ROLE mason_reader WITH REPLICATION;)");
    assert.match(f.fix, /^poll it instead: mason add orders --sync "poll 5m"/);
    assert.equal(fs.readFileSync(sourceFile, "utf8"), FILE_TEXT, "nothing written");
    // a poll, Off, or a table already replicated: no check of the database is read for them
    assert.equal((await save("public.orders", "poll 15m")).status, 200);
    assert.equal(checked, before + 1);
    // the table's own refusal is mason add's, worded as ever
    const keyless = await save("public.logs", "replication");
    assert.equal(keyless.status, 400, keyless.text);
    assert.match(JSON.parse(keyless.text).failure.message, /^public\.logs cannot be kept current by logical replication: it has no primary key/);
  } finally { databaseChecks = [{ name: "wal_level", state: "ok", detail: "logical" }]; fs.writeFileSync(sourceFile, FILE_TEXT); }
});

test("saving Live holds a named publication to the columns of the entry the edit WILL write: a new add with --columns, and a re-add that narrows them (a review finding)", async () => {
  try {
    // a new table, its columns named: the check is asked of those two, never of every column the table has
    checkedColumns.length = 0;
    const added = await call("POST", "/api/pick", { body: { table: "public.orders2", picked: true, columns: ["id", "status"], sync: "replication" } });
    assert.equal(added.status, 200, added.text);
    assert.deepEqual(checkedColumns, [["id", "status"]]);
    assert.ok(fs.readFileSync(sourceFile, "utf8").includes("  orders2:\n    columns: [id, status]\n    sync: replication\n"), fs.readFileSync(sourceFile, "utf8"));
    // added with every column and polled; then re-added with two and Live: the two are asked, not the entry of before
    fs.writeFileSync(sourceFile, `${FILE_TEXT}  orders2: {}\n`);
    checkedColumns.length = 0;
    const narrowed = await call("POST", "/api/pick", { body: { table: "public.orders2", picked: true, columns: ["id", "status"], sync: "replication" } });
    assert.equal(narrowed.status, 200, narrowed.text);
    assert.deepEqual(checkedColumns, [["id", "status"]]);
    // only its sync changed (keep): the entry's own columns are the ones asked
    fs.writeFileSync(sourceFile, `${FILE_TEXT}  orders2:\n    columns: [id, amount]\n`);
    checkedColumns.length = 0;
    assert.equal((await save("public.orders2", "replication")).status, 200);
    assert.deepEqual(checkedColumns, [["id", "amount"]]);
    // the Sync choice asks the entry's columns as the file has them
    fs.writeFileSync(sourceFile, `${FILE_TEXT}  orders2:\n    columns: [id, status]\n`);
    checkedColumns.length = 0;
    await syncOf("public.orders2");
    assert.deepEqual(checkedColumns, [["id", "status"]]);
  } finally { fs.writeFileSync(sourceFile, FILE_TEXT); }
});

test("the sync for all tables over HTTP (issue 1218): GET /api/sync-all says the choices, GET with a sync what saving it does, POST writes the top sync: alone; a big table kept on its own entry unless ticked; read-only refused, nothing written", async () => {
  const text = FILE_TEXT.replace("tables:\n", "sync: off\ntables:\n").replace("  orders: {}\n", "  orders:\n    sync: poll 5m\n");
  try {
    fs.writeFileSync(sourceFile, text);
    const choices = await call("GET", "/api/sync-all");
    assert.equal(choices.status, 200, choices.text);
    const c = JSON.parse(choices.text);
    assert.deepEqual([c.now, c.own, c.polls], [{ value: "off", from: "file" }, ["public.orders"], ["poll 5m", "poll 15m", "poll 1h", "poll 1d"]]);
    // what saving every hour would do: events (40,000,000 rows) kept unless ticked, the others listed with their first read
    const plan = await call("GET", "/api/sync-all?sync=poll%201h");
    assert.equal(plan.status, 200, plan.text);
    const p = JSON.parse(plan.text);
    assert.deepEqual(p.tables.map((x: { table: string; big: boolean; kept: boolean }) => [x.table, x.big, x.kept]),
      [["public.events", true, true], ["public.logs", false, false], ["public.audit", false, false]]);
    assert.equal(p.changed, 2);
    assert.equal(fs.readFileSync(sourceFile, "utf8"), text, "a GET writes nothing");
    const ticked = JSON.parse((await call("GET", "/api/sync-all?sync=poll%201h&switchOwn=1&big=public.events")).text);
    assert.deepEqual(ticked.tables.map((x: { table: string; kept: boolean; after: { value: string } }) => [x.table, x.kept, x.after.value]),
      [["public.orders", false, "poll 1h"], ["public.events", false, "poll 1h"], ["public.logs", false, "poll 1h"], ["public.audit", false, "poll 1h"]]);
    // saved: the top sync: and the big table's own entry, nothing else; the state says the sync for all tables now
    const saved = await call("POST", "/api/sync-all", { body: { sync: "poll 1h", switchOwn: false, big: [] } });
    assert.equal(saved.status, 200, saved.text);
    assert.equal(fs.readFileSync(sourceFile, "utf8"), text.replace("sync: off\n", "sync: poll 1h\n").replace("  events: {}\n", "  events:\n    sync: off\n"));
    const body = JSON.parse(saved.text);
    assert.deepEqual([body.sync, body.changed, body.already, body.state.source.sync], ["poll 1h", 2, false, { default: "poll 1h", written: true, own: 2 }]);
    // a wrong body: refused in the grammar's words, nothing written
    const wrong = await call("POST", "/api/sync-all", { body: { sync: "polling" } });
    assert.equal(wrong.status, 400);
    assert.match(JSON.parse(wrong.text).failure.message, /polling is not a sync — did you mean `poll`\?/);
    // MASON_PROJECT_READONLY=1: refused, nothing written
    process.env.MASON_PROJECT_READONLY = "1";
    const before = fs.readFileSync(sourceFile, "utf8");
    try {
      const r = await call("POST", "/api/sync-all", { body: { sync: "off" } });
      assert.equal(r.status, 409);
      assert.match(JSON.parse(r.text).failure.message, /MASON_PROJECT_READONLY/);
      assert.equal(fs.readFileSync(sourceFile, "utf8"), before);
    } finally { delete process.env.MASON_PROJECT_READONLY; }
    // a page under MASON_UI_READ_ONLY=1 never saves it, unless its tables are its own (MASON_UI_READ_ONLY_ALLOW=tables)
    ctx.pageReadOnly = true;
    try {
      assert.equal((await call("POST", "/api/sync-all", { body: { sync: "off" } })).status, 403);
      assert.equal(fs.readFileSync(sourceFile, "utf8"), before);
    } finally { ctx.pageReadOnly = false; }
  } finally { fs.writeFileSync(sourceFile, FILE_TEXT); }
});

test("read-only: MASON_PROJECT_READONLY=1 refuses the save and writes nothing; the choice is still read (a GET), which the page shows without a control", async () => {
  process.env.MASON_PROJECT_READONLY = "1";
  try {
    const r = await save("public.orders", "poll 5m");
    assert.equal(r.status, 409);
    assert.match(JSON.parse(r.text).failure.message, /MASON_PROJECT_READONLY/);
    assert.equal(fs.readFileSync(sourceFile, "utf8"), FILE_TEXT);
    assert.match(JSON.parse((await call("GET", "/api/state")).text).sourcesReadOnly, /MASON_PROJECT_READONLY=1/);
  } finally { delete process.env.MASON_PROJECT_READONLY; }
});

test("read-only: a page under MASON_UI_READ_ONLY=1 may read the choice, never save it — unless MASON_UI_READ_ONLY_ALLOW=tables", async () => {
  ctx.pageReadOnly = true;
  try {
    assert.equal((await call("GET", "/api/tables/public.orders/sync")).status, 200);
    assert.equal((await save("public.orders", "poll 5m")).status, 403);
    assert.equal(fs.readFileSync(sourceFile, "utf8"), FILE_TEXT);
    ctx.pageReadOnlyAllow = ["tables"];
    assert.equal((await save("public.orders", "poll 5m")).status, 200);
  } finally { ctx.pageReadOnly = false; ctx.pageReadOnlyAllow = []; fs.writeFileSync(sourceFile, FILE_TEXT); }
});

// ------------------------------------------------------------------ Live for all tables (issue 1219)

const OWNED = TABLES.map((t, i) => ({ ...t, oid: 16384 + i }));
const asks = (tables: SourceTable[]) => tables.map((t) => ({ table: t, columns: t.columns.map((c) => c.name) }));

test("Live's checks of many tables in ONE pass: the settings and the slot read once, who owns every table in one statement; a table Mason's database user doesn't own refused in the page's words, one it can't find refused (fail closed) (issue 1219)", async () => {
  assert.equal(typeof choice.sourceLiveVerdict, "function", "src/cli/sync-choice.ts exports sourceLiveVerdict");
  const notOwned = OWNED[4]!.oid;
  const f = fakePg({}, null, (oid) => oid === notOwned ? false : oid === OWNED[1]!.oid ? undefined : true);
  const v = await choice.sourceLiveVerdict!(f.pg, asks(OWNED), { repl: OWN, streaming: false, shown: "mason/sources/app.yml" });
  assert.deepEqual(refusedNames(v.database), []);
  assert.equal(f.sent.length, 4, `the settings, the WAL rate, the slot, the owners: no statement a table\n${f.sent.join("\n")}`);
  assert.equal(f.sent.filter((s) => s.includes("relowner")).length, 1);
  assert.match(f.sent.at(-1)!, /c\.oid IN \(16384, 16385, 16386, 16387, 16388\)/);
  for (const sql of f.sent) {
    assert.match(sql.trim(), /^SELECT /, "a read");
    for (const m of sql.matchAll(/\bFROM\s+(?!now\(\))([a-z_."]+)/gi)) assert.match(m[1]!, /^pg_/, `reads ${m[1]}: only the catalog and the statistics views`);
  }
  const state = (t: SourceTable) => v.tables.get(t.source)!.map((c) => [c.name, c.state]);
  assert.deepEqual(state(OWNED[0]!), [["publication", "ok"]]);
  assert.equal(v.tables.get("public.orders")![0]!.detail, "mason_app_app, Mason's own: Mason adds orders to it");
  const mine = v.tables.get("public.orders2")!;
  assert.deepEqual(mine.map((c) => [c.name, c.state, c.detail]), [["publication", "refused",
    "Mason's database user doesn't own this table, so Mason can't add it to its own publication. Create a publication as the table's owner, then name it at the top of the sources file."]]);
  assert.deepEqual(state(OWNED[1]!), [["publication", "refused"]], "a table it could not find by its oid: could not tell, so refused");
  // the Sync choice of one table reads the same check: Live refused there too
  const one = await choice.sourceLiveChecks!(fakePg({}, null, () => false).pg, OWNED[0]!, { repl: OWN, streaming: false, columns: ["id", "name"], shown: "mason/sources/app.yml" });
  assert.deepEqual(refusedNames(one), ["publication"]);
  assert.equal(one.at(-1)!.detail, choice.NOT_OWNER_WORDS);
});

test("Live's checks of many tables under a NAMED publication in one pass: the publication read once for every table; a table it lacks refused with the ALTER PUBLICATION line for its owner, one it carries passes; a publication that does not exist refuses the database's checks (issue 1219)", async () => {
  const named = { slot: "mason_app_app", publication: "app_pub", owned: false };
  const answer = (publication: unknown) => JSON.stringify({ version: 160004, publication, others: ["other_pub"], tables: [
    { t: "public.orders", columns: ["id", "name"], in_publication: true, published: null, row_filter: null },
    { t: "public.orders2", columns: ["id", "status", "amount"], in_publication: false, published: null, row_filter: null }] });
  const over = (publication: unknown) => {
    const f = fakePg({});
    const query = f.pg.query.bind(f.pg);
    const pg = { query: async (sql: string) => {
      if (sql.includes("pg_publication_tables")) { f.sent.push(sql); return { rows: [[answer(publication)]] }; }
      if (sql === "SELECT current_setting('server_version_num')") { f.sent.push(sql); return { rows: [["160004"]] }; }
      return query(sql);
    } } as unknown as PgConnection;
    return { pg, sent: f.sent };
  };
  const f = over({ all_tables: false, publish: ["insert", "update", "delete", "truncate"] });
  const v = await choice.sourceLiveVerdict!(f.pg, asks([OWNED[0]!, OWNED[4]!]), { repl: named, streaming: false, shown: "mason/sources/app.yml" });
  assert.equal(f.sent.filter((s) => s.includes("pg_publication_tables")).length, 1, "the publication read once for both tables");
  assert.ok(!f.sent.some((s) => s.includes("relowner")), "a named publication is its owner's: who owns the tables is not asked");
  assert.deepEqual(v.tables.get("public.orders")!.map((c) => [c.state, c.detail]), [["ok", "app_pub carries orders"]]);
  const lacking = v.tables.get("public.orders2")!;
  assert.deepEqual(lacking.map((c) => [c.name, c.state]), [["publication", "refused"]]);
  assert.equal(lacking[0]!.sql, "ALTER PUBLICATION app_pub ADD TABLE public.orders2;", "Mason never alters it: its owner runs this");
  // none such: every table's refusal, among the database's own
  const gone = await choice.sourceLiveVerdict!(over(null).pg, asks([OWNED[0]!]), { repl: named, streaming: false, shown: "mason/sources/app.yml" });
  assert.deepEqual(refusedNames(gone.database), ["publication"]);
  assert.match(gone.database.at(-1)!.detail, /^publication app_pub: Found: no publication named app_pub/);
  assert.equal(gone.tables.size, 0);
});

test("Live for all tables over HTTP (issue 1219): every added table's checks read in ONE call; a table a named publication lacks keeps its sync on its own entry and is listed with the ALTER PUBLICATION line, as is one with no key or REPLICA IDENTITY NOTHING; POST writes sync: replication at the top and their entries alone", async () => {
  const lacks = { name: "publication", state: "refused" as const, detail: "publication app_pub: public.events is not published", sql: "ALTER PUBLICATION app_pub ADD TABLE public.events;" };
  try {
    tableChecks.set("public.orders", [{ name: "publication", state: "ok", detail: "app_pub carries orders" }]);
    tableChecks.set("public.events", [lacks]);
    databaseChecks = [{ name: "wal_level", state: "ok", detail: "logical" }, { name: "WAL cap", state: "warn", detail: "max_slot_wal_keep_size is unlimited" }];
    const before = checked;
    checkedColumns.length = 0;
    const plan = await call("GET", "/api/sync-all?sync=replication");
    assert.equal(plan.status, 200, plan.text);
    assert.equal(checked, before + 1, "one read of the checks for every table");
    assert.deepEqual(checkedColumns, [["id", "name"], ["id", "name"], ["id", "name"], ["id", "name"]], "each added table, with the columns its entry syncs");
    const p = JSON.parse(plan.text);
    assert.deepEqual(p.tables.map((x: { table: string; kept: boolean; after: { value: string; from: string }; cannotLive: Array<{ name: string }> | null }) => [x.table, x.kept, x.after.value, x.after.from, x.cannotLive?.map((c) => c.name) ?? null]), [
      ["public.orders", false, "replication", "file", null],
      ["public.events", true, "off", "entry", ["publication"]],
      ["public.logs", true, "off", "entry", ["primary key"]],
      ["public.audit", true, "off", "entry", ["replica identity"]],
    ]);
    assert.deepEqual(p.tables[1].cannotLive, [lacks], "the line for the database's owner to run, as the check says it");
    assert.equal(p.changed, 1);
    assert.equal(p.tables[0].firstPoll.rows, 3, "a table switched to Live is caught up by one read: its size said before saving");
    assert.deepEqual(p.live.map((c: LiveCheck) => [c.name, c.state]), [["wal_level", "ok"], ["WAL cap", "warn"]]);
    assert.equal(fs.readFileSync(sourceFile, "utf8"), FILE_TEXT, "a GET writes nothing");
    // saved: read again, and the tables that can't use Live keep their sync, written on their own entries
    const saved = await call("POST", "/api/sync-all", { body: { sync: "replication", switchOwn: false, big: [] } });
    assert.equal(saved.status, 200, saved.text);
    assert.equal(checked, before + 2, "read again at the save");
    assert.equal(fs.readFileSync(sourceFile, "utf8"), FILE_TEXT.replace("tables:\n", "sync: replication\ntables:\n").replace("  events: {}\n", "  events:\n    sync: off\n")
      .replace("    key: [id]\n", "    key: [id]\n    sync: off\n").replace("  audit: {}\n", "  audit:\n    sync: off\n"));
    assert.deepEqual(JSON.parse(saved.text).state.source.sync, { default: "replication", written: true, own: 3 });
  } finally { tableChecks.clear(); databaseChecks = [{ name: "wal_level", state: "ok", detail: "logical" }]; fs.writeFileSync(sourceFile, FILE_TEXT); }
});

test("Live for all tables with no publication named: a table Mason's database user doesn't own is refused Live before saving, with the reason, and keeps its sync (issue 1219)", async () => {
  const notOwner = { name: "publication", state: "refused" as const, detail: "Mason's database user doesn't own this table, so Mason can't add it to its own publication. Create a publication as the table's owner, then name it at the top of the sources file." };
  const text = FILE_TEXT.replace("  logs:\n    key: [id]\n", "").replace("  audit: {}\n", "");
  try {
    fs.writeFileSync(sourceFile, text);
    tableChecks.set("public.events", [notOwner]);
    const p = JSON.parse((await call("GET", "/api/sync-all?sync=replication")).text);
    assert.deepEqual(p.tables.map((x: { table: string; kept: boolean; cannotLive: LiveCheck[] | null }) => [x.table, x.kept, x.cannotLive]),
      [["public.orders", false, null], ["public.events", true, [notOwner]]]);
    assert.equal((await call("POST", "/api/sync-all", { body: { sync: "replication" } })).status, 200);
    assert.equal(fs.readFileSync(sourceFile, "utf8"), text.replace("tables:\n", "sync: replication\ntables:\n").replace("  events: {}\n", "  events:\n    sync: off\n"));
  } finally { tableChecks.clear(); fs.writeFileSync(sourceFile, FILE_TEXT); }
});

test("Live for all tables refused by one of the database's own checks: the choices say Live can't be chosen and why; what it would do and its save refused with the reasons and the fix, nothing written — but a file already Live that switches no table is no refusal (issue 1219)", async () => {
  const role = { name: "replication role", state: "refused" as const, detail: "mason_reader may not open a replication connection", sql: "ALTER ROLE mason_reader WITH REPLICATION;" };
  try {
    databaseChecks = [{ name: "wal_level", state: "ok", detail: "logical" }, role];
    const choices = JSON.parse((await call("GET", "/api/sync-all")).text);
    assert.deepEqual(choices.live, { allowed: false, checks: databaseChecks });
    for (const r of [await call("GET", "/api/sync-all?sync=replication"), await call("POST", "/api/sync-all", { body: { sync: "replication" } })]) {
      assert.equal(r.status, 409, r.text);
      const f = JSON.parse(r.text).failure;
      assert.equal(f.message, "the database can't keep tables current by logical replication, so Live can't be the sync for all tables");
      assert.equal(f.why, "replication role: mason_reader may not open a replication connection (ALTER ROLE mason_reader WITH REPLICATION;)");
      assert.match(f.fix, /^fix the database as said, then choose Live again; or choose Off or a poll for all tables/);
    }
    assert.equal(fs.readFileSync(sourceFile, "utf8"), FILE_TEXT, "nothing written");
    // already Live for all tables: nothing switches, so nothing is refused (the dialog's Review of the current choice)
    const live = FILE_TEXT.replace("tables:\n", "sync: replication\ntables:\n").replace("    key: [id]\n", "    key: [id]\n    sync: off\n").replace("  audit: {}\n", "  audit:\n    sync: off\n");
    fs.writeFileSync(sourceFile, live);
    const same = await call("GET", "/api/sync-all?sync=replication");
    assert.equal(same.status, 200, same.text);
    assert.deepEqual([JSON.parse(same.text).changed, JSON.parse(same.text).tables], [0, []]);
    assert.equal(JSON.parse((await call("GET", "/api/sync-all")).text).now.value, "replication");
  } finally { databaseChecks = [{ name: "wal_level", state: "ok", detail: "logical" }]; fs.writeFileSync(sourceFile, FILE_TEXT); }
});

test("Live for all tables in a run that cannot read the database's checks: refused, fail closed (issue 1219)", async () => {
  const hook = ctx.liveChecks;
  delete ctx.liveChecks;
  try {
    assert.equal(JSON.parse((await call("GET", "/api/sync-all")).text).live.allowed, false);
    assert.equal((await call("POST", "/api/sync-all", { body: { sync: "replication" } })).status, 409);
    assert.equal(fs.readFileSync(sourceFile, "utf8"), FILE_TEXT);
  } finally { ctx.liveChecks = hook!; }
});
