/**
 * A TABLE'S SYNC CHOICE ON THE WEB PAGE'S TABLES (issue 840; src/web/pages/tables.js): every added table says its sync on
 * its note — Off, Every 5 minutes, Live (replication) — and, where the page may edit the sources file, opens a dialog
 * beside it: Off, a poll at each preset (each saying it scans the whole table at that interval, a big table's cost asked
 * before saving), or Live, chosen only when every check passes, else shown disabled with each failing check in the
 * server's words and the SQL that fixes it, a warning asked before saving, and what Live keeps on the database said. A
 * choice is saved by `POST api/pick` `{ table, picked, sync, keep }` (`mason add <table> --sync …`), its refusal shown as
 * the run words it. Read-only, the words alone. The renderers run on the server's own state (`runState`), the app over a
 * fake `fetch`, asserting on what the page WROTE.
 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { runState, type RunContext } from "../src/cli/run-server.ts";
import { parseSource, type SourceTable } from "../src/cli/preflight.ts";
import { parseSourceText } from "../src/cli/sources.ts";
import type { CopyState } from "../src/duck/sync.ts";

const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "web");
// imported when the tests run: at a commit without them the file still loads, and each test fails by name
const tables = await import(path.join(WEB, "pages", "tables.js") as string).catch(() => ({})) as Record<string, unknown>;
const appModule = await import(path.join(WEB, "app.js") as string).catch(() => ({})) as Record<string, unknown>;
const fn = <F>(m: Record<string, unknown>, name: string): F => { assert.equal(typeof m[name], "function", `exports ${name}`); return m[name] as F; };
const renderTables = (s: unknown, ui: Record<string, unknown> = {}): string => fn<(s: unknown, ui: unknown) => string>(tables, "renderTables")(s, ui);
const renderSyncChoice = (t: unknown, c: unknown, ask: string | null = null): string => fn<(t: unknown, c: unknown, a: string | null) => string>(tables, "renderSyncChoice")(t, c, ask);

const textOf = (html: string): string => html.replace(/<wbr>/g, "").replace(/<[^>]*>/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"")
  .replace(/&#39;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
/** The popover beside an element (`pop` of src/web/shared.js), or "". */
const popOf = (html: string, anchor: string): string => {
  const at = html.indexOf(`data-anchor="${anchor}"`);
  if (at < 0) return "";
  const start = html.lastIndexOf("<div", at);
  let depth = 0;
  const tag = /<\/?div\b[^>]*>/g;
  tag.lastIndex = start;
  for (let t = tag.exec(html); t !== null; t = tag.exec(html)) {
    depth += t[0].startsWith("</") ? -1 : 1;
    if (depth === 0) return html.slice(start, tag.lastIndex);
  }
  return "";
};

// ------------------------------------------------------------------ fixtures: the server's state over synthetic copies

const col = (name: string, type = "text") => ({ name, type, notNull: false, comment: null });
const table = (name: string, rows: number): SourceTable => ({ source: `public.${name}`, schema: "public", table: name, key: ["id"], rows, bytes: 8192, comment: null,
  columns: [col("id", "bigint"), col("name")], foreignKeys: [] });
const TABLES = [table("customers", 1200), table("orders", 40_000_000), table("events", 3000), table("audit", 50)];
const parsed = parseSource("postgres://shop:secret@db.example.com:5432/shop");
const source = "source" in parsed ? parsed.source : assert.fail(parsed.problem);
const FILE = parseSourceText("kind: postgres\nurl: x\ntables:\n  customers: {}\n  orders:\n    sync: poll 5m\n  events:\n    sync: replication\n", "shop", "/app/mason/sources/shop.yml");
assert.ok(!("problems" in FILE));
const at = "2026-11-11T09:00:00.000Z";
const copied = (s: string, rows: number, kept: CopyState["kept"]): CopyState => ({ source: s, phase: "copied", rows, bytes: 1, seconds: 1, copiedAt: at, error: null, ...(kept ? { kept } : {}) });
const COPIES = [copied("public.customers", 1200, { by: "poll", sync: { mode: "off" }, syncedAt: at, nextAt: null }),
  copied("public.orders", 40_000_000, { by: "poll", sync: { mode: "poll", every: "5m", seconds: 300 }, syncedAt: at, nextAt: at }),
  copied("public.events", 3000, { by: "replication", slot: "mason_shop", state: "streamed", why: null, position: "0/1", lastCommit: null, notRunning: null, syncedAt: at })];
function stateOf(o: { pageReadOnly?: boolean; allow?: string[]; sourcesReadOnly?: string } = {}): Record<string, unknown> {
  const ctx = {
    source, facts: () => ({ version: 160000, versionText: "16.4", standby: false, tables: TABLES, systemIdentifier: null }), warnings: [],
    replication: () => ({ slot: "mason_shop", publication: "mason_shop", owned: true }), page: true,
    ...(o.pageReadOnly ? { pageReadOnly: true, pageReadOnlyAllow: o.allow ?? [] } : {}),
    users: { file: "/app/.mason/users.json", apiKey: "k".repeat(32), database: "shop", postgresUrl: "postgresql://127.0.0.1:5433/shop" },
    folder: () => "/app/mason", root: "/app", home: "/app/.mason", version: "0.9.0", startedAt: Date.parse(at),
    sources: () => ({ file: FILE, problem: null }), listener: { openSessions: () => ({ open: 0, byClient: [] }) },
    duck: { file: "/app/.mason/duck.db", requests: { days: 7 }, restarts: () => [], disk: () => ({ path: "/app/.mason", freeBytes: null, projectedBytes: null }) },
  } as unknown as RunContext;
  const s = JSON.parse(JSON.stringify(runState(ctx, COPIES, null, Date.parse(at)))) as Record<string, unknown>;
  return o.sourcesReadOnly ? { ...s, sourcesReadOnly: o.sourcesReadOnly, sourcesReadOnlyKind: "deployed" } : s;
}
const STATE = stateOf();
const tableOf = (name: string) => (STATE.tables as Array<{ table: string }>).find((t) => t.table === name)!;

/** `GET api/tables/<table>/sync`'s answer (src/cli/sync-choice.ts SyncChoice). */
type Cost = (seconds: number) => Record<string, unknown>;
const POLLS = (cost: Cost | null) => ([["poll 5m", 300], ["poll 15m", 900], ["poll 1h", 3600], ["poll 1d", 86_400]] as const).map(([sync, seconds]) => ({ sync, seconds, cost: cost ? cost(seconds) : null }));
const PASSING = [{ name: "primary key", state: "ok", detail: "id" }, { name: "replica identity", state: "ok", detail: "DEFAULT (its primary key)" },
  { name: "wal_level", state: "ok", detail: "logical" }, { name: "replication role", state: "ok", detail: "mason_reader may replicate (REPLICATION)" },
  { name: "WAL cap", state: "ok", detail: "max_slot_wal_keep_size = 4GB" }];
const choiceOf = (name: string, o: { sync?: string; checks?: unknown[]; cost?: Cost | null; big?: boolean } = {}) => {
  const checks = (o.checks ?? PASSING) as Array<{ state: string }>;
  return { table: name, sync: { value: o.sync ?? "off", from: o.sync ? "entry" : "default" }, rows: 1200, polls: POLLS(o.cost ?? null), bigRows: o.big ?? false,
    live: { allowed: checks.every((c) => c.state !== "refused"), checks } };
};
/** A big table's cost at each interval, as src/cli/source-edit.ts pollLoad answers it: a scan of `scan` seconds, a poll
 *  waiting four times that. */
const costOf = (scan: number, basis = "assumed"): Cost => (seconds) => {
  const every = Math.max(seconds, 4 * scan);
  return { rows: 40_000_000, scanSeconds: scan, everySeconds: every, busyPercent: Math.round((scan / every) * 100), basis, rowsPerSecond: 1_800_000 };
};
const COST = costOf(22);
const LEAD = "orders has about 40,000,000 rows. Each scheduled sync scans the whole table on your database, about 22 seconds a scan (a rough guess, since nothing is measured yet).";
/** Each check that refuses Live the issue names, in the server's words (src/cli/replication-checks.ts, sync-choice.ts). */
const FAILING = [
  { name: "primary key", state: "refused", detail: "it has no primary key, so logical replication cannot apply its changes by its key — poll it instead, or keep its sync off" },
  { name: "wal_level", state: "refused", detail: "replica: logical replication needs logical. To fix: set wal_level = logical (ALTER SYSTEM SET wal_level = logical, or postgresql.conf; a managed Postgres: its parameter or flag of that name), then restart Postgres." },
  { name: "replication role", state: "refused", detail: "mason_reader may not open a replication connection", sql: "ALTER ROLE mason_reader WITH REPLICATION;" },
  { name: "slot", state: "refused", detail: "every replication slot is taken (10 of max_replication_slots 10): raise max_replication_slots (a restart), or drop a slot nobody reads" },
  { name: "standby", state: "refused", detail: "a read replica on Postgres 15.4: logical decoding on a standby needs Postgres 16. Point Mason at the primary, upgrade the replica, or poll the table" },
];

// ------------------------------------------------------------------ the list

test("every added table says its sync in its Sync column, in the page's words, and opens its choice there; one not added has none (issue 1110)", () => {
  const html = renderTables(STATE);
  const text = textOf(html);
  // in its column, under the header Sync, its words alone; in the note (shown where the column gave way) "Sync: …"
  assert.match(text, /public\.customers Synced .* All columns Off , all tables .* Remove All columns Sync: Off , all tables public\.orders /);
  assert.match(text, /public\.orders Synced .* All columns Every 5 minutes , this table only .* Remove All columns Sync: Every 5 minutes , this table only public\.events /);
  assert.match(text, /public\.events Synced .* All columns Live \(replication\) , this table only .* Remove All columns Sync: Live \(replication\) , this table only/);
  for (const t of ["public.customers", "public.orders", "public.events"]) {
    const q = t.replace(".", "\\.");
    assert.match(html, new RegExp(`<td class="sync"><button type="button" class="small link syncnow" id="sync-tables-${q}" data-choose-sync="${q}"`), `${t}: its Sync cell`);
    assert.match(html, new RegExp(`<span class="fold f-sync"><button type="button" class="small link syncnow" id="sync-note-tables-${q}" data-choose-sync="${q}"`), `${t}: the same, in its note`);
  }
  assert.ok(!html.includes('data-choose-sync="public.audit"'), "no choice for a table not added");
});

test("read-only: no choice where the project's files are read-only or the page may not edit tables — the sync said alone, the reason its title and above the list", () => {
  const why = "The project's files are read-only here (MASON_PROJECT_READONLY=1). Run mason add or mason remove in your project, commit the change, and deploy it.";
  // each state, and the note it says above the list: the project's files read-only (the server's reason, and how to
  // deploy), or the page read-only (MASON_UI_READ_ONLY=1, which a deploy does not undo)
  const pageNote = "Tables are not added, removed or synced from this page: the web page is read-only here (MASON_UI_READ_ONLY=1).";
  const cases: Array<[Record<string, unknown>, string]> = [
    [stateOf({ sourcesReadOnly: why }), `You can't add or remove tables from this page. ${why} Read how to change a deployed project .`],
    [stateOf({ pageReadOnly: true }), pageNote], [stateOf({ pageReadOnly: true, allow: ["users"] }), pageNote]];
  for (const [s, note] of cases) {
    const html = renderTables(s, { syncOpen: "public.customers", syncChoice: choiceOf("public.customers") });
    assert.ok(!html.includes("data-choose-sync"), "no button");
    assert.ok(!html.includes("data-sync-form") && !html.includes("data-save-sync"), "no dialog, even one the model says is open");
    assert.match(html, /<td class="sync"><span class="syncnow dim" title="[^"]+">Off<span class="sync-from"><span class="sr">, <\/span>all tables<\/span><\/span><\/td>/);
    assert.match(html, /<span class="fold f-sync"><span class="syncnow dim" title="[^"]+">Sync: Off<span class="sync-from">, all tables<\/span><\/span><\/span>/);
    assert.ok(textOf(html).includes(note), `the reason, above the list: ${note}`);
    const other = note === pageNote ? "You can't add or remove tables" : "Tables are not added, removed or synced";
    assert.ok(!textOf(html).includes(other), `only its own note: not "${other}"`);
  }
  assert.ok(renderTables(stateOf({ sourcesReadOnly: why })).includes(`title="${why.replace(/'/g, "&#39;")}">Sync: Off`));
  // a read-only page that still edits its tables (MASON_UI_READ_ONLY_ALLOW=tables) offers the choice
  assert.ok(renderTables(stateOf({ pageReadOnly: true, allow: ["tables"] })).includes('data-choose-sync="public.customers"'));
});

test("the Sync column says where each table's sync comes from — Every hour, all tables; Off, this table only — from the state's own sync: of its entry, read-only too (issue 1217)", () => {
  // the file polls every table hourly; orders is off on its own entry, customers follows the file
  const file = parseSourceText("kind: postgres\nurl: x\nsync: poll 1h\ntables:\n  customers: {}\n  orders:\n    sync: off\n", "shop", "/app/mason/sources/shop.yml");
  assert.ok(!("problems" in file));
  const ctx = {
    source, facts: () => ({ version: 160000, versionText: "16.4", standby: false, tables: TABLES, systemIdentifier: null }), warnings: [],
    replication: () => null, page: true, users: { file: "/app/.mason/users.json", apiKey: "k".repeat(32), database: "shop", postgresUrl: "postgresql://127.0.0.1:5433/shop" },
    folder: () => "/app/mason", root: "/app", home: "/app/.mason", version: "0.9.0", startedAt: Date.parse(at),
    sources: () => ({ file, problem: null }), listener: { openSessions: () => ({ open: 0, byClient: [] }) },
    duck: { file: "/app/.mason/duck.db", requests: { days: 7 }, restarts: () => [], disk: () => ({ path: "/app/.mason", freeBytes: null, projectedBytes: null }) },
  } as unknown as RunContext;
  const copies = [copied("public.customers", 1200, { by: "poll", sync: { mode: "poll", every: "1h", seconds: 3600 }, syncedAt: at, nextAt: at }),
    copied("public.orders", 40_000_000, { by: "poll", sync: { mode: "off" }, syncedAt: at, nextAt: null })];
  const state = JSON.parse(JSON.stringify(runState(ctx, copies, null, Date.parse(at)))) as { source: { sync: unknown }; tables: Array<{ table: string; entry?: { sync: unknown } }> };
  assert.deepEqual(state.source.sync, { default: "poll 1h", written: true, own: 1 }, "the sync for all tables");
  assert.deepEqual(state.tables.filter((t) => t.entry).map((t) => [t.table, t.entry!.sync]), [["public.customers", null], ["public.orders", "off"]], "each entry's own sync:, or null");
  const syncFrom = fn<(t: unknown) => string | null>(tables, "syncFrom");
  assert.deepEqual(state.tables.map((t) => syncFrom(t)), ["all tables", "this table only", null, null], "a table not added says nothing");
  const text = textOf(renderTables(state));
  assert.match(text, /public\.customers Synced .* All columns Every hour , all tables .* Remove All columns Sync: Every hour , all tables public\.orders /);
  assert.match(text, /public\.orders Synced .* All columns Off , this table only .* Remove All columns Sync: Off , this table only /);
  // in the column the origin is a line of its own under the words (app.css), and the same in the note
  const html = renderTables(state);
  assert.match(html, /<td class="sync"><button [^>]*id="sync-tables-public\.orders"[^>]*>Off<span class="sync-from"><span class="sr">, <\/span>this table only<\/span><\/button><\/td>/);
  const css = fs.readFileSync(path.join(WEB, "app.css"), "utf8");
  assert.match(css, /table\.catalog td\.sync \.syncnow \.sync-from \{ display: block; \}/);
  // read-only: the same words, dim, no button
  const ro = renderTables({ ...state, sourcesReadOnly: "The project's files are read-only here (MASON_PROJECT_READONLY=1).", sourcesReadOnlyKind: "deployed" });
  assert.match(ro, /<td class="sync"><span class="syncnow dim" title="[^"]+">Every hour<span class="sync-from"><span class="sr">, <\/span>all tables<\/span><\/span><\/td>/);
  // an older run that says no entry's sync: the words alone
  const older = { ...state, tables: state.tables.map((t) => t.entry ? { ...t, entry: { ...t.entry, sync: undefined } } : t) };
  assert.ok(!renderTables(JSON.parse(JSON.stringify(older))).includes("sync-from"));
});

// ------------------------------------------------------------------ the dialog

test("the choice: Off checked for a table on the default, each poll saying it scans the whole table at its interval, Live allowed when every check passes, and what Live keeps on the database", () => {
  const html = renderSyncChoice(tableOf("public.customers"), choiceOf("public.customers"));
  const text = textOf(html);
  assert.match(html, /<input type="radio" name="sync" value="off" checked>/, "Off: the default, nothing turns on load by itself");
  assert.equal([...html.matchAll(/ checked/g)].length, 1);
  for (const [value, words] of [["poll 5m", "5 minutes"], ["poll 15m", "15 minutes"], ["poll 1h", "hour"], ["poll 1d", "day"]]) {
    assert.match(html, new RegExp(`value="${value}">`));
    assert.ok(text.includes(`Scans the whole table on your database every ${words}.`), words);
  }
  assert.match(html, /<input type="radio" name="sync" value="replication">/, "Live may be chosen");
  assert.ok(text.includes("Live (replication) Changes stream from your database's change log. No scans."));
  assert.ok(text.includes(tables.LIVE_SLOT_WORDS as string), "what the slot holds if Mason stops reading");
  assert.match(tables.LIVE_SLOT_WORDS as string, /^Live keeps a replication slot on your database\. While Mason is not reading it \(stopped or down\), the slot keeps all the WAL/);
  assert.match(text, /The checks that pass \(5\)/, "the passing checks behind a closed details");
  assert.ok(!text.includes("Live cannot be chosen"));
  // its sync now is the one checked, and an interval the page does not offer is kept as a choice of its own
  assert.match(renderSyncChoice(tableOf("public.orders"), choiceOf("public.orders", { sync: "poll 5m" })), /value="poll 5m" checked>/);
  const odd = renderSyncChoice(tableOf("public.orders"), choiceOf("public.orders", { sync: "poll 30s" }));
  assert.match(odd, /value="poll 30s" checked>/);
  assert.ok(textOf(odd).includes("Every 30 seconds (current)"));
});

test("Live greyed out with each failing check named in the server's words and the SQL that fixes it: no key, wal_level, no REPLICATION, no free slot, a standby before 16", () => {
  for (const failing of FAILING) {
    const html = renderSyncChoice(tableOf("public.customers"), choiceOf("public.customers", { checks: [...PASSING.slice(2), failing] }));
    const text = textOf(html);
    assert.match(html, /<label class="choice disabled"><input type="radio" name="sync" value="replication" disabled>/, failing.name);
    assert.ok(text.includes(`Live cannot be chosen: ${failing.name}.`), text);
    assert.ok(text.includes(`fails ${failing.name} ${failing.detail}`), `${failing.name}: its words as the server says them`);
    if (failing.sql) assert.ok(html.includes(`<pre class="sql"><code>${failing.sql}</code></pre>`), "the SQL that fixes it");
  }
  // all at once: each named
  const all = textOf(renderSyncChoice(tableOf("public.customers"), choiceOf("public.customers", { checks: FAILING })));
  assert.ok(all.includes(`Live cannot be chosen: ${FAILING.map((c) => c.name).join(", ")}.`));
  // the page re-decides nothing: allowed is the server's
  assert.match(renderSyncChoice(tableOf("public.customers"), { ...choiceOf("public.customers"), live: { allowed: false, checks: [] } }), /value="replication" disabled>/);
});

/** A Sync choice as a run that says the sync for all tables answers it (issue 1217): `all` that sync, and the table's
 *  own (`own`) or none (it follows `all`). */
const choiceWith = (name: string, all: string, o: { own?: string; checks?: unknown[]; cost?: Cost | null; big?: boolean; allCost?: Record<string, unknown> | null } = {}) => {
  const c = choiceOf(name, { ...(o.own ? { sync: o.own } : {}), ...(o.checks ? { checks: o.checks } : {}), ...(o.cost !== undefined ? { cost: o.cost } : {}), ...(o.big !== undefined ? { big: o.big } : {}) });
  return { ...c, sync: o.own ? { value: o.own, from: "entry" } : { value: all, from: "file" }, default: { value: all, from: "file", cost: o.allCost ?? null } };
};

test("the choice: Same as all tables first, current while the table has no sync: of its own; \"Or set this table on its own:\" above the rest, each current only as the table's own (issue 1217)", () => {
  const follows = renderSyncChoice(tableOf("public.customers"), choiceWith("public.customers", "poll 1h"));
  const text = textOf(follows);
  assert.match(text, /^How Mason keeps customers up to date after its first sync Same as all tables, now Every hour \(current\) Follows the sync set for all tables at the top of the sources file\. When that changes, this table changes with it\. Or set this table on its own: Off /, text);
  assert.match(follows, /<input type="radio" name="sync" value="default" checked>/);
  assert.equal([...follows.matchAll(/ checked/g)].length, 1, "one ticked");
  assert.equal(text.split("(current)").length - 1, 1, "one current");
  assert.ok(text.includes(" Every hour Scans the whole table on your database every hour.") && !text.includes("Every hour (current) Scans"), "the hourly poll the table follows is not its own");
  // Off on its own: Off is the current one, Same as all tables offered beside it
  const pinned = renderSyncChoice(tableOf("public.customers"), choiceWith("public.customers", "poll 1h", { own: "off" }));
  assert.match(pinned, /value="off" checked>/);
  assert.match(textOf(pinned), /Same as all tables, now Every hour Follows .* Or set this table on its own: Off \(current\) Synced once\./);
  // its own at an interval the page does not offer: kept as a choice of its own; following one, it is not offered
  assert.ok(textOf(renderSyncChoice(tableOf("public.orders"), choiceWith("public.orders", "poll 1h", { own: "poll 30s" }))).includes("Every 30 seconds (current)"));
  assert.ok(!textOf(renderSyncChoice(tableOf("public.orders"), choiceWith("public.orders", "poll 30s"))).includes("Every 30 seconds Scans"), "the file's 30 s is Same as all tables");
  // the file writes no sync: the one for all tables is Off
  assert.match(textOf(renderSyncChoice(tableOf("public.customers"), { ...choiceOf("public.customers"), default: { value: "off", from: "default", cost: null } })), /Same as all tables, now Off \(current\)/);
  // a big table under a polling file: that poll's cost under it, and asked before saving
  const big = renderSyncChoice(tableOf("public.orders"), choiceWith("public.orders", "poll 1h", { own: "off", big: true, cost: COST, allCost: COST(3600) }));
  assert.match(big, /Same as all tables, now Every hour<\/span><\/span><span class="choice-what">[^<]*<\/span><span class="choice-cost">One connection to your database is busy about 1% of the time\.<\/span>/);
});

test("Same as all tables greyed out when the sync for all tables is Live and this table fails a Live check, with the checks it fails (issue 1217)", () => {
  const failing = [...PASSING.slice(2), FAILING[0]!];
  const html = renderSyncChoice(tableOf("public.customers"), choiceWith("public.customers", "replication", { own: "poll 5m", checks: failing }));
  assert.match(html, /<label class="choice disabled"><input type="radio" name="sync" value="default" disabled>/);
  assert.ok(textOf(html).includes("Same as all tables, now Live (replication) Follows the sync set for all tables at the top of the sources file. When that changes, this table changes with it. " +
    "Not available: the sync for all tables is Live, and customers can't be kept Live (primary key). The checks below say why."), textOf(html));
  assert.match(html, /value="replication" disabled>/, "Live itself greyed out too");
  // every check passing: offered
  assert.match(renderSyncChoice(tableOf("public.customers"), choiceWith("public.customers", "replication", { own: "poll 5m" })), /<label class="choice"><input type="radio" name="sync" value="default">/);
  // a poll for all tables is never greyed out by Live's checks
  assert.match(renderSyncChoice(tableOf("public.customers"), choiceWith("public.customers", "poll 1h", { own: "off", checks: failing })), /<input type="radio" name="sync" value="default">/);
});

test("Same as all tables asks what the sync for all tables would ask — a big table's poll with its cost, Live with a warning — unless the table follows it already (issue 1217)", () => {
  const syncQuestion = fn<(c: unknown, v: string) => { lines: string[]; ask: string; yes: string } | null>(tables, "syncQuestion");
  const big = choiceWith("public.orders", "poll 1h", { own: "off", big: true, cost: COST, allCost: COST(3600) });
  assert.deepEqual(syncQuestion(big, "default"), { lines: [LEAD, "One connection to your database is busy about 1% of the time."],
    ask: "Scan all of orders on your database every hour, the same as all tables?", yes: "Use the sync for all tables" });
  assert.equal(syncQuestion(choiceWith("public.orders", "poll 1h", { big: true, cost: COST, allCost: COST(3600) }), "default"), null, "following it already: nothing changes");
  assert.equal(syncQuestion(choiceWith("public.customers", "poll 1h", { own: "off" }), "default"), null, "a small table: saved at once");
  const warn = [...PASSING.slice(0, 4), { name: "WAL cap", state: "warn", detail: "max_slot_wal_keep_size is unlimited" }];
  assert.deepEqual(syncQuestion(choiceWith("public.customers", "replication", { own: "off", checks: warn }), "default"), { lines: ["WAL cap: max_slot_wal_keep_size is unlimited"],
    ask: "Keep customers up to date by logical replication, the same as all tables, with this warning?", yes: "Use the sync for all tables" });
});

test("the app: Same as all tables saved by POST api/pick { sync: \"default\" }, then the state read again; the answer says it is the same as all tables (issue 1217)", async () => {
  const { run, app, call } = await appOver();
  run.answers.set("GET api/tables/public.orders/sync", run.json(choiceWith("public.orders", "poll 1h", { own: "poll 5m" })));
  run.answers.set("POST api/pick", run.json({ table: "public.orders", file: "/app/mason/sources/shop.yml", entry: "orders", columns: null, exclude: [], key: null, addedKey: [], skippedSecrets: [],
    already: false, sync: { value: "poll 1h", from: "file" }, bigOff: false, notReplicated: null, pollCost: null }));
  await call("chooseSync", "public.orders");
  run.asked.length = 0;
  assert.equal(await call<Promise<boolean>>("chooseSyncValue", "public.orders", "default"), true);
  assert.deepEqual(run.asked, [`POST api/pick ${JSON.stringify({ table: "public.orders", picked: true, sync: "default", keep: true })}`, "GET api/state"]);
  const said = textOf(popOf(app.view().tables!, "sync-tables-public.orders"));
  assert.equal(said, "Saved orders's sync: the same as all tables. Its sync is every hour: after its first sync, Mason checks it for changes on that schedule. Dismiss");
});

test("asked before saving: a big table's poll with its cost; Live with a warning, the warning said", () => {
  const syncQuestion = fn<(c: unknown, v: string) => { lines: string[]; ask: string; yes: string } | null>(tables, "syncQuestion");
  const big = choiceOf("public.orders", { big: true, cost: COST, sync: "poll 5m" });
  assert.equal(syncQuestion(choiceOf("public.customers"), "poll 5m"), null, "a small table's poll is saved at once");
  assert.equal(syncQuestion(big, "off"), null);
  const HOUR = "One connection to your database is busy about 1% of the time.";
  assert.deepEqual(syncQuestion(big, "poll 1h"), { lines: [LEAD, HOUR], ask: "Scan all of orders on your database every hour?", yes: "Poll it every hour" });
  const asked = textOf(renderSyncChoice(tableOf("public.orders"), big, "poll 1h"));
  assert.ok(asked.startsWith(`${LEAD} ${HOUR} Scan all of orders on your database every hour? Poll it every hour Back Cancel`), asked);
  // in the choice: what every interval shares said ONCE, over the choices; each interval's own share under it
  const choice = renderSyncChoice(tableOf("public.orders"), big);
  assert.equal(choice.split("has about 40,000,000 rows").length - 1, 1, "the table's rows and a scan's length said once");
  assert.match(textOf(choice), new RegExp(`^How Mason keeps orders up to date after its first sync ${LEAD.replace(/[.()]/g, "\\$&")} Off `));
  assert.ok(textOf(choice).includes("Every 15 minutes Scans the whole table on your database every 15 minutes. One connection to your database is busy about 2% of the time."));
  assert.ok(textOf(choice).includes("Every day Scans the whole table on your database every day. One connection to your database is busy less than 1% of the time."));
  assert.doesNotMatch(choice, /--sync|stretched|backend/, "the page's words, never the CLI's");
  assert.match(choice, /<span class="choice-cost">One connection[^<]*about 7%/, "under 10 %: quiet");
  // a scan long enough to stretch the interval says so, and a share of 10 % or more is in the warning colour
  const slow = renderSyncChoice(tableOf("public.orders"), choiceOf("public.orders", { big: true, cost: costOf(100, "first-sync"), sync: "poll 5m" }));
  assert.match(textOf(slow), /about 2 minutes a scan \(estimated from how fast its first sync read it\)/);
  assert.match(slow, /<span class="choice-cost high">It runs every 7 minutes at most, since a scan waits four times its own length\. One connection to your database is busy about 25% of the time\.<\/span>/);
  // a short scan is said plainly: "under a second", never "about 0 seconds"; one second is singular
  const quick = textOf(renderSyncChoice(tableOf("public.orders"), choiceOf("public.orders", { big: true, cost: costOf(0.3, "measured"), sync: "poll 5m" })));
  assert.match(quick, /scans the whole table on your database, under a second a scan \(measured at its last scheduled sync\)\./);
  assert.doesNotMatch(quick, /about 0 seconds/);
  assert.match(textOf(renderSyncChoice(tableOf("public.orders"), choiceOf("public.orders", { big: true, cost: costOf(1.2), sync: "poll 5m" }))), /about 1 second a scan /);
  const warned = choiceOf("public.customers", { checks: [...PASSING.slice(0, 4), { name: "WAL cap", state: "warn", detail: "max_slot_wal_keep_size is unlimited: while Mason is stopped its slot holds every byte of WAL" }] });
  assert.equal(warned.live.allowed, true);
  assert.deepEqual(syncQuestion(warned, "replication"), { lines: ["WAL cap: max_slot_wal_keep_size is unlimited: while Mason is stopped its slot holds every byte of WAL"],
    ask: "Keep customers up to date by logical replication, with this warning?", yes: "Save Live (replication)" });
  assert.equal(syncQuestion(choiceOf("public.customers"), "replication"), null, "no warning: saved at once");
});

test("a dialog too tall for the room above or below its sync stays inside the window, where its Save and Cancel can be reached", () => {
  const placePops = fn<(d: unknown, w: unknown) => unknown[]>(appModule, "placePops");
  const tall = { dataset: { anchor: "s" }, offsetWidth: 600, offsetHeight: 760, hidden: false, style: {} as Record<string, string> };
  const anchor = { getBoundingClientRect: () => ({ left: 300, top: 420, right: 400, bottom: 440, width: 100, height: 20 }) };
  placePops({ querySelectorAll: () => [tall], getElementById: () => anchor }, { innerWidth: 1280, innerHeight: 900 });
  assert.deepEqual(tall.style, { left: "16px", top: "124px" }, "its bottom 16 px above the window's");
});

// ------------------------------------------------------------------ the app over a fake run

type App = Record<string, (...a: never[]) => unknown> & { model: Record<string, unknown>; view(): Record<string, string>; show(id: string): void; poll(): Promise<void> };
function fakeRun(state: unknown) {
  const answers = new Map<string, () => Response>();
  const asked: string[] = [];
  const gates: Array<() => void> = [];
  let gated = false;
  const json = (v: unknown, status = 200) => () => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });
  answers.set("GET api/state", json(state));
  answers.set("GET api/usage?since=1m", json({ copySizes: [], samples: [] }));
  return {
    asked, answers, json, gate: (on: boolean) => { gated = on; }, release: () => { for (const g of gates.splice(0)) g(); },
    fetch: async (p: string, init?: { method?: string; body?: string }) => {
      assert.match(p, /^api\//);
      const key = `${init?.method ?? "GET"} ${p}`;
      asked.push(init?.body ? `${key} ${init.body}` : key);
      if (gated && /\/sync$/.test(p)) await new Promise<void>((r) => gates.push(r));
      const a = answers.get(key);
      if (a === undefined) throw new TypeError("fetch failed");
      return a();
    },
  };
}
/** The Tables page's own state (its `model`), as the app keeps it. */
const tablesModel = (app: App): Record<string, unknown> => (app as unknown as { pages: Map<string, { model: Record<string, unknown> }> }).pages.get("tables")!.model;
async function appOver(state = STATE) {
  const run = fakeRun(state);
  const app = fn<(f: unknown) => App>(appModule, "createApp")(run.fetch);
  app.show("tables");
  await app.poll();
  run.asked.length = 0;
  return { run, app, call: <R>(name: string, ...a: unknown[]): R => (app[name] as unknown as (...x: unknown[]) => R)(...a) };
}

test("the app: opening the choice reads GET api/tables/<table>/sync once (never with the state); the list held still while it is open", async () => {
  const { run, app, call } = await appOver();
  run.answers.set("GET api/tables/public.customers/sync", run.json(choiceOf("public.customers")));
  assert.equal(await call<Promise<boolean>>("chooseSync", "public.customers"), true);
  assert.deepEqual(run.asked, ["GET api/tables/public.customers/sync"]);
  const html = app.view().tables!;
  const dialog = popOf(html, "sync-tables-public.customers");
  assert.match(dialog, /role="dialog" aria-label="Sync customers"/);
  assert.match(dialog, /data-sync-form="public\.customers"/);
  assert.match(html, /id="sync-tables-public\.customers" data-choose-sync="public\.customers" aria-expanded="true"/);
  assert.ok(tablesModel(app).held !== null, "the list frozen while the choice is open");
  // a poll asks the state, never the database's checks again: no caching beyond the open dialog, no timer
  run.asked.length = 0;
  await app.poll();
  assert.ok(!run.asked.some((a) => a.includes("/sync")), run.asked.join("\n"));
  call("cancelSync");
  assert.equal(popOf(app.view().tables!, "sync-tables-public.customers"), "");
  assert.equal(tablesModel(app).held, null);
});

test("the app: each choice saved by POST api/pick { table, picked, sync, keep: true }, then the state read again; the answer said beside its sync", async () => {
  for (const value of ["off", "poll 5m", "poll 15m", "poll 1h", "poll 1d", "replication"]) {
    const { run, app, call } = await appOver();
    run.answers.set("GET api/tables/public.customers/sync", run.json(choiceOf("public.customers")));
    run.answers.set("POST api/pick", run.json({ table: "public.customers", file: "/app/mason/sources/shop.yml", entry: "customers", columns: null, exclude: [], key: null, addedKey: [], skippedSecrets: [],
      already: false, sync: { value, from: "entry" }, bigOff: false, notReplicated: null, pollCost: null }));
    await call("chooseSync", "public.customers");
    run.asked.length = 0;
    assert.equal(await call<Promise<boolean>>("chooseSyncValue", "public.customers", value), true, value);
    assert.deepEqual(run.asked, [`POST api/pick ${JSON.stringify({ table: "public.customers", picked: true, sync: value, keep: true })}`, "GET api/state"], value);
    const said = textOf(popOf(app.view().tables!, "sync-tables-public.customers"));
    // the sync saved, in the page's words: never "Added" (the table was added before), never the sources file
    const words = value === "off" ? "Off: after its first sync, it syncs only when you press Sync now\\."
      : value === "replication" ? "Live: after its first sync, changes stream from your database's change log\\."
      : `${({ "poll 5m": "every 5 minutes", "poll 15m": "every 15 minutes", "poll 1h": "every hour", "poll 1d": "every day" } as Record<string, string>)[value]}: after its first sync, Mason checks it for changes on that schedule\\.`;
    assert.match(said, new RegExp(`^Saved customers's sync\\. Its sync is ${words} Dismiss$`), said);
    assert.equal(tablesModel(app).syncOpen, null);
  }
});

test("the app: a big table's poll asks first with its cost; Back returns to the choice; its yes saves", async () => {
  const { run, app, call } = await appOver();
  run.answers.set("GET api/tables/public.orders/sync", run.json(choiceOf("public.orders", { big: true, cost: COST, sync: "poll 5m" })));
  run.answers.set("POST api/pick", run.json({ table: "public.orders", file: "/app/mason/sources/shop.yml", entry: "orders", columns: null, exclude: [], key: null, addedKey: [], skippedSecrets: [],
    already: false, sync: { value: "poll 1h", from: "entry" }, bigOff: false, notReplicated: null, pollCost: null }));
  await call("chooseSync", "public.orders");
  run.asked.length = 0;
  assert.equal(await call("chooseSyncValue", "public.orders", "poll 1h"), true);
  assert.deepEqual(run.asked, [], "nothing saved before the person says yes");
  const asking = popOf(app.view().tables!, "sync-tables-public.orders");
  assert.ok(textOf(asking).startsWith(`${LEAD} One connection to your database is busy about 1% of the time. Scan all of orders on your database every hour?`));
  assert.match(asking, /data-save-sync="public\.orders" data-sync="poll 1h" data-room="Poll it every hour" data-room2="Saving…">Poll it every hour</);
  call("backSync");
  assert.match(popOf(app.view().tables!, "sync-tables-public.orders"), /data-sync-form="public\.orders"/);
  await call("chooseSyncValue", "public.orders", "poll 1h");
  assert.equal(await call<Promise<boolean>>("saveSync", "public.orders", "poll 1h"), true);
  assert.equal(run.asked[0], `POST api/pick ${JSON.stringify({ table: "public.orders", picked: true, sync: "poll 1h", keep: true })}`);
});

test("the app: a check that fails between opening and saving — the run's refusal at save shown as it is, beside the sync, until dismissed", async () => {
  const { run, app, call } = await appOver();
  run.answers.set("GET api/tables/public.customers/sync", run.json(choiceOf("public.customers")));
  await call("chooseSync", "public.customers");
  const failure = { code: "refused", message: "customers cannot be kept current by logical replication from shop: replication role",
    why: "replication role: mason_reader may not open a replication connection (ALTER ROLE mason_reader WITH REPLICATION;)",
    fix: "poll it instead: mason add customers --sync \"poll 5m\", or sync: poll 5m on its entry in mason/sources/shop.yml, which needs none of this — or fix the database as said, then mason stop && mason start",
    next: [{ command: "mason add customers --sync \"poll 5m\"", what: "polls it with SELECTs instead" }] };
  run.answers.set("POST api/pick", run.json({ error: failure.message, failure }, 409));
  run.asked.length = 0;
  assert.equal(await call<Promise<boolean>>("chooseSyncValue", "public.customers", "replication"), false);
  assert.deepEqual(run.asked, [`POST api/pick ${JSON.stringify({ table: "public.customers", picked: true, sync: "replication", keep: true })}`], "nothing read again: nothing changed");
  const said = popOf(app.view().tables!, "sync-tables-public.customers");
  for (const words of [failure.message, failure.why, failure.fix]) assert.ok(textOf(said).includes(words), words);
  assert.match(said, /role="alert"/);
});

test("the app: one read of the database's checks at a time — a second choice opened while the first is read waits for it", async () => {
  const { run, call } = await appOver();
  run.answers.set("GET api/tables/public.customers/sync", run.json(choiceOf("public.customers")));
  run.answers.set("GET api/tables/public.events/sync", run.json(choiceOf("public.events")));
  run.gate(true);
  const first = call<Promise<boolean>>("chooseSync", "public.customers");
  await new Promise((r) => setTimeout(r, 10));
  const second = call<Promise<boolean>>("chooseSync", "public.events");
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(run.asked, ["GET api/tables/public.customers/sync"], "the second not asked while the first is read");
  run.gate(false);
  run.release();
  assert.equal(await first, false, "closed by the second: its answer is not shown");
  assert.equal(await second, true);
  assert.deepEqual(run.asked, ["GET api/tables/public.customers/sync", "GET api/tables/public.events/sync"]);
});

test("the app: a choice ticked survives a poll's rewrite of the part — written ticked from the page's own state, the list held as of when it opened", async () => {
  const { run, app, call } = await appOver();
  run.answers.set("GET api/tables/public.customers/sync", run.json(choiceOf("public.customers")));
  await call("chooseSync", "public.customers");
  const page = (app as unknown as { pages: Map<string, { input(t: unknown): unknown }> }).pages.get("tables")!;
  assert.equal(page.input({ name: "sync", value: "poll 1h", form: { dataset: { syncForm: "public.customers" } } }), null, "nothing to paint: the box is ticked already");
  const before = app.view().tables!;
  await new Promise((r) => setTimeout(r, 1100));
  await app.poll();
  const after = app.view().tables!;
  assert.match(popOf(after, "sync-tables-public.customers"), /value="poll 1h" checked>/);
  assert.equal([...popOf(after, "sync-tables-public.customers").matchAll(/ checked/g)].length, 1);
  assert.equal(after, before, "nothing of the held list moved: the part is not rewritten under the person");
  call("cancelSync");
  await call("chooseSync", "public.customers");
  assert.match(popOf(app.view().tables!, "sync-tables-public.customers"), /value="off" checked>/, "opened again: its sync now");
});

// ------------------------------------------------------------------ the sync for all tables (issue 1218)

/** `GET api/sync-all`'s choices, and what saving a sync for all tables would do (src/cli/source-edit.ts SyncForAll). */
const ALL_CHOICES = { now: { value: "off", from: "file" }, own: ["public.orders", "public.events"], polls: ["poll 5m", "poll 15m", "poll 1h", "poll 1d"],
  live: { allowed: true, checks: PASSING.slice(2) }, file: "/app/mason/sources/shop.yml" };
const scan = (rows: number) => ({ rows, scanSeconds: rows / 1_800_000, everySeconds: 86_400, busyPercent: 0, basis: "assumed", rowsPerSecond: 1_800_000 });
const ALL_PLAN = (big: string[] = []) => ({ sync: "poll 1h", now: { value: "off", from: "file" }, own: ["public.orders", "public.events"], switchOwn: false, file: "/app/mason/sources/shop.yml",
  changed: 1 + big.length, already: false,
  tables: [
    { table: "public.customers", now: { value: "off", from: "file" }, after: { value: "poll 1h", from: "file" }, rows: 1200, bytes: 8192, big: false, kept: false, cost: null, firstPoll: scan(1200) },
    { table: "public.audit", now: { value: "off", from: "file" }, after: big.includes("public.audit") ? { value: "poll 1h", from: "file" } : { value: "off", from: "entry" }, rows: 40_000_000, bytes: 9 * 1024 ** 3,
      big: true, kept: !big.includes("public.audit"), cost: COST(3600), firstPoll: big.includes("public.audit") ? scan(40_000_000) : null },
  ] });
const renderSyncAll = (c: unknown, plan: unknown, ui: Record<string, unknown> = {}): string => fn<(c: unknown, p: unknown, u: unknown) => string>(tables, "renderSyncAll")(c, plan, ui);

test("the Sync for all tables line over Added: the sync every table follows, the button that opens its choice, how many tables keep their own; read-only, the words alone (issue 1218)", () => {
  const html = renderTables(STATE);
  assert.ok(html.indexOf('<p class="sync-all">') < html.indexOf('<h3 class="list-h">Added'), "over the Added list");
  assert.match(textOf(html), /^Sync for all tables: Off 2 tables have their own sync, which they keep\. Added \(3\)/);
  assert.match(html, /<button type="button" id="sync-all" class="small link syncnow" data-choose-sync-all="" title="Choose how Mason keeps every table up to date">Off<\/button>/);
  for (const s of [stateOf({ sourcesReadOnly: "The project's files are read-only here (MASON_PROJECT_READONLY=1). Run mason add or mason remove in your project, commit the change, and deploy it." }), stateOf({ pageReadOnly: true })]) {
    const ro = renderTables(s, { syncAll: { open: true, choice: ALL_CHOICES } });
    assert.match(ro, /<p class="sync-all"><span class="sync-all-label">Sync for all tables:<\/span> <span class="syncnow dim" id="sync-all" title="[^"]+">Off<\/span>/);
    // nothing can change here: how many have their own sync, never that they keep it (#1226's review)
    assert.match(textOf(ro), / Sync for all tables: Off 2 tables have their own sync\. Added \(3\)/);
    assert.ok(!ro.includes("data-choose-sync-all") && !ro.includes("data-sync-all-form"), "no button, and no dialog even one the model says is open");
  }
  // a page that still edits its tables offers it
  assert.ok(renderTables(stateOf({ pageReadOnly: true, allow: ["tables"] })).includes("data-choose-sync-all"));
});

test("the Sync for all tables' choice: Off and the polls, the current one marked; the tables with their own named, switched only when ticked (issue 1218)", () => {
  const html = renderSyncAll(ALL_CHOICES, null);
  const text = textOf(html);
  assert.match(text, /^How Mason keeps every table up to date after its first sync Tables follow this sync unless they have their own\. Off \(current\) Synced once\. /);
  assert.ok(text.includes("Every 15 minutes Scans each table on your database every 15 minutes."));
  assert.match(html, /<input type="radio" name="sync" value="off" checked>/);
  assert.match(html, /<input type="checkbox" name="switchOwn" value="1">/, "not ticked");
  assert.ok(text.includes("Also switch the 2 tables with their own sync orders, events. Left unticked, they keep their own sync."), text);
  // Live last, allowed while the database's own checks pass, with what it keeps on the database (issue 1219)
  assert.match(html, /<label class="choice"><input type="radio" name="sync" value="replication"> <span class="choice-body"><span><span class="choice-label">Live \(replication\)<\/span><\/span>/);
  assert.ok(text.includes(`Live (replication) Changes stream from your database's change log. No scans. ${tables.LIVE_SLOT_WORDS as string}`), text);
  assert.match(html, /<button type="submit" class="primary small">Review changes<\/button>/);
  // ticked by the person: kept across a rewrite
  assert.match(renderSyncAll(ALL_CHOICES, null, { picked: "poll 1h", switchOwn: true }), /value="poll 1h" checked>.*name="switchOwn" value="1" checked>/s);
  // none with their own: no box
  assert.ok(!renderSyncAll({ ...ALL_CHOICES, own: [] }, null).includes("switchOwn"));
});

test("before saving: every table whose sync changes with its size and what its first read costs; each big table a poll would scan with its cost and a box, not ticked; the list bounded (issue 1218)", () => {
  const html = renderSyncAll(ALL_CHOICES, ALL_PLAN(), { step: "review", picked: "poll 1h" });
  const text = textOf(html);
  assert.match(text, /^Set the sync for all tables to Every hour\? Saving changes the sync of 1 table\. Mason reads each of them once right away, which scans the whole table on your database\. /);
  assert.ok(text.includes("public.customers Off → Every hour. About 1,200 rows, 8.0 KiB. Mason reads it once right away, a scan of the whole table on your database: under a second (a rough guess, since nothing is measured yet)."), text);
  assert.ok(text.includes("This table has more than 1,000,000 rows Each poll scans the whole table on your database. It keeps the sync it has, on its own, unless you tick it."), text);
  assert.match(html, /<input type="checkbox" name="big" value="public\.audit">/, "not ticked");
  assert.ok(text.includes("public.audit now Off About 40,000,000 rows, about 22 seconds a scan (a rough guess, since nothing is measured yet). Every hour: One connection to your database is busy about 1% of the time."), text);
  assert.match(html, /Save<\/button> <button type="button" class="small" data-back-sync-all="">Back<\/button>/);
  // ticked: in the list of changes with its first read, its box ticked
  const ticked = textOf(renderSyncAll(ALL_CHOICES, ALL_PLAN(["public.audit"]), { step: "review", big: ["public.audit"] }));
  assert.ok(ticked.includes("Saving changes the sync of 2 tables.") && ticked.includes("public.audit Off → Every hour. About 40,000,000 rows, 9.0 GiB."), ticked);
  // nothing changes: said, and Save still sets it for the tables added later
  assert.ok(textOf(renderSyncAll(ALL_CHOICES, { ...ALL_PLAN(), tables: [], changed: 0 }, { step: "review" })).includes("No table's sync changes now. Tables you add later follow it."));
  // bounded: 800 tables listed as the first SYNC_ALL_LISTED, the rest counted
  const many = { ...ALL_PLAN(), tables: Array.from({ length: 800 }, (_, i) => ({ ...ALL_PLAN().tables[0], table: `public.t${i}` })) };
  const long = renderSyncAll(ALL_CHOICES, many, { step: "review" });
  assert.equal([...long.matchAll(/<li>/g)].length, tables.SYNC_ALL_LISTED as number);
  assert.ok(textOf(long).includes(`And ${800 - (tables.SYNC_ALL_LISTED as number)} more tables.`), textOf(long).slice(-200));
});

test("the app: Sync for all tables read, reviewed and saved — GET api/sync-all, GET with the sync and the big ticked, POST api/sync-all, then the state; the answer beside its line (issue 1218)", async () => {
  const { run, app, call } = await appOver();
  run.answers.set("GET api/sync-all", run.json(ALL_CHOICES));
  run.answers.set("GET api/sync-all?sync=poll%201h", run.json(ALL_PLAN()));
  run.answers.set("GET api/sync-all?sync=poll%201h&big=public.audit", run.json(ALL_PLAN(["public.audit"])));
  run.answers.set("POST api/sync-all", run.json({ ...ALL_PLAN(["public.audit"]) }));
  assert.equal(await call<Promise<boolean>>("chooseSyncAll"), true);
  assert.deepEqual(run.asked, ["GET api/sync-all"]);
  assert.match(popOf(app.view().tables!, "sync-all"), /role="dialog" aria-label="Sync for all tables".*data-sync-all-form=""/s);
  assert.ok(tablesModel(app).held !== null, "the list held still while it is open");
  const page = (app as unknown as { pages: Map<string, { input(t: unknown): unknown }> }).pages.get("tables")!;
  page.input({ name: "sync", value: "poll 1h", form: { dataset: { syncAllForm: "" } } });
  run.asked.length = 0;
  assert.equal(await call<Promise<boolean>>("reviewSyncAll"), true);
  assert.deepEqual(run.asked, ["GET api/sync-all?sync=poll%201h"]);
  assert.match(textOf(popOf(app.view().tables!, "sync-all")), /^Set the sync for all tables to Every hour\?/);
  // a big table ticked: what saving does read again
  run.asked.length = 0;
  await page.input({ name: "big", value: "public.audit", checked: true, form: { dataset: { syncAllReview: "" } } });
  assert.deepEqual(run.asked, ["GET api/sync-all?sync=poll%201h&big=public.audit"]);
  assert.match(popOf(app.view().tables!, "sync-all"), /name="big" value="public\.audit" checked>/);
  run.asked.length = 0;
  assert.equal(await call<Promise<boolean>>("saveSyncAll"), true);
  assert.deepEqual(run.asked, [`POST api/sync-all ${JSON.stringify({ sync: "poll 1h", switchOwn: false, big: ["public.audit"] })}`, "GET api/state"]);
  assert.equal(textOf(popOf(app.view().tables!, "sync-all")), "Saved the sync for all tables: Every hour. The sync of 2 tables changed. Mason reads each of them once now. Dismiss");
  assert.equal(tablesModel(app).held, null, "the list follows the state again");
  call("dismissSyncAll");
  assert.equal(popOf(app.view().tables!, "sync-all"), "");
  // Back returns to the choice; Cancel closes it
  await call("chooseSyncAll");
  await call("reviewSyncAll");
  call("backSyncAll");
  assert.match(popOf(app.view().tables!, "sync-all"), /data-sync-all-form=""/);
  call("cancelSyncAll");
  assert.equal(popOf(app.view().tables!, "sync-all"), "");
});

test("Live for all tables greyed out while one of the database's own checks refuses it, each with its reason and the SQL that fixes it; the current Live ticked, never greyed out (issue 1219)", () => {
  const refused = { ...ALL_CHOICES, live: { allowed: false, checks: [FAILING[1], FAILING[2], PASSING[4]] } };
  const html = renderSyncAll(refused, null);
  const text = textOf(html);
  assert.match(html, /<label class="choice disabled"><input type="radio" name="sync" value="replication" disabled>/);
  assert.ok(text.includes("Live cannot be chosen: wal_level, replication role."), text);
  assert.ok(text.includes(`fails wal_level ${FAILING[1]!.detail}`), text);
  assert.match(html, /<strong>replication role<\/strong> mason_reader may not open a replication connection<pre class="sql"><code>ALTER ROLE mason_reader WITH REPLICATION;<\/code><\/pre>/);
  assert.ok(!text.includes("WAL cap"), "a check that passes is not listed among the refusals");
  // THE SYNC FOR ALL TABLES IS LIVE ALREADY (#1226's review): Live is the ticked current choice, never greyed out, so
  // Review says what it changes; a poll or Off still chosen as before
  for (const c of [{ ...ALL_CHOICES, now: { value: "replication", from: "file" } }, { ...refused, now: { value: "replication", from: "file" } }]) {
    const now = renderSyncAll(c, null);
    assert.match(now, /<label class="choice"><input type="radio" name="sync" value="replication" checked> <span class="choice-body"><span><span class="choice-label">Live \(replication\)<\/span> <span class="dim">\(current\)<\/span>/);
    assert.equal([...now.matchAll(/ checked/g)].length, 1, "one choice ticked");
  }
  // an older run says nothing of Live: none offered
  const { live: _, ...older } = ALL_CHOICES;
  assert.ok(!renderSyncAll(older, null).includes('value="replication"'));
});

/** What saving Live for all tables would do: orders switches, events can't (a named publication lacks it), logs can't
 *  (no primary key); the database's checks pass, with the WAL cap's warning (src/cli/source-edit.ts SyncForAll). */
const LIVE_PLAN = { sync: "replication", now: { value: "off", from: "file" }, own: [], switchOwn: false, file: "/app/mason/sources/shop.yml", changed: 1, already: false,
  live: [{ name: "wal_level", state: "ok", detail: "logical" }, { name: "WAL cap", state: "warn", detail: "max_slot_wal_keep_size is unlimited: while Mason is stopped its slot holds every byte of WAL", sql: "ALTER SYSTEM SET max_slot_wal_keep_size = '10GB';" }],
  tables: [
    { table: "public.orders", now: { value: "off", from: "file" }, after: { value: "replication", from: "file" }, rows: 1200, bytes: 8192, big: false, kept: false, cannotLive: null, cost: null, firstPoll: scan(1200) },
    { table: "public.events", now: { value: "off", from: "file" }, after: { value: "off", from: "entry" }, rows: 5000, bytes: 65536, big: false, kept: true, cost: null, firstPoll: null,
      cannotLive: [{ name: "publication", state: "refused", detail: "publication app_pub: public.events is not published", sql: "ALTER PUBLICATION app_pub ADD TABLE public.events;" }] },
    { table: "public.logs", now: { value: "poll 5m", from: "file" }, after: { value: "poll 5m", from: "entry" }, rows: 10, bytes: 8192, big: false, kept: true, cost: null, firstPoll: null,
      cannotLive: [FAILING[0]] },
  ] };

test("before saving Live for all tables: the tables it switches with their size and their one catch-up read; each table that can't use Live with its reasons and the SQL that fixes them, kept as it is; the database's warnings (issue 1219)", () => {
  const html = renderSyncAll(ALL_CHOICES, LIVE_PLAN, { step: "review", picked: "replication" });
  const text = textOf(html);
  assert.match(text, /^Set the sync for all tables to Live \(replication\)\? Saving changes the sync of 1 table\. Mason reads each of them once right away, which scans the whole table on your database\. /);
  assert.ok(text.includes("public.orders Off → Live (replication). About 1,200 rows, 8.0 KiB. Mason reads it once right away"), text);
  assert.ok(text.includes("These 2 tables can't use Live. Each keeps the sync it has, on its own."), text);
  assert.ok(text.includes("public.events Keeps Off. fails publication publication app_pub: public.events is not published"), text);
  assert.match(html, /<pre class="sql"><code>ALTER PUBLICATION app_pub ADD TABLE public\.events;<\/code><\/pre>/, "the line for the database's owner to run");
  assert.ok(text.includes(`public.logs Keeps Every 5 minutes. fails primary key ${FAILING[0]!.detail}`), text);
  assert.ok(text.includes("warning WAL cap max_slot_wal_keep_size is unlimited"), text);
  assert.ok(text.includes(tables.LIVE_SLOT_WORDS as string));
  assert.ok(!text.includes("more than 1,000,000 rows"), "no big table's box under Live");
  // one table that can't
  const one = textOf(renderSyncAll(ALL_CHOICES, { ...LIVE_PLAN, tables: LIVE_PLAN.tables.slice(0, 2) }, { step: "review" }));
  assert.ok(one.includes("This table can't use Live. It keeps the sync it has, on its own."), one);
  // saved: how many kept their sync because they can't use Live
  const saved = textOf(fn<(b: unknown) => string>(tables, "renderSyncAllSaved")(LIVE_PLAN));
  assert.equal(saved, "Saved the sync for all tables: Live (replication). The sync of 1 table changed. Mason reads each of them once now. 2 tables that can't use Live kept their sync, on their own. Dismiss");
});

test("a poll every minute is said as every minute, never every 1 minute (the review of PR 1224)", () => {
  const syncWords = fn<(v: string) => string>(tables, "syncWords");
  assert.equal(syncWords("poll 1m"), "Every minute");
  assert.equal(syncWords("poll 2m"), "Every 2 minutes");
  const c = { ...choiceOf("public.orders", { sync: "off" }), default: { value: "poll 1m", from: "file", cost: null } };
  assert.ok(textOf(renderSyncChoice(tableOf("public.orders"), c)).includes("Same as all tables, now Every minute"));
  assert.ok(textOf(renderSyncAll({ ...ALL_CHOICES, polls: ["poll 1m"] }, null)).includes("Every minute Scans each table on your database every minute."));
});

// ------------------------------------------------------------------ an added table's columns (issue 884)

/** A database whose added tables each choose their columns differently, over the server's own state. */
const COLS = {
  // every column: `{}`, none looks like a secret
  customers: ["id", "name", "status"],
  // two named
  orders: ["id", "name", "status", "created_at"],
  // every column but the secret-looking one, as mason add writes it
  accounts: ["id", "name", "api_token"],
  // an exclude: written by hand, which the boxes cannot show
  invoices: ["id", "name", "status"],
  // `{}` over a secret-looking column: kept on purpose (mason add --include), which the boxes cannot show either
  sessions: ["id", "user_id", "api_token"],
  // no primary key: synced by its key:
  raw_log: ["tenant_id", "seq", "body"],
  // every column but several secret-looking ones, as mason add writes it (issue 960)
  members: ["id", "email", "password", "password_encrypted", "api_token"],
  // an exclude: written by hand naming a column the table does not have, beside one it has (issue 960)
  ledger: ["id", "name", "status"],
  // not added
  audit: ["id", "what"],
} as const;
const COL_TABLES: SourceTable[] = Object.entries(COLS).map(([name, cols]) => ({ source: `public.${name}`, schema: "public", table: name, key: name === "raw_log" ? [] : ["id"],
  rows: name === "orders" ? 40_000_000 : 1200, bytes: 8192, comment: null, columns: cols.map((c) => col(c, c === "id" ? "bigint" : "text")), foreignKeys: [] }));
const COL_FILE = parseSourceText("kind: postgres\nurl: x\ntables:\n  customers: {}\n  orders:\n    columns: [id, status]\n  accounts:\n    exclude: [api_token]\n" +
  "  invoices:\n    exclude: [name]\n  sessions: {}\n  raw_log:\n    key: [tenant_id, seq]\n    columns: [tenant_id, seq, body]\n" +
  "  members:\n    exclude: [password, password_encrypted, api_token]\n  ledger:\n    exclude: [nope, name]\n", "shop", "/app/mason/sources/shop.yml");
assert.ok(!("problems" in COL_FILE), JSON.stringify(COL_FILE));
function colStateOf(o: { pageReadOnly?: boolean; sourcesReadOnly?: string } = {}): Record<string, unknown> {
  const ctx = {
    source, facts: () => ({ version: 160000, versionText: "16.4", standby: false, tables: COL_TABLES, systemIdentifier: null }), warnings: [],
    replication: () => ({ slot: "mason_shop", publication: "mason_shop", owned: true }), page: true,
    ...(o.pageReadOnly ? { pageReadOnly: true, pageReadOnlyAllow: [] } : {}),
    users: { file: "/app/.mason/users.json", apiKey: "k".repeat(32), database: "shop", postgresUrl: "postgresql://127.0.0.1:5433/shop" },
    folder: () => "/app/mason", root: "/app", home: "/app/.mason", version: "0.9.0", startedAt: Date.parse(at),
    sources: () => ({ file: COL_FILE, problem: null }), listener: { openSessions: () => ({ open: 0, byClient: [] }) },
    duck: { file: "/app/.mason/duck.db", requests: { days: 7 }, restarts: () => [], disk: () => ({ path: "/app/.mason", freeBytes: null, projectedBytes: null }) },
  } as unknown as RunContext;
  const kept: CopyState["kept"] = { by: "poll", sync: { mode: "off" }, syncedAt: at, nextAt: null };
  const copies = Object.keys(COLS).filter((n) => n !== "audit").map((n) => copied(`public.${n}`, 1200, kept));
  const s = JSON.parse(JSON.stringify(runState(ctx, copies, null, Date.parse(at)))) as Record<string, unknown>;
  return o.sourcesReadOnly ? { ...s, sourcesReadOnly: o.sourcesReadOnly, sourcesReadOnlyKind: "deployed" } : s;
}
const COL_STATE = colStateOf();
type ColTable = { table: string; added: boolean; columnCount?: number; entry?: unknown; everyColumnLeavesOut?: string[]; addedColumns: string[] | null };
const colTable = (name: string) => (COL_STATE.tables as ColTable[]).find((t) => t.table === `public.${name}`)!;
/** `GET api/tables/<table>/columns`'s answer (src/cli/run-server.ts tableColumns). */
const columnsOf = (name: keyof typeof COLS) => ({ table: `public.${name}`, columns: COLS[name].map((c) => ({ name: c, type: c === "id" ? "bigint" : "text", nullable: true, comment: null, references: null })) });
const ticksOf = (html: string, field: string): string[] => [...html.matchAll(new RegExp(`name="${field}" value="([^"]+)" checked`, "g"))].map((m) => m[1]!);
/** A column form's columns choice: the radio chosen, All or Only these. */
const whichOf = (html: string): string[] => ticksOf(html, "which");

test("the state carries each added table's entry — its columns, exclude, key and own sync —, the columns every column leaves out, and every table's column count", () => {
  assert.deepEqual(colTable("customers").entry, { columns: null, exclude: [], key: null, sync: null });
  assert.deepEqual(colTable("orders").entry, { columns: ["id", "status"], exclude: [], key: null, sync: null });
  assert.deepEqual(colTable("accounts").entry, { columns: null, exclude: ["api_token"], key: null, sync: null });
  assert.deepEqual(colTable("raw_log").entry, { columns: ["tenant_id", "seq", "body"], exclude: [], key: ["tenant_id", "seq"], sync: null });
  assert.deepEqual(colTable("accounts").everyColumnLeavesOut, ["api_token"]);
  assert.deepEqual(colTable("sessions").everyColumnLeavesOut, ["api_token"]);
  assert.deepEqual(colTable("customers").everyColumnLeavesOut, []);
  assert.equal(colTable("orders").columnCount, 4);
  assert.equal(colTable("audit").columnCount, 2, "a table not added says how many columns it has too");
  assert.ok(!("entry" in colTable("audit")) && !("everyColumnLeavesOut" in colTable("audit")), "and no entry");
});

test("an added table's row says which columns it syncs in a few words — All columns, 2 of 4 columns, All but 1 column — the columns its title, and opens its column form", () => {
  const html = renderTables(COL_STATE);
  const summary = (name: string) => new RegExp(`<button type="button" class="small link syncnow" id="columns-tables-public\\.${name}" data-choose="public\\.${name}" title="([^"]*)">([^<]*)</button>`).exec(html);
  const said = Object.fromEntries(["customers", "orders", "accounts", "invoices", "sessions", "raw_log"].map((n) => [n, summary(n)?.slice(1)]));
  assert.deepEqual(said, {
    customers: ["Every column, and any column added to the table later that does not look like a secret. Choose which columns Mason syncs", "All columns"],
    orders: ["Synced: id, status. Choose which columns Mason syncs", "2 of 4 columns"],
    accounts: ["Every column but api_token. Choose which columns Mason syncs", "All but 1 column"],
    invoices: ["Every column but name. Choose which columns Mason syncs", "All but 1 column"],
    sessions: ["Every column, and any column added to the table later that does not look like a secret. Choose which columns Mason syncs", "All columns"],
    raw_log: ["Synced: tenant_id, seq, body. Choose which columns Mason syncs", "3 of 3 columns"],
  });
  assert.match(html, /<td class="cols"><button type="button" class="small link syncnow" id="columns-tables-public\.orders" [^>]*>2 of 4 columns<\/button><\/td><td class="sync">/, "in its Columns column, beside its Sync (issue 1110)");
  assert.match(html, /<span class="fold f-cols"><button type="button" class="small link syncnow" id="columns-note-tables-public\.orders" [^>]*>2 of 4 columns<\/button><\/span>/, "the same, in its note, where the column gave way");
  assert.ok(!html.includes('id="columns-tables-public.audit"') && !html.includes('id="columns-note-tables-public.audit"'), "a table not added has Columns… in its actions instead");
  assert.match(html, /data-add-table="public\.audit" data-room="Add" data-room2="Adding…">Add<\/button> <button type="button" class="small" data-choose="public\.audit">Columns…<\/button>/);
});

test("read-only: the columns said, no form — where the project's files are read-only or the page may not edit tables", () => {
  for (const s of [colStateOf({ sourcesReadOnly: "The project's files are read-only here (MASON_PROJECT_READONLY=1). Run mason add or mason remove in your project, commit the change, and deploy it." }), colStateOf({ pageReadOnly: true })]) {
    const html = renderTables(s, { choosing: "public.orders", columns: columnsOf("orders") });
    assert.match(html, /<td class="cols"><span class="syncnow dim" title="Synced: id, status">2 of 4 columns<\/span><\/td>/);
    assert.ok(!html.includes('id="columns-tables-') && !html.includes('id="columns-note-tables-'), "no button");
    assert.ok(!html.includes("data-pick-form"), "no form, even one the model says is open");
  }
});

test("the column form on an added table: All columns for every column, else Only these with its entry's columns ticked; its key ticked, what saving costs said before Save", () => {
  const form = (name: keyof typeof COLS) => popOf(renderTables(COL_STATE, { choosing: `public.${name}`, columns: columnsOf(name) }), `columns-tables-public.${name}`);
  const orders = form("orders");
  assert.match(orders, /role="dialog" aria-label="The columns orders syncs"/);
  assert.deepEqual(whichOf(orders), ["only"], "a list of columns: Only these");
  assert.deepEqual(ticksOf(orders, "columns"), ["id", "status"]);
  assert.ok(!orders.includes('name="key"'), "a table with a primary key: no key to tick");
  assert.match(orders, /<div class="radios"><label><input type="radio" name="which" value="all"> <span>All columns, and any added to the table later that do not look like secrets<\/span><\/label><label><input type="radio" name="which" value="only" checked> <span>Only these columns<\/span><\/label><\/div><div class="only-cols">/,
    "two choices, the boxes under Only these");
  assert.equal(textOf(orders), "The columns orders syncs All columns, and any added to the table later that do not look like secrets Only these columns id bigint name text status text created_at text " +
    "Saving different columns syncs orders again in full from your database (~40,000,000 rows): that takes a while, and on a big table it adds load to your database. " +
    "Its synced data can still be queried until the new sync finishes. Saving the same columns changes nothing and starts no sync. Save Cancel");
  // every column: All chosen, never an empty set of boxes; under Only these every box ticked, so choosing it starts from what is synced
  const customers = form("customers");
  assert.deepEqual(whichOf(customers), ["all"], "every column: All");
  assert.deepEqual(ticksOf(customers, "columns"), ["id", "name", "status"], "its boxes all ticked, hidden while All is chosen");
  const accounts = form("accounts");
  assert.deepEqual(whichOf(accounts), ["all"], "every column but the secret-looking one, as mason add writes it: All");
  assert.deepEqual(ticksOf(accounts, "columns"), ["id", "name"], "its boxes: every column but the one All leaves out");
  assert.match(textOf(accounts), /All but 1 column\. Left out because it looks like a secret: api_token\. Columns added to the table later are synced too, unless they look like secrets\. Only these columns/);
  // the boxes hidden by the radio itself while All is chosen: nothing is written when it changes
  const css = fs.readFileSync(path.join(WEB, "app.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.match(css, /form\.pick:has\(input\[name="which"\]\[value="all"\]:checked\) \.only-cols \{ display: none; \}/);
  const rawLog = form("raw_log");
  assert.deepEqual(ticksOf(rawLog, "key"), ["tenant_id", "seq"], "its key: ticked");
  assert.deepEqual(ticksOf(rawLog, "columns"), ["tenant_id", "seq", "body"]);
  // while it is read: said, with Cancel
  assert.equal(textOf(popOf(renderTables(COL_STATE, { choosing: "public.orders", columns: null }), "columns-tables-public.orders")), "Reading orders's columns… Cancel");
  // while it is saved: Saving…, disabled
  assert.match(popOf(renderTables(COL_STATE, { choosing: "public.orders", columns: columnsOf("orders"), savingColumns: "public.orders" }), "columns-tables-public.orders"),
    /<button type="submit" class="primary small" data-room="Save" data-room2="Saving…" aria-busy="true" disabled>Saving…<\/button>/);
});

test("an entry the form cannot show (an exclude: written by hand, a secret-looking column kept) is described, its boxes the columns synced now, and saving replaces it — said first", () => {
  const form = (name: keyof typeof COLS) => popOf(renderTables(COL_STATE, { choosing: `public.${name}`, columns: columnsOf(name) }), `columns-tables-public.${name}`);
  const invoices = form("invoices");
  assert.match(textOf(invoices), /^Its entry in the sources file syncs every column but name, which these boxes cannot show: they show the columns synced now\. Saving replaces the entry with the columns ticked\. /);
  assert.deepEqual(ticksOf(invoices, "columns"), ["id", "status"]);
  assert.deepEqual(whichOf(invoices), ["only"], "the columns synced now: Only these");
  assert.match(textOf(invoices), /Saving the same columns starts no sync\. Save Cancel$/);
  const sessions = form("sessions");
  assert.match(textOf(sessions), /^Its entry in the sources file syncs every column, api_token included, which these boxes cannot show/);
  assert.deepEqual(ticksOf(sessions, "columns"), ["id", "user_id", "api_token"]);
  const columnsChoice = fn<(t: unknown) => { exact: boolean }>(tables, "columnsChoice");
  assert.deepEqual(["customers", "orders", "accounts", "invoices", "sessions", "raw_log"].map((n) => columnsChoice(colTable(n)).exact), [true, true, true, false, false, true]);
});

test("the column form's All starts with the row's label: All but 3 columns, the secret-looking ones named; All columns with none left out (issue 960)", () => {
  const html = renderTables(COL_STATE);
  const label = (name: string) => new RegExp(`id="columns-tables-public\\.${name}"[^>]*>([^<]*)</button>`).exec(html)?.[1];
  const all = (name: keyof typeof COLS) => /<input type="radio" name="which" value="all"( checked)?> <span>([^<]*)<\/span>/
    .exec(popOf(renderTables(COL_STATE, { choosing: `public.${name}`, columns: columnsOf(name) }), `columns-tables-public.${name}`))!.slice(1);
  assert.equal(label("members"), "All but 3 columns");
  assert.deepEqual(all("members"), [" checked", "All but 3 columns. Left out because they look like secrets: password, password_encrypted, api_token. " +
    "Columns added to the table later are synced too, unless they look like secrets."]);
  assert.equal(label("accounts"), "All but 1 column");
  assert.deepEqual(all("accounts"), [" checked", "All but 1 column. Left out because it looks like a secret: api_token. Columns added to the table later are synced too, unless they look like secrets."]);
  assert.equal(label("customers"), "All columns");
  assert.deepEqual(all("customers"), [" checked", "All columns, and any added to the table later that do not look like secrets"]);
  // whenever All is the choice shown, it starts with the row's words: one count (leftOut) decides both
  for (const name of Object.keys(COLS) as (keyof typeof COLS)[]) {
    if (!colTable(name).added) continue;
    const [chosen, words] = all(name);
    if (chosen) assert.ok(words!.startsWith(label(name)!), `${name}: "${words}" under "${label(name)}"`);
  }
  // an exclude: naming a column the table lacks: the row counts the one it leaves out, and nothing says the other is a column
  assert.equal(label("ledger"), "All but 1 column");
  const ledger = popOf(renderTables(COL_STATE, { choosing: "public.ledger", columns: columnsOf("ledger") }), "columns-tables-public.ledger");
  assert.match(textOf(ledger), /^Its entry in the sources file syncs every column but name, which these boxes cannot show/);
  assert.deepEqual(whichOf(ledger), ["only"]);
  const leftOut = fn<(t: unknown, columns?: string[]) => { count: number; names: string[] | null }>(tables, "leftOut");
  assert.deepEqual(leftOut(colTable("ledger")), { count: 1, names: null }, "the lean state cannot tell which name is the column");
  assert.deepEqual(leftOut(colTable("ledger"), ["id", "name", "status"]), { count: 1, names: ["name"] });
  assert.deepEqual(leftOut(colTable("members")), { count: 3, names: ["password", "password_encrypted", "api_token"] });
});

/** The Tables page's submit of a column form, as the shell calls it: the boxes ticked by FormData's getAll, the columns
 *  choice (`which`) by its get. */
const submitForm = (app: App, table: string, ticks: { which?: string[]; columns?: string[]; key?: string[] }) => {
  class FD {
    f: { ticks: Record<string, string[]> };
    constructor(f: { ticks: Record<string, string[]> }) { this.f = f; }
    getAll(k: string) { return this.f.ticks[k] ?? []; }
    get(k: string) { return this.f.ticks[k]?.[0] ?? null; }
  }
  const page = (app as unknown as { pages: Map<string, { submit(f: unknown, F: unknown): Promise<boolean> | null }> }).pages.get("tables")!;
  return page.submit({ dataset: { pickForm: table }, ticks }, FD);
};
const pickAnswer = (table: string, o: Record<string, unknown> = {}) => ({ table, file: "/app/mason/sources/shop.yml", entry: table.slice("public.".length), columns: null, exclude: [], key: null,
  addedKey: [], skippedSecrets: [], already: false, sync: { value: "off", from: "default" }, bigOff: false, notReplicated: null, pollCost: null, ...o });

test("the app: opening the column form on an added table reads its columns once; saving a change sends POST api/pick as mason add --columns, then the state; the answer beside its columns", async () => {
  const { run, app, call } = await appOver(COL_STATE);
  run.answers.set("GET api/tables/public.orders/columns", run.json(columnsOf("orders")));
  assert.equal(await call<Promise<boolean>>("choose", "public.orders"), true);
  assert.deepEqual(run.asked, ["GET api/tables/public.orders/columns"]);
  assert.ok(tablesModel(app).held !== null, "the list held still while it is open");
  assert.deepEqual(ticksOf(popOf(app.view().tables!, "columns-tables-public.orders"), "columns"), ["id", "status"]);
  // a poll keeps it open: the table is still added
  await app.poll();
  assert.equal(tablesModel(app).choosing, "public.orders");
  run.answers.set("POST api/pick", run.json(pickAnswer("public.orders", { columns: ["id", "name", "status"] })));
  run.asked.length = 0;
  assert.equal(await submitForm(app, "public.orders", { which: ["only"], columns: ["id", "name", "status"] }), true);
  assert.deepEqual(run.asked, [`POST api/pick ${JSON.stringify({ table: "public.orders", picked: true, columns: ["id", "name", "status"] })}`, "GET api/state"]);
  const html = app.view().tables!;
  assert.equal(textOf(popOf(html, "columns-tables-public.orders")), "Saved orders's columns: the columns id, name, status. Dismiss", "what was saved; its sync, unchanged, not said again");
  assert.ok(!html.includes("data-pick-form"), "the form closed");
  assert.ok(!html.includes(">Adding…<"), "an added table is not said to be added again");
});

test("the app: saving the same choice sends the entry as it is — the run answers already, writes nothing and starts no sync", async () => {
  const cases: Array<[keyof typeof COLS, { which?: string[]; columns?: string[]; key?: string[] }, Record<string, unknown>]> = [
    // its columns ticked in another order, its key left unticked (always synced): the entry's own list
    ["orders", { which: ["only"], columns: ["status"] }, { table: "public.orders", picked: true, columns: ["id", "status"] }],
    // every column: All, its boxes (hidden, all ticked) not sent
    ["customers", { which: ["all"], columns: ["id", "name", "status"] }, { table: "public.customers", picked: true }],
    ["accounts", { which: ["all"], columns: ["id", "name"] }, { table: "public.accounts", picked: true }],
    // its key as the entry orders it
    ["raw_log", { which: ["only"], columns: ["body", "seq", "tenant_id"], key: ["seq", "tenant_id"] }, { table: "public.raw_log", picked: true, columns: ["tenant_id", "seq", "body"], key: ["tenant_id", "seq"] }],
  ];
  for (const [name, ticks, body] of cases) {
    const { run, app, call } = await appOver(COL_STATE);
    run.answers.set(`GET api/tables/public.${name}/columns`, run.json(columnsOf(name)));
    run.answers.set("POST api/pick", run.json(pickAnswer(`public.${name}`, { already: true })));
    await call("choose", `public.${name}`);
    run.asked.length = 0;
    await submitForm(app, `public.${name}`, ticks);
    assert.equal(run.asked[0], `POST api/pick ${JSON.stringify(body)}`, name);
    assert.match(textOf(popOf(app.view().tables!, `columns-tables-public.${name}`)), new RegExp(`^Nothing changed: ${name} already syncs every column\\. Dismiss$`), name);
  }
  // the form the boxes cannot show: what they say is sent, which replaces the entry (said in the form first)
  const { run, app, call } = await appOver(COL_STATE);
  run.answers.set("GET api/tables/public.invoices/columns", run.json(columnsOf("invoices")));
  run.answers.set("POST api/pick", run.json(pickAnswer("public.invoices", { columns: ["id", "status"] })));
  await call("choose", "public.invoices");
  run.asked.length = 0;
  await submitForm(app, "public.invoices", { which: ["only"], columns: ["id", "status"] });
  assert.equal(run.asked[0], `POST api/pick ${JSON.stringify({ table: "public.invoices", picked: true, columns: ["id", "status"] })}`);
});

test("the app: Only these with no box ticked is refused on the page, never sent as every column; All sends no columns whatever its hidden boxes say", async () => {
  const { run, app, call } = await appOver(COL_STATE);
  run.answers.set("GET api/tables/public.orders/columns", run.json(columnsOf("orders")));
  run.answers.set("POST api/pick", run.json(pickAnswer("public.orders")));
  await call("choose", "public.orders");
  run.asked.length = 0;
  assert.equal(await submitForm(app, "public.orders", { which: ["only"], columns: [] }), true);
  assert.deepEqual(run.asked, [], "nothing sent");
  const form = popOf(app.view().tables!, "columns-tables-public.orders");
  assert.match(textOf(form), /^✗ Tick the columns to sync, or choose All columns\. The columns orders syncs /, "said over the form");
  assert.deepEqual(whichOf(form), ["only"], "the choice as it was");
  assert.deepEqual(ticksOf(form, "columns"), [], "its boxes as they were");
  await submitForm(app, "public.orders", { which: ["all"], columns: ["id"] });
  assert.equal(run.asked[0], `POST api/pick ${JSON.stringify({ table: "public.orders", picked: true })}`, "All: every column, as mason add <table>");
});

test("the app: a refused save is said over the form, its boxes as they were ticked; a table removed elsewhere takes its form with it", async () => {
  const { run, app, call } = await appOver(COL_STATE);
  run.answers.set("GET api/tables/public.orders/columns", run.json(columnsOf("orders")));
  run.answers.set("POST api/pick", run.json({ error: "x", failure: { code: "refused", message: "public.orders has no column nope", next: [] } }, 400));
  await call("choose", "public.orders");
  assert.equal(await submitForm(app, "public.orders", { which: ["only"], columns: ["name"] }), false);
  const form = popOf(app.view().tables!, "columns-tables-public.orders");
  assert.match(textOf(form), /^✗ public\.orders has no column nope The columns orders syncs /);
  assert.deepEqual(ticksOf(form, "columns"), ["name"]);
  assert.deepEqual(whichOf(form), ["only"], "the choice as it was");
  // removed elsewhere (mason remove): the next poll closes the form
  const removed = JSON.parse(JSON.stringify(COL_STATE)) as { tables: Array<Record<string, unknown>> };
  for (const t of removed.tables) if (t.table === "public.orders") { t.added = false; delete t.entry; }
  run.answers.set("GET api/state", run.json(removed));
  await app.poll();
  assert.equal(tablesModel(app).choosing, null);
});

/** The database's publications, as `GET api/publication` answers (src/cli/publication-name.ts PublicationOffer). */
const PUB_OFFER = { file: "/app/mason/sources/shop.yml", now: null, naming: { allowed: true }, tables: ["public.orders", "public.events"],
  publications: [{ name: "app_pub", allTables: false, publish: ["insert", "update", "delete"], publishesChanges: true, carries: ["public.orders"] }],
  create: { name: "mason_shop", sql: "CREATE PUBLICATION mason_shop FOR TABLE public.events, public.orders WITH (publish = 'insert, update, delete');" } };
const PUB_CHECK = (name: string) => ({ name, exists: true, refused: null, carries: ["public.orders"],
  lacks: [{ table: "public.events", problem: "missing: public.events", sql: `ALTER PUBLICATION ${name} ADD TABLE public.events;` }] });

test("the app: Name a publication… from the Sync for all tables — the publications read, a name typed and checked, then saved with POST api/publication and the state read; the answer beside the line (issue 1247)", async () => {
  const { run, app, call } = await appOver();
  run.answers.set("GET api/publication", run.json(PUB_OFFER));
  run.answers.set("GET api/publication?name=owner_pub", run.json({ name: "owner_pub", check: PUB_CHECK("owner_pub"), switch: null, naming: { allowed: true }, file: PUB_OFFER.file }));
  run.answers.set("POST api/publication", run.json({ saved: { publication: "owner_pub", file: PUB_OFFER.file, already: false }, check: PUB_CHECK("owner_pub"), switch: null }));
  assert.equal(await call<Promise<boolean>>("namePublication", ""), true);
  assert.deepEqual(run.asked, ["GET api/publication"]);
  const chooser = popOf(app.view().tables!, "sync-all");
  assert.match(chooser, /role="dialog" aria-label="Name a publication".*data-pub-form=""/s);
  assert.match(chooser, /value="app_pub" checked>/);
  assert.ok(tablesModel(app).held !== null, "the list held still while it is open");
  // a name typed ticks Another name, and is kept across a rewrite
  const page = (app as unknown as { pages: Map<string, { input(t: unknown): unknown }> }).pages.get("tables")!;
  page.input({ name: "typed", value: "owner_pub", form: { dataset: { pubForm: "" } } });
  assert.match(popOf(app.view().tables!, "sync-all"), /value="" checked>.*name="typed" class="pub-typed" value="owner_pub"/s);
  run.asked.length = 0;
  assert.equal(await call<Promise<boolean>>("reviewPublication", "owner_pub"), true);
  assert.deepEqual(run.asked, ["GET api/publication?name=owner_pub"]);
  const review = popOf(app.view().tables!, "sync-all");
  assert.ok(textOf(review).startsWith("Name owner_pub in the sources file? owner_pub carries 1 of the 2 tables added."), textOf(review));
  assert.match(review, /<code>ALTER PUBLICATION owner_pub ADD TABLE public\.events;<\/code>/);
  run.asked.length = 0;
  assert.equal(await call<Promise<boolean>>("savePublication"), true);
  assert.deepEqual(run.asked, [`POST api/publication ${JSON.stringify({ name: "owner_pub" })}`, "GET api/state"]);
  assert.ok(textOf(popOf(app.view().tables!, "sync-all")).startsWith("Saved: Live reads publication owner_pub."), textOf(popOf(app.view().tables!, "sync-all")));
  assert.equal(tablesModel(app).held, null, "the list follows the state again");
  call("dismissPublication");
  assert.equal(popOf(app.view().tables!, "sync-all"), "");
  // Back returns to the choice; Cancel closes it
  await call("namePublication", "");
  await call("reviewPublication", "app_pub");
  call("backPublication");
  assert.match(popOf(app.view().tables!, "sync-all"), /data-pub-form=""/);
  call("cancelPublication");
  assert.equal(popOf(app.view().tables!, "sync-all"), "");
});
